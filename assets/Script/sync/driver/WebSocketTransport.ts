/**
 * Production WebSocket transport (Server & Client) with application-layer
 * backpressure coalescing for UnreliableSequenced frames (Spec §6.5).
 * Zero engine ('cc') dependencies.
 */

import WebSocket, { RawData, WebSocketServer } from 'ws';
import { SendReliability } from '../core/Types';
import { ITransportClient, ITransportServer } from './ITransport';

export const DEFAULT_HIGH_WATER_MARK_BYTES = 64 * 1024;
const WS_OPEN = 1;

export interface WebSocketTransportOptions {
    highWaterMarkBytes?: number;
    drainCheckIntervalMs?: number;
}

export interface WebSocketServerStartOptions {
    host?: string;
    port: number;
}

export interface WebSocketClientConnectOptions {
    url: string;
}

interface ManagedSocket {
    ws: WebSocket;
    pendingUnreliable: string | Uint8Array | null;
    coalescedCount: number;
    drainTimer: ReturnType<typeof setInterval> | null;
}

function normalizeRawData(data: RawData, isBinary: boolean): string | Uint8Array {
    if (!isBinary) {
        if (typeof data === 'string') return data;
        if (Buffer.isBuffer(data)) return data.toString('utf8');
        if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
        return Buffer.from(data).toString('utf8');
    }
    if (Buffer.isBuffer(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (Array.isArray(data)) {
        const merged = Buffer.concat(data);
        return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    }
    return new Uint8Array(data);
}

function clearDrainTimer(managed: ManagedSocket): void {
    if (managed.drainTimer !== null) {
        clearInterval(managed.drainTimer);
        managed.drainTimer = null;
    }
}

function sendWithBackpressure(
    managed: ManagedSocket,
    data: string | Uint8Array,
    reliability: SendReliability,
    highWaterMarkBytes: number,
    drainCheckIntervalMs: number
): void {
    if (managed.ws.readyState !== WS_OPEN) {
        return;
    }

    if (reliability === SendReliability.ReliableOrdered) {
        managed.ws.send(data);
        return;
    }

    // UnreliableSequenced: coalesce to latest frame when socket is congested
    if (managed.ws.bufferedAmount > highWaterMarkBytes) {
        if (managed.pendingUnreliable !== null) {
            managed.coalescedCount++;
        }
        managed.pendingUnreliable = data;
        if (managed.drainTimer === null) {
            const timer = setInterval(() => {
                flushManagedSocket(managed, highWaterMarkBytes);
            }, drainCheckIntervalMs);
            if (typeof (timer as any).unref === 'function') {
                (timer as any).unref();
            }
            managed.drainTimer = timer;
        }
        return;
    }

    // Socket is clear; discard any older pending unreliable frame and send latest immediately
    managed.pendingUnreliable = null;
    clearDrainTimer(managed);
    managed.ws.send(data);
}

function flushManagedSocket(managed: ManagedSocket, highWaterMarkBytes: number): boolean {
    if (managed.ws.readyState !== WS_OPEN) {
        managed.pendingUnreliable = null;
        clearDrainTimer(managed);
        return false;
    }
    if (managed.pendingUnreliable === null) {
        clearDrainTimer(managed);
        return false;
    }
    if (managed.ws.bufferedAmount > highWaterMarkBytes) {
        return false;
    }
    const payload = managed.pendingUnreliable;
    managed.pendingUnreliable = null;
    clearDrainTimer(managed);
    managed.ws.send(payload);
    return true;
}

export class WebSocketTransportServer implements ITransportServer {
    public onConnect: (connId: number) => void = () => {};
    public onDisconnect: (connId: number, reason: string) => void = () => {};
    public onMessage: (connId: number, data: string | Uint8Array) => void = () => {};

    public readonly highWaterMarkBytes: number;
    private readonly drainCheckIntervalMs: number;
    private wss: WebSocketServer | null = null;
    private readonly clients = new Map<number, ManagedSocket>();
    private nextConnId: number = 1;
    private _port: number = 0;

    constructor(opts?: WebSocketTransportOptions) {
        this.highWaterMarkBytes = opts?.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
        this.drainCheckIntervalMs = opts?.drainCheckIntervalMs ?? 10;
    }

    public get port(): number {
        return this._port;
    }

    public start(options: WebSocketServerStartOptions = { port: 8080 }): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const wss = new WebSocketServer({
                host: options.host ?? '127.0.0.1',
                port: options.port,
            });
            this.wss = wss;

            wss.once('listening', () => {
                const addr = wss.address();
                if (addr && typeof addr === 'object') {
                    this._port = addr.port;
                }
                resolve();
            });
            wss.once('error', (err) => {
                reject(err);
            });

            wss.on('connection', (ws) => {
                const connId = this.nextConnId++;
                this.registerSocket(connId, ws);
            });
        });
    }

    public stop(): void {
        for (const [connId, managed] of Array.from(this.clients.entries())) {
            clearDrainTimer(managed);
            managed.pendingUnreliable = null;
            this.clients.delete(connId);
            try {
                managed.ws.close(1000, 'SERVER_STOPPED');
            } catch {
                // ignore close errors during shutdown
            }
        }
        if (this.wss) {
            this.wss.close();
            this.wss = null;
        }
        this._port = 0;
    }

    public send(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        const managed = this.clients.get(connId);
        if (!managed) return;
        sendWithBackpressure(
            managed,
            data,
            reliability,
            this.highWaterMarkBytes,
            this.drainCheckIntervalMs
        );
    }

    public disconnect(connId: number, reason: string = 'DISCONNECTED_BY_SERVER'): void {
        const managed = this.clients.get(connId);
        if (!managed) return;
        clearDrainTimer(managed);
        managed.pendingUnreliable = null;
        this.clients.delete(connId);
        try {
            managed.ws.close(1000, reason.slice(0, 120));
        } catch {
            // ignore
        }
        this.onDisconnect(connId, reason);
    }

    public flushPending(connId: number): boolean {
        const managed = this.clients.get(connId);
        if (!managed) return false;
        return flushManagedSocket(managed, this.highWaterMarkBytes);
    }

    public getCoalescedCount(connId: number): number {
        return this.clients.get(connId)?.coalescedCount ?? 0;
    }

    /** @internal Test helper to attach a mock socket for deterministic backpressure tests. */
    public attachRawSocketForTest(connId: number, ws: WebSocket): void {
        this.registerSocket(connId, ws);
    }

    private registerSocket(connId: number, ws: WebSocket): void {
        const managed: ManagedSocket = {
            ws,
            pendingUnreliable: null,
            coalescedCount: 0,
            drainTimer: null,
        };
        this.clients.set(connId, managed);

        ws.on('message', (raw: RawData, isBinary: boolean) => {
            this.onMessage(connId, normalizeRawData(raw, isBinary));
        });

        ws.on('close', (_code: number, reasonBuf: Buffer) => {
            if (!this.clients.has(connId)) return;
            clearDrainTimer(managed);
            managed.pendingUnreliable = null;
            this.clients.delete(connId);
            const reason = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString('utf8') : 'CLOSED';
            this.onDisconnect(connId, reason);
        });

        ws.on('error', () => {
            // Close event will handle cleanup
        });

        this.onConnect(connId);
    }
}

export class WebSocketTransportClient implements ITransportClient {
    public onConnected: () => void = () => {};
    public onDisconnected: (reason: string) => void = () => {};
    public onMessage: (data: string | Uint8Array) => void = () => {};

    public readonly highWaterMarkBytes: number;
    private readonly drainCheckIntervalMs: number;
    private managed: ManagedSocket | null = null;

    constructor(opts?: WebSocketTransportOptions) {
        this.highWaterMarkBytes = opts?.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
        this.drainCheckIntervalMs = opts?.drainCheckIntervalMs ?? 10;
    }

    public connect(options: WebSocketClientConnectOptions): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(options.url);
            const managed: ManagedSocket = {
                ws,
                pendingUnreliable: null,
                coalescedCount: 0,
                drainTimer: null,
            };
            this.managed = managed;

            let settled = false;

            ws.once('open', () => {
                settled = true;
                this.onConnected();
                resolve();
            });

            ws.on('message', (raw: RawData, isBinary: boolean) => {
                this.onMessage(normalizeRawData(raw, isBinary));
            });

            ws.on('close', (_code: number, reasonBuf: Buffer) => {
                clearDrainTimer(managed);
                managed.pendingUnreliable = null;
                if (this.managed === managed) {
                    this.managed = null;
                }
                const reason = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString('utf8') : 'CLOSED';
                this.onDisconnected(reason);
            });

            ws.on('error', (err) => {
                if (!settled) {
                    settled = true;
                    clearDrainTimer(managed);
                    if (this.managed === managed) {
                        this.managed = null;
                    }
                    reject(err);
                }
            });
        });
    }

    public disconnect(): void {
        if (!this.managed) return;
        const managed = this.managed;
        this.managed = null;
        clearDrainTimer(managed);
        managed.pendingUnreliable = null;
        try {
            managed.ws.close(1000, 'CLIENT_DISCONNECTED');
        } catch {
            // ignore
        }
        this.onDisconnected('CLIENT_DISCONNECTED');
    }

    public send(data: string | Uint8Array, reliability: SendReliability): void {
        if (!this.managed) return;
        sendWithBackpressure(
            this.managed,
            data,
            reliability,
            this.highWaterMarkBytes,
            this.drainCheckIntervalMs
        );
    }

    public flushPending(): boolean {
        if (!this.managed) return false;
        return flushManagedSocket(this.managed, this.highWaterMarkBytes);
    }

    public getCoalescedCount(): number {
        return this.managed?.coalescedCount ?? 0;
    }
}
