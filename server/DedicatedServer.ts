/**
 * 面向弓箭传说多人合作的多房间权威 Node.js 专用服务器（Spec §9）。
 *
 * 托管内容：
 * - 运行固定 30Hz 权威 tick 的 `HeadlessEngineHost`
 * - 单一共享 HTTP + WebSocket 端口（默认 `8788`），提供：
 *   - 支持 CORS（`Access-Control-Allow-Origin: *`）的 `GET /health` JSON 接口
 *   - 基于 `WebSocketTransportServer` 的真实 WebSocket 连接（`ws://<host>:<port>/?room=<optional>`）
 * - 支持显式 `?room=xxx` 加入或自动匹配（`maxPlayersPerRoom = 4`）的 `RoomManager`，
 *   并按房间自动设置 `worldOriginOffset = [worldIndex * 5000, 0, 0]` 实现空间隔离。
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

        // 1. 启动无头 Cocos 宿主（dom-shim、fs-asset-loader、Empty GFX、CPU 骨骼、跳过渲染提交）
        await this.headlessHost.bootstrap();

        // 2. 创建共享 HTTP 服务（同端口提供带 CORS 的 /health 接口与 WebSocket 升级）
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

        // 3. 将 WebSocketTransportServer 挂载到已监听的 HTTP 服务器
        await this.wsTransport.start({ server: httpServer });

        this._startedAtMs = Date.now();
        this._running = true;

        // 4. 启动高精度 30Hz 无头服务端主循环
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

    /** 手动推进全部房间一帧（便于确定性测试）。 */
    public stepAllRooms(dtSec: number): void {
        for (const room of this.rooms.values()) {
            room.stepTick(dtSec);
        }
    }

    // ── HTTP /health 与 CORS 处理 ────────────────────────────────────────────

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

    // ── 房间管理与 WebSocket 路由 ────────────────────────────────────────────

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

        // 自动匹配进入首个仍有空位的活跃房间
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

        // 若无头 director 场景存在，则将房间根节点挂载到该场景
        const scene = this.headlessHost.cc?.director?.getScene?.();
        if (scene && typeof scene.addChild === 'function') {
            scene.addChild(room.rootNode);
        }

        this.rooms.set(roomId, room);
        return room;
    }
}
