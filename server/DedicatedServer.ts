/**
 * Multi-Room Authoritative Node.js Dedicated Server for Archero Co-op (Spec §9).
 *
 * Hosts:
 * - `HeadlessEngineHost` running fixed-rate authoritative 30Hz ticks
 * - Single shared HTTP + WebSocket port (default `8788`) serving:
 *   - `GET /health` JSON with CORS (`Access-Control-Allow-Origin: *`)
 *   - `ws://<host>:<port>/?room=<optional>` real WebSocket connections via `WebSocketTransportServer`
 * - `RoomManager` supporting explicit `?room=xxx` joins or auto-matchmaking (`maxPlayersPerRoom = 4`)
 *   with automatic `worldOriginOffset = [worldIndex * 5000, 0, 0]` spatial isolation per room.
 */

import http from 'node:http';
import { URL } from 'node:url';
import { WebSocketTransportServer } from '../assets/Script/sync/driver/WebSocketTransport';
import {
    ArcheroDedicatedRoom,
    RoomHealthStats,
    RoomTransportAdapter,
} from './ArcheroDedicatedRoom';
import {
    HeadlessEngineHost,
    HeadlessHostDiagnostics,
    HeadlessHostMode,
} from './headless/HeadlessEngineHost';

export interface DedicatedServerOptions {
    host?: string;
    port?: number;
    tickHz?: number;
    maxPlayersPerRoom?: number;
    initialMonsterCount?: number;
    autoRespawnWave?: boolean;
    buildDir?: string;
}

export interface DedicatedServerHealth {
    ok: boolean;
    headlessMode: HeadlessHostMode;
    tickHz: number;
    activeConnections: number;
    worldTicks: number;
    uptimeMs: number;
    rooms: RoomHealthStats[];
    host: HeadlessHostDiagnostics;
}

export interface DedicatedServerStartResult {
    host: string;
    port: number;
    wsUrl: string;
    healthUrl: string;
}

export class DedicatedServer {
    public readonly hostAddr: string;
    public readonly configuredPort: number;
    public readonly tickHz: number;
    public readonly maxPlayersPerRoom: number;
    public readonly headlessHost: HeadlessEngineHost;
    public readonly wsTransport: WebSocketTransportServer;

    private readonly initialMonsterCount: number;
    private readonly autoRespawnWave: boolean;

    private readonly rooms = new Map<string, ArcheroDedicatedRoom>();
    private readonly connToRoom = new Map<number, ArcheroDedicatedRoom>();

    private httpServer: http.Server | null = null;
    private _boundPort: number = 0;
    private _startedAtMs: number = 0;
    private nextWorldIndex: number = 0;
    private autoRoomSeq: number = 1;
    private _running: boolean = false;

    constructor(opts: DedicatedServerOptions = {}) {
        this.hostAddr = opts.host ?? '0.0.0.0';
        this.configuredPort = opts.port ?? 8788;
        this.tickHz = Math.max(5, Math.min(120, Math.floor(opts.tickHz ?? 30)));
        this.maxPlayersPerRoom = Math.max(1, Math.min(8, Math.floor(opts.maxPlayersPerRoom ?? 4)));
        this.initialMonsterCount = opts.initialMonsterCount ?? 3;
        this.autoRespawnWave = opts.autoRespawnWave ?? true;

        this.headlessHost = new HeadlessEngineHost({
            buildDir: opts.buildDir,
            tickHz: this.tickHz,
        });
        this.wsTransport = new WebSocketTransportServer();
        this.bindTransportRouter();
    }

    public get port(): number {
        return this._boundPort;
    }

    public get isRunning(): boolean {
        return this._running;
    }

    public getRoom(roomId: string): ArcheroDedicatedRoom | undefined {
        return this.rooms.get(roomId);
    }

    public getAllRooms(): ArcheroDedicatedRoom[] {
        return Array.from(this.rooms.values());
    }

    public getRoomForConnection(connId: number): ArcheroDedicatedRoom | undefined {
        return this.connToRoom.get(connId);
    }

    public getHealth(): DedicatedServerHealth {
        const roomStats: RoomHealthStats[] = [];
        let totalWorldTicks = 0;
        for (const room of this.rooms.values()) {
            const st = room.getStats();
            roomStats.push(st);
            totalWorldTicks += st.worldTick;
        }
        const hostDiag = this.headlessHost.getDiagnostics();
        return {
            ok: this._running,
            headlessMode: hostDiag.mode,
            tickHz: this.tickHz,
            activeConnections: this.wsTransport.activeConnectionCount,
            worldTicks: totalWorldTicks,
            uptimeMs: this._startedAtMs > 0 ? Math.max(0, Date.now() - this._startedAtMs) : 0,
            rooms: roomStats,
            host: hostDiag,
        };
    }

    public async start(): Promise<DedicatedServerStartResult> {
        if (this._running) {
            return {
                host: this.hostAddr,
                port: this._boundPort,
                wsUrl: `ws://${this.hostAddr === '0.0.0.0' ? '127.0.0.1' : this.hostAddr}:${this._boundPort}`,
                healthUrl: `http://${this.hostAddr === '0.0.0.0' ? '127.0.0.1' : this.hostAddr}:${this._boundPort}/health`,
            };
        }

        // 1. Bootstrap Headless Cocos Host (dom-shim, fs-asset-loader, Empty GFX, CPU skeletal, Director bypass)
        await this.headlessHost.bootstrap();

        // 2. Create shared HTTP server (/health with CORS + WS upgrade on exact same port)
        const httpServer = http.createServer((req, res) => {
            this.handleHttpRequest(req, res);
        });
        this.httpServer = httpServer;

        await new Promise<void>((resolve, reject) => {
            httpServer.once('error', reject);
            httpServer.listen(this.configuredPort, this.hostAddr, () => {
                httpServer.off('error', reject);
                const addr = httpServer.address();
                if (addr && typeof addr === 'object') {
                    this._boundPort = addr.port;
                } else {
                    this._boundPort = this.configuredPort;
                }
                resolve();
            });
        });

        // 3. Attach WebSocketTransportServer to the listening HTTP server
        await this.wsTransport.start({ server: httpServer });

        this._startedAtMs = Date.now();
        this._running = true;

        // 4. Start high-precision 30Hz headless server tick loop
        this.headlessHost.startLoop((dtSec: number) => {
            this.stepAllRooms(dtSec);
        });

        const displayHost = this.hostAddr === '0.0.0.0' ? '127.0.0.1' : this.hostAddr;
        return {
            host: this.hostAddr,
            port: this._boundPort,
            wsUrl: `ws://${displayHost}:${this._boundPort}`,
            healthUrl: `http://${displayHost}:${this._boundPort}/health`,
        };
    }

    public async stop(): Promise<void> {
        if (!this._running && !this.httpServer) return;
        this._running = false;

        this.headlessHost.shutdown();
        this.wsTransport.stop();

        this.connToRoom.clear();
        this.rooms.clear();

        if (this.httpServer) {
            const srv = this.httpServer;
            this.httpServer = null;
            await new Promise<void>((resolve) => {
                srv.close(() => resolve());
            });
        }
        this._boundPort = 0;
    }

    /** Manually steps all rooms once (useful for deterministic testing). */
    public stepAllRooms(dtSec: number): void {
        for (const room of this.rooms.values()) {
            room.stepTick(dtSec);
        }
    }

    // ── HTTP /health & CORS handler ──────────────────────────────────────────

    private handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
        const corsHeaders: Record<string, string> = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Cache-Control': 'no-store',
        };

        if (req.method === 'OPTIONS') {
            res.writeHead(204, corsHeaders);
            res.end();
            return;
        }

        const parsedPath = (req.url ?? '/').split('?')[0];
        if (req.method === 'GET' && (parsedPath === '/health' || parsedPath === '/')) {
            const body = JSON.stringify(this.getHealth(), null, 2);
            res.writeHead(200, {
                ...corsHeaders,
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': Buffer.byteLength(body, 'utf8'),
            });
            res.end(body);
            return;
        }

        res.writeHead(404, {
            ...corsHeaders,
            'Content-Type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
    }

    // ── RoomManager & WebSocket Routing ──────────────────────────────────────

    private bindTransportRouter(): void {
        this.wsTransport.onConnect = (connId: number) => {
            const reqUrl = this.wsTransport.getConnectionUrl(connId);
            const requestedRoomId = this.extractRequestedRoomId(reqUrl);
            const room = this.assignRoomForConnection(requestedRoomId);
            if (!room) {
                this.wsTransport.disconnect(connId, 'ROOM_FULL');
                return;
            }
            this.connToRoom.set(connId, room);
            room.addConnection(connId);
        };

        this.wsTransport.onMessage = (connId: number, data: string | Uint8Array) => {
            const room = this.connToRoom.get(connId);
            if (!room) return;
            room.handleMessage(connId, data);
        };

        this.wsTransport.onDisconnect = (connId: number, reason: string) => {
            const room = this.connToRoom.get(connId);
            if (!room) return;
            this.connToRoom.delete(connId);
            room.removeConnection(connId, reason);
        };
    }

    private extractRequestedRoomId(reqUrl: string): string | null {
        try {
            const parsed = new URL(reqUrl || '/', 'http://localhost');
            const raw = parsed.searchParams.get('room');
            if (!raw) return null;
            const trimmed = raw.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
            return trimmed.length > 0 ? trimmed : null;
        } catch {
            return null;
        }
    }

    private assignRoomForConnection(requestedRoomId: string | null): ArcheroDedicatedRoom | null {
        if (requestedRoomId) {
            const existing = this.rooms.get(requestedRoomId);
            if (existing) {
                return existing.isFull ? null : existing;
            }
            return this.createRoom(requestedRoomId);
        }

        // Auto-matchmake into the first active room with available player slots
        for (const room of this.rooms.values()) {
            if (!room.isFull) {
                return room;
            }
        }

        const autoId = `room-${this.autoRoomSeq++}`;
        return this.createRoom(autoId);
    }

    private createRoom(roomId: string): ArcheroDedicatedRoom {
        const worldIndex = this.nextWorldIndex++;
        const adapter = new RoomTransportAdapter(
            (connId, data, reliability) => {
                this.wsTransport.send(connId, data, reliability);
            },
            (connId, reason) => {
                this.wsTransport.disconnect(connId, reason);
            }
        );

        const room = new ArcheroDedicatedRoom({
            roomId,
            worldIndex,
            maxPlayers: this.maxPlayersPerRoom,
            initialMonsterCount: this.initialMonsterCount,
            autoRespawnWave: this.autoRespawnWave,
            transport: adapter,
        });

        // Attach room root to headless director scene if present
        const scene = this.headlessHost.cc?.director?.getScene?.();
        if (scene && typeof scene.addChild === 'function') {
            scene.addChild(room.rootNode);
        }

        this.rooms.set(roomId, room);
        return room;
    }
}
