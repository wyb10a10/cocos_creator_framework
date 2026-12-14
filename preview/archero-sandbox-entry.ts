/**
 * Browser entry point for the Live Archero Multiplayer Sandbox.
 *
 * Supports two seamlessly switchable live modes running the EXACT production TypeScript stack:
 * 1. **Local 3-Pane Lab (Loopback)**: 1 Server + 2 Clients side-by-side with weak-network sliders.
 * 2. **Live Dedicated Server (WebSocket Co-op)**: connects via real `WebSocketTransportClient` +
 *    `BinaryCodec` + `ClientNetDriver` to the standalone Node.js Dedicated Server (`ws://<host>:8788`),
 *    letting multiple browser tabs / LAN players control distinct colored heroes together in real time.
 */

import { Node } from 'cc';
import {
    ArcheroRoomController,
    ArcheroTelemetry,
    createArcheroClientPrefab,
    createDefaultArcheroArena,
    RenderHeroSnapshot,
    RenderMonsterSnapshot,
    RenderProjectileSnapshot,
    VisualBurstEffect,
    WorldRenderSnapshot,
} from '../assets/Script/example/archero/ArcheroRoomController';
import { AimTargetCandidate, ArcheroHero } from '../assets/Script/example/archero/ArcheroHero';
import { ArcheroMonster } from '../assets/Script/example/archero/ArcheroMonster';
import { CocosPrefabSpawner } from '../assets/Script/sync/cocos/CocosPrefabSpawner';
import { NetIdentity } from '../assets/Script/sync/cocos/NetIdentity';
import { CharacterMovementSync } from '../assets/Script/sync/components/CharacterMovementSync';
import { ProjectileSyncManager } from '../assets/Script/sync/components/ProjectileSyncManager';
import { BinaryCodec } from '../assets/Script/sync/core/codecs/BinaryCodec';
import { ICodec, NetPacket } from '../assets/Script/sync/core/PacketTypes';
import { ClientNetDriver } from '../assets/Script/sync/driver/ClientNetDriver';
import { NetMode } from '../assets/Script/sync/driver/INetEntity';
import { NetWorld } from '../assets/Script/sync/driver/NetWorld';
import { WebSocketTransportClient } from '../assets/Script/sync/driver/WebSocketTransport';
import { ArenaCollision } from '../assets/Script/sync/movement/ArenaCollision';
import { MoveMode, yawDegToDir } from '../assets/Script/sync/movement/KinematicMover';
import { ProjectileHitEvent } from '../assets/Script/sync/movement/ProjectileSimulator';

interface TrailPoint {
    x: number;
    z: number;
}

class PaneTrailTracker {
    private readonly trails = new Map<number, TrailPoint[]>();

    public update(projectiles: ReadonlyArray<RenderProjectileSnapshot>): void {
        const alive = new Set<number>();
        for (let i = 0; i < projectiles.length; i++) {
            const p = projectiles[i];
            alive.add(p.bulletId);
            let list = this.trails.get(p.bulletId);
            if (!list) {
                list = [];
                this.trails.set(p.bulletId, list);
            }
            const last = list[list.length - 1];
            if (!last || Math.hypot(last.x - p.visualX, last.z - p.visualZ) > 0.08) {
                list.push({ x: p.visualX, z: p.visualZ });
                if (list.length > 9) {
                    list.shift();
                }
            }
        }
        for (const id of Array.from(this.trails.keys())) {
            if (!alive.has(id)) {
                this.trails.delete(id);
            }
        }
    }

    public getTrail(bulletId: number): ReadonlyArray<TrailPoint> {
        return this.trails.get(bulletId) ?? [];
    }

    public clear(): void {
        this.trails.clear();
    }
}

class LiveMeteredBinaryCodec implements ICodec {
    public readonly isBinary = true;
    private readonly inner = new BinaryCodec();
    public readonly maxPacketBytes: number = this.inner.maxPacketBytes;
    private readonly samples: Array<{ timeMs: number; bytes: number }> = [];

    public encodePacket(pkt: NetPacket): Uint8Array {
        const bytes = this.inner.encodePacket(pkt);
        this.record(bytes.byteLength);
        return bytes;
    }

    public decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket {
        const len =
            typeof raw === 'string'
                ? raw.length
                : raw instanceof Uint8Array
                  ? raw.byteLength
                  : raw.byteLength;
        this.record(len);
        return this.inner.decodePacket(raw);
    }

    public getBytesPerSec(): number {
        const now = Date.now();
        const cutoff = now - 1000;
        while (this.samples.length > 0 && this.samples[0].timeMs < cutoff) {
            this.samples.shift();
        }
        let sum = 0;
        for (let i = 0; i < this.samples.length; i++) {
            sum += this.samples[i].bytes;
        }
        return sum;
    }

    private record(bytes: number): void {
        const now = Date.now();
        this.samples.push({ timeMs: now, bytes });
        const cutoff = now - 1000;
        while (this.samples.length > 0 && this.samples[0].timeMs < cutoff) {
            this.samples.shift();
        }
    }
}

export type SandboxMode = 'loopback' | 'live';

export interface ArcheroSandboxHandle {
    readonly room: ArcheroRoomController;
    getMode(): SandboxMode;
    setMode(mode: SandboxMode): void;
    stepFrame(dtSec: number): void;
    getTelemetry(): ArcheroTelemetry;
    destroy(): void;
}

const ANIM_BADGE_COLORS: Record<string, { bg: string; fg: string }> = {
    idle: { bg: 'rgba(100, 116, 139, 0.85)', fg: '#e2e8f0' },
    running: { bg: 'rgba(14, 165, 233, 0.88)', fg: '#f0f9ff' },
    idleAim: { bg: 'rgba(245, 158, 11, 0.92)', fg: '#0f172a' },
    walkAim: { bg: 'rgba(168, 85, 247, 0.9)', fg: '#faf5ff' },
};

const PLAYER_SLOT_COLORS: ReadonlyArray<string> = [
    '#0ea5e9', // P1 Cyan
    '#10b981', // P2 Emerald
    '#a855f7', // P3 Violet
    '#f59e0b', // P4 Amber
    '#ec4899', // P5 Pink
    '#14b8a6', // P6 Teal
];

/**
 * Self-contained real WebSocket co-op client session connecting to the standalone Node.js
 * `DedicatedServer` with `WebSocketTransportClient` + `BinaryCodec` + `ClientNetDriver`.
 */
class LiveCoopClientSession {
    public readonly arena: ArenaCollision;
    public readonly codec = new LiveMeteredBinaryCodec();
    public readonly world: NetWorld;
    public readonly rootNode: Node;
    public readonly spawner: CocosPrefabSpawner;
    public readonly transport: WebSocketTransportClient;
    public readonly driver: ClientNetDriver;
    public readonly effects: VisualBurstEffect[] = [];

    public status: 'disconnected' | 'connecting' | 'connected' | 'error' = 'disconnected';
    public statusDetail: string = 'Disconnected';
    public lastHealth: any = null;

    private dirX: number = 0;
    private dirZ: number = 0;
    private pendingUpgrades: {
        front: number;
        diag: number;
        bounce: number;
        pierce: number;
    } | null = null;
    private upgradesAppliedToHeroNetId: number = 0;
    private connectGen: number = 0;

    public onStatusChange?: () => void;

    constructor(arena: ArenaCollision) {
        this.arena = arena;
        this.world = new NetWorld({ mode: NetMode.Client });
        this.rootNode = new Node('LiveCoopClientRoot');
        this.spawner = new CocosPrefabSpawner(this.rootNode, (key) =>
            Promise.resolve(
                createArcheroClientPrefab(key, this.arena, (hit: ProjectileHitEvent) => {
                    this.pushEffect({
                        kind: 'hit',
                        x: hit.hitX,
                        z: hit.hitZ,
                        ageSec: 0,
                        durationSec: 0.28,
                        damage: hit.damage,
                    });
                })
            )
        );
        this.transport = new WebSocketTransportClient();
        this.driver = new ClientNetDriver(this.world, this.transport, this.spawner, {
            codec: this.codec,
            onHandshakeAccepted: (connId) => {
                this.status = 'connected';
                this.statusDetail = `Connected · Conn #${connId}`;
                this.upgradesAppliedToHeroNetId = 0;
                this.onStatusChange?.();
            },
            onHandshakeRejected: (reason) => {
                this.status = 'error';
                this.statusDetail = `Rejected: ${reason}`;
                this.onStatusChange?.();
            },
            onDisconnected: (reason) => {
                this.status = 'disconnected';
                this.statusDetail = reason === 'CLIENT_DISCONNECTED' ? 'Disconnected' : `Closed (${reason})`;
                this.effects.length = 0;
                this.upgradesAppliedToHeroNetId = 0;
                this.onStatusChange?.();
            },
        });
    }

    public async connect(wsUrl: string, roomId: string): Promise<void> {
        this.disconnect();
        const gen = ++this.connectGen;
        this.status = 'connecting';
        this.statusDetail = 'Connecting...';
        this.onStatusChange?.();

        let targetUrl = wsUrl.trim();
        if (roomId.trim().length > 0) {
            const sep = targetUrl.includes('?') ? '&' : '?';
            targetUrl = `${targetUrl}${sep}room=${encodeURIComponent(roomId.trim())}`;
        }

        try {
            await this.driver.connect({ url: targetUrl });
        } catch (err: any) {
            if (gen !== this.connectGen) return;
            this.status = 'error';
            this.statusDetail = err?.message ? `Error: ${err.message}` : 'Connection failed';
            this.onStatusChange?.();
        }
    }

    public disconnect(): void {
        this.connectGen++;
        if (this.driver.isConnected || this.status === 'connecting') {
            this.driver.disconnect();
        }
        this.status = 'disconnected';
        this.statusDetail = 'Disconnected';
        this.effects.length = 0;
        this.upgradesAppliedToHeroNetId = 0;
        this.onStatusChange?.();
    }

    public setInput(dirX: number, dirZ: number, dash: boolean): void {
        this.dirX = dirX;
        this.dirZ = dirZ;
        const localHero = this.getLocalHero();
        if (!localHero) return;
        localHero.setMoveInput(dirX, dirZ);
        if (dash) {
            localHero.triggerDash();
        }
    }

    public setUpgrades(front: number, diag: number, bounce: number, pierce: number): void {
        this.pendingUpgrades = { front, diag, bounce, pierce };
        const localHero = this.getLocalHero();
        if (localHero) {
            localHero.setUpgradeRpc(front, diag, bounce, pierce);
            this.upgradesAppliedToHeroNetId = localHero.netIdentity?.netId ?? 0;
        }
    }

    public getLocalHero(): ArcheroHero | null {
        for (const entity of this.world.getAllEntities()) {
            const h = (entity as NetIdentity).node?.getComponent(ArcheroHero);
            if (h && h.isLocalPlayer) return h;
        }
        return null;
    }

    public step(dtSec: number): void {
        if (!Number.isFinite(dtSec) || dtSec <= 0) return;
        const clampedDt = Math.min(0.05, dtSec);

        if (this.driver.isHandshaked) {
            const candidates: AimTargetCandidate[] = [];
            let localHero: ArcheroHero | null = null;

            for (const entity of this.world.getAllEntities()) {
                const id = entity as NetIdentity;
                const node = id.node;
                if (!node || !node.isValid) continue;

                const m = node.getComponent(ArcheroMonster);
                if (m && m.isAlive && m.hp > 0) {
                    const mv = node.getComponent(CharacterMovementSync);
                    if (mv) {
                        const p = mv.getLogicalPosition();
                        candidates.push({ netId: id.netId, x: p.x, z: p.z, alive: true });
                    }
                }

                const h = node.getComponent(ArcheroHero);
                if (h && h.isLocalPlayer) {
                    localHero = h;
                }
            }

            if (localHero) {
                localHero.setMoveInput(this.dirX, this.dirZ);
                localHero.updateLocalInputAndAim(candidates, this.arena);

                // Sync current skill toggles once the local hero spawns on a newly joined server
                const heroNetId = localHero.netIdentity?.netId ?? 0;
                if (this.pendingUpgrades && heroNetId > 0 && this.upgradesAppliedToHeroNetId !== heroNetId) {
                    const u = this.pendingUpgrades;
                    localHero.setUpgradeRpc(u.front, u.diag, u.bounce, u.pierce);
                    this.upgradesAppliedToHeroNetId = heroNetId;
                }
            }

            for (const entity of this.world.getAllEntities()) {
                const id = entity as NetIdentity;
                const node = id.node;
                if (!node || !node.isValid) continue;
                node.getComponent(CharacterMovementSync)?.stepSimulation(clampedDt);
                node.getComponent(ProjectileSyncManager)?.stepSimulation(clampedDt);
            }

            this.driver.tick(clampedDt * 1000);
        }

        for (let i = this.effects.length - 1; i >= 0; i--) {
            this.effects[i].ageSec += clampedDt;
            if (this.effects[i].ageSec >= this.effects[i].durationSec) {
                this.effects.splice(i, 1);
            }
        }
    }

    public getRenderSnapshot(): WorldRenderSnapshot {
        const heroes: RenderHeroSnapshot[] = [];
        const monsters: RenderMonsterSnapshot[] = [];
        const projectiles: RenderProjectileSnapshot[] = [];

        for (const entity of this.world.getAllEntities()) {
            const id = entity as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;

            const hero = node.getComponent(ArcheroHero);
            if (hero) {
                const move = node.getComponent(CharacterMovementSync);
                const logical = move?.getLogicalPosition() ?? { x: 0, y: 0, z: 0 };
                const visual = move?.getVisualPosition() ?? logical;
                const auth = move?.getAuthoritativePosition() ?? logical;
                heroes.push({
                    netId: id.netId,
                    ownerConnId: id.ownerConnId,
                    playerSlot: hero.playerSlot || 1,
                    isLocal: move?.isLocalPlayer ?? false,
                    logicalX: logical.x,
                    logicalZ: logical.z,
                    visualX: visual.x,
                    visualZ: visual.z,
                    authX: auth.x,
                    authZ: auth.z,
                    yaw: move?.getYaw() ?? 0,
                    radius: move?.radius ?? 0.45,
                    hp: hero.hp,
                    maxHp: hero.maxHp,
                    animState: move?.currentAnimState ?? 'idle',
                    moveMode: move?.getMoveMode() ?? MoveMode.Idle,
                    controlEpoch: move?.getControlEpoch() ?? 1,
                    lockedTargetNetId: hero.lockedTargetNetId,
                    reconcileCount: move?.reconcileCount ?? 0,
                    visualOffsetMag: move
                        ? Math.hypot(move.visualErrorOffsetX, move.visualErrorOffsetZ)
                        : 0,
                    frontArrows: hero.frontArrows,
                    diagonalArrows: hero.diagonalArrows,
                    wallBounces: hero.wallBounces,
                    pierceCount: hero.pierceCount,
                });
                continue;
            }

            const monster = node.getComponent(ArcheroMonster);
            if (monster) {
                const move = node.getComponent(CharacterMovementSync);
                const pos = move?.getLogicalPosition() ?? { x: 0, y: 0, z: 0 };
                monsters.push({
                    netId: id.netId,
                    x: pos.x,
                    z: pos.z,
                    yaw: move?.getYaw() ?? 0,
                    radius: move?.radius ?? 0.48,
                    hp: monster.hp,
                    maxHp: monster.maxHp,
                    isAlive: monster.isAlive,
                    animState: move?.currentAnimState ?? 'idle',
                    waypoints: [],
                });
                continue;
            }

            const projMgr = node.getComponent(ProjectileSyncManager);
            if (projMgr) {
                const active = projMgr.getActiveProjectiles();
                const remSec = projMgr.getSimulator().remainingAccumSec;
                for (let i = 0; i < active.length; i++) {
                    const p = active[i];
                    projectiles.push({
                        bulletId: p.bulletId,
                        logicalX: p.posX,
                        logicalZ: p.posZ,
                        visualX: p.posX + p.visualOffsetX + p.velX * remSec,
                        visualZ: p.posZ + p.visualOffsetZ + p.velZ * remSec,
                        velX: p.velX,
                        velZ: p.velZ,
                        radius: p.radius,
                        bouncesRemaining: p.bouncesRemaining,
                        pierceRemaining: p.pierceRemaining,
                    });
                }
            }
        }

        return {
            pane: 'client1',
            serverTick: this.world.worldTick,
            timeMs: this.driver.syncedServerTimeMs,
            heroes,
            monsters,
            projectiles,
            effects: this.effects,
        };
    }

    private pushEffect(effect: VisualBurstEffect): void {
        this.effects.push(effect);
        if (this.effects.length > 48) {
            this.effects.shift();
        }
    }
}

export async function mountArcheroSandbox(): Promise<ArcheroSandboxHandle> {
    const arena = createDefaultArcheroArena();
    const room = new ArcheroRoomController({
        clientCount: 2,
        serverTickHz: 30,
        initialMonsterCount: 3,
        autoRespawnWave: true,
        arena,
        networkSim: {
            latencyMs: 40, // 80ms RTT = 40ms one-way
            jitterMs: 15,
            packetLossRate: 0.05,
            seed: 20261214,
        },
    });

    await room.init();

    // Enable wall-bounce x2 by default so players immediately experience Archero ricochets
    room.setHeroUpgrades(0, {
        frontArrows: 1,
        diagonalArrows: 0,
        wallBounces: 2,
        pierceCount: 0,
    });

    let activeMode: SandboxMode = 'loopback';

    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc) {
        return {
            room,
            getMode: () => activeMode,
            setMode: (m) => {
                activeMode = m;
            },
            stepFrame: (dt: number) => room.step(dt),
            getTelemetry: () => room.getTelemetry(),
            destroy: () => {},
        };
    }

    const liveSession = new LiveCoopClientSession(arena);

    const c1Canvas = doc.getElementById('canvas-client1') as HTMLCanvasElement | null;
    const srvCanvas = doc.getElementById('canvas-server') as HTMLCanvasElement | null;
    const c2Canvas = doc.getElementById('canvas-client2') as HTMLCanvasElement | null;
    const liveCanvas = doc.getElementById('canvas-live') as HTMLCanvasElement | null;

    const trails = {
        client1: new PaneTrailTracker(),
        server: new PaneTrailTracker(),
        client2: new PaneTrailTracker(),
        live: new PaneTrailTracker(),
    };

    // ── Mode switch DOM elements ─────────────────────────────────────────────
    const btnModeLoopback = doc.getElementById('btn-mode-loopback');
    const btnModeLive = doc.getElementById('btn-mode-live');
    const loopbackNetControls = doc.getElementById('loopback-net-controls');
    const liveWsControls = doc.getElementById('live-ws-controls');
    const loopbackStage = doc.getElementById('loopback-stage');
    const liveStage = doc.getElementById('live-stage');
    const headerModePill = doc.getElementById('header-mode-pill');
    const headerSubtitle = doc.getElementById('header-subtitle');
    const btnSpawnWave = doc.getElementById('btn-spawn-wave');
    const btnKnockback = doc.getElementById('btn-knockback');
    const btnReset = doc.getElementById('btn-reset');

    const wsUrlInput = doc.getElementById('input-ws-url') as HTMLInputElement | null;
    const roomIdInput = doc.getElementById('input-room-id') as HTMLInputElement | null;
    const btnWsConnect = doc.getElementById('btn-ws-connect');
    const btnWsDisconnect = doc.getElementById('btn-ws-disconnect');
    const liveStatusPill = doc.getElementById('live-status-pill');

    const defaultHostname =
        (typeof window !== 'undefined' && window.location && window.location.hostname) || 'localhost';
    const defaultWsProto =
        typeof window !== 'undefined' && window.location && window.location.protocol === 'https:'
            ? 'wss'
            : 'ws';
    const defaultWsUrl = `${defaultWsProto}://${defaultHostname}:8788`;
    if (wsUrlInput && !wsUrlInput.value) {
        wsUrlInput.value = defaultWsUrl;
    }

    const updateLiveStatusBadge = (): void => {
        if (!liveStatusPill) return;
        liveStatusPill.textContent = liveSession.statusDetail;
        if (liveStatusPill.classList) {
            liveStatusPill.classList.remove('connected', 'error');
            if (liveSession.status === 'connected') {
                liveStatusPill.classList.add('connected');
            } else if (liveSession.status === 'error') {
                liveStatusPill.classList.add('error');
            }
        }
    };
    liveSession.onStatusChange = updateLiveStatusBadge;

    // ── Input state: Keyboard (WASD/Arrows + Space) + Virtual Joysticks ──────
    const pressedKeys = new Set<string>();
    let joyActive = false;
    let joyDirX = 0;
    let joyDirZ = 0;
    let pendingDash = false;

    const pushCombinedInput = (): void => {
        let kx = 0;
        let kz = 0;
        if (pressedKeys.has('KeyA') || pressedKeys.has('ArrowLeft')) kx -= 1;
        if (pressedKeys.has('KeyD') || pressedKeys.has('ArrowRight')) kx += 1;
        if (pressedKeys.has('KeyW') || pressedKeys.has('ArrowUp')) kz += 1;
        if (pressedKeys.has('KeyS') || pressedKeys.has('ArrowDown')) kz -= 1;

        let dirX = 0;
        let dirZ = 0;
        if (kx !== 0 || kz !== 0) {
            const len = Math.hypot(kx, kz);
            dirX = kx / len;
            dirZ = kz / len;
        } else if (joyActive) {
            dirX = joyDirX;
            dirZ = joyDirZ;
        }

        const dashNow = pendingDash;
        pendingDash = false;

        if (activeMode === 'live') {
            liveSession.setInput(dirX, dirZ, dashNow);
        } else {
            room.setLocalInput(0, dirX, dirZ, dashNow);
        }
    };

    const isEditableTarget = (target: EventTarget | null): boolean => {
        const tag = (target as HTMLElement | null)?.tagName;
        return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    };

    const onKeyDown = (e: KeyboardEvent): void => {
        if (isEditableTarget(e.target)) return;
        if (
            e.code === 'ArrowUp' ||
            e.code === 'ArrowDown' ||
            e.code === 'ArrowLeft' ||
            e.code === 'ArrowRight' ||
            e.code === 'Space'
        ) {
            e.preventDefault();
        }
        if (e.code === 'Space') {
            if (!e.repeat) {
                pendingDash = true;
                pushCombinedInput();
            }
            return;
        }
        pressedKeys.add(e.code);
        pushCombinedInput();
    };

    const onKeyUp = (e: KeyboardEvent): void => {
        if (pressedKeys.delete(e.code)) {
            pushCombinedInput();
        }
    };

    const onBlur = (): void => {
        pressedKeys.clear();
        joyActive = false;
        joyDirX = 0;
        joyDirZ = 0;
        pushCombinedInput();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    // ── Virtual Joystick & Direct Canvas Drag helper ─────────────────────────
    const JOY_RADIUS = 44;

    const bindJoystickWidget = (baseEl: HTMLElement | null, knobEl: HTMLElement | null): ((dx: number, dy: number) => void) => {
        const updateVisual = (dx: number, dy: number): void => {
            if (knobEl) {
                knobEl.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
            }
        };
        if (!baseEl) return updateVisual;

        let pointerId: number | null = null;
        const handlePointer = (clientX: number, clientY: number): void => {
            const rect = baseEl.getBoundingClientRect();
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            const dx = clientX - cx;
            const dy = clientY - cy;
            const dist = Math.hypot(dx, dy);
            const clampedDist = Math.min(JOY_RADIUS, dist);
            const nx = dist > 1e-4 ? dx / dist : 0;
            const ny = dist > 1e-4 ? dy / dist : 0;

            updateVisual(nx * clampedDist, ny * clampedDist);

            const mag = clampedDist / JOY_RADIUS;
            if (mag < 0.08) {
                joyDirX = 0;
                joyDirZ = 0;
            } else {
                joyDirX = nx * mag;
                joyDirZ = -ny * mag; // screen -Y is arena +Z (up)
            }
            joyActive = true;
            pushCombinedInput();
        };

        baseEl.addEventListener('pointerdown', (e: PointerEvent) => {
            e.preventDefault();
            pointerId = e.pointerId;
            baseEl.setPointerCapture?.(e.pointerId);
            handlePointer(e.clientX, e.clientY);
        });
        baseEl.addEventListener('pointermove', (e: PointerEvent) => {
            if (pointerId !== e.pointerId) return;
            handlePointer(e.clientX, e.clientY);
        });
        const endJoy = (e: PointerEvent): void => {
            if (pointerId !== e.pointerId) return;
            pointerId = null;
            joyActive = false;
            joyDirX = 0;
            joyDirZ = 0;
            updateVisual(0, 0);
            pushCombinedInput();
        };
        baseEl.addEventListener('pointerup', endJoy);
        baseEl.addEventListener('pointercancel', endJoy);
        return updateVisual;
    };

    const bindCanvasDrag = (
        canvasEl: HTMLCanvasElement | null,
        updateKnob: (dx: number, dy: number) => void
    ): void => {
        if (!canvasEl) return;
        let pointerId: number | null = null;
        let anchorX = 0;
        let anchorY = 0;
        canvasEl.addEventListener('pointerdown', (e: PointerEvent) => {
            pointerId = e.pointerId;
            anchorX = e.clientX;
            anchorY = e.clientY;
            canvasEl.setPointerCapture?.(e.pointerId);
        });
        canvasEl.addEventListener('pointermove', (e: PointerEvent) => {
            if (pointerId !== e.pointerId) return;
            const dx = e.clientX - anchorX;
            const dy = e.clientY - anchorY;
            const dist = Math.hypot(dx, dy);
            if (dist < 6) {
                joyDirX = 0;
                joyDirZ = 0;
            } else {
                const mag = Math.min(1, dist / 52);
                joyDirX = (dx / dist) * mag;
                joyDirZ = (-dy / dist) * mag;
                updateKnob((dx / dist) * mag * JOY_RADIUS, (dy / dist) * mag * JOY_RADIUS);
            }
            joyActive = true;
            pushCombinedInput();
        });
        const endDrag = (e: PointerEvent): void => {
            if (pointerId !== e.pointerId) return;
            pointerId = null;
            joyActive = false;
            joyDirX = 0;
            joyDirZ = 0;
            updateKnob(0, 0);
            pushCombinedInput();
        };
        canvasEl.addEventListener('pointerup', endDrag);
        canvasEl.addEventListener('pointercancel', endDrag);
    };

    const updateLoopbackKnob = bindJoystickWidget(
        doc.getElementById('virtual-joystick'),
        doc.getElementById('joystick-knob')
    );
    const updateLiveKnob = bindJoystickWidget(
        doc.getElementById('virtual-joystick-live'),
        doc.getElementById('joystick-knob-live')
    );
    bindCanvasDrag(c1Canvas, updateLoopbackKnob);
    bindCanvasDrag(liveCanvas, updateLiveKnob);

    // ── Control Bar bindings ─────────────────────────────────────────────────
    const rttSlider = doc.getElementById('slider-rtt') as HTMLInputElement | null;
    const jitterSlider = doc.getElementById('slider-jitter') as HTMLInputElement | null;
    const lossSlider = doc.getElementById('slider-loss') as HTMLInputElement | null;
    const rttVal = doc.getElementById('val-rtt');
    const jitterVal = doc.getElementById('val-jitter');
    const lossVal = doc.getElementById('val-loss');

    const syncNetConfig = (): void => {
        const rttMs = Number(rttSlider?.value ?? 80);
        const jitterMs = Number(jitterSlider?.value ?? 15);
        const lossPct = Number(lossSlider?.value ?? 5);
        if (rttVal) rttVal.textContent = `${rttMs} ms`;
        if (jitterVal) jitterVal.textContent = `${jitterMs} ms`;
        if (lossVal) lossVal.textContent = `${lossPct}%`;
        room.setNetworkProfile({
            latencyMs: rttMs * 0.5,
            jitterMs,
            packetLossRate: lossPct / 100,
        });
    };
    rttSlider?.addEventListener('input', syncNetConfig);
    jitterSlider?.addEventListener('input', syncNetConfig);
    lossSlider?.addEventListener('input', syncNetConfig);
    syncNetConfig();

    // Skill toggles
    const toggleFront = doc.getElementById('toggle-front') as HTMLInputElement | null;
    const toggleDiag = doc.getElementById('toggle-diag') as HTMLInputElement | null;
    const toggleBounce = doc.getElementById('toggle-bounce') as HTMLInputElement | null;
    const togglePierce = doc.getElementById('toggle-pierce') as HTMLInputElement | null;

    const syncUpgrades = (): void => {
        const front = toggleFront?.checked ? 2 : 1;
        const diag = toggleDiag?.checked ? 1 : 0;
        const bounce = toggleBounce?.checked ? 2 : 0;
        const pierce = togglePierce?.checked ? 1 : 0;
        room.setHeroUpgrades(0, {
            frontArrows: front as 1 | 2,
            diagonalArrows: diag as 0 | 1,
            wallBounces: bounce as 0 | 2,
            pierceCount: pierce as 0 | 1,
        });
        liveSession.setUpgrades(front, diag, bounce, pierce);
    };
    toggleFront?.addEventListener('change', syncUpgrades);
    toggleDiag?.addEventListener('change', syncUpgrades);
    toggleBounce?.addEventListener('change', syncUpgrades);
    togglePierce?.addEventListener('change', syncUpgrades);

    // Action buttons
    btnSpawnWave?.addEventListener('click', () => {
        if (activeMode === 'loopback') {
            room.spawnMonsterWave(3);
        }
    });
    btnKnockback?.addEventListener('click', () => {
        if (activeMode === 'loopback') {
            room.triggerServerKnockback(0);
        }
    });
    doc.getElementById('btn-dash')?.addEventListener('click', () => {
        pendingDash = true;
        pushCombinedInput();
    });
    btnReset?.addEventListener('click', () => {
        if (activeMode === 'loopback') {
            trails.client1.clear();
            trails.server.clear();
            trails.client2.clear();
            void room.resetArena().then(() => {
                syncUpgrades();
            });
        }
    });

    // Live WebSocket connect/disconnect buttons
    const triggerLiveConnect = (): void => {
        const url = wsUrlInput?.value?.trim() || defaultWsUrl;
        const roomId = roomIdInput?.value?.trim() || '';
        trails.live.clear();
        void liveSession.connect(url, roomId);
    };
    btnWsConnect?.addEventListener('click', triggerLiveConnect);
    btnWsDisconnect?.addEventListener('click', () => {
        liveSession.disconnect();
    });

    // ── Live /health Polling ─────────────────────────────────────────────────
    let healthTimer: ReturnType<typeof setInterval> | null = null;
    const pollServerHealth = (): void => {
        if (activeMode !== 'live' || typeof fetch !== 'function') return;
        const rawWs = wsUrlInput?.value?.trim() || defaultWsUrl;
        const httpBase = rawWs
            .replace(/^wss:\/\//i, 'https://')
            .replace(/^ws:\/\//i, 'http://')
            .replace(/\/+$/, '')
            .split('?')[0];
        if (!/^https?:\/\//i.test(httpBase)) return;

        void fetch(`${httpBase}/health`)
            .then((res) => (res.ok ? res.json() : null))
            .then((json) => {
                if (json && json.ok) {
                    liveSession.lastHealth = json;
                }
            })
            .catch(() => {
                // Server not running yet; ignore silently
            });
    };

    // ── Cached Canvas Geometry (eliminates 60FPS forced synchronous DOM reflow!) ──
    interface CachedCanvasMetrics {
        ctx: CanvasRenderingContext2D;
        cssW: number;
        cssH: number;
        dpr: number;
    }
    const canvasMetrics = new WeakMap<HTMLCanvasElement, CachedCanvasMetrics>();

    const syncCanvasMetrics = (canvas: HTMLCanvasElement | null): void => {
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const cssW = canvas.clientWidth || 420;
        const cssH = canvas.clientHeight || 315;
        const targetW = Math.max(1, Math.round(cssW * dpr));
        const targetH = Math.max(1, Math.round(cssH * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
            canvas.width = targetW;
            canvas.height = targetH;
        }
        canvasMetrics.set(canvas, { ctx, cssW, cssH, dpr });
    };

    const refreshAllCanvasMetrics = (): void => {
        syncCanvasMetrics(c1Canvas);
        syncCanvasMetrics(srvCanvas);
        syncCanvasMetrics(c2Canvas);
        syncCanvasMetrics(liveCanvas);
    };
    refreshAllCanvasMetrics();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => refreshAllCanvasMetrics());
        if (c1Canvas) resizeObserver.observe(c1Canvas);
        if (srvCanvas) resizeObserver.observe(srvCanvas);
        if (c2Canvas) resizeObserver.observe(c2Canvas);
        if (liveCanvas) resizeObserver.observe(liveCanvas);
    }
    window.addEventListener('resize', refreshAllCanvasMetrics);

    // ── Mode Switcher ────────────────────────────────────────────────────────
    const setMode = (nextMode: SandboxMode): void => {
        activeMode = nextMode;
        const isLive = nextMode === 'live';

        btnModeLoopback?.classList?.toggle('active', !isLive);
        btnModeLive?.classList?.toggle('active', isLive);

        loopbackNetControls?.classList?.toggle('hidden', isLive);
        liveWsControls?.classList?.toggle('hidden', !isLive);
        loopbackStage?.classList?.toggle('hidden', isLive);
        liveStage?.classList?.toggle('hidden', !isLive);

        btnSpawnWave?.classList?.toggle('hidden', isLive);
        btnKnockback?.classList?.toggle('hidden', isLive);
        btnReset?.classList?.toggle('hidden', isLive);

        if (headerModePill) {
            headerModePill.textContent = isLive
                ? 'Live Node.js Dedicated Server · Real WebSocket Co-op'
                : 'Real BinaryCodec · 1 Server + 2 Clients';
        }
        if (headerSubtitle) {
            headerSubtitle.textContent = isLive
                ? '真跨进程 WebSocket 联机：连上 8788 独立 Node.js 权威服后，打开多个浏览器标签页即可同房多人开黑打怪！'
                : 'WASD / 方向键 / 拖拽虚拟摇杆走位，松手停步自动锁定最近视线内怪物连射反弹箭，Space 冲刺 (0ms 本地预测)';
        }

        if (isLive) {
            if (!healthTimer) {
                pollServerHealth();
                healthTimer = setInterval(pollServerHealth, 1500);
            }
            if (liveSession.status === 'disconnected') {
                triggerLiveConnect();
            }
        } else {
            if (healthTimer) {
                clearInterval(healthTimer);
                healthTimer = null;
            }
            if (liveSession.status !== 'disconnected') {
                liveSession.disconnect();
                trails.live.clear();
            }
        }

        // Refresh canvas metrics once stage visibility updates
        refreshAllCanvasMetrics();
    };

    btnModeLoopback?.addEventListener('click', () => setMode('loopback'));
    btnModeLive?.addEventListener('click', () => setMode('live'));

    // ── Telemetry HUD elements ───────────────────────────────────────────────
    const hudTick = doc.getElementById('hud-tick');
    const hudBw = doc.getElementById('hud-bw');
    const hudArrows = doc.getElementById('hud-arrows');
    const hudReconcile = doc.getElementById('hud-reconcile');
    const hudSmooth = doc.getElementById('hud-smooth');
    const hudKills = doc.getElementById('hud-kills');
    const c1Badge = doc.getElementById('badge-client1');
    const srvBadge = doc.getElementById('badge-server');
    const c2Badge = doc.getElementById('badge-client2');
    const liveBadge = doc.getElementById('badge-live');

    const liveHealthMode = doc.getElementById('live-health-mode');
    const liveHealthHz = doc.getElementById('live-health-hz');
    const liveHealthConns = doc.getElementById('live-health-conns');
    const liveHealthRooms = doc.getElementById('live-health-rooms');
    const liveHealthKills = doc.getElementById('live-health-kills');
    const liveConnId = doc.getElementById('live-conn-id');
    const livePlayerSlot = doc.getElementById('live-player-slot');
    const liveHeroCount = doc.getElementById('live-hero-count');
    const liveClockMs = doc.getElementById('live-clock-ms');
    const liveReconciles = doc.getElementById('live-reconciles');

    // ── Canvas rendering helper ──────────────────────────────────────────────
    const renderPane = (
        canvas: HTMLCanvasElement | null,
        snapshot: WorldRenderSnapshot,
        trailTracker: PaneTrailTracker,
        isCoopCanvas: boolean = false
    ): void => {
        if (!canvas) return;
        let metrics = canvasMetrics.get(canvas);
        if (!metrics) {
            syncCanvasMetrics(canvas);
            metrics = canvasMetrics.get(canvas);
            if (!metrics) return;
        }
        const { ctx, cssW, cssH, dpr } = metrics;

        ctx.save();
        ctx.scale(dpr, dpr);

        const pad = 14;
        const arenaW = arena.bounds.maxX - arena.bounds.minX;
        const arenaD = arena.bounds.maxZ - arena.bounds.minZ;
        const scale = Math.min((cssW - pad * 2) / arenaW, (cssH - pad * 2) / arenaD);
        const drawW = arenaW * scale;
        const drawH = arenaD * scale;
        const offsetX = (cssW - drawW) * 0.5;
        const offsetY = (cssH - drawH) * 0.5;

        const toScreenX = (wx: number): number => offsetX + (wx - arena.bounds.minX) * scale;
        const toScreenY = (wz: number): number => offsetY + (arena.bounds.maxZ - wz) * scale;

        // Background
        ctx.fillStyle = '#090e1a';
        ctx.fillRect(0, 0, cssW, cssH);

        // Arena floor
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(offsetX, offsetY, drawW, drawH);

        // Tactical grid (2m cells)
        ctx.strokeStyle = 'rgba(51, 65, 85, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = Math.ceil(arena.bounds.minX); x <= arena.bounds.maxX; x += 2) {
            const sx = toScreenX(x);
            ctx.moveTo(sx, offsetY);
            ctx.lineTo(sx, offsetY + drawH);
        }
        for (let z = Math.ceil(arena.bounds.minZ); z <= arena.bounds.maxZ; z += 2) {
            const sy = toScreenY(z);
            ctx.moveTo(offsetX, sy);
            ctx.lineTo(offsetX + drawW, sy);
        }
        ctx.stroke();

        // Arena outer wall frame
        ctx.strokeStyle = isCoopCanvas
            ? '#10b981'
            : snapshot.pane === 'server'
              ? '#f59e0b'
              : snapshot.pane === 'client1'
                ? '#38bdf8'
                : '#a78bfa';
        ctx.lineWidth = 2;
        ctx.strokeRect(offsetX, offsetY, drawW, drawH);

        // Obstacles (pillars & central cover wall)
        for (let i = 0; i < arena.obstacles.length; i++) {
            const obs = arena.obstacles[i];
            const x1 = toScreenX(obs.minX);
            const y1 = toScreenY(obs.maxZ);
            const w = (obs.maxX - obs.minX) * scale;
            const h = (obs.maxZ - obs.minZ) * scale;

            ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
            ctx.fillRect(x1 + 3, y1 + 4, w, h);

            ctx.fillStyle = '#1e293b';
            ctx.fillRect(x1, y1, w, h);

            ctx.strokeStyle = '#475569';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x1 + 0.5, y1 + 0.5, w - 1, h - 1);
        }

        // Server pane: draw monster A* pathfinding waypoints & lines
        if (!isCoopCanvas && snapshot.pane === 'server') {
            for (let i = 0; i < snapshot.monsters.length; i++) {
                const m = snapshot.monsters[i];
                if (!m.isAlive || m.waypoints.length < 2) continue;

                ctx.save();
                ctx.strokeStyle = 'rgba(251, 191, 36, 0.65)';
                ctx.lineWidth = 1.6;
                ctx.setLineDash([4, 4]);
                ctx.beginPath();
                for (let w = 0; w < m.waypoints.length; w++) {
                    const px = toScreenX(m.waypoints[w].x);
                    const py = toScreenY(m.waypoints[w].z);
                    if (w === 0) ctx.moveTo(px, py);
                    else ctx.lineTo(px, py);
                }
                ctx.stroke();
                ctx.setLineDash([]);

                for (let w = 1; w < m.waypoints.length; w++) {
                    ctx.fillStyle = '#fbbf24';
                    ctx.beginPath();
                    ctx.arc(toScreenX(m.waypoints[w].x), toScreenY(m.waypoints[w].z), 2.5, 0, Math.PI * 2);
                    ctx.fill();
                }
                ctx.restore();
            }
        }

        // Update projectile trails & draw arrows
        trailTracker.update(snapshot.projectiles);
        for (let i = 0; i < snapshot.projectiles.length; i++) {
            const p = snapshot.projectiles[i];
            const trail = trailTracker.getTrail(p.bulletId);
            const isBouncy = p.bouncesRemaining > 0;
            const isPiercing = p.pierceRemaining > 0;
            const color = isPiercing ? '#c084fc' : isBouncy ? '#fbbf24' : '#38bdf8';

            if (trail.length >= 2) {
                ctx.save();
                ctx.strokeStyle = isPiercing
                    ? 'rgba(192, 132, 252, 0.55)'
                    : isBouncy
                      ? 'rgba(251, 191, 36, 0.55)'
                      : 'rgba(56, 189, 248, 0.5)';
                ctx.lineWidth = 2.4;
                ctx.beginPath();
                for (let t = 0; t < trail.length; t++) {
                    const tx = toScreenX(trail[t].x);
                    const ty = toScreenY(trail[t].z);
                    if (t === 0) ctx.moveTo(tx, ty);
                    else ctx.lineTo(tx, ty);
                }
                ctx.stroke();
                ctx.restore();
            }

            const sx = toScreenX(p.visualX);
            const sy = toScreenY(p.visualZ);
            const vLen = Math.hypot(p.velX, p.velZ) || 1;
            const dx = p.velX / vLen;
            const dz = p.velZ / vLen;
            const tailX = sx - dx * 9;
            const tailY = sy + dz * 9;

            ctx.save();
            ctx.strokeStyle = color;
            ctx.lineWidth = 2.5;
            ctx.beginPath();
            ctx.moveTo(tailX, tailY);
            ctx.lineTo(sx, sy);
            ctx.stroke();

            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(sx, sy, Math.max(2.6, p.radius * scale), 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        }

        // Draw monsters
        const monsterMap = new Map<number, RenderMonsterSnapshot>();
        for (let i = 0; i < snapshot.monsters.length; i++) {
            const m = snapshot.monsters[i];
            monsterMap.set(m.netId, m);
            if (!m.isAlive) continue;

            const mx = toScreenX(m.x);
            const my = toScreenY(m.z);
            const r = Math.max(7, m.radius * scale);

            ctx.fillStyle = '#ef4444';
            ctx.beginPath();
            ctx.arc(mx, my, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#fecaca';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            const fDir = yawDegToDir(m.yaw);
            ctx.strokeStyle = '#fff1f2';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(mx, my);
            ctx.lineTo(mx + fDir.x * (r + 4), my - fDir.z * (r + 4));
            ctx.stroke();

            drawHpBar(ctx, mx, my - r - 8, 26, 4, m.hp / Math.max(1, m.maxHp), '#f87171');
        }

        // Draw heroes
        for (let i = 0; i < snapshot.heroes.length; i++) {
            const h = snapshot.heroes[i];
            drawHero(ctx, h, snapshot.pane, monsterMap, toScreenX, toScreenY, scale, isCoopCanvas);
        }

        // Draw hit sparks & knockback shockwaves
        for (let i = 0; i < snapshot.effects.length; i++) {
            const ef = snapshot.effects[i];
            const progress = Math.min(1, ef.ageSec / Math.max(0.01, ef.durationSec));
            const alpha = 1 - progress;
            const ex = toScreenX(ef.x);
            const ey = toScreenY(ef.z);

            ctx.save();
            if (ef.kind === 'knockback') {
                const rad = 8 + progress * 34;
                ctx.strokeStyle = `rgba(244, 63, 94, ${alpha.toFixed(2)})`;
                ctx.lineWidth = 3 * (1 - progress * 0.5);
                ctx.beginPath();
                ctx.arc(ex, ey, rad, 0, Math.PI * 2);
                ctx.stroke();
            } else {
                const rad = 4 + progress * 14;
                ctx.strokeStyle = `rgba(253, 224, 71, ${alpha.toFixed(2)})`;
                ctx.lineWidth = 2;
                ctx.beginPath();
                ctx.arc(ex, ey, rad, 0, Math.PI * 2);
                ctx.stroke();
                if (ef.damage) {
                    ctx.fillStyle = `rgba(254, 240, 138, ${alpha.toFixed(2)})`;
                    ctx.font = 'bold 10px ui-monospace, monospace';
                    ctx.textAlign = 'center';
                    ctx.fillText(`-${ef.damage}`, ex, ey - 8 - progress * 14);
                }
            }
            ctx.restore();
        }

        // Overlay disconnect hint on Live canvas when not connected
        if (isCoopCanvas && liveSession.status !== 'connected') {
            ctx.save();
            ctx.fillStyle = 'rgba(2, 6, 23, 0.62)';
            ctx.fillRect(offsetX, offsetY, drawW, drawH);
            ctx.fillStyle = '#e2e8f0';
            ctx.font = 'bold 15px -apple-system, BlinkMacSystemFont, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(
                liveSession.status === 'connecting'
                    ? 'Connecting to Node.js Dedicated Server...'
                    : 'Not connected — run "npm run server:archero" then click Connect',
                offsetX + drawW * 0.5,
                offsetY + drawH * 0.5
            );
            ctx.restore();
        }

        ctx.restore();
    };

    let hudAccumSec = 999; // force initial HUD text render
    const setTextIfChanged = (el: HTMLElement | null, val: string): void => {
        if (el && el.textContent !== val) {
            el.textContent = val;
        }
    };

    const updateHudAndRender = (dtSec: number = 0.2): void => {
        if (activeMode === 'live') {
            const snap = liveSession.getRenderSnapshot();
            renderPane(liveCanvas, snap, trails.live, true);

            hudAccumSec += dtSec;
            if (hudAccumSec < 0.12) return;
            hudAccumSec = 0;

            const localHero = snap.heroes.find((h) => h.isLocal);
            const livingMobs = snap.monsters.filter((m) => m.isAlive).length;
            const health = liveSession.lastHealth;
            const totalServerKills = health?.rooms
                ? health.rooms.reduce((acc: number, r: any) => acc + (r.totalKills || 0), 0)
                : 0;

            setTextIfChanged(hudTick, String(snap.serverTick));
            setTextIfChanged(hudBw, `${(liveSession.codec.getBytesPerSec() / 1024).toFixed(2)} KB/s`);
            setTextIfChanged(hudArrows, `${snap.projectiles.length} live`);
            setTextIfChanged(
                hudReconcile,
                localHero ? `${localHero.reconcileCount} (ep ${localHero.controlEpoch})` : '0'
            );
            setTextIfChanged(
                hudSmooth,
                localHero ? `${(localHero.visualOffsetMag * 100).toFixed(1)} cm` : '0.0 cm'
            );
            setTextIfChanged(hudKills, `${totalServerKills} / ${livingMobs} alive`);

            setTextIfChanged(
                liveBadge,
                liveSession.status === 'connected'
                    ? `Conn #${liveSession.driver.localConnId} · P${localHero?.playerSlot ?? '?'} · ${snap.heroes.length} players`
                    : liveSession.statusDetail
            );
            setTextIfChanged(liveConnId, liveSession.driver.localConnId ? `#${liveSession.driver.localConnId}` : '-');
            setTextIfChanged(livePlayerSlot, localHero ? `P${localHero.playerSlot}` : '-');
            setTextIfChanged(liveHeroCount, String(snap.heroes.length));
            setTextIfChanged(liveClockMs, `${Math.round(liveSession.driver.syncedServerTimeMs)} ms`);
            setTextIfChanged(liveReconciles, String(localHero?.reconcileCount ?? 0));

            if (health) {
                setTextIfChanged(liveHealthMode, String(health.headlessMode ?? '-'));
                setTextIfChanged(liveHealthHz, `${health.tickHz ?? 30} Hz`);
                setTextIfChanged(liveHealthConns, String(health.activeConnections ?? 0));
                setTextIfChanged(liveHealthRooms, String(health.rooms?.length ?? 0));
                setTextIfChanged(liveHealthKills, String(totalServerKills));
            }
            return;
        }

        const s1 = room.getWorldRenderSnapshot('client1');
        const ss = room.getWorldRenderSnapshot('server');
        const s2 = room.getWorldRenderSnapshot('client2');

        renderPane(c1Canvas, s1, trails.client1, false);
        renderPane(srvCanvas, ss, trails.server, false);
        renderPane(c2Canvas, s2, trails.client2, false);

        hudAccumSec += dtSec;
        if (hudAccumSec < 0.12) {
            return;
        }
        hudAccumSec = 0;

        const tel = room.getTelemetry();
        setTextIfChanged(hudTick, String(tel.serverTick));
        setTextIfChanged(hudBw, `${(tel.bytesPerSec / 1024).toFixed(2)} KB/s`);
        setTextIfChanged(
            hudArrows,
            `${tel.activeServerProjectiles} / ${tel.activeClient1Projectiles} / ${tel.activeClient2Projectiles}`
        );
        setTextIfChanged(hudReconcile, `${tel.hero1ReconcileCount} (ep ${tel.hero1ControlEpoch})`);
        setTextIfChanged(hudSmooth, `${(tel.hero1VisualOffset * 100).toFixed(1)} cm`);
        setTextIfChanged(hudKills, `${tel.totalKills} / ${tel.livingMonsters} alive`);

        const h1 = s1.heroes[0];
        const hs = ss.heroes[0];
        const h2 = s2.heroes[0];
        if (h1) {
            setTextIfChanged(c1Badge, `AutonomousProxy · ${h1.animState} · ep ${h1.controlEpoch}`);
        }
        if (hs) {
            setTextIfChanged(srvBadge, `Authority · tick ${tel.serverTick} · ${tel.livingMonsters} mobs`);
        }
        if (h2) {
            setTextIfChanged(c2Badge, `SimulatedProxy · 120ms interp · ${h2.animState}`);
        }
    };

    // ── 60/120FPS RAF loop ───────────────────────────────────────────────────
    let rafId = 0;
    let lastTs = performance.now();
    let stopped = false;

    const frame = (ts: number): void => {
        if (stopped) return;
        const dtSec = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
        lastTs = ts;
        if (activeMode === 'live') {
            liveSession.step(dtSec);
        } else {
            room.step(dtSec);
        }
        updateHudAndRender(dtSec);
        rafId = requestAnimationFrame(frame);
    };

    updateHudAndRender(0.2);
    rafId = requestAnimationFrame(frame);

    const handle: ArcheroSandboxHandle = {
        room,
        getMode: () => activeMode,
        setMode,
        stepFrame: (dtSec: number) => {
            if (activeMode === 'live') {
                liveSession.step(dtSec);
            } else {
                room.step(dtSec);
            }
            updateHudAndRender(dtSec);
        },
        getTelemetry: () => room.getTelemetry(),
        destroy: () => {
            stopped = true;
            cancelAnimationFrame(rafId);
            if (healthTimer) {
                clearInterval(healthTimer);
                healthTimer = null;
            }
            liveSession.disconnect();
            resizeObserver?.disconnect();
            window.removeEventListener('resize', refreshAllCanvasMetrics);
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
            window.removeEventListener('blur', onBlur);
        },
    };

    (window as any).__ARCHERO_SANDBOX__ = handle;
    return handle;
}

function drawHero(
    ctx: CanvasRenderingContext2D,
    h: RenderHeroSnapshot,
    pane: 'client1' | 'server' | 'client2',
    monsterMap: Map<number, RenderMonsterSnapshot>,
    toScreenX: (wx: number) => number,
    toScreenY: (wz: number) => number,
    scale: number,
    isCoopCanvas: boolean
): void {
    const r = Math.max(8, h.radius * scale);
    const vx = toScreenX(h.visualX);
    const vy = toScreenY(h.visualZ);
    const lx = toScreenX(h.logicalX);
    const ly = toScreenY(h.logicalZ);

    // Local AutonomousProxy hero: show authoritative & logical ghosts to illustrate reconciliation smoothing
    if ((pane === 'client1' && !isCoopCanvas) || (isCoopCanvas && h.isLocal)) {
        const ax = toScreenX(h.authX);
        const ay = toScreenY(h.authZ);

        ctx.save();
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(ax, ay, r, 0, Math.PI * 2);
        ctx.stroke();

        if (Math.hypot(vx - lx, vy - ly) > 1.0) {
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.65)';
            ctx.beginPath();
            ctx.arc(lx, ly, r, 0, Math.PI * 2);
            ctx.stroke();

            ctx.beginPath();
            ctx.moveTo(lx, ly);
            ctx.lineTo(vx, vy);
            ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.restore();
    }

    // Auto-aim targeting reticle & laser line
    if (h.lockedTargetNetId > 0) {
        const target = monsterMap.get(h.lockedTargetNetId);
        if (target && target.isAlive) {
            const tx = toScreenX(target.x);
            const ty = toScreenY(target.z);
            ctx.save();
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.45)';
            ctx.lineWidth = 1.2;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(vx, vy);
            ctx.lineTo(tx, ty);
            ctx.stroke();
            ctx.setLineDash([]);

            const tr = Math.max(11, target.radius * scale + 4);
            ctx.strokeStyle = '#fbbf24';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(tx, ty, tr, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
        }
    }

    // Co-op mode local hero outer glow ring
    if (isCoopCanvas && h.isLocal) {
        ctx.save();
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.arc(vx, vy, r + 5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
    }

    // Hero circle color (playerSlot palette in Co-op mode, pane palette in Loopback Lab)
    const isKnockback = h.moveMode === MoveMode.ForcedKnockback;
    const isDash = h.moveMode === MoveMode.Dashing;
    const slotColor =
        PLAYER_SLOT_COLORS[(Math.max(1, h.playerSlot) - 1) % PLAYER_SLOT_COLORS.length];

    ctx.fillStyle = isKnockback
        ? '#f43f5e'
        : isDash
          ? '#22d3ee'
          : isCoopCanvas
            ? slotColor
            : pane === 'server'
              ? '#f59e0b'
              : pane === 'client2'
                ? '#8b5cf6'
                : '#0ea5e9';
    ctx.beginPath();
    ctx.arc(vx, vy, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 2;
    ctx.stroke();

    // Bow facing indicator
    const dir = yawDegToDir(h.yaw);
    ctx.strokeStyle = '#fef08a';
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(vx, vy);
    ctx.lineTo(vx + dir.x * (r + 7), vy - dir.z * (r + 7));
    ctx.stroke();

    // HP bar
    drawHpBar(ctx, vx, vy - r - 9, 30, 4.5, h.hp / Math.max(1, h.maxHp), '#22c55e');

    // Label below hero
    const labelText = isCoopCanvas
        ? h.isLocal
            ? `YOU (P${h.playerSlot}) · ${h.animState}`
            : `P${h.playerSlot} · ${h.animState}`
        : h.animState;
    const badge = ANIM_BADGE_COLORS[h.animState] ?? ANIM_BADGE_COLORS.idle;
    ctx.save();
    ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
    const textW = ctx.measureText(labelText).width + 8;
    const bx = vx - textW * 0.5;
    const by = vy + r + 5;
    ctx.fillStyle = badge.bg;
    ctx.fillRect(bx, by, textW, 13);
    ctx.fillStyle = badge.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(labelText, vx, by + 6.8);
    ctx.restore();
}

function drawHpBar(
    ctx: CanvasRenderingContext2D,
    cx: number,
    y: number,
    w: number,
    h: number,
    ratio: number,
    fillColor: string
): void {
    const clamped = Math.max(0, Math.min(1, ratio));
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(cx - w * 0.5 - 1, y - 1, w + 2, h + 2);
    ctx.fillStyle = fillColor;
    ctx.fillRect(cx - w * 0.5, y, w * clamped, h);
}

// Auto-bootstrap in browser environments
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    (window as any).mountArcheroSandbox = mountArcheroSandbox;
    const boot = (): void => {
        void mountArcheroSandbox();
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
}
