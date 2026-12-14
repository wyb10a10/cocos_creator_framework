/**
 * Production WebSocket transport (Server & Client) with application-layer
 * backpressure coalescing for UnreliableSequenced frames (Spec §6.5).
 *
 * Dual-environment support:
 * - Browser / Cocos Web runtime: `WebSocketTransportClient` uses native `window.WebSocket`
 *   with `binaryType = 'arraybuffer'` without bundling Node's `'ws'` package.
 * - Node.js runtime: `WebSocketTransportServer` and `WebSocketTransportClient` lazily load `'ws'`.
 *
 * Zero engine ('cc') dependencies.
 */

import type { IncomingMessage, Server as HttpServer } from 'http';
import type { RawData, WebSocket as WsSocket, WebSocketServer as WsServer } from 'ws';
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
    port?: number;
    /** Attach the WebSocket upgrade handler to an existing Node HTTP server (e.g. sharing port 8788 with /health). */
    server?: HttpServer;
    path?: string;
}

export interface WebSocketClientConnectOptions {
    url: string;
}

interface SocketLike {
    readonly readyState: number;
    readonly bufferedAmount: number;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
}

interface ManagedSocket {
    ws: SocketLike;
    pendingUnreliable: string | Uint8Array | null;
    coalescedCount: number;
    drainTimer: ReturnType<typeof setInterval> | null;
}

interface BrowserWebSocketLike extends SocketLike {
    binaryType: string;
    addEventListener(type: string, listener: (ev: any) => void): void;
}

interface BrowserWebSocketConstructor {
    new (url: string): BrowserWebSocketLike;
}

function getBrowserWebSocketCtor(): BrowserWebSocketConstructor | null {
    const g = globalThis as any;
    // Only pick native browser WebSocket when running inside a browser DOM environment
    // (Node 22+ also exposes globalThis.WebSocket, so check `window` + `document` or absence of `process.versions.node`)
    const isNode =
        typeof process !== 'undefined' &&
        typeof process.versions === 'object' &&
        typeof process.versions.node === 'string';
    if (!isNode && typeof g.WebSocket === 'function') {
        return g.WebSocket as BrowserWebSocketConstructor;
    }
    return null;
}

function loadNodeWs(): typeof import('ws') {
    const g = globalThis as any;
    if (g.__wsModuleOverride) {
        return g.__wsModuleOverride;
    }
    if (typeof require !== 'function') {
        throw new Error('Node "ws" module is unavailable in this environment');
    }
    // Computed specifier prevents browser bundlers (esbuild / Cocos) from trying to bundle Node's "ws"
    const wsModuleId = ['w', 's'].join('');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require(wsModuleId) as typeof import('ws');
}

function normalizeNodeRawData(data: RawData, isBinary: boolean): string | Uint8Array {
    if (!isBinary) {
        if (typeof data === 'string') return data;
        if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) return data.toString('utf8');
        if (Array.isArray(data) && typeof Buffer !== 'undefined') {
            return Buffer.concat(data).toString('utf8');
        }
        return typeof Buffer !== 'undefined'
            ? Buffer.from(data as ArrayBuffer).toString('utf8')
            : new TextDecoder().decode(new Uint8Array(data as ArrayBuffer));
    }
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (Array.isArray(data) && typeof Buffer !== 'undefined') {
        const merged = Buffer.concat(data);
        return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
    }
    return new Uint8Array(data as ArrayBuffer);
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
    public onConnectionRequest?: (connId: number, req?: IncomingMessage) => void;

    public readonly highWaterMarkBytes: number;
    private readonly drainCheckIntervalMs: number;
    private wss: WsServer | null = null;
    private readonly clients = new Map<number, ManagedSocket>();
    private readonly connectionUrls = new Map<number, string>();
    private nextConnId: number = 1;
    private _port: number = 0;

    constructor(opts?: WebSocketTransportOptions) {
        this.highWaterMarkBytes = opts?.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
        this.drainCheckIntervalMs = opts?.drainCheckIntervalMs ?? 10;
    }

    public get port(): number {
        return this._port;
    }

    public get activeConnectionCount(): number {
        return this.clients.size;
    }

    public getConnectionUrl(connId: number): string {
        return this.connectionUrls.get(connId) ?? '/';
    }

    public start(options: WebSocketServerStartOptions = { port: 8080 }): Promise<void> {
        const wsMod = loadNodeWs();
        const WebSocketServerCtor = wsMod.WebSocketServer;

        if (options.server) {
            const httpServer = options.server;
            const wss = new WebSocketServerCtor({
                server: httpServer,
                path: options.path,
            });
            this.wss = wss;

            const addr = httpServer.address();
            if (addr && typeof addr === 'object') {
                this._port = addr.port;
            }

            wss.on('connection', (ws: WsSocket, req: IncomingMessage) => {
                const connId = this.nextConnId++;
                this.connectionUrls.set(connId, req?.url ?? '/');
                this.onConnectionRequest?.(connId, req);
                this.registerSocket(connId, ws);
            });
            return Promise.resolve();
        }

        return new Promise<void>((resolve, reject) => {
            const wss = new WebSocketServerCtor({
                host: options.host ?? '127.0.0.1',
                port: options.port ?? 8080,
                path: options.path,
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

            wss.on('connection', (ws: WsSocket, req: IncomingMessage) => {
                const connId = this.nextConnId++;
                this.connectionUrls.set(connId, req?.url ?? '/');
                this.onConnectionRequest?.(connId, req);
                this.registerSocket(connId, ws);
            });
        });
    }

    public stop(): void {
        for (const [connId, managed] of Array.from(this.clients.entries())) {
            clearDrainTimer(managed);
            managed.pendingUnreliable = null;
            this.clients.delete(connId);
            this.connectionUrls.delete(connId);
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
        this.connectionUrls.delete(connId);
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
    public attachRawSocketForTest(connId: number, ws: any): void {
        this.registerSocket(connId, ws);
    }

    private registerSocket(connId: number, ws: WsSocket): void {
        const managed: ManagedSocket = {
            ws,
            pendingUnreliable: null,
            coalescedCount: 0,
            drainTimer: null,
        };
        this.clients.set(connId, managed);

        ws.on('message', (raw: RawData, isBinary: boolean) => {
            this.onMessage(connId, normalizeNodeRawData(raw, isBinary));
        });

        ws.on('close', (_code: number, reasonBuf: Buffer) => {
            if (!this.clients.has(connId)) return;
            clearDrainTimer(managed);
            managed.pendingUnreliable = null;
            this.clients.delete(connId);
            this.connectionUrls.delete(connId);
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
        const BrowserWs = getBrowserWebSocketCtor();
        if (BrowserWs) {
            return this.connectBrowser(BrowserWs, options.url);
        }
        return this.connectNode(options.url);
    }

    private connectBrowser(BrowserWs: BrowserWebSocketConstructor, url: string): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const ws = new BrowserWs(url);
            ws.binaryType = 'arraybuffer';

            const managed: ManagedSocket = {
                ws,
                pendingUnreliable: null,
                coalescedCount: 0,
                drainTimer: null,
            };
            this.managed = managed;

            let settled = false;
            let opened = false;

            ws.addEventListener('open', () => {
                if (this.managed !== managed) return;
                if (!settled) {
                    settled = true;
                    opened = true;
                    this.onConnected();
                    resolve();
                }
            });

            ws.addEventListener('message', (ev: any) => {
                if (this.managed !== managed) return;
                const payload = ev?.data;
                if (typeof payload === 'string') {
                    this.onMessage(payload);
                } else if (payload instanceof ArrayBuffer) {
                    this.onMessage(new Uint8Array(payload));
                } else if (ArrayBuffer.isView(payload)) {
                    this.onMessage(
                        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
                    );
                } else if (payload && typeof payload.arrayBuffer === 'function') {
                    void payload.arrayBuffer().then((buf: ArrayBuffer) => {
                        if (this.managed !== managed) return;
                        this.onMessage(new Uint8Array(buf));
                    });
                }
            });

            ws.addEventListener('close', (ev: any) => {
                clearDrainTimer(managed);
                managed.pendingUnreliable = null;
                const isActiveManaged = this.managed === managed;
                if (isActiveManaged) {
                    this.managed = null;
                }
                const reason =
                    typeof ev?.reason === 'string' && ev.reason.length > 0 ? ev.reason : 'CLOSED';
                if (!settled) {
                    settled = true;
                    reject(new Error(`WebSocket closed before open: ${reason}`));
                } else if (isActiveManaged && opened) {
                    this.onDisconnected(reason);
                }
            });

            ws.addEventListener('error', () => {
                if (!settled) {
                    settled = true;
                    clearDrainTimer(managed);
                    if (this.managed === managed) {
                        this.managed = null;
                    }
                    reject(new Error(`WebSocket connection failed: ${url}`));
                }
            });
        });
    }

    private connectNode(url: string): Promise<void> {
        const wsMod = loadNodeWs() as any;
        const NodeWebSocketCtor: new (u: string) => WsSocket =
            wsMod.default ?? wsMod.WebSocket ?? wsMod;

        return new Promise<void>((resolve, reject) => {
            const ws = new NodeWebSocketCtor(url);
            const managed: ManagedSocket = {
                ws,
                pendingUnreliable: null,
                coalescedCount: 0,
                drainTimer: null,
            };
            this.managed = managed;

            let settled = false;
            let opened = false;

            ws.once('open', () => {
                if (this.managed !== managed) return;
                settled = true;
                opened = true;
                this.onConnected();
                resolve();
            });

            ws.on('message', (raw: RawData, isBinary: boolean) => {
                if (this.managed !== managed) return;
                this.onMessage(normalizeNodeRawData(raw, isBinary));
            });

            ws.on('close', (_code: number, reasonBuf: Buffer) => {
                clearDrainTimer(managed);
                managed.pendingUnreliable = null;
                const isActiveManaged = this.managed === managed;
                if (isActiveManaged) {
                    this.managed = null;
                }
                const reason = reasonBuf && reasonBuf.length > 0 ? reasonBuf.toString('utf8') : 'CLOSED';
                if (!settled) {
                    settled = true;
                    reject(new Error(`WebSocket closed before open: ${reason}`));
                } else if (isActiveManaged && opened) {
                    this.onDisconnected(reason);
                }
            });

            ws.on('error', (err: Error) => {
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
