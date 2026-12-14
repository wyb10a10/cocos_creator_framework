/**
 * Zero-`cc` deterministic projectile simulator with:
 * - Fixed 60Hz collision quantum (`FIXED_PROJ_DT = 1 / 60`)
 * - Exact lag catch-up stepping via fixed sub-steps (NEVER scaling dt!)
 * - Muzzle visual offset smoothing via `Math.exp(-18 * renderDt)`
 * - Multi-wall reflection, piercing, optional mild fixed-curvature homing
 * - Archero fan/parallel/bounce volley generator (`buildArcheroFanVolley`)
 */

import { ArenaMapLike, traceSegmentWithBounce } from './ArenaCollision';

export const FIXED_PROJ_DT = 1 / 60;
export const FIXED_PROJ_DT_MS = FIXED_PROJ_DT * 1000;
export const MAX_PROJ_CATCHUP_MS = 250;
export const VISUAL_OFFSET_DECAY_RATE = 18;

export interface ProjectileSpawnDesc {
    bulletId: number;
    configId: number;
    casterNetId: number;
    targetNetId: number;
    fireServerTimeMs: number;
    originX: number;
    originY: number;
    originZ: number;
    dirX: number;
    dirZ: number;
    speed: number;
    radius: number;
    maxBounces: number;
    pierceCount: number;
    ttlMs: number;
    damage: number;
    casterTeam?: number;
    homingTurnRateDeg?: number;
}

export interface TargetBody {
    netId: number;
    x: number;
    z: number;
    radius: number;
    team: number;
}

export interface ProjectileHitEvent {
    bulletId: number;
    casterNetId: number;
    hitNetId: number;
    hitX: number;
    hitZ: number;
    damage: number;
    destroyBullet: boolean;
}

export interface ActiveProjectile {
    readonly bulletId: number;
    readonly configId: number;
    readonly casterNetId: number;
    readonly casterTeam?: number;
    targetNetId: number;
    readonly fireServerTimeMs: number;
    posX: number;
    posY: number;
    posZ: number;
    velX: number;
    velZ: number;
    readonly speed: number;
    readonly radius: number;
    bouncesRemaining: number;
    pierceRemaining: number;
    remainingTtlMs: number;
    readonly damage: number;
    readonly homingTurnRateDeg: number;
    visualOffsetX: number;
    visualOffsetZ: number;
    alive: boolean;
    ageMs: number;
    stepCount: number;
    readonly hitNetIds: Set<number>;
}

export interface SpawnProjectileResult {
    projectile: ActiveProjectile;
    catchUpSteps: number;
    hits: ProjectileHitEvent[];
}

export interface ArcheroVolleyOptions {
    startBulletId: number;
    configId?: number;
    casterNetId: number;
    casterTeam?: number;
    targetNetId?: number;
    fireServerTimeMs: number;
    originX: number;
    originY?: number;
    originZ: number;
    aimDirX: number;
    aimDirZ: number;
    speed: number;
    radius?: number;
    frontArrows?: 1 | 2;
    diagonalPairs?: 0 | 1 | 2;
    maxBounces?: 0 | 1 | 2;
    pierceCount?: number;
    ttlMs?: number;
    damage?: number;
    parallelSpacing?: number;
    diagonalAngleDeg?: number;
    homingTurnRateDeg?: number;
}

const DEG_TO_RAD = Math.PI / 180;

function finite(value: number, fallback = 0): number {
    return Number.isFinite(value) ? value : fallback;
}

function normalizeDir(dx: number, dz: number): { x: number; z: number } {
    const x = finite(dx);
    const z = finite(dz);
    const len = Math.hypot(x, z);
    if (len <= 1e-12) {
        return { x: 0, z: 1 };
    }
    return { x: x / len, z: z / len };
}

function rotateDir(x: number, z: number, angleDeg: number): { x: number; z: number } {
    const rad = angleDeg * DEG_TO_RAD;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return {
        x: x * c - z * s,
        z: x * s + z * c,
    };
}

/**
 * Generates Archero-style multi-arrow patterns:
 * - `frontArrows`: 1 (center) or 2 (parallel side-by-side arrows)
 * - `diagonalPairs`: 0, 1 (±angle), or 2 (±angle, ±2*angle)
 * - `maxBounces`: 0, 1, or 2 wall bounces
 */
export function buildArcheroFanVolley(options: ArcheroVolleyOptions): ProjectileSpawnDesc[] {
    const baseDir = normalizeDir(options.aimDirX, options.aimDirZ);
    // Right-hand lateral perpendicular vector (+X when aiming +Z)
    const perpX = baseDir.z;
    const perpZ = -baseDir.x;

    const frontArrows = options.frontArrows === 2 ? 2 : 1;
    const diagonalPairs =
        options.diagonalPairs === 2 ? 2 : options.diagonalPairs === 1 ? 1 : 0;
    const maxBounces =
        options.maxBounces === 2 ? 2 : options.maxBounces === 1 ? 1 : 0;
    const configId = options.configId ?? 1;
    const targetNetId = options.targetNetId ?? 0;
    const originY = finite(options.originY ?? 0);
    const radius = Math.max(0.01, finite(options.radius ?? 0.18));
    const pierceCount = Math.max(0, Math.floor(finite(options.pierceCount ?? 0)));
    const ttlMs = Math.max(100, finite(options.ttlMs ?? 3000));
    const damage = Math.max(0, finite(options.damage ?? 25));
    const spacing = Math.max(0.05, finite(options.parallelSpacing ?? 0.35));
    const baseAngle = finite(
        options.diagonalAngleDeg ?? (diagonalPairs === 2 ? 25 : 30)
    );

    const out: ProjectileSpawnDesc[] = [];
    let nextId = Math.floor(options.startBulletId);

    const pushDesc = (ox: number, oz: number, dx: number, dz: number): void => {
        const dir = normalizeDir(dx, dz);
        out.push({
            bulletId: nextId++,
            configId,
            casterNetId: options.casterNetId,
            casterTeam: options.casterTeam,
            targetNetId,
            fireServerTimeMs: options.fireServerTimeMs,
            originX: ox,
            originY,
            originZ: oz,
            dirX: dir.x,
            dirZ: dir.z,
            speed: options.speed,
            radius,
            maxBounces,
            pierceCount,
            ttlMs,
            damage,
            homingTurnRateDeg: options.homingTurnRateDeg ?? 0,
        });
    };

    if (frontArrows === 1) {
        pushDesc(options.originX, options.originZ, baseDir.x, baseDir.z);
    } else {
        const half = spacing * 0.5;
        pushDesc(
            options.originX - perpX * half,
            options.originZ - perpZ * half,
            baseDir.x,
            baseDir.z
        );
        pushDesc(
            options.originX + perpX * half,
            options.originZ + perpZ * half,
            baseDir.x,
            baseDir.z
        );
    }

    for (let pair = 1; pair <= diagonalPairs; pair++) {
        const angle = baseAngle * pair;
        const left = rotateDir(baseDir.x, baseDir.z, -angle);
        const right = rotateDir(baseDir.x, baseDir.z, angle);
        pushDesc(options.originX, options.originZ, left.x, left.z);
        pushDesc(options.originX, options.originZ, right.x, right.z);
    }

    return out;
}

/**
 * Exact swept segment vs circle intersection returning earliest t in [0, 1] or null.
 */
export function intersectSegmentCircle(
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    cx: number,
    cz: number,
    combinedRadius: number
): number | null {
    const r = Math.max(0, combinedRadius);
    const rSq = r * r;
    const fx = x0 - cx;
    const fz = z0 - cz;

    // Already overlapping at segment start
    const c = fx * fx + fz * fz - rSq;
    if (c <= 0) {
        return 0;
    }

    const dx = x1 - x0;
    const dz = z1 - z0;
    const a = dx * dx + dz * dz;
    if (a <= 1e-18) {
        return null;
    }

    const b = 2 * (fx * dx + fz * dz);
    const disc = b * b - 4 * a * c;
    if (disc < 0) {
        return null;
    }

    const sqrtDisc = Math.sqrt(disc);
    const t1 = (-b - sqrtDisc) / (2 * a);
    if (t1 >= 0 && t1 <= 1) {
        return t1;
    }
    const t2 = (-b + sqrtDisc) / (2 * a);
    if (t2 >= 0 && t2 <= 1) {
        return t2;
    }
    return null;
}

export class ProjectileWorldSimulator {
    private arena: ArenaMapLike;
    private readonly projectiles = new Map<number, ActiveProjectile>();
    private accumSec = 0;

    constructor(arena: ArenaMapLike) {
        this.arena = arena;
    }

    public setArena(arena: ArenaMapLike): void {
        this.arena = arena;
    }

    public get count(): number {
        return this.projectiles.size;
    }

    public get remainingAccumSec(): number {
        return this.accumSec;
    }

    public getProjectile(bulletId: number): ActiveProjectile | undefined {
        return this.projectiles.get(bulletId);
    }

    public getActiveProjectiles(): ActiveProjectile[] {
        return Array.from(this.projectiles.values());
    }

    public destroyBullet(bulletId: number): boolean {
        const proj = this.projectiles.get(bulletId);
        if (!proj) return false;
        proj.alive = false;
        this.projectiles.delete(bulletId);
        return true;
    }

    public clear(): void {
        this.projectiles.clear();
        this.accumSec = 0;
    }

    /**
     * Spawns a projectile. When `syncedServerTimeMs` is provided, executes exact fixed
     * `FIXED_PROJ_DT` sub-steps to catch up lag (`clamp(lag, 0, 250ms)`) without scaling dt,
     * and initializes `visualOffsetX/Z` from muzzle origin to caught-up logical position.
     */
    public spawn(
        desc: ProjectileSpawnDesc,
        syncedServerTimeMs?: number,
        targets?: ReadonlyArray<TargetBody>
    ): SpawnProjectileResult {
        const dir = normalizeDir(desc.dirX, desc.dirZ);
        const speed = Math.max(0, finite(desc.speed));
        const originX = finite(desc.originX);
        const originY = finite(desc.originY);
        const originZ = finite(desc.originZ);

        const proj: ActiveProjectile = {
            bulletId: desc.bulletId,
            configId: desc.configId,
            casterNetId: desc.casterNetId,
            casterTeam: desc.casterTeam,
            targetNetId: desc.targetNetId,
            fireServerTimeMs: finite(desc.fireServerTimeMs),
            posX: originX,
            posY: originY,
            posZ: originZ,
            velX: dir.x * speed,
            velZ: dir.z * speed,
            speed,
            radius: Math.max(0, finite(desc.radius)),
            bouncesRemaining: Math.max(0, Math.floor(finite(desc.maxBounces))),
            pierceRemaining: Math.max(0, Math.floor(finite(desc.pierceCount))),
            remainingTtlMs: Math.max(0, finite(desc.ttlMs)),
            damage: Math.max(0, finite(desc.damage)),
            homingTurnRateDeg: Math.max(0, finite(desc.homingTurnRateDeg ?? 0)),
            visualOffsetX: 0,
            visualOffsetZ: 0,
            alive: true,
            ageMs: 0,
            stepCount: 0,
            hitNetIds: new Set<number>(),
        };

        let catchUpSteps = 0;
        const hits: ProjectileHitEvent[] = [];

        if (syncedServerTimeMs !== undefined && Number.isFinite(syncedServerTimeMs)) {
            const rawLagMs = syncedServerTimeMs - proj.fireServerTimeMs;
            const clampedLagMs = Math.max(0, Math.min(MAX_PROJ_CATCHUP_MS, rawLagMs));
            catchUpSteps = Math.floor(clampedLagMs / FIXED_PROJ_DT_MS);

            for (let s = 0; s < catchUpSteps && proj.alive; s++) {
                const stepHits = this.stepSingle(proj, FIXED_PROJ_DT, targets);
                if (stepHits.length > 0) {
                    hits.push(...stepHits);
                }
            }

            // Initialize muzzle visual offset so visual arrow emerges smoothly from muzzle
            proj.visualOffsetX = originX - proj.posX;
            proj.visualOffsetZ = originZ - proj.posZ;
        }

        if (proj.alive) {
            this.projectiles.set(proj.bulletId, proj);
        }

        return { projectile: proj, catchUpSteps, hits };
    }

    /**
     * Advances all active projectiles by exactly one fixed `FIXED_PROJ_DT` quantum.
     */
    public stepFixed(
        targets?: ReadonlyArray<TargetBody>,
        dt = FIXED_PROJ_DT
    ): ProjectileHitEvent[] {
        const stepDt = dt > 0 && Number.isFinite(dt) ? dt : FIXED_PROJ_DT;
        const allHits: ProjectileHitEvent[] = [];
        const deadIds: number[] = [];

        for (const proj of this.projectiles.values()) {
            if (!proj.alive) {
                deadIds.push(proj.bulletId);
                continue;
            }
            const stepHits = this.stepSingle(proj, stepDt, targets);
            if (stepHits.length > 0) {
                allHits.push(...stepHits);
            }
            if (!proj.alive) {
                deadIds.push(proj.bulletId);
            }
        }

        for (let i = 0; i < deadIds.length; i++) {
            this.projectiles.delete(deadIds[i]);
        }

        return allHits;
    }

    /**
     * Exponentially decays muzzle visual offsets at `Math.exp(-18 * renderDt)`.
     */
    public updateVisualOffsets(renderDtSec: number): void {
        const dt = Math.max(0, finite(renderDtSec));
        if (dt <= 0) return;
        const decay = Math.exp(-VISUAL_OFFSET_DECAY_RATE * dt);
        for (const proj of this.projectiles.values()) {
            proj.visualOffsetX *= decay;
            proj.visualOffsetZ *= decay;
            if (Math.abs(proj.visualOffsetX) < 1e-5) proj.visualOffsetX = 0;
            if (Math.abs(proj.visualOffsetZ) < 1e-5) proj.visualOffsetZ = 0;
        }
    }

    /**
     * Convenience frame-update helper that runs fixed `FIXED_PROJ_DT` steps
     * from an accumulator and decays visual muzzle offsets.
     */
    public advance(
        dtSec: number,
        targets?: ReadonlyArray<TargetBody>
    ): ProjectileHitEvent[] {
        const dt = Math.max(0, finite(dtSec));
        this.accumSec += dt;
        const allHits: ProjectileHitEvent[] = [];
        let guard = 0;
        while (this.accumSec + 1e-9 >= FIXED_PROJ_DT && guard < 16) {
            this.accumSec -= FIXED_PROJ_DT;
            const hits = this.stepFixed(targets, FIXED_PROJ_DT);
            if (hits.length > 0) {
                allHits.push(...hits);
            }
            guard++;
        }
        this.updateVisualOffsets(dt);
        return allHits;
    }

    private applyFixedHoming(
        proj: ActiveProjectile,
        dt: number,
        targets?: ReadonlyArray<TargetBody>
    ): void {
        if (proj.homingTurnRateDeg <= 0 || proj.targetNetId <= 0 || !targets) {
            return;
        }
        let target: TargetBody | undefined;
        for (let i = 0; i < targets.length; i++) {
            if (targets[i].netId === proj.targetNetId) {
                target = targets[i];
                break;
            }
        }
        if (!target) return;

        const toX = target.x - proj.posX;
        const toZ = target.z - proj.posZ;
        const dist = Math.hypot(toX, toZ);
        if (dist <= 1e-6) return;

        const curAngle = Math.atan2(proj.velX, proj.velZ);
        const desAngle = Math.atan2(toX, toZ);
        let diff = desAngle - curAngle;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;

        const maxTurn = proj.homingTurnRateDeg * DEG_TO_RAD * dt;
        const turn = diff > maxTurn ? maxTurn : diff < -maxTurn ? -maxTurn : diff;
        const nextAngle = curAngle + turn;
        proj.velX = Math.sin(nextAngle) * proj.speed;
        proj.velZ = Math.cos(nextAngle) * proj.speed;
    }

    private stepSingle(
        proj: ActiveProjectile,
        dt: number,
        targets?: ReadonlyArray<TargetBody>
    ): ProjectileHitEvent[] {
        const dtMs = dt * 1000;
        proj.remainingTtlMs -= dtMs;
        if (proj.remainingTtlMs <= 0) {
            proj.alive = false;
            return [];
        }

        this.applyFixedHoming(proj, dt, targets);

        const trace = traceSegmentWithBounce(
            proj.posX,
            proj.posZ,
            proj.velX,
            proj.velZ,
            dt,
            proj.radius,
            proj.bouncesRemaining,
            this.arena,
            2
        );

        const hits: ProjectileHitEvent[] = [];

        if (targets && targets.length > 0 && trace.segments.length > 0) {
            for (let s = 0; s < trace.segments.length && proj.alive; s++) {
                const seg = trace.segments[s];
                const segHits: Array<{ t: number; target: TargetBody; hitX: number; hitZ: number }> = [];

                for (let i = 0; i < targets.length; i++) {
                    const target = targets[i];
                    if (target.netId === proj.casterNetId) continue;
                    if (proj.casterTeam !== undefined && target.team === proj.casterTeam) continue;
                    if (proj.hitNetIds.has(target.netId)) continue;

                    const t = intersectSegmentCircle(
                        seg.fromX,
                        seg.fromZ,
                        seg.toX,
                        seg.toZ,
                        target.x,
                        target.z,
                        proj.radius + target.radius
                    );
                    if (t !== null) {
                        segHits.push({
                            t,
                            target,
                            hitX: seg.fromX + (seg.toX - seg.fromX) * t,
                            hitZ: seg.fromZ + (seg.toZ - seg.fromZ) * t,
                        });
                    }
                }

                segHits.sort((a, b) => a.t - b.t || a.target.netId - b.target.netId);

                for (let h = 0; h < segHits.length && proj.alive; h++) {
                    const hit = segHits[h];
                    proj.hitNetIds.add(hit.target.netId);

                    if (proj.pierceRemaining > 0) {
                        proj.pierceRemaining -= 1;
                        hits.push({
                            bulletId: proj.bulletId,
                            casterNetId: proj.casterNetId,
                            hitNetId: hit.target.netId,
                            hitX: hit.hitX,
                            hitZ: hit.hitZ,
                            damage: proj.damage,
                            destroyBullet: false,
                        });
                    } else {
                        proj.posX = hit.hitX;
                        proj.posZ = hit.hitZ;
                        proj.alive = false;
                        hits.push({
                            bulletId: proj.bulletId,
                            casterNetId: proj.casterNetId,
                            hitNetId: hit.target.netId,
                            hitX: hit.hitX,
                            hitZ: hit.hitZ,
                            damage: proj.damage,
                            destroyBullet: true,
                        });
                    }
                }
            }
        }

        if (proj.alive) {
            proj.posX = trace.endX;
            proj.posZ = trace.endZ;
            proj.velX = trace.velX;
            proj.velZ = trace.velZ;
            proj.bouncesRemaining = trace.bouncesRemaining;
            if (trace.stoppedByWall) {
                proj.alive = false;
            }
        }

        proj.ageMs += dtMs;
        proj.stepCount += 1;

        return hits;
    }
}
