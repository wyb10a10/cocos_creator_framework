/**
 * Browser entry point for the Live 3-Pane Archero Multiplayer Sandbox.
 *
 * Bundles and runs the EXACT production TypeScript stack in the browser at 60 FPS:
 * `ArcheroRoomController`, `ServerNetDriver`, `ClientNetDriver`, `BinaryCodec`,
 * `LoopbackHub`, `CharacterMovementSync`, `ProjectileSyncManager`, `NavAgentSync`,
 * `ArcheroHero`, and `ArcheroMonster`.
 */

import {
    ArcheroRoomController,
    ArcheroTelemetry,
    createDefaultArcheroArena,
    RenderHeroSnapshot,
    RenderMonsterSnapshot,
    RenderProjectileSnapshot,
    WorldRenderSnapshot,
} from '../assets/Script/example/archero/ArcheroRoomController';
import { MoveMode, yawDegToDir } from '../assets/Script/sync/movement/KinematicMover';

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

export interface ArcheroSandboxHandle {
    readonly room: ArcheroRoomController;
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

    const doc = typeof document !== 'undefined' ? document : null;
    if (!doc) {
        return {
            room,
            stepFrame: (dt: number) => room.step(dt),
            getTelemetry: () => room.getTelemetry(),
            destroy: () => {},
        };
    }

    const c1Canvas = doc.getElementById('canvas-client1') as HTMLCanvasElement | null;
    const srvCanvas = doc.getElementById('canvas-server') as HTMLCanvasElement | null;
    const c2Canvas = doc.getElementById('canvas-client2') as HTMLCanvasElement | null;

    const trails = {
        client1: new PaneTrailTracker(),
        server: new PaneTrailTracker(),
        client2: new PaneTrailTracker(),
    };

    // ── Input state: Keyboard (WASD/Arrows + Space) + Virtual Joystick ───────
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
        room.setLocalInput(0, dirX, dirZ, dashNow);
    };

    const onKeyDown = (e: KeyboardEvent): void => {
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

    // ── Virtual Joystick DOM widget ──────────────────────────────────────────
    const joyBase = doc.getElementById('virtual-joystick');
    const joyKnob = doc.getElementById('joystick-knob');
    let joyPointerId: number | null = null;
    const JOY_RADIUS = 44;

    const updateJoyVisual = (dx: number, dy: number): void => {
        if (!joyKnob) return;
        joyKnob.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
    };

    const handleJoyPointer = (clientX: number, clientY: number): void => {
        if (!joyBase) return;
        const rect = joyBase.getBoundingClientRect();
        const cx = rect.left + rect.width * 0.5;
        const cy = rect.top + rect.height * 0.5;
        const dx = clientX - cx;
        const dy = clientY - cy;
        const dist = Math.hypot(dx, dy);
        const clampedDist = Math.min(JOY_RADIUS, dist);
        const nx = dist > 1e-4 ? dx / dist : 0;
        const ny = dist > 1e-4 ? dy / dist : 0;

        updateJoyVisual(nx * clampedDist, ny * clampedDist);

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

    if (joyBase) {
        joyBase.addEventListener('pointerdown', (e: PointerEvent) => {
            e.preventDefault();
            joyPointerId = e.pointerId;
            joyBase.setPointerCapture?.(e.pointerId);
            handleJoyPointer(e.clientX, e.clientY);
        });
        joyBase.addEventListener('pointermove', (e: PointerEvent) => {
            if (joyPointerId !== e.pointerId) return;
            handleJoyPointer(e.clientX, e.clientY);
        });
        const endJoy = (e: PointerEvent): void => {
            if (joyPointerId !== e.pointerId) return;
            joyPointerId = null;
            joyActive = false;
            joyDirX = 0;
            joyDirZ = 0;
            updateJoyVisual(0, 0);
            pushCombinedInput();
        };
        joyBase.addEventListener('pointerup', endJoy);
        joyBase.addEventListener('pointercancel', endJoy);
    }

    // Also allow dragging anywhere directly on Client 1 canvas to steer smoothly
    if (c1Canvas) {
        let canvasPointerId: number | null = null;
        let anchorX = 0;
        let anchorY = 0;
        c1Canvas.addEventListener('pointerdown', (e: PointerEvent) => {
            canvasPointerId = e.pointerId;
            anchorX = e.clientX;
            anchorY = e.clientY;
            c1Canvas.setPointerCapture?.(e.pointerId);
        });
        c1Canvas.addEventListener('pointermove', (e: PointerEvent) => {
            if (canvasPointerId !== e.pointerId) return;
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
                updateJoyVisual((dx / dist) * mag * JOY_RADIUS, (dy / dist) * mag * JOY_RADIUS);
            }
            joyActive = true;
            pushCombinedInput();
        });
        const endCanvasDrag = (e: PointerEvent): void => {
            if (canvasPointerId !== e.pointerId) return;
            canvasPointerId = null;
            joyActive = false;
            joyDirX = 0;
            joyDirZ = 0;
            updateJoyVisual(0, 0);
            pushCombinedInput();
        };
        c1Canvas.addEventListener('pointerup', endCanvasDrag);
        c1Canvas.addEventListener('pointercancel', endCanvasDrag);
    }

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
        room.setHeroUpgrades(0, {
            frontArrows: toggleFront?.checked ? 2 : 1,
            diagonalArrows: toggleDiag?.checked ? 1 : 0,
            wallBounces: toggleBounce?.checked ? 2 : 0,
            pierceCount: togglePierce?.checked ? 1 : 0,
        });
    };
    toggleFront?.addEventListener('change', syncUpgrades);
    toggleDiag?.addEventListener('change', syncUpgrades);
    toggleBounce?.addEventListener('change', syncUpgrades);
    togglePierce?.addEventListener('change', syncUpgrades);

    // Action buttons
    doc.getElementById('btn-spawn-wave')?.addEventListener('click', () => {
        room.spawnMonsterWave(3);
    });
    doc.getElementById('btn-knockback')?.addEventListener('click', () => {
        room.triggerServerKnockback(0);
    });
    doc.getElementById('btn-dash')?.addEventListener('click', () => {
        pendingDash = true;
        pushCombinedInput();
    });
    doc.getElementById('btn-reset')?.addEventListener('click', () => {
        trails.client1.clear();
        trails.server.clear();
        trails.client2.clear();
        void room.resetArena().then(() => {
            syncUpgrades();
        });
    });

    // Telemetry HUD elements
    const hudTick = doc.getElementById('hud-tick');
    const hudBw = doc.getElementById('hud-bw');
    const hudArrows = doc.getElementById('hud-arrows');
    const hudReconcile = doc.getElementById('hud-reconcile');
    const hudSmooth = doc.getElementById('hud-smooth');
    const hudKills = doc.getElementById('hud-kills');
    const c1Badge = doc.getElementById('badge-client1');
    const srvBadge = doc.getElementById('badge-server');
    const c2Badge = doc.getElementById('badge-client2');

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
    };
    refreshAllCanvasMetrics();

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => refreshAllCanvasMetrics());
        if (c1Canvas) resizeObserver.observe(c1Canvas);
        if (srvCanvas) resizeObserver.observe(srvCanvas);
        if (c2Canvas) resizeObserver.observe(c2Canvas);
    }
    window.addEventListener('resize', refreshAllCanvasMetrics);

    // ── Canvas rendering helper ──────────────────────────────────────────────
    const renderPane = (
        canvas: HTMLCanvasElement | null,
        snapshot: WorldRenderSnapshot,
        trailTracker: PaneTrailTracker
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

        // Tactical grid (1m cells)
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
        ctx.strokeStyle =
            snapshot.pane === 'server'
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

            // Shadow
            ctx.fillStyle = 'rgba(2, 6, 23, 0.55)';
            ctx.fillRect(x1 + 3, y1 + 4, w, h);

            // Pillar body
            ctx.fillStyle = '#1e293b';
            ctx.fillRect(x1, y1, w, h);

            // Bevel border
            ctx.strokeStyle = '#475569';
            ctx.lineWidth = 1.5;
            ctx.strokeRect(x1 + 0.5, y1 + 0.5, w - 1, h - 1);
        }

        // Server pane: draw monster A* pathfinding waypoints & lines
        if (snapshot.pane === 'server') {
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

            // Body
            ctx.fillStyle = '#ef4444';
            ctx.beginPath();
            ctx.arc(mx, my, r, 0, Math.PI * 2);
            ctx.fill();
            ctx.strokeStyle = '#fecaca';
            ctx.lineWidth = 1.5;
            ctx.stroke();

            // Facing notch
            const fDir = yawDegToDir(m.yaw);
            ctx.strokeStyle = '#fff1f2';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(mx, my);
            ctx.lineTo(mx + fDir.x * (r + 4), my - fDir.z * (r + 4));
            ctx.stroke();

            // HP bar
            drawHpBar(ctx, mx, my - r - 8, 26, 4, m.hp / Math.max(1, m.maxHp), '#f87171');
        }

        // Draw heroes
        for (let i = 0; i < snapshot.heroes.length; i++) {
            const h = snapshot.heroes[i];
            drawHero(ctx, h, snapshot.pane, monsterMap, toScreenX, toScreenY, scale);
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

        ctx.restore();
    };

    let hudAccumSec = 999; // force initial HUD text render
    const setTextIfChanged = (el: HTMLElement | null, val: string): void => {
        if (el && el.textContent !== val) {
            el.textContent = val;
        }
    };

    const updateHudAndRender = (dtSec: number = 0.2): void => {
        const s1 = room.getWorldRenderSnapshot('client1');
        const ss = room.getWorldRenderSnapshot('server');
        const s2 = room.getWorldRenderSnapshot('client2');

        renderPane(c1Canvas, s1, trails.client1);
        renderPane(srvCanvas, ss, trails.server);
        renderPane(c2Canvas, s2, trails.client2);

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
        room.step(dtSec);
        updateHudAndRender(dtSec);
        rafId = requestAnimationFrame(frame);
    };

    updateHudAndRender(0.2);
    rafId = requestAnimationFrame(frame);

    const handle: ArcheroSandboxHandle = {
        room,
        stepFrame: (dtSec: number) => {
            room.step(dtSec);
            updateHudAndRender(dtSec);
        },
        getTelemetry: () => room.getTelemetry(),
        destroy: () => {
            stopped = true;
            cancelAnimationFrame(rafId);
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
    scale: number
): void {
    const r = Math.max(8, h.radius * scale);
    const vx = toScreenX(h.visualX);
    const vy = toScreenY(h.visualZ);
    const lx = toScreenX(h.logicalX);
    const ly = toScreenY(h.logicalZ);

    // Client 1: show faint dotted ghost circle for raw logical & last authoritative server position
    // so visualErrorOffset exponential smoothing is clearly visible!
    if (pane === 'client1') {
        const ax = toScreenX(h.authX);
        const ay = toScreenY(h.authZ);

        ctx.save();
        // Last received server authoritative ghost
        ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.arc(ax, ay, r, 0, Math.PI * 2);
        ctx.stroke();

        // Raw predicted logical ghost (diverges from visual during smooth reconcile)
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

    // Hero circle
    const isKnockback = h.moveMode === MoveMode.ForcedKnockback;
    const isDash = h.moveMode === MoveMode.Dashing;
    ctx.fillStyle = isKnockback
        ? '#f43f5e'
        : isDash
          ? '#22d3ee'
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

    // Animation state badge below hero
    const badge = ANIM_BADGE_COLORS[h.animState] ?? ANIM_BADGE_COLORS.idle;
    ctx.save();
    ctx.font = 'bold 9px ui-monospace, SFMono-Regular, monospace';
    const textW = ctx.measureText(h.animState).width + 8;
    const bx = vx - textW * 0.5;
    const by = vy + r + 5;
    ctx.fillStyle = badge.bg;
    ctx.fillRect(bx, by, textW, 13);
    ctx.fillStyle = badge.fg;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(h.animState, vx, by + 6.8);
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
