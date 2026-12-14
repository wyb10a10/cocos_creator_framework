/**
 * ClientNetDriver implementing:
 * - Handshake protocol with schemaHash verification
 * - 32-bit wrap-safe IncomingSequenceWindow ACK feedback via ClientUpstreamPacket
 * - spawnEpoch generation lock against stale/duplicate async spawns
 * - Two-phase Bound -> Active activation barrier for parent-child attachment & circular NetEntityRef resolution
 * - Strict ApplyDiff -> OnRep -> RPC execution ordering
 *
 * Zero engine ('cc') dependencies.
 */

import { NetClassRegistry } from '../core/ClassRepLayout';
import { JsonCodec } from '../core/codecs/JsonCodec';
import {
    ChannelStateFrame,
    ClientRpcOp,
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
    UnreliableStatePacket,
} from '../core/PacketTypes';
import { ApplyContext, SendReliability } from '../core/Types';
import { ClientActorChannel, ClientChannelState, PendingChannelOp } from './ClientActorChannel';
import { INetEntity, INetEntitySpawner, NetRole, SpawnEntityDesc } from './INetEntity';
import { ITransportClient } from './ITransport';
import { NetWorld } from './NetWorld';
import { STATIC_NET_ID_MAX } from './PackageMap';
import { IncomingSequenceWindow } from './SentPacketTracker';
import { DEFAULT_PROTOCOL_VERSION } from './ServerNetDriver';

export interface ClientDriverOptions {
    codec?: ICodec;
    protocolVersion?: number;
    schemaHash?: number;
    clientVersion?: string;
    onHandshakeAccepted?: (connId: number) => void;
    onHandshakeRejected?: (reason: string) => void;
    onDisconnected?: (reason: string) => void;
    onSpawnError?: (netId: number, err: unknown) => void;
}

export class ClientNetDriver {
    public readonly world: NetWorld;
    public readonly transport: ITransportClient;
    public readonly spawner: INetEntitySpawner;
    public readonly codec: ICodec;
    public readonly protocolVersion: number;

    private readonly schemaHashOverride?: number;
    private readonly clientVersion?: string;
    private readonly onHandshakeAccepted?: (connId: number) => void;
    private readonly onHandshakeRejected?: (reason: string) => void;
    private readonly onDisconnected?: (reason: string) => void;
    private readonly onSpawnError?: (netId: number, err: unknown) => void;

    private readonly seqWindow = new IncomingSequenceWindow();
    private readonly channels = new Map<number, ClientActorChannel>();
    private readonly spawnBatches = new Map<number, Set<number>>();
    private readonly outboundReliableRpcs: ClientRpcOp[] = [];
    private readonly outboundUnreliableRpcs: ClientRpcOp[] = [];

    private nextBatchId: number = 1;
    private _localConnId: number = 0;
    private _connected: boolean = false;
    private _handshaked: boolean = false;
    private _syncedServerTimeMs: number = 0;
    private _clockInitialized: boolean = false;
    private _smoothedDriftMs: number = 0;
    private _highestClockServerTick: number = 0;
    private clientTimeMs: number = 0;
    private lastSentAckSeq: number = 0;
    private lastSentAckBitfield: number = 0;

    constructor(
        world: NetWorld,
        transport: ITransportClient,
        spawner: INetEntitySpawner,
        opts?: ClientDriverOptions
    ) {
        this.world = world;
        this.transport = transport;
        this.spawner = spawner;
        this.codec = opts?.codec ?? new JsonCodec();
        this.protocolVersion = opts?.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
        this.schemaHashOverride = opts?.schemaHash;
        this.clientVersion = opts?.clientVersion;
        this.onHandshakeAccepted = opts?.onHandshakeAccepted;
        this.onHandshakeRejected = opts?.onHandshakeRejected;
        this.onDisconnected = opts?.onDisconnected;
        this.onSpawnError = opts?.onSpawnError;

        this.world.driver = this;
        this.bindTransportHooks();
    }

    public get localConnId(): number {
        return this._localConnId;
    }

    public get syncedServerTimeMs(): number {
        return this._syncedServerTimeMs;
    }

    public get isConnected(): boolean {
        return this._connected;
    }

    public get isHandshaked(): boolean {
        return this._handshaked;
    }

    public getSchemaHash(): number {
        return this.schemaHashOverride ?? NetClassRegistry.computeGlobalSchemaHash();
    }

    public getChannel(netId: number): ClientActorChannel | undefined {
        return this.channels.get(netId);
    }

    public async connect(options?: any): Promise<void> {
        await this.transport.connect(options);
    }

    public disconnect(): void {
        this.transport.disconnect();
    }

    public sendServerRpc(
        netId: number,
        compIndex: number,
        rpcIndex: number,
        reliable: boolean,
        args: any[]
    ): void {
        const op: ClientRpcOp = {
            netId,
            compIndex,
            rpcIndex,
            reliable,
            args,
        };
        if (reliable) {
            this.outboundReliableRpcs.push(op);
        } else {
            this.outboundUnreliableRpcs.push(op);
        }
    }

    public tick(dtMs: number): void {
        this.clientTimeMs += dtMs;
        if (this._handshaked && dtMs > 0) {
            const rate = Math.max(0.92, Math.min(1.08, 1 + this._smoothedDriftMs * 0.0025));
            const advance = dtMs * rate;
            this._syncedServerTimeMs += advance;
            this._smoothedDriftMs -= advance - dtMs;
            this.world.serverTimeMs = this._syncedServerTimeMs;
        }

        if (!this._connected || !this._handshaked) {
            return;
        }

        const ackSeq = this.seqWindow.getAckPacketSeq();
        const ackBitfield = this.seqWindow.getAckPacketBitfield();
        const hasNewAck =
            ackSeq !== this.lastSentAckSeq || ackBitfield !== this.lastSentAckBitfield;

        // Flush reliable RPCs via ReliableOrdered
        if (this.outboundReliableRpcs.length > 0) {
            const rpcs = this.outboundReliableRpcs.splice(0, this.outboundReliableRpcs.length);
            const pkt: ClientUpstreamPacket = {
                type: PacketType.ClientUpstream,
                ackPacketSeq: ackSeq,
                ackPacketBitfield: ackBitfield,
                clientTimeMs: this.clientTimeMs,
                rpcs,
            };
            this.transport.send(this.codec.encodePacket(pkt), SendReliability.ReliableOrdered);
            this.lastSentAckSeq = ackSeq;
            this.lastSentAckBitfield = ackBitfield;
        }

        // Flush unreliable RPCs or ACK heartbeat via UnreliableSequenced
        if (this.outboundUnreliableRpcs.length > 0 || hasNewAck) {
            const rpcs =
                this.outboundUnreliableRpcs.length > 0
                    ? this.outboundUnreliableRpcs.splice(0, this.outboundUnreliableRpcs.length)
                    : undefined;
            const pkt: ClientUpstreamPacket = {
                type: PacketType.ClientUpstream,
                ackPacketSeq: ackSeq,
                ackPacketBitfield: ackBitfield,
                clientTimeMs: this.clientTimeMs,
            };
            if (rpcs) {
                pkt.rpcs = rpcs;
            }
            this.transport.send(this.codec.encodePacket(pkt), SendReliability.UnreliableSequenced);
            this.lastSentAckSeq = ackSeq;
            this.lastSentAckBitfield = ackBitfield;
        }
    }

    private bindTransportHooks(): void {
        this.transport.onConnected = () => {
            this._connected = true;
            this._handshaked = false;
            const handshake: HandshakePacket = {
                type: PacketType.Handshake,
                protocolVersion: this.protocolVersion,
                schemaHash: this.getSchemaHash(),
                clientVersion: this.clientVersion,
            };
            this.transport.send(this.codec.encodePacket(handshake), SendReliability.ReliableOrdered);
        };

        this.transport.onDisconnected = (reason: string) => {
            this._connected = false;
            this._handshaked = false;
            this._localConnId = 0;
            this._syncedServerTimeMs = 0;
            this._clockInitialized = false;
            this._smoothedDriftMs = 0;
            this._highestClockServerTick = 0;
            this.seqWindow.reset();
            this.lastSentAckSeq = 0;
            this.lastSentAckBitfield = 0;
            this.outboundReliableRpcs.length = 0;
            this.outboundUnreliableRpcs.length = 0;
            this.teardownAllChannelsOnDisconnect();
            this.onDisconnected?.(reason);
        };

        this.transport.onMessage = (data: string | Uint8Array) => {
            let pkt: NetPacket;
            try {
                pkt = this.codec.decodePacket(data);
            } catch {
                return;
            }

            switch (pkt.type) {
                case PacketType.HandshakeAck:
                    this.handleHandshakeAck(pkt);
                    break;
                case PacketType.ReliableControl:
                    this.handleReliableControl(pkt);
                    break;
                case PacketType.UnreliableState:
                    this.handleUnreliableState(pkt);
                    break;
                default:
                    break;
            }
        };
    }

    private handleHandshakeAck(pkt: HandshakeAckPacket): void {
        if (!pkt.accepted) {
            this._handshaked = false;
            this.onHandshakeRejected?.(pkt.reason ?? 'HANDSHAKE_REJECTED');
            return;
        }
        this._localConnId = pkt.assignedConnId;
        this._handshaked = true;
        this._syncedServerTimeMs = pkt.serverTimeMs;
        this._clockInitialized = true;
        this._smoothedDriftMs = 0;
        this.world.serverTimeMs = pkt.serverTimeMs;
        this.onHandshakeAccepted?.(this._localConnId);
    }

    private handleReliableControl(pkt: ReliableControlPacket): void {
        this.updateServerClock(pkt.serverTick, pkt.serverTimeMs);

        // 1. Spawns (grouped under a single spawnBatchId for circular NetEntityRef & parent barriers)
        if (pkt.spawns && pkt.spawns.length > 0) {
            const batchId = this.nextBatchId++;
            const batchSet = new Set<number>();
            for (let i = 0; i < pkt.spawns.length; i++) {
                batchSet.add(pkt.spawns[i].netId);
            }
            this.spawnBatches.set(batchId, batchSet);

            for (let i = 0; i < pkt.spawns.length; i++) {
                this.handleSpawnOp(pkt.spawns[i], batchId, pkt.serverTick);
            }
        }

        // 2. Owner changes
        if (pkt.ownerChanges) {
            for (let i = 0; i < pkt.ownerChanges.length; i++) {
                this.handleOwnerChangeOp(pkt.ownerChanges[i], pkt.serverTick);
            }
        }

        // 3. Full resets
        if (pkt.fullResets) {
            for (let i = 0; i < pkt.fullResets.length; i++) {
                this.handleFullResetOp(pkt.fullResets[i], pkt.serverTick);
            }
        }

        // 4. Reliable RPCs
        if (pkt.reliableRpcs) {
            for (let i = 0; i < pkt.reliableRpcs.length; i++) {
                this.handleReliableRpcOp(pkt.reliableRpcs[i], pkt.serverTick);
            }
        }

        // 5. Deactivates (AOI exit)
        if (pkt.deactivates) {
            for (let i = 0; i < pkt.deactivates.length; i++) {
                this.handleDeactivateOrDestroy(pkt.deactivates[i], false);
            }
        }

        // 6. Destroys (permanent entity removal)
        if (pkt.destroys) {
            for (let i = 0; i < pkt.destroys.length; i++) {
                this.handleDeactivateOrDestroy(pkt.destroys[i], true);
            }
        }

        this.tryFlushBarriers();
    }

    private handleUnreliableState(pkt: UnreliableStatePacket): void {
        // Pre-validate channel readiness BEFORE observing packetSeq into ACK window!
        // If any frame belongs to a channel whose reliable SpawnOp or OwnerChangeOp has not
        // arrived yet, refuse to observe/ACK this packet so ServerNetDriver will re-include
        // those mutations in subsequent cumulative state packets once control stream catches up.
        if (pkt.channels && pkt.channels.length > 0) {
            for (let i = 0; i < pkt.channels.length; i++) {
                const frame = pkt.channels[i];
                const ch = this.channels.get(frame.netId);
                if (!ch || frame.spawnEpoch > ch.spawnEpoch) {
                    return;
                }
                if (frame.spawnEpoch === ch.spawnEpoch) {
                    if ((frame.resetEpoch ?? 0) > ch.lastResetEpoch) {
                        return;
                    }
                    if (
                        ch.state === ClientChannelState.Active &&
                        frame.conditionEpoch > ch.conditionEpoch
                    ) {
                        return;
                    }
                }
            }
        }

        const obs = this.seqWindow.observe(pkt.packetSeq);
        if (obs.isDuplicateOrTooOld) {
            return;
        }

        this.updateServerClock(pkt.serverTick, pkt.serverTimeMs);

        if (!pkt.channels || pkt.channels.length === 0) {
            return;
        }

        for (let i = 0; i < pkt.channels.length; i++) {
            this.handleChannelStateFrame(pkt.channels[i], pkt.serverTick);
        }
    }

    private updateServerClock(serverTick: number, serverTimeMs: number): void {
        if (serverTick > this.world.worldTick) {
            this.world.worldTick = serverTick;
        }
        if (serverTick > 0 && serverTick < this._highestClockServerTick) {
            // Ignore delayed old control packets so they never rewind the PLL clock
            return;
        }
        if (serverTick > this._highestClockServerTick) {
            this._highestClockServerTick = serverTick;
        }
        if (!this._clockInitialized) {
            this._syncedServerTimeMs = serverTimeMs;
            this.world.serverTimeMs = serverTimeMs;
            this._clockInitialized = true;
            this._smoothedDriftMs = 0;
            return;
        }
        const drift = serverTimeMs - this._syncedServerTimeMs;
        if (drift > 500) {
            this._syncedServerTimeMs = serverTimeMs;
            this.world.serverTimeMs = serverTimeMs;
            this._smoothedDriftMs = 0;
        } else {
            // Smooth PLL clock filter: absorb packet arrival jitter without instant time jumps
            this._smoothedDriftMs = this._smoothedDriftMs * 0.8 + drift * 0.2;
        }
    }

    private handleSpawnOp(op: SpawnOp, batchId: number, serverTick: number): void {
        let ch = this.channels.get(op.netId);
        if (ch) {
            if (op.spawnEpoch < ch.spawnEpoch) {
                this.removeFromBatch(batchId, op.netId);
                return;
            }
            if (
                op.spawnEpoch === ch.spawnEpoch &&
                (ch.state === ClientChannelState.Spawning ||
                    ch.state === ClientChannelState.Bound ||
                    ch.state === ClientChannelState.Active)
            ) {
                // Prevent concurrent duplicate spawn for the exact same epoch
                this.removeFromBatch(batchId, op.netId);
                return;
            }
            // Newer epoch replacing an older existing channel state
            if (ch.entity) {
                const oldEntity = ch.entity;
                ch.entity = null;
                this.world.packageMap.unbindEntity(ch.netId);
                this.world.unregisterClientEntity(ch.netId);
                if (this.spawner.deactivateEntity) {
                    this.spawner.deactivateEntity(oldEntity);
                } else {
                    this.spawner.destroyEntity(oldEntity);
                }
            }
            if (ch.spawnBatchId !== 0 && ch.spawnBatchId !== batchId) {
                this.removeFromBatch(ch.spawnBatchId, ch.netId);
            }
            ch.clearPending();
            ch.parentAttached = false;
        } else {
            ch = new ClientActorChannel(op.netId);
            this.channels.set(op.netId, ch);
        }

        ch.spawnEpoch = op.spawnEpoch;
        ch.conditionEpoch = op.conditionEpoch;
        ch.lastResetEpoch = 0;
        ch.lastAppliedTick = serverTick;
        ch.expectedLayoutHash = op.layoutHash;
        ch.ownerConnId = op.ownerConnId;
        ch.parentNetId = op.parentNetId;
        ch.prefabKey = op.prefabKey;
        ch.pos = op.pos;
        ch.rotY = op.rotY;
        ch.initialSnapshot = op.initialSnapshot;
        ch.spawnBatchId = batchId;
        ch.parentAttached = false;

        // Track parent wait relationship if parent is currently Spawning
        if (op.parentNetId !== 0) {
            const parentCh = this.channels.get(op.parentNetId);
            if (parentCh && parentCh.state === ClientChannelState.Spawning) {
                parentCh.waitingChildren.add(op.netId);
            }
        }

        // Static scene entities already exist in PackageMap: bind immediately without async spawner
        if (op.netId <= STATIC_NET_ID_MAX) {
            const existingStatic = this.world.packageMap.getEntity(op.netId);
            if (existingStatic) {
                this.transitionToBound(ch, existingStatic);
                return;
            }
        }

        ch.state = ClientChannelState.Spawning;
        const capturedEpoch = op.spawnEpoch;
        const capturedChannel = ch;

        const desc: SpawnEntityDesc = {
            netId: op.netId,
            spawnEpoch: op.spawnEpoch,
            prefabKey: op.prefabKey,
            parentNetId: op.parentNetId,
            ownerConnId: op.ownerConnId,
            conditionEpoch: op.conditionEpoch,
            pos: op.pos,
            rotY: op.rotY,
            worldOriginOffset: this.world.worldOriginOffset,
        };

        this.spawner.spawnEntity(desc).then(
            (entity) => {
                const current = this.channels.get(op.netId);
                if (
                    !current ||
                    current !== capturedChannel ||
                    current.state !== ClientChannelState.Spawning ||
                    current.spawnEpoch !== capturedEpoch
                ) {
                    // Stale / deactivated / destroyed generation: immediately discard!
                    this.spawner.destroyEntity(entity);
                    return;
                }
                this.transitionToBound(current, entity);
                this.tryFlushBarriers();
            },
            (err) => {
                this.onSpawnError?.(op.netId, err);
                const current = this.channels.get(op.netId);
                if (
                    current === capturedChannel &&
                    current.state === ClientChannelState.Spawning &&
                    current.spawnEpoch === capturedEpoch
                ) {
                    current.state = ClientChannelState.Destroyed;
                    current.clearPending();
                    this.removeFromBatch(current.spawnBatchId, current.netId);
                    // Keep Destroyed tombstone for this spawnEpoch so merged UnreliableStatePackets
                    // skip this failed channel without starving healthy entities!
                    this.tryFlushBarriers();
                }
            }
        );
    }

    private transitionToBound(ch: ClientActorChannel, entity: INetEntity): void {
        const role = this.deriveClientRole(ch.ownerConnId);
        entity.netId = ch.netId;
        entity.spawnEpoch = ch.spawnEpoch;
        entity.prefabKey = ch.prefabKey;
        entity.parentNetId = ch.parentNetId;
        entity.ownerConnId = ch.ownerConnId;
        entity.conditionEpoch = ch.conditionEpoch;
        entity.netRole = role;
        entity.setWorldTransform?.(ch.pos, ch.rotY);

        ch.entity = entity;
        ch.state = ClientChannelState.Bound;

        // Register in PackageMap immediately at Bound stage so mutual/circular refs resolve synchronously
        this.world.packageMap.bindEntity(ch.netId, entity);
        this.world.registerClientEntity(entity);
        entity.onNetBound?.(this.world, role);

        // Verify prefab component layoutHash matches server when both sides report it
        if (ch.expectedLayoutHash !== undefined && entity.getLayoutHash) {
            const actualHash = entity.getLayoutHash();
            if (actualHash !== ch.expectedLayoutHash) {
                const err = new Error(
                    `Prefab layoutHash mismatch for netId=${ch.netId} ("${ch.prefabKey}"): expected ${ch.expectedLayoutHash}, got ${actualHash}`
                );
                this.onSpawnError?.(ch.netId, err);
                this.world.packageMap.unbindEntity(ch.netId);
                this.world.unregisterClientEntity(ch.netId);
                ch.entity = null;
                ch.state = ClientChannelState.Destroyed;
                ch.clearPending();
                this.removeFromBatch(ch.spawnBatchId, ch.netId);
                // Keep Destroyed tombstone for this spawnEpoch so merged state packets aren't starved
                if (ch.netId > STATIC_NET_ID_MAX) {
                    this.spawner.destroyEntity(entity);
                }
                return;
            }
        }

        if (ch.parentNetId !== 0) {
            const parentCh = this.channels.get(ch.parentNetId);
            if (parentCh && parentCh.state === ClientChannelState.Spawning) {
                parentCh.waitingChildren.add(ch.netId);
            }
        }
    }

    private tryFlushBarriers(): void {
        let progressed = true;
        while (progressed) {
            progressed = false;

            const ready: ClientActorChannel[] = [];
            for (const ch of this.channels.values()) {
                if (ch.state === ClientChannelState.Bound && this.isChannelReadyToActivate(ch, new Set())) {
                    ready.push(ch);
                }
            }

            if (ready.length === 0) {
                break;
            }

            progressed = true;

            // Sort parents before children so attachment & activation happen top-down
            const readySet = new Set<number>(ready.map((c) => c.netId));
            const depthOf = (ch: ClientActorChannel): number => {
                let d = 0;
                let cur: ClientActorChannel | undefined = ch;
                const seen = new Set<number>();
                while (cur && cur.parentNetId !== 0 && !seen.has(cur.netId)) {
                    seen.add(cur.netId);
                    if (!readySet.has(cur.parentNetId)) break;
                    d++;
                    cur = this.channels.get(cur.parentNetId);
                }
                return d;
            };
            ready.sort((a, b) => depthOf(a) - depthOf(b) || a.netId - b.netId);

            // Phase 1: Attach parents and activate entities
            for (let i = 0; i < ready.length; i++) {
                const ch = ready[i];
                const entity = ch.entity;
                if (!entity) continue;

                if (ch.parentNetId !== 0 && !ch.parentAttached) {
                    const parentEntity = this.world.packageMap.getEntity(ch.parentNetId);
                    if (parentEntity) {
                        this.spawner.attachToParent(entity, parentEntity);
                        ch.parentAttached = true;
                    }
                    this.channels.get(ch.parentNetId)?.waitingChildren.delete(ch.netId);
                }

                ch.state = ClientChannelState.Active;
                this.spawner.activateEntity(entity);
                entity.onNetStart?.();
            }

            // Phase 2: Apply initial snapshots across all newly activated entities before firing any OnRep
            const allInitialNotifies: Array<() => void> = [];
            for (let i = 0; i < ready.length; i++) {
                const ch = ready[i];
                if (ch.state !== ClientChannelState.Active || !ch.entity) continue;
                if (ch.initialSnapshot) {
                    const snap = ch.initialSnapshot;
                    ch.initialSnapshot = undefined;
                    const ctx = this.createApplyContext(ch, true, false, allInitialNotifies);
                    ch.entity.applyDiff(snap, ctx);
                }
            }

            // Phase 3: Flush batched initial OnRep notifications
            for (let i = 0; i < allInitialNotifies.length; i++) {
                allInitialNotifies[i]();
            }

            // Phase 4: Replay buffered pendingOps in strict (serverTick, phase, arrival) order
            for (let i = 0; i < ready.length; i++) {
                const ch = ready[i];
                if (ch.state !== ClientChannelState.Active || !ch.entity) continue;
                const ops = ch.drainSortedPendingOps();
                for (let j = 0; j < ops.length; j++) {
                    if (ch.state !== ClientChannelState.Active || !ch.entity) break;
                    this.executeChannelOp(ch, ops[j]);
                }
            }

            // Phase 5: Clean up completed spawn batches
            this.cleanupCompletedBatches();
        }
    }

    private isChannelReadyToActivate(ch: ClientActorChannel, visiting: Set<number>): boolean {
        if (ch.state !== ClientChannelState.Bound || !ch.entity) {
            return false;
        }
        if (visiting.has(ch.netId)) {
            return true;
        }
        visiting.add(ch.netId);

        // 1. Same spawnBatch barrier: wait while any peer in the same spawn batch is still Spawning
        if (ch.spawnBatchId !== 0) {
            const batch = this.spawnBatches.get(ch.spawnBatchId);
            if (batch) {
                for (const peerNetId of batch) {
                    if (peerNetId === ch.netId) continue;
                    const peer = this.channels.get(peerNetId);
                    if (peer && peer.state === ClientChannelState.Spawning) {
                        return false;
                    }
                }
            }
        }

        // 2. Parent barrier: wait if parent is still Spawning or Bound-but-not-ready
        if (ch.parentNetId !== 0) {
            const parentCh = this.channels.get(ch.parentNetId);
            if (parentCh) {
                if (parentCh.state === ClientChannelState.Spawning) {
                    return false;
                }
                if (parentCh.state === ClientChannelState.Bound) {
                    if (!this.isChannelReadyToActivate(parentCh, visiting)) {
                        return false;
                    }
                }
            }
        }

        return true;
    }

    private handleOwnerChangeOp(op: OwnerChangeOp, serverTick: number): void {
        const ch = this.channels.get(op.netId);
        if (!ch || ch.spawnEpoch !== op.spawnEpoch) return;

        if (ch.state === ClientChannelState.Spawning || ch.state === ClientChannelState.Bound) {
            ch.enqueuePendingOp({
                kind: 'ownerChange',
                serverTick,
                ownerConnId: op.ownerConnId,
                conditionEpoch: op.conditionEpoch,
                condSnapshot: op.condSnapshot,
            });
            return;
        }

        if (ch.state === ClientChannelState.Active && ch.entity) {
            this.applyOwnerChange(ch, op.ownerConnId, op.conditionEpoch, op.condSnapshot);
        }
    }

    private handleFullResetOp(op: FullResetOp, serverTick: number): void {
        const ch = this.channels.get(op.netId);
        if (!ch || ch.spawnEpoch !== op.spawnEpoch) return;

        if (ch.state === ClientChannelState.Spawning || ch.state === ClientChannelState.Bound) {
            ch.enqueuePendingOp({
                kind: 'fullReset',
                serverTick,
                resetEpoch: op.resetEpoch,
                snapshot: op.snapshot,
            });
            return;
        }

        if (ch.state === ClientChannelState.Active && ch.entity) {
            this.applyFullReset(ch, op.resetEpoch, op.snapshot, serverTick);
        }
    }

    private handleReliableRpcOp(op: ReliableRpcOp, serverTick: number): void {
        const ch = this.channels.get(op.netId);
        if (!ch || ch.spawnEpoch !== op.spawnEpoch) return;

        if (ch.state === ClientChannelState.Spawning || ch.state === ClientChannelState.Bound) {
            ch.enqueuePendingOp({
                kind: 'reliableRpc',
                serverTick,
                compIndex: op.compIndex,
                rpcIndex: op.rpcIndex,
                args: op.args,
            });
            return;
        }

        if (ch.state === ClientChannelState.Active && ch.entity) {
            ch.entity.invokeRpc(op.compIndex, op.rpcIndex, op.args);
        }
    }

    private handleChannelStateFrame(frame: ChannelStateFrame, serverTick: number): void {
        const ch = this.channels.get(frame.netId);
        if (!ch || ch.spawnEpoch !== frame.spawnEpoch) return;

        if (ch.state === ClientChannelState.Spawning || ch.state === ClientChannelState.Bound) {
            ch.enqueuePendingOp({
                kind: 'diff',
                serverTick,
                conditionEpoch: frame.conditionEpoch,
                diffs: frame.diffs,
                unreliableRpcs: frame.unreliableRpcs,
            });
            return;
        }

        if (ch.state === ClientChannelState.Active && ch.entity) {
            if (frame.conditionEpoch !== ch.conditionEpoch) {
                return;
            }
            this.applyStateFrame(ch, frame.diffs, frame.unreliableRpcs, serverTick);
        }
    }

    private handleDeactivateOrDestroy(op: EntityEpochOp, isDestroy: boolean): void {
        const ch = this.channels.get(op.netId);
        if (!ch) return;
        if (op.spawnEpoch !== ch.spawnEpoch) {
            return;
        }

        const prevEntity = ch.entity;

        if (ch.spawnBatchId !== 0) {
            this.removeFromBatch(ch.spawnBatchId, ch.netId);
            ch.spawnBatchId = 0;
        }

        if (ch.parentNetId !== 0) {
            this.channels.get(ch.parentNetId)?.waitingChildren.delete(ch.netId);
        }

        // Safely detach any child entities currently attached to this parent
        ch.waitingChildren.clear();
        for (const other of this.channels.values()) {
            if (other.parentNetId === ch.netId && other.parentAttached && other.entity) {
                this.spawner.detachFromParent?.(other.entity);
                other.parentAttached = false;
            }
        }

        ch.clearPending();
        ch.lastResetEpoch = 0;
        ch.lastAppliedTick = 0;
        ch.entity = null;
        ch.parentAttached = false;

        if (isDestroy) {
            ch.state = ClientChannelState.Destroyed;
            this.channels.delete(op.netId);
            this.world.packageMap.cancelPendingBindings(op.netId, false);
        } else {
            ch.state = ClientChannelState.Dormant;
        }

        if (prevEntity) {
            this.world.packageMap.unbindEntity(op.netId);
            this.world.unregisterClientEntity(op.netId);
            if (isDestroy) {
                prevEntity.onNetDestroy?.();
                this.spawner.destroyEntity(prevEntity);
            } else {
                prevEntity.onNetDeactivate?.();
                if (this.spawner.deactivateEntity) {
                    this.spawner.deactivateEntity(prevEntity);
                } else {
                    this.spawner.destroyEntity(prevEntity);
                }
            }
        }

        this.cleanupCompletedBatches();
    }

    private executeChannelOp(ch: ClientActorChannel, op: PendingChannelOp): void {
        switch (op.kind) {
            case 'fullReset':
                this.applyFullReset(ch, op.resetEpoch, op.snapshot, op.serverTick);
                break;
            case 'ownerChange':
                this.applyOwnerChange(ch, op.ownerConnId, op.conditionEpoch, op.condSnapshot);
                break;
            case 'diff':
                if (op.conditionEpoch !== ch.conditionEpoch) {
                    return;
                }
                this.applyStateFrame(ch, op.diffs, op.unreliableRpcs, op.serverTick);
                break;
            case 'reliableRpc':
                ch.entity?.invokeRpc(op.compIndex, op.rpcIndex, op.args);
                break;
        }
    }

    private applyStateFrame(
        ch: ClientActorChannel,
        diffs?: Record<number, any>,
        unreliableRpcs?: Array<{ compIndex: number; rpcIndex: number; args: any[] }>,
        serverTick: number = 0
    ): void {
        const entity = ch.entity;
        if (!entity) return;

        if (serverTick > 0 && serverTick <= ch.lastAppliedTick) {
            return;
        }
        if (serverTick > ch.lastAppliedTick) {
            ch.lastAppliedTick = serverTick;
        }

        if (diffs) {
            const pendingNotifies: Array<() => void> = [];
            const ctx = this.createApplyContext(ch, false, false, pendingNotifies);
            entity.applyDiff(diffs, ctx);
            for (let i = 0; i < pendingNotifies.length; i++) {
                pendingNotifies[i]();
            }
        }

        if (unreliableRpcs) {
            for (let i = 0; i < unreliableRpcs.length; i++) {
                if (ch.state !== ClientChannelState.Active || !ch.entity) break;
                const rpc = unreliableRpcs[i];
                entity.invokeRpc(rpc.compIndex, rpc.rpcIndex, rpc.args);
            }
        }
    }

    private applyOwnerChange(
        ch: ClientActorChannel,
        ownerConnId: number,
        conditionEpoch: number,
        condSnapshot?: Record<number, any>
    ): void {
        const entity = ch.entity;
        if (!entity) return;

        const oldRole = entity.netRole;
        ch.ownerConnId = ownerConnId;
        ch.conditionEpoch = conditionEpoch;
        entity.ownerConnId = ownerConnId;
        entity.conditionEpoch = conditionEpoch;

        const newRole = this.deriveClientRole(ownerConnId);
        entity.netRole = newRole;

        if (condSnapshot) {
            const pendingNotifies: Array<() => void> = [];
            const ctx = this.createApplyContext(ch, false, true, pendingNotifies);
            entity.applyDiff(condSnapshot, ctx);
            for (let i = 0; i < pendingNotifies.length; i++) {
                pendingNotifies[i]();
            }
        }

        if (newRole !== oldRole) {
            entity.onRoleChanged?.(newRole, oldRole);
        }
    }

    private applyFullReset(
        ch: ClientActorChannel,
        resetEpoch: number,
        snapshot: Record<number, any>,
        serverTick: number = 0
    ): void {
        const entity = ch.entity;
        if (!entity) return;
        if (resetEpoch <= ch.lastResetEpoch) return;

        // Guard against cross-stream inversion: if unreliable state frames from a newer
        // serverTick have already been applied, do NOT overwrite with an older FullReset snapshot!
        if (serverTick > 0 && serverTick < ch.lastAppliedTick) {
            return;
        }
        ch.lastResetEpoch = resetEpoch;
        if (serverTick > ch.lastAppliedTick) {
            ch.lastAppliedTick = serverTick;
        }

        const pendingNotifies: Array<() => void> = [];
        const ctx = this.createApplyContext(ch, false, true, pendingNotifies);
        entity.applyDiff(snapshot, ctx);
        for (let i = 0; i < pendingNotifies.length; i++) {
            pendingNotifies[i]();
        }
    }

    private teardownAllChannelsOnDisconnect(): void {
        for (const ch of Array.from(this.channels.values())) {
            const prevEntity = ch.entity;
            ch.clearPending();
            ch.waitingChildren.clear();
            ch.entity = null;
            ch.state = ClientChannelState.Destroyed;
            this.world.packageMap.cancelPendingBindings(ch.netId, false);
            if (prevEntity) {
                if (ch.netId > STATIC_NET_ID_MAX) {
                    this.world.packageMap.unbindEntity(ch.netId);
                    this.world.unregisterClientEntity(ch.netId);
                    prevEntity.onNetDestroy?.();
                    this.spawner.destroyEntity(prevEntity);
                } else {
                    prevEntity.onNetDeactivate?.();
                }
            }
        }
        this.channels.clear();
        this.spawnBatches.clear();
    }

    private createApplyContext(
        ch: ClientActorChannel,
        isInitial: boolean,
        isResetFull: boolean,
        pendingNotifies: Array<() => void>
    ): ApplyContext {
        const capturedEpoch = ch.spawnEpoch;
        return {
            isInitial,
            isResetFull,
            pendingNotifies,
            bindNetIdToProperty: (netId: number, assign: (resolvedObj: any) => void) => {
                if (netId <= 0) {
                    assign(null);
                    return;
                }
                const resolved = this.world.packageMap.getEntity(netId);
                if (resolved) {
                    assign(resolved);
                    return;
                }
                // Target entity is outside AOI / not yet bound:
                // If not initial, clear any stale reference immediately; then register epoch-guarded late binding.
                if (!isInitial) {
                    assign(null);
                }
                this.world.packageMap.registerPendingBinding(netId, (lateEntity) => {
                    if (ch.state !== ClientChannelState.Active || ch.spawnEpoch !== capturedEpoch) {
                        return;
                    }
                    assign(lateEntity);
                });
            },
        };
    }

    private deriveClientRole(ownerConnId: number): NetRole {
        if (this._localConnId > 0 && ownerConnId === this._localConnId) {
            return NetRole.AutonomousProxy;
        }
        return NetRole.SimulatedProxy;
    }

    private removeFromBatch(batchId: number, netId: number): void {
        if (batchId === 0) return;
        const set = this.spawnBatches.get(batchId);
        if (!set) return;
        set.delete(netId);
        if (set.size === 0) {
            this.spawnBatches.delete(batchId);
        }
    }

    private cleanupCompletedBatches(): void {
        for (const [batchId, members] of Array.from(this.spawnBatches.entries())) {
            let anyPending = false;
            for (const netId of members) {
                const ch = this.channels.get(netId);
                if (
                    ch &&
                    (ch.state === ClientChannelState.Spawning || ch.state === ClientChannelState.Bound)
                ) {
                    anyPending = true;
                    break;
                }
            }
            if (!anyPending) {
                this.spawnBatches.delete(batchId);
            }
        }
    }
}
