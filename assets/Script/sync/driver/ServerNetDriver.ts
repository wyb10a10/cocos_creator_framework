/**
 * Authoritative ServerNetDriver implementing:
 * - Handshake schemaHash verification
 * - 5-step tick pipeline (Upstream ACK/RPC -> Version -> Capture -> Dual-stream Dispatch -> Hard-window GC)
 * - Per-packet SentPacketRecord ACK with packet-loss self-healing
 * - Dynamic setOwner OwnerOnly / SkipOwner catch-up snapshots
 * - Per-connection token-bucket rate limiting, recursive RPC argument sanitization & exception isolation
 *
 * Zero engine ('cc') dependencies.
 */

import { NetClassRegistry } from '../core/ClassRepLayout';
import { JsonCodec } from '../core/codecs/JsonCodec';
import {
    ChannelStateFrame,
    ClientUpstreamPacket,
    EntityEpochOp,
    FullResetOp,
    HandshakeAckPacket,
    HandshakePacket,
    ICodec,
    NetPacket,
    OwnerChangeOp,
    PacketType,
    ReliableControlPacket,
    ReliableRpcOp,
    SpawnOp,
    UnreliableRpcOp,
    UnreliableStatePacket,
} from '../core/PacketTypes';
import { DiffFilterContext, RepCond, RpcPolicy, RpcType, SendReliability } from '../core/Types';
import { GlobalBroadcastAoiPolicy, IAoiPolicy } from './AoiPolicy';
import { INetEntity } from './INetEntity';
import { ITransportServer } from './ITransport';
import { NetWorld } from './NetWorld';
import { DirtyEntityRecord, OutgoingPacketLedger } from './SentPacketTracker';

export const DEFAULT_PROTOCOL_VERSION = 1;
export const DEFAULT_MAX_HISTORY_TICKS = 200;
export const DEFAULT_GC_INTERVAL_TICKS = 60;
export const DEFAULT_MAX_RPCS_PER_SEC = 60;
export const DEFAULT_MAX_INBOUND_BYTES_PER_SEC = 64 * 1024;
export const DEFAULT_IN_FLIGHT_RESEND_TICKS = 4;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;

export const MAX_RPC_STRING_LENGTH = 4096;
export const MAX_RPC_ARRAY_LENGTH = 256;
export const MAX_RPC_OBJECT_KEYS = 256;
export const MAX_RPC_ARG_DEPTH = 8;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ServerDriverOptions {
    codec?: ICodec;
    aoiPolicy?: IAoiPolicy;
    maxHistoryTicks?: number;
    gcIntervalTicks?: number;
    maxRpcsPerSec?: number;
    maxInboundBytesPerSec?: number;
    inFlightResendTicks?: number;
    handshakeTimeoutMs?: number;
    protocolVersion?: number;
    schemaHash?: number;
    onRpcError?: (connId: number, netId: number, err: unknown) => void;
    onClientHandshaked?: (connId: number) => void;
    onClientDisconnected?: (connId: number, reason: string) => void;
}

interface PendingOwnerTransition {
    oldOwnerConnId: number;
    newOwnerConnId: number;
}

interface ServerActorChannel {
    netId: number;
    spawnEpoch: number;
    conditionEpoch: number;
    resetEpoch: number;
    ackVersion: number;
    inFlightVersion: number;
    inFlightPacketSeq: number;
    inFlightSentTick: number;
    needsFullReset: boolean;
    pendingOwnerChange: PendingOwnerTransition | null;
}

interface QueuedServerRpc {
    netId: number;
    targetConnId: number | 'multicast';
    compIndex: number;
    rpcIndex: number;
    reliable: boolean;
    args: any[];
}

interface ServerConnection {
    connId: number;
    handshaked: boolean;
    unhandshakedMs: number;
    disconnected: boolean;
    ledger: OutgoingPacketLedger;
    highestAckPacketSeq: number;
    lastAckClientInputSeq: number;
    channels: Map<number, ServerActorChannel>;
    dormantEpochs: Map<number, number>;
    pendingDestroys: EntityEpochOp[];
    pendingUpstreams: ClientUpstreamPacket[];
    rpcTokens: number;
    byteTokens: number;
}

/**
 * Recursively validates untrusted client RPC arguments to prevent NaN/Infinity
 * corruption, memory bombs, prototype pollution, or non-data types.
 */
export function sanitizeRpcArgs(args: unknown): args is any[] {
    if (!Array.isArray(args) || args.length > MAX_RPC_ARRAY_LENGTH) {
        return false;
    }
    for (let i = 0; i < args.length; i++) {
        if (!isValidRpcValue(args[i], 0)) {
            return false;
        }
    }
    return true;
}

function isValidRpcValue(val: unknown, depth: number): boolean {
    if (depth > MAX_RPC_ARG_DEPTH) {
        return false;
    }
    if (val === null || val === undefined) {
        return true;
    }
    const t = typeof val;
    if (t === 'boolean' || t === 'bigint') {
        return true;
    }
    if (t === 'number') {
        return !Number.isNaN(val) && Number.isFinite(val);
    }
    if (t === 'string') {
        return (val as string).length <= MAX_RPC_STRING_LENGTH;
    }
    if (t === 'function' || t === 'symbol') {
        return false;
    }
    if (Array.isArray(val)) {
        if (val.length > MAX_RPC_ARRAY_LENGTH) {
            return false;
        }
        for (let i = 0; i < val.length; i++) {
            if (!isValidRpcValue(val[i], depth + 1)) {
                return false;
            }
        }
        return true;
    }
    if (t === 'object') {
        const obj = val as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length > MAX_RPC_OBJECT_KEYS) {
            return false;
        }
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            if (FORBIDDEN_KEYS.has(k)) {
                return false;
            }
            if (!isValidRpcValue(obj[k], depth + 1)) {
                return false;
            }
        }
        return true;
    }
    return false;
}

function measurePayloadBytes(data: string | Uint8Array): number {
    if (typeof data !== 'string') {
        return data.byteLength;
    }
    let bytes = 0;
    for (let i = 0; i < data.length; i++) {
        const code = data.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) {
            bytes += 4;
            i++;
        } else bytes += 3;
    }
    return bytes;
}

export class ServerNetDriver {
    public readonly world: NetWorld;
    public readonly transport: ITransportServer;
    public readonly codec: ICodec;
    public readonly aoiPolicy: IAoiPolicy;
    public readonly maxHistoryTicks: number;
    public readonly gcIntervalTicks: number;
    public readonly maxRpcsPerSec: number;
    public readonly maxInboundBytesPerSec: number;
    public readonly inFlightResendTicks: number;
    public readonly handshakeTimeoutMs: number;
    public readonly protocolVersion: number;

    private readonly schemaHashOverride?: number;
    private readonly onRpcError?: (connId: number, netId: number, err: unknown) => void;
    private readonly onClientHandshaked?: (connId: number) => void;
    private readonly onClientDisconnected?: (connId: number, reason: string) => void;

    private readonly connections = new Map<number, ServerConnection>();
    private readonly queuedRpcs: QueuedServerRpc[] = [];
    private readonly resolveEntityToNetId: (target: any) => number;

    constructor(world: NetWorld, transport: ITransportServer, opts?: ServerDriverOptions) {
        if (!world.isServer) {
            throw new Error('ServerNetDriver requires a Server NetWorld');
        }
        this.world = world;
        this.transport = transport;
        this.codec = opts?.codec ?? new JsonCodec();
        this.aoiPolicy = opts?.aoiPolicy ?? new GlobalBroadcastAoiPolicy();
        this.maxHistoryTicks = Math.max(1, opts?.maxHistoryTicks ?? DEFAULT_MAX_HISTORY_TICKS);
        this.gcIntervalTicks = Math.max(1, opts?.gcIntervalTicks ?? DEFAULT_GC_INTERVAL_TICKS);
        this.maxRpcsPerSec = Math.max(1, opts?.maxRpcsPerSec ?? DEFAULT_MAX_RPCS_PER_SEC);
        this.maxInboundBytesPerSec = Math.max(
            256,
            opts?.maxInboundBytesPerSec ?? DEFAULT_MAX_INBOUND_BYTES_PER_SEC
        );
        this.inFlightResendTicks = Math.max(1, opts?.inFlightResendTicks ?? DEFAULT_IN_FLIGHT_RESEND_TICKS);
        this.handshakeTimeoutMs = Math.max(50, opts?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
        this.protocolVersion = opts?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
        this.schemaHashOverride = opts?.schemaHash;
        this.onRpcError = opts?.onRpcError;
        this.onClientHandshaked = opts?.onClientHandshaked;
        this.onClientDisconnected = opts?.onClientDisconnected;

        this.resolveEntityToNetId = (target: any) => this.world.packageMap.getNetId(target);

        this.world.driver = this;
        this.bindWorldHooks();
        this.bindTransportHooks();
    }

    public getSchemaHash(): number {
        return this.schemaHashOverride ?? NetClassRegistry.computeGlobalSchemaHash();
    }

    public getConnectionIds(): number[] {
        return Array.from(this.connections.keys());
    }

    public isConnectionHandshaked(connId: number): boolean {
        return this.connections.get(connId)?.handshaked ?? false;
    }

    public queueReliableRpc(
        netId: number,
        targetConnId: number | 'multicast',
        compIndex: number,
        rpcIndex: number,
        args: any[]
    ): void {
        this.queuedRpcs.push({
            netId,
            targetConnId,
            compIndex,
            rpcIndex,
            reliable: true,
            args,
        });
    }

    public queueUnreliableRpc(
        netId: number,
        targetConnId: number | 'multicast',
        compIndex: number,
        rpcIndex: number,
        args: any[]
    ): void {
        this.queuedRpcs.push({
            netId,
            targetConnId,
            compIndex,
            rpcIndex,
            reliable: false,
            args,
        });
    }

    /**
     * Authoritative 5-step server tick pipeline (Spec §6.2):
     * 1. Process inbound ACKs (SentPacketRecord) & validated @serverRpc calls
     * 2. Increment world.worldTick & advance world.serverTimeMs
     * 3. Single-pass entity.captureChanges(currentVer)
     * 4. Per-connection ReliableControlPacket & UnreliableStatePacket dispatch
     * 5. Hard-window GC every gcIntervalTicks
     */
    public tick(dtMs: number): void {
        // Refill per-connection token buckets & kick idle unhandshaked sockets
        const elapsedMs = Math.max(0, dtMs);
        const dtSec = elapsedMs / 1000;
        for (const conn of Array.from(this.connections.values())) {
            if (conn.disconnected) continue;
            if (!conn.handshaked) {
                conn.unhandshakedMs += elapsedMs;
                if (conn.unhandshakedMs >= this.handshakeTimeoutMs) {
                    this.kickConnection(conn, 'HANDSHAKE_TIMEOUT');
                    continue;
                }
            }
            conn.rpcTokens = Math.min(this.maxRpcsPerSec, conn.rpcTokens + this.maxRpcsPerSec * dtSec);
            conn.byteTokens = Math.min(
                this.maxInboundBytesPerSec,
                conn.byteTokens + this.maxInboundBytesPerSec * dtSec
            );
        }

        // Step 1: Process inbound upstream packets (ACKs + @serverRpc)
        for (const conn of Array.from(this.connections.values())) {
            if (conn.disconnected || !conn.handshaked) continue;
            if (conn.pendingUpstreams.length === 0) continue;
            const batch = conn.pendingUpstreams.splice(0, conn.pendingUpstreams.length);
            for (let i = 0; i < batch.length; i++) {
                if (conn.disconnected) break;
                this.processClientUpstream(conn, batch[i]);
            }
        }

        // Step 2: Advance authoritative tick & clock
        this.world.worldTick += 1;
        this.world.serverTimeMs += dtMs;
        const currentVer = this.world.worldTick;
        const serverTimeMs = this.world.serverTimeMs;

        // Step 3: Single-pass captureChanges across all entities
        for (const entity of this.world.getAllEntities()) {
            entity.captureChanges(currentVer);
        }

        // Snapshot outbound RPC queue for this tick
        const tickRpcs = this.queuedRpcs.splice(0, this.queuedRpcs.length);

        // Step 4: Per-connection dual-stream packet dispatch
        for (const conn of Array.from(this.connections.values())) {
            if (conn.disconnected || !conn.handshaked) continue;
            this.dispatchConnectionTick(conn, currentVer, serverTimeMs, tickRpcs);
        }

        // Step 5: Hard-window GC every gcIntervalTicks
        if (currentVer % this.gcIntervalTicks === 0) {
            this.runHardWindowGc(currentVer);
        }
    }

    /** @internal Test helper allowing direct injection of decoded ClientUpstreamPacket (e.g. NaN/Infinity). */
    public processClientUpstreamForTest(connId: number, pkt: ClientUpstreamPacket): void {
        const conn = this.connections.get(connId);
        if (!conn || conn.disconnected || !conn.handshaked) return;
        this.processClientUpstream(conn, pkt);
    }

    private bindWorldHooks(): void {
        this.world.onEntityDestroyed = (entity: INetEntity) => {
            for (const conn of this.connections.values()) {
                if (conn.disconnected) continue;
                const ch = conn.channels.get(entity.netId);
                if (ch) {
                    conn.pendingDestroys.push({
                        netId: entity.netId,
                        spawnEpoch: ch.spawnEpoch,
                    });
                    conn.channels.delete(entity.netId);
                }
                conn.dormantEpochs.delete(entity.netId);
            }
        };

        this.world.onEntityOwnerChanged = (
            entity: INetEntity,
            newOwnerConnId: number,
            oldOwnerConnId: number
        ) => {
            for (const conn of this.connections.values()) {
                if (conn.disconnected) continue;
                const ch = conn.channels.get(entity.netId);
                if (!ch) continue;
                if (ch.pendingOwnerChange) {
                    ch.pendingOwnerChange.newOwnerConnId = newOwnerConnId;
                } else {
                    ch.pendingOwnerChange = { oldOwnerConnId, newOwnerConnId };
                }
                // Invalidate in-flight state diff from previous conditionEpoch
                ch.inFlightPacketSeq = 0;
                ch.inFlightVersion = ch.ackVersion;
            }
        };
    }

    private bindTransportHooks(): void {
        this.transport.onConnect = (connId: number) => {
            this.connections.set(connId, {
                connId,
                handshaked: false,
                unhandshakedMs: 0,
                disconnected: false,
                ledger: new OutgoingPacketLedger(),
                highestAckPacketSeq: 0,
                lastAckClientInputSeq: 0,
                channels: new Map(),
                dormantEpochs: new Map(),
                pendingDestroys: [],
                pendingUpstreams: [],
                rpcTokens: this.maxRpcsPerSec,
                byteTokens: this.maxInboundBytesPerSec,
            });
        };

        this.transport.onDisconnect = (connId: number, reason: string) => {
            const conn = this.connections.get(connId);
            if (!conn) return;
            conn.disconnected = true;
            this.connections.delete(connId);
            this.onClientDisconnected?.(connId, reason);
        };

        this.transport.onMessage = (connId: number, data: string | Uint8Array) => {
            const conn = this.connections.get(connId);
            if (!conn || conn.disconnected) return;

            const byteLen = measurePayloadBytes(data);
            if (conn.byteTokens < byteLen) {
                this.kickConnection(conn, 'RATE_LIMIT_BYTES');
                return;
            }
            conn.byteTokens -= byteLen;

            let pkt: NetPacket;
            try {
                pkt = this.codec.decodePacket(data);
            } catch {
                this.kickConnection(conn, 'INVALID_PACKET');
                return;
            }

            if (pkt.type === PacketType.Handshake) {
                this.handleHandshake(conn, pkt);
                return;
            }

            if (!conn.handshaked) {
                return;
            }

            if (pkt.type === PacketType.ClientUpstream) {
                conn.pendingUpstreams.push(pkt);
            }
        };
    }

    private handleHandshake(conn: ServerConnection, pkt: HandshakePacket): void {
        const expectedHash = this.getSchemaHash();
        if (pkt.protocolVersion !== this.protocolVersion) {
            const ack: HandshakeAckPacket = {
                type: PacketType.HandshakeAck,
                accepted: false,
                assignedConnId: 0,
                serverSchemaHash: expectedHash,
                serverTimeMs: this.world.serverTimeMs,
                reason: 'PROTOCOL_MISMATCH',
            };
            this.transport.send(conn.connId, this.codec.encodePacket(ack), SendReliability.ReliableOrdered);
            this.kickConnection(conn, 'PROTOCOL_MISMATCH');
            return;
        }

        if (pkt.schemaHash !== expectedHash) {
            const ack: HandshakeAckPacket = {
                type: PacketType.HandshakeAck,
                accepted: false,
                assignedConnId: 0,
                serverSchemaHash: expectedHash,
                serverTimeMs: this.world.serverTimeMs,
                reason: 'SCHEMA_MISMATCH',
            };
            this.transport.send(conn.connId, this.codec.encodePacket(ack), SendReliability.ReliableOrdered);
            this.kickConnection(conn, 'SCHEMA_MISMATCH');
            return;
        }

        conn.handshaked = true;
        const ack: HandshakeAckPacket = {
            type: PacketType.HandshakeAck,
            accepted: true,
            assignedConnId: conn.connId,
            serverSchemaHash: expectedHash,
            serverTimeMs: this.world.serverTimeMs,
        };
        this.transport.send(conn.connId, this.codec.encodePacket(ack), SendReliability.ReliableOrdered);
        this.onClientHandshaked?.(conn.connId);
    }

    private kickConnection(conn: ServerConnection, reason: string): void {
        if (conn.disconnected) return;
        conn.disconnected = true;
        this.connections.delete(conn.connId);
        this.onClientDisconnected?.(conn.connId, reason);
        this.transport.disconnect(conn.connId, reason);
    }

    private processClientUpstream(conn: ServerConnection, pkt: ClientUpstreamPacket): void {
        // 1. Advance per-channel ackVersion ONLY via confirmed SentPacketRecord entries
        if (pkt.ackPacketSeq > 0) {
            if (pkt.ackPacketSeq > conn.highestAckPacketSeq) {
                conn.highestAckPacketSeq = pkt.ackPacketSeq;
            }
            const confirmed = conn.ledger.processAck(pkt.ackPacketSeq, pkt.ackPacketBitfield);
            for (let i = 0; i < confirmed.length; i++) {
                const rec = confirmed[i];
                const ch = conn.channels.get(rec.netId);
                if (!ch) continue;
                if (ch.spawnEpoch !== rec.spawnEpoch || ch.conditionEpoch !== rec.conditionEpoch) {
                    continue;
                }
                if (rec.toVersion > ch.ackVersion) {
                    ch.ackVersion = rec.toVersion;
                }
                if (ch.inFlightVersion <= ch.ackVersion) {
                    ch.inFlightPacketSeq = 0;
                    ch.inFlightVersion = ch.ackVersion;
                }
            }

            // Detect NACKed / skipped in-flight packets (packetSeq < highestAckPacketSeq and not ACKed)
            for (const ch of conn.channels.values()) {
                if (
                    ch.inFlightPacketSeq > 0 &&
                    ch.inFlightPacketSeq < conn.highestAckPacketSeq &&
                    !conn.ledger.isAcked(ch.inFlightPacketSeq)
                ) {
                    ch.inFlightVersion = ch.ackVersion;
                    ch.inFlightPacketSeq = 0;
                }
            }
        }

        // 2. Process inbound @serverRpc calls with rate limiting, sanitization, ownership & exception isolation
        if (!pkt.rpcs || pkt.rpcs.length === 0) {
            return;
        }

        for (let i = 0; i < pkt.rpcs.length; i++) {
            if (conn.disconnected) break;

            if (conn.rpcTokens < 1) {
                this.kickConnection(conn, 'RATE_LIMIT_RPCS');
                return;
            }
            conn.rpcTokens -= 1;

            const rpcOp = pkt.rpcs[i];
            if (
                !rpcOp ||
                typeof rpcOp.netId !== 'number' ||
                typeof rpcOp.compIndex !== 'number' ||
                typeof rpcOp.rpcIndex !== 'number'
            ) {
                continue;
            }

            const entity = this.world.getEntity(rpcOp.netId);
            if (!entity) {
                // Unknown entity: silently ignore to prevent log flooding
                continue;
            }

            const rpcMeta = entity.getRpcMeta?.(rpcOp.compIndex, rpcOp.rpcIndex);
            if (rpcMeta) {
                if (rpcMeta.rpcType !== RpcType.Server) {
                    continue;
                }
                if (rpcMeta.policy === RpcPolicy.OwnerOnly && entity.ownerConnId !== conn.connId) {
                    continue;
                }
            } else {
                // Default to OwnerOnly when entity does not provide explicit RpcMeta
                if (entity.ownerConnId !== conn.connId) {
                    continue;
                }
            }

            if (!sanitizeRpcArgs(rpcOp.args)) {
                continue;
            }

            try {
                entity.invokeRpc(rpcOp.compIndex, rpcOp.rpcIndex, rpcOp.args, conn.connId);
            } catch (err) {
                this.onRpcError?.(conn.connId, rpcOp.netId, err);
            }
        }
    }

    private dispatchConnectionTick(
        conn: ServerConnection,
        currentVer: number,
        serverTimeMs: number,
        tickRpcs: QueuedServerRpc[]
    ): void {
        const relevant = this.aoiPolicy.gatherRelevantEntities(conn.connId, this.world.getAllEntities());

        const spawns: SpawnOp[] = [];
        const ownerChanges: OwnerChangeOp[] = [];
        const fullResets: FullResetOp[] = [];
        const deactivates: EntityEpochOp[] = [];
        const destroys: EntityEpochOp[] = conn.pendingDestroys.splice(0, conn.pendingDestroys.length);
        const reliableRpcs: ReliableRpcOp[] = [];

        const newlySpawnedOrReset = new Set<number>();

        // A. AOI exits -> DeactivateOp
        for (const [netId, ch] of Array.from(conn.channels.entries())) {
            const entity = this.world.getEntity(netId);
            if (!entity || !relevant.has(entity)) {
                deactivates.push({ netId, spawnEpoch: ch.spawnEpoch });
                conn.dormantEpochs.set(netId, ch.spawnEpoch);
                conn.channels.delete(netId);
            }
        }

        // B. AOI enters -> SpawnOp (order parents before children)
        const toSpawn: INetEntity[] = [];
        for (const entity of relevant) {
            if (!conn.channels.has(entity.netId)) {
                toSpawn.push(entity);
            }
        }
        if (toSpawn.length > 1) {
            toSpawn.sort((a, b) => {
                if (a.parentNetId === 0 && b.parentNetId !== 0) return -1;
                if (a.parentNetId !== 0 && b.parentNetId === 0) return 1;
                return a.netId - b.netId;
            });
        }

        for (let i = 0; i < toSpawn.length; i++) {
            const entity = toSpawn[i];
            const nextEpoch = (conn.dormantEpochs.get(entity.netId) ?? 0) + 1;
            conn.dormantEpochs.delete(entity.netId);

            const ch: ServerActorChannel = {
                netId: entity.netId,
                spawnEpoch: nextEpoch,
                conditionEpoch: entity.conditionEpoch,
                resetEpoch: 0,
                ackVersion: currentVer,
                inFlightVersion: currentVer,
                inFlightPacketSeq: 0,
                inFlightSentTick: currentVer,
                needsFullReset: false,
                pendingOwnerChange: null,
            };
            conn.channels.set(entity.netId, ch);
            newlySpawnedOrReset.add(entity.netId);

            const filterCtx: DiffFilterContext = {
                isInitial: true,
                isOwner: entity.ownerConnId === conn.connId,
                resolveEntityToNetId: this.resolveEntityToNetId,
            };
            const initialSnapshot = entity.buildFullSnapshot(filterCtx);

            const spawnOp: SpawnOp = {
                netId: entity.netId,
                spawnEpoch: nextEpoch,
                prefabKey: entity.prefabKey,
                parentNetId: entity.parentNetId,
                ownerConnId: entity.ownerConnId,
                conditionEpoch: entity.conditionEpoch,
                initialSnapshot: initialSnapshot ?? undefined,
            };
            if (entity.getWorldPosition) {
                spawnOp.pos = entity.getWorldPosition();
            }
            if (entity.getWorldRotY) {
                spawnOp.rotY = entity.getWorldRotY();
            }
            if (entity.getLayoutHash) {
                spawnOp.layoutHash = entity.getLayoutHash();
            }
            spawns.push(spawnOp);
        }

        // C. Existing channels: OwnerChangeOp & FullResetOp
        for (const [netId, ch] of conn.channels.entries()) {
            if (newlySpawnedOrReset.has(netId)) continue;
            const entity = this.world.getEntity(netId);
            if (!entity) continue;

            if (ch.pendingOwnerChange) {
                const { oldOwnerConnId, newOwnerConnId } = ch.pendingOwnerChange;
                ch.pendingOwnerChange = null;
                ch.conditionEpoch = entity.conditionEpoch;

                let condSnapshot: Record<number, any> | null = null;
                if (conn.connId === newOwnerConnId && oldOwnerConnId !== newOwnerConnId) {
                    const ctx: DiffFilterContext = {
                        isInitial: false,
                        isOwner: true,
                        resolveEntityToNetId: this.resolveEntityToNetId,
                    };
                    condSnapshot = entity.buildConditionSnapshot
                        ? entity.buildConditionSnapshot(RepCond.OwnerOnly, ctx)
                        : entity.buildFullSnapshot(ctx);
                } else if (conn.connId === oldOwnerConnId && oldOwnerConnId !== newOwnerConnId) {
                    const ctx: DiffFilterContext = {
                        isInitial: false,
                        isOwner: false,
                        resolveEntityToNetId: this.resolveEntityToNetId,
                    };
                    condSnapshot = entity.buildConditionSnapshot
                        ? entity.buildConditionSnapshot(RepCond.SkipOwner, ctx)
                        : entity.buildFullSnapshot(ctx);
                }

                ownerChanges.push({
                    netId,
                    spawnEpoch: ch.spawnEpoch,
                    ownerConnId: entity.ownerConnId,
                    conditionEpoch: ch.conditionEpoch,
                    condSnapshot: condSnapshot ?? undefined,
                });
            }

            if (ch.needsFullReset) {
                ch.needsFullReset = false;
                ch.resetEpoch += 1;
                const ctx: DiffFilterContext = {
                    isInitial: false,
                    isOwner: entity.ownerConnId === conn.connId,
                    resolveEntityToNetId: this.resolveEntityToNetId,
                };
                const snap = entity.buildFullSnapshot(ctx) ?? {};
                fullResets.push({
                    netId,
                    spawnEpoch: ch.spawnEpoch,
                    resetEpoch: ch.resetEpoch,
                    snapshot: snap,
                });
                ch.ackVersion = currentVer;
                ch.inFlightVersion = currentVer;
                ch.inFlightPacketSeq = 0;
                newlySpawnedOrReset.add(netId);
            }
        }

        // D. Distribute tick RPCs into reliable vs unreliable buckets
        const unreliableRpcsByNetId = new Map<number, UnreliableRpcOp[]>();
        for (let i = 0; i < tickRpcs.length; i++) {
            const rpc = tickRpcs[i];
            if (rpc.targetConnId !== 'multicast' && rpc.targetConnId !== conn.connId) {
                continue;
            }
            const ch = conn.channels.get(rpc.netId);
            if (!ch) continue;

            if (rpc.reliable || newlySpawnedOrReset.has(rpc.netId)) {
                reliableRpcs.push({
                    netId: rpc.netId,
                    spawnEpoch: ch.spawnEpoch,
                    compIndex: rpc.compIndex,
                    rpcIndex: rpc.rpcIndex,
                    args: rpc.args,
                });
            } else {
                let list = unreliableRpcsByNetId.get(rpc.netId);
                if (!list) {
                    list = [];
                    unreliableRpcsByNetId.set(rpc.netId, list);
                }
                list.push({
                    compIndex: rpc.compIndex,
                    rpcIndex: rpc.rpcIndex,
                    args: rpc.args,
                });
            }
        }

        // E. Emit ReliableControlPacket if any control ops exist
        if (
            spawns.length > 0 ||
            ownerChanges.length > 0 ||
            fullResets.length > 0 ||
            deactivates.length > 0 ||
            destroys.length > 0 ||
            reliableRpcs.length > 0
        ) {
            const ctrlPkt: ReliableControlPacket = {
                type: PacketType.ReliableControl,
                serverTick: currentVer,
                serverTimeMs,
            };
            if (spawns.length > 0) ctrlPkt.spawns = spawns;
            if (ownerChanges.length > 0) ctrlPkt.ownerChanges = ownerChanges;
            if (fullResets.length > 0) ctrlPkt.fullResets = fullResets;
            if (deactivates.length > 0) ctrlPkt.deactivates = deactivates;
            if (destroys.length > 0) ctrlPkt.destroys = destroys;
            if (reliableRpcs.length > 0) ctrlPkt.reliableRpcs = reliableRpcs;

            this.transport.send(
                conn.connId,
                this.codec.encodePacket(ctrlPkt),
                SendReliability.ReliableOrdered
            );
        }

        // F. Gather UnreliableStatePacket diffs & unreliable RPCs
        const channelFrames: ChannelStateFrame[] = [];
        const dirtyEntities: DirtyEntityRecord[] = [];
        const dirtyChannels: ServerActorChannel[] = [];

        for (const [netId, ch] of conn.channels.entries()) {
            const entity = this.world.getEntity(netId);
            if (!entity) continue;

            const unreliableRpcs = unreliableRpcsByNetId.get(netId);
            let diffs: Record<number, any> | null = null;

            if (!newlySpawnedOrReset.has(netId)) {
                // Re-arm timed-out in-flight packets even if no newer packet arrives to trigger NACK
                if (
                    ch.inFlightPacketSeq > 0 &&
                    currentVer - ch.inFlightSentTick >= this.inFlightResendTicks
                ) {
                    ch.inFlightVersion = ch.ackVersion;
                    ch.inFlightPacketSeq = 0;
                }

                // Build diff only if entity has changes beyond what is already in-flight
                if (entity.getLastChangeVersion() > ch.inFlightVersion) {
                    const filterCtx: DiffFilterContext = {
                        isInitial: false,
                        isOwner: entity.ownerConnId === conn.connId,
                        resolveEntityToNetId: this.resolveEntityToNetId,
                    };
                    diffs = entity.buildDiff(ch.ackVersion, currentVer, filterCtx);
                }
            }

            if (diffs !== null || (unreliableRpcs && unreliableRpcs.length > 0)) {
                const frame: ChannelStateFrame = {
                    netId,
                    spawnEpoch: ch.spawnEpoch,
                    conditionEpoch: ch.conditionEpoch,
                };
                if (ch.resetEpoch > 0) {
                    frame.resetEpoch = ch.resetEpoch;
                }
                if (diffs !== null) {
                    frame.diffs = diffs;
                    dirtyEntities.push({
                        netId,
                        spawnEpoch: ch.spawnEpoch,
                        conditionEpoch: ch.conditionEpoch,
                        toVersion: currentVer,
                    });
                    dirtyChannels.push(ch);
                }
                if (unreliableRpcs && unreliableRpcs.length > 0) {
                    frame.unreliableRpcs = unreliableRpcs;
                }
                channelFrames.push(frame);
            }
        }

        if (channelFrames.length > 0) {
            const packetSeq = conn.ledger.recordSent(currentVer, dirtyEntities);
            for (let i = 0; i < dirtyChannels.length; i++) {
                const ch = dirtyChannels[i];
                ch.inFlightVersion = currentVer;
                ch.inFlightPacketSeq = packetSeq;
                ch.inFlightSentTick = currentVer;
            }

            const statePkt: UnreliableStatePacket = {
                type: PacketType.UnreliableState,
                packetSeq,
                serverTick: currentVer,
                serverTimeMs,
                ackClientInputSeq: conn.lastAckClientInputSeq,
                channels: channelFrames,
            };
            this.transport.send(
                conn.connId,
                this.codec.encodePacket(statePkt),
                SendReliability.UnreliableSequenced
            );
        }
    }

    private runHardWindowGc(currentVer: number): void {
        const windowFloor = Math.max(0, currentVer - this.maxHistoryTicks);

        for (const entity of this.world.getAllEntities()) {
            let minActiveAck = Number.POSITIVE_INFINITY;

            for (const conn of this.connections.values()) {
                if (conn.disconnected || !conn.handshaked) continue;
                const ch = conn.channels.get(entity.netId);
                if (!ch) continue;

                if (currentVer - ch.ackVersion > this.maxHistoryTicks) {
                    ch.needsFullReset = true;
                } else if (ch.ackVersion < minActiveAck) {
                    minActiveAck = ch.ackVersion;
                }
            }

            const effectivePruneVer =
                minActiveAck === Number.POSITIVE_INFINITY
                    ? windowFloor
                    : Math.max(minActiveAck, windowFloor);

            entity.pruneHistory(effectivePruneVer);
        }
    }
}
