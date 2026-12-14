/**
 * Deterministic in-process virtual-clock transport hub for PIE dual-world debugging
 * and automated weak-network testing (Spec §6.5).
 * Zero engine ('cc') dependencies.
 */

import { SendReliability } from '../core/Types';
import { ITransportClient, ITransportServer, NetworkSimConfig } from './ITransport';

interface ScheduledPacket {
    deliverAtMs: number;
    enqueueOrder: number;
    connId: number;
    direction: 's2c' | 'c2s';
    reliability: SendReliability;
    unreliableSeq: number;
    payload: string | Uint8Array;
}

interface LinkState {
    connId: number;
    client: LoopbackTransportClient;
    connected: boolean;
    s2cLastReliableDeliverAtMs: number;
    c2sLastReliableDeliverAtMs: number;
    s2cNextUnreliableSeq: number;
    c2sNextUnreliableSeq: number;
    s2cLastDeliveredUnreliableSeq: number;
    c2sLastDeliveredUnreliableSeq: number;
}

function createMulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function clonePayload(data: string | Uint8Array): string | Uint8Array {
    if (typeof data === 'string') return data;
    return new Uint8Array(data);
}

export class LoopbackTransportServer implements ITransportServer {
    public onConnect: (connId: number) => void = () => {};
    public onDisconnect: (connId: number, reason: string) => void = () => {};
    public onMessage: (connId: number, data: string | Uint8Array) => void = () => {};

    private started: boolean = false;

    constructor(private readonly hub: LoopbackHub) {}

    public async start(): Promise<void> {
        this.started = true;
    }

    public stop(): void {
        this.started = false;
        this.hub.disconnectAll('SERVER_STOPPED');
    }

    public get isStarted(): boolean {
        return this.started;
    }

    public send(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        this.hub.enqueueFromServer(connId, data, reliability);
    }

    public disconnect(connId: number, reason: string = 'DISCONNECTED_BY_SERVER'): void {
        this.hub.disconnectConn(connId, reason);
    }
}

export class LoopbackTransportClient implements ITransportClient {
    public onConnected: () => void = () => {};
    public onDisconnected: (reason: string) => void = () => {};
    public onMessage: (data: string | Uint8Array) => void = () => {};

    private _connId: number = 0;
    private _connected: boolean = false;

    constructor(private readonly hub: LoopbackHub) {}

    public get connId(): number {
        return this._connId;
    }

    public get isConnected(): boolean {
        return this._connected;
    }

    public async connect(): Promise<void> {
        if (this._connected) return;
        this._connId = this.hub.connectClient(this);
        this._connected = true;
        this.onConnected();
    }

    public disconnect(): void {
        if (!this._connected) return;
        const id = this._connId;
        this.hub.disconnectConn(id, 'CLIENT_DISCONNECTED');
    }

    public send(data: string | Uint8Array, reliability: SendReliability): void {
        if (!this._connected) return;
        this.hub.enqueueFromClient(this._connId, data, reliability);
    }

    /** @internal */
    public _markDisconnected(reason: string): void {
        if (!this._connected) return;
        this._connected = false;
        this._connId = 0;
        this.onDisconnected(reason);
    }
}

export class LoopbackHub {
    public readonly server: LoopbackTransportServer;

    private simConfig: Required<NetworkSimConfig>;
    private rng: () => number;
    private nowMs: number = 0;
    private nextConnId: number = 1;
    private nextEnqueueOrder: number = 1;
    private readonly links = new Map<number, LinkState>();
    private queue: ScheduledPacket[] = [];

    constructor(simConfig?: Partial<NetworkSimConfig>) {
        this.simConfig = {
            latencyMs: simConfig?.latencyMs ?? 0,
            jitterMs: simConfig?.jitterMs ?? 0,
            packetLossRate: simConfig?.packetLossRate ?? 0,
            seed: simConfig?.seed ?? 1337,
        };
        this.rng = createMulberry32(this.simConfig.seed);
        this.server = new LoopbackTransportServer(this);
    }

    public get currentTimeMs(): number {
        return this.nowMs;
    }

    public setSimConfig(cfg: Partial<NetworkSimConfig>): void {
        if (cfg.latencyMs !== undefined) this.simConfig.latencyMs = Math.max(0, cfg.latencyMs);
        if (cfg.jitterMs !== undefined) this.simConfig.jitterMs = Math.max(0, cfg.jitterMs);
        if (cfg.packetLossRate !== undefined) {
            this.simConfig.packetLossRate = Math.min(1, Math.max(0, cfg.packetLossRate));
        }
        if (cfg.seed !== undefined) {
            this.simConfig.seed = cfg.seed;
            this.rng = createMulberry32(cfg.seed);
        }
    }

    public createClient(): LoopbackTransportClient {
        return new LoopbackTransportClient(this);
    }

    /** @internal */
    public connectClient(client: LoopbackTransportClient): number {
        const connId = this.nextConnId++;
        this.links.set(connId, {
            connId,
            client,
            connected: true,
            s2cLastReliableDeliverAtMs: this.nowMs,
            c2sLastReliableDeliverAtMs: this.nowMs,
            s2cNextUnreliableSeq: 1,
            c2sNextUnreliableSeq: 1,
            s2cLastDeliveredUnreliableSeq: 0,
            c2sLastDeliveredUnreliableSeq: 0,
        });
        this.server.onConnect(connId);
        return connId;
    }

    /** @internal */
    public disconnectConn(connId: number, reason: string): void {
        const link = this.links.get(connId);
        if (!link || !link.connected) return;
        link.connected = false;
        this.links.delete(connId);
        // Drop any queued packets for this disconnected link
        this.queue = this.queue.filter((p) => p.connId !== connId);
        link.client._markDisconnected(reason);
        this.server.onDisconnect(connId, reason);
    }

    /** @internal */
    public disconnectAll(reason: string): void {
        const ids = Array.from(this.links.keys());
        for (let i = 0; i < ids.length; i++) {
            this.disconnectConn(ids[i], reason);
        }
    }

    /** @internal */
    public enqueueFromServer(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        const link = this.links.get(connId);
        if (!link || !link.connected) return;
        this.schedulePacket(link, 's2c', data, reliability);
    }

    /** @internal */
    public enqueueFromClient(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        const link = this.links.get(connId);
        if (!link || !link.connected) return;
        this.schedulePacket(link, 'c2s', data, reliability);
    }

    public advanceTime(deltaMs: number): void {
        if (deltaMs < 0) {
            throw new Error(`advanceTime requires deltaMs >= 0 (got ${deltaMs})`);
        }
        const targetMs = this.nowMs + deltaMs;

        // Discrete-event simulation: advance virtual clock to each packet's exact deliverAtMs
        // so round-trip responses scheduled within the window also deliver accurately.
        let safetyIterations = 0;
        while (safetyIterations < 10000) {
            safetyIterations++;
            this.queue.sort((a, b) => {
                if (a.deliverAtMs !== b.deliverAtMs) {
                    return a.deliverAtMs - b.deliverAtMs;
                }
                return a.enqueueOrder - b.enqueueOrder;
            });

            if (this.queue.length === 0 || this.queue[0].deliverAtMs > targetMs) {
                break;
            }

            const pkt = this.queue.shift()!;
            if (pkt.deliverAtMs > this.nowMs) {
                this.nowMs = pkt.deliverAtMs;
            }

            const link = this.links.get(pkt.connId);
            if (!link || !link.connected) {
                continue;
            }

            if (pkt.reliability === SendReliability.UnreliableSequenced) {
                if (pkt.direction === 's2c') {
                    if (pkt.unreliableSeq <= link.s2cLastDeliveredUnreliableSeq) {
                        continue; // Filter out-of-order stale unreliable packet
                    }
                    link.s2cLastDeliveredUnreliableSeq = pkt.unreliableSeq;
                } else {
                    if (pkt.unreliableSeq <= link.c2sLastDeliveredUnreliableSeq) {
                        continue;
                    }
                    link.c2sLastDeliveredUnreliableSeq = pkt.unreliableSeq;
                }
            }

            if (pkt.direction === 's2c') {
                link.client.onMessage(pkt.payload);
            } else {
                this.server.onMessage(pkt.connId, pkt.payload);
            }
        }

        if (targetMs > this.nowMs) {
            this.nowMs = targetMs;
        }
    }

    private schedulePacket(
        link: LinkState,
        direction: 's2c' | 'c2s',
        data: string | Uint8Array,
        reliability: SendReliability
    ): void {
        const { latencyMs, jitterMs, packetLossRate } = this.simConfig;
        const payload = clonePayload(data);

        if (reliability === SendReliability.UnreliableSequenced) {
            const unreliableSeq =
                direction === 's2c' ? link.s2cNextUnreliableSeq++ : link.c2sNextUnreliableSeq++;

            if (packetLossRate > 0 && this.rng() < packetLossRate) {
                return; // Deterministically dropped
            }

            const jitter = jitterMs > 0 ? (this.rng() * 2 - 1) * jitterMs : 0;
            const delay = Math.max(0, latencyMs + jitter);

            this.queue.push({
                deliverAtMs: this.nowMs + delay,
                enqueueOrder: this.nextEnqueueOrder++,
                connId: link.connId,
                direction,
                reliability,
                unreliableSeq,
                payload,
            });
            return;
        }

        // ReliableOrdered: never dropped, strictly preserves FIFO order
        let delay = latencyMs;
        if (jitterMs > 0) {
            delay += (this.rng() * 2 - 1) * jitterMs;
        }
        // Simulate retransmit head-of-line delay when packetLossRate > 0
        if (packetLossRate > 0 && this.rng() < packetLossRate) {
            delay += Math.max(20, latencyMs * 2);
        }
        delay = Math.max(0, delay);

        let deliverAtMs = this.nowMs + delay;
        if (direction === 's2c') {
            deliverAtMs = Math.max(deliverAtMs, link.s2cLastReliableDeliverAtMs);
            link.s2cLastReliableDeliverAtMs = deliverAtMs;
        } else {
            deliverAtMs = Math.max(deliverAtMs, link.c2sLastReliableDeliverAtMs);
            link.c2sLastReliableDeliverAtMs = deliverAtMs;
        }

        this.queue.push({
            deliverAtMs,
            enqueueOrder: this.nextEnqueueOrder++,
            connId: link.connId,
            direction,
            reliability,
            unreliableSeq: 0,
            payload,
        });
    }
}
