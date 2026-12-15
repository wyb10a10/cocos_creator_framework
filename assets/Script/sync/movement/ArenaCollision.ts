/**
 * 无 `cc` 依赖的确定性 2.5D（XZ 平面）竞技场碰撞模块，支持沿墙滑动、
 * 闵可夫斯基膨胀 AABB 扫掠反弹反射及视线（LOS）检测。
 */

export interface AabbObstacle {
    id?: string;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
}

export interface ArenaBounds {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
}

export interface ArenaMapLike {
    readonly bounds: ArenaBounds;
    readonly obstacles: ReadonlyArray<AabbObstacle>;
}

export interface CircleMoveResult {
    posX: number;
    posZ: number;
    actualDeltaX: number;
    actualDeltaZ: number;
    collided: boolean;
    hitCount: number;
    lastNormalX: number;
    lastNormalZ: number;
}

export interface BounceHit {
    posX: number;
    posZ: number;
    normalX: number;
    normalZ: number;
    obstacleId?: string;
    isBoundary: boolean;
}

export interface TraceSegment {
    fromX: number;
    fromZ: number;
    toX: number;
    toZ: number;
}

export interface TraceBounceResult {
    endX: number;
    endZ: number;
    velX: number;
    velZ: number;
    bouncesRemaining: number;
    bouncesUsed: number;
    stoppedByWall: boolean;
    hits: BounceHit[];
    segments: TraceSegment[];
}

const EPS = 1e-9;
const ZERO_DIST_SQ_EPS = 1e-12;
const SLIDE_ITERATIONS = 4;
const MAX_SUBSTEPS = 16;

export function clamp(value: number, min: number, max: number): number {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function sanitizeFinite(value: number, fallback = 0): number {
    return Number.isFinite(value) ? value : fallback;
}

export class ArenaCollision implements ArenaMapLike {
    public readonly bounds: ArenaBounds;
    public readonly obstacles: ReadonlyArray<AabbObstacle>;

    constructor(bounds: ArenaBounds, obstacles: AabbObstacle[] = []) {
        const minX = Math.min(bounds.minX, bounds.maxX);
        const maxX = Math.max(bounds.minX, bounds.maxX);
        const minZ = Math.min(bounds.minZ, bounds.maxZ);
        const maxZ = Math.max(bounds.minZ, bounds.maxZ);
        this.bounds = { minX, maxX, minZ, maxZ };
        this.obstacles = obstacles.map((obs) => ({
            id: obs.id,
            minX: Math.min(obs.minX, obs.maxX),
            maxX: Math.max(obs.minX, obs.maxX),
            minZ: Math.min(obs.minZ, obs.maxZ),
            maxZ: Math.max(obs.minZ, obs.maxZ),
        }));
    }

    public resolveCircleMove(
        startX: number,
        startZ: number,
        deltaX: number,
        deltaZ: number,
        radius: number
    ): CircleMoveResult {
        return resolveCircleMove(startX, startZ, deltaX, deltaZ, radius, this);
    }

    public traceSegmentWithBounce(
        startX: number,
        startZ: number,
        velX: number,
        velZ: number,
        dt: number,
        radius: number,
        bouncesRemaining: number,
        maxSubReflections = 2
    ): TraceBounceResult {
        return traceSegmentWithBounce(
            startX,
            startZ,
            velX,
            velZ,
            dt,
            radius,
            bouncesRemaining,
            this,
            maxSubReflections
        );
    }

    public hasLineOfSight(
        x1: number,
        z1: number,
        x2: number,
        z2: number,
        padding = 0
    ): boolean {
        return hasLineOfSight(x1, z1, x2, z2, this, padding);
    }

    public isPointBlocked(x: number, z: number, padding = 0): boolean {
        return isPointBlocked(x, z, this, padding);
    }
}

export function isPointInsideObstacle(
    x: number,
    z: number,
    obs: AabbObstacle,
    padding = 0
): boolean {
    const pad = Math.max(0, padding);
    return (
        x >= obs.minX - pad &&
        x <= obs.maxX + pad &&
        z >= obs.minZ - pad &&
        z <= obs.maxZ + pad
    );
}

export function isPointBlocked(
    x: number,
    z: number,
    arena: ArenaMapLike,
    padding = 0
): boolean {
    const pad = Math.max(0, padding);
    const { bounds, obstacles } = arena;
    if (
        x < bounds.minX + pad ||
        x > bounds.maxX - pad ||
        z < bounds.minZ + pad ||
        z > bounds.maxZ - pad
    ) {
        return true;
    }
    for (let i = 0; i < obstacles.length; i++) {
        if (isPointInsideObstacle(x, z, obstacles[i], pad)) {
            return true;
        }
    }
    return false;
}

/**
 * 结算 2.5D 圆形移动与轴对齐障碍物及竞技场边界的碰撞，
 * 采用防穿墙子步进与迭代推出算法，确保：
 * - 斜向推墙时保持切向速度平滑滑动。
 * - 推入垂直墙体构成的凹角时稳定收敛，不会穿墙或产生 0/0 NaN。
 */
export function resolveCircleMove(
    startX: number,
    startZ: number,
    deltaX: number,
    deltaZ: number,
    radius: number,
    arena: ArenaMapLike
): CircleMoveResult {
    const sX = sanitizeFinite(startX);
    const sZ = sanitizeFinite(startZ);
    const dX = sanitizeFinite(deltaX);
    const dZ = sanitizeFinite(deltaZ);
    const r = Math.max(0, sanitizeFinite(radius));
    const rSq = r * r;

    const dist = Math.hypot(dX, dZ);
    const maxStep = Math.max(r * 0.5, 0.05);
    const subSteps = dist > maxStep
        ? Math.min(MAX_SUBSTEPS, Math.max(1, Math.ceil(dist / maxStep)))
        : 1;
    const stepDx = dX / subSteps;
    const stepDz = dZ / subSteps;

    const { bounds, obstacles } = arena;
    const width = bounds.maxX - bounds.minX;
    const depth = bounds.maxZ - bounds.minZ;
    const minAllowedX = width >= r * 2 ? bounds.minX + r : (bounds.minX + bounds.maxX) * 0.5;
    const maxAllowedX = width >= r * 2 ? bounds.maxX - r : minAllowedX;
    const minAllowedZ = depth >= r * 2 ? bounds.minZ + r : (bounds.minZ + bounds.maxZ) * 0.5;
    const maxAllowedZ = depth >= r * 2 ? bounds.maxZ - r : minAllowedZ;

    let x = sX;
    let z = sZ;
    let collided = false;
    let hitCount = 0;
    let lastNormalX = 0;
    let lastNormalZ = 0;

    for (let step = 0; step < subSteps; step++) {
        x += stepDx;
        z += stepDz;

        for (let iter = 0; iter < SLIDE_ITERATIONS; iter++) {
            let iterHit = false;

            for (let i = 0; i < obstacles.length; i++) {
                const obs = obstacles[i];
                const closestX = clamp(x, obs.minX, obs.maxX);
                const closestZ = clamp(z, obs.minZ, obs.maxZ);
                const diffX = x - closestX;
                const diffZ = z - closestZ;
                const distSq = diffX * diffX + diffZ * diffZ;

                if (distSq >= rSq) {
                    continue;
                }

                iterHit = true;
                collided = true;
                hitCount++;

                if (distSq > ZERO_DIST_SQ_EPS) {
                    const d = Math.sqrt(distSq);
                    const nx = diffX / d;
                    const nz = diffZ / d;
                    const pen = r - d;
                    x += nx * pen;
                    z += nz * pen;
                    lastNormalX = nx;
                    lastNormalZ = nz;
                } else {
                    // 圆心位于 AABB 内部或恰好落在表面上：沿穿透最浅的轴推出
                    const penLeft = x - obs.minX;
                    const penRight = obs.maxX - x;
                    const penBottom = z - obs.minZ;
                    const penTop = obs.maxZ - z;

                    let minPen = penLeft;
                    let axis = 0; // 0: 左(-X), 1: 右(+X), 2: 下(-Z), 3: 上(+Z)
                    if (penRight < minPen) {
                        minPen = penRight;
                        axis = 1;
                    }
                    if (penBottom < minPen) {
                        minPen = penBottom;
                        axis = 2;
                    }
                    if (penTop < minPen) {
                        axis = 3;
                    }

                    if (axis === 0) {
                        x = obs.minX - r;
                        lastNormalX = -1;
                        lastNormalZ = 0;
                    } else if (axis === 1) {
                        x = obs.maxX + r;
                        lastNormalX = 1;
                        lastNormalZ = 0;
                    } else if (axis === 2) {
                        z = obs.minZ - r;
                        lastNormalX = 0;
                        lastNormalZ = -1;
                    } else {
                        z = obs.maxZ + r;
                        lastNormalX = 0;
                        lastNormalZ = 1;
                    }
                }
            }

            // 竞技场边界钳制
            if (x < minAllowedX) {
                x = minAllowedX;
                iterHit = true;
                collided = true;
                hitCount++;
                lastNormalX = 1;
                lastNormalZ = 0;
            } else if (x > maxAllowedX) {
                x = maxAllowedX;
                iterHit = true;
                collided = true;
                hitCount++;
                lastNormalX = -1;
                lastNormalZ = 0;
            }

            if (z < minAllowedZ) {
                z = minAllowedZ;
                iterHit = true;
                collided = true;
                hitCount++;
                lastNormalX = 0;
                lastNormalZ = 1;
            } else if (z > maxAllowedZ) {
                z = maxAllowedZ;
                iterHit = true;
                collided = true;
                hitCount++;
                lastNormalX = 0;
                lastNormalZ = -1;
            }

            if (!iterHit) {
                break;
            }
        }
    }

    return {
        posX: x,
        posZ: z,
        actualDeltaX: x - sX,
        actualDeltaZ: z - sZ,
        collided,
        hitCount,
        lastNormalX,
        lastNormalZ,
    };
}

interface InternalSweepHit {
    t: number;
    nx: number;
    nz: number;
    snapX: number | null;
    snapZ: number | null;
    obstacleId?: string;
    isBoundary: boolean;
}

function sweepAgainstExpandedAabb(
    ox: number,
    oz: number,
    dx: number,
    dz: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number
): { t: number; nx: number; nz: number; snapX: number | null; snapZ: number | null } | null {
    let txMin: number;
    let txMax: number;
    let nxEnter = 0;

    if (Math.abs(dx) < 1e-12) {
        if (ox < minX - EPS || ox > maxX + EPS) {
            return null;
        }
        txMin = -Infinity;
        txMax = Infinity;
    } else {
        const invDx = 1 / dx;
        const t1 = (minX - ox) * invDx;
        const t2 = (maxX - ox) * invDx;
        if (t1 <= t2) {
            txMin = t1;
            txMax = t2;
            nxEnter = -1;
        } else {
            txMin = t2;
            txMax = t1;
            nxEnter = 1;
        }
    }

    let tzMin: number;
    let tzMax: number;
    let nzEnter = 0;

    if (Math.abs(dz) < 1e-12) {
        if (oz < minZ - EPS || oz > maxZ + EPS) {
            return null;
        }
        tzMin = -Infinity;
        tzMax = Infinity;
    } else {
        const invDz = 1 / dz;
        const t1 = (minZ - oz) * invDz;
        const t2 = (maxZ - oz) * invDz;
        if (t1 <= t2) {
            tzMin = t1;
            tzMax = t2;
            nzEnter = -1;
        } else {
            tzMin = t2;
            tzMax = t1;
            nzEnter = 1;
        }
    }

    const tEnter = Math.max(txMin, tzMin);
    const tExit = Math.min(txMax, tzMax);

    if (tEnter > tExit || tExit < 0 || tEnter > 1) {
        return null;
    }

    if (tEnter >= 0) {
        let nx = 0;
        let nz = 0;
        let snapX: number | null = null;
        let snapZ: number | null = null;

        if (txMin > tzMin + 1e-12) {
            nx = nxEnter;
            snapX = nxEnter < 0 ? minX : maxX;
        } else if (tzMin > txMin + 1e-12) {
            nz = nzEnter;
            snapZ = nzEnter < 0 ? minZ : maxZ;
        } else {
            // 精确命中角点：采用对角外法线以保持反射对称
            const invSqrt2 = Math.SQRT1_2;
            nx = nxEnter * invSqrt2;
            nz = nzEnter * invSqrt2;
            snapX = nxEnter < 0 ? minX : maxX;
            snapZ = nzEnter < 0 ? minZ : maxZ;
        }

        if (dx * nx + dz * nz >= 0) {
            return null;
        }
        return { t: tEnter, nx, nz, snapX, snapZ };
    }

    // 起点位于膨胀闵可夫斯基包围盒内：仅在继续深入核心障碍物时才触发碰撞。
    // 若贴墙射击时枪口位于膨胀边缘内且朝墙外飞离，则允许干净射出。
    if (tExit <= EPS) {
        return null;
    }
    const centerX = (minX + maxX) * 0.5;
    const centerZ = (minZ + maxZ) * 0.5;
    if ((centerX - ox) * dx + (centerZ - oz) * dz <= 0) {
        return null;
    }

    const candidates: Array<{ dist: number; nx: number; nz: number; snapX: number | null; snapZ: number | null }> = [
        { dist: Math.abs(ox - minX), nx: -1, nz: 0, snapX: minX, snapZ: null },
        { dist: Math.abs(maxX - ox), nx: 1, nz: 0, snapX: maxX, snapZ: null },
        { dist: Math.abs(oz - minZ), nx: 0, nz: -1, snapX: null, snapZ: minZ },
        { dist: Math.abs(maxZ - oz), nx: 0, nz: 1, snapX: null, snapZ: maxZ },
    ];

    let best: typeof candidates[0] | null = null;
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (dx * c.nx + dz * c.nz < 0) {
            if (!best || c.dist < best.dist) {
                best = c;
            }
        }
    }

    if (!best) {
        return null;
    }
    return { t: 0, nx: best.nx, nz: best.nz, snapX: best.snapX, snapZ: best.snapZ };
}

function findEarliestSweepHit(
    ox: number,
    oz: number,
    dx: number,
    dz: number,
    radius: number,
    arena: ArenaMapLike
): InternalSweepHit | null {
    let best: InternalSweepHit | null = null;
    const { bounds, obstacles } = arena;

    const minXLimit = bounds.minX + radius;
    const maxXLimit = bounds.maxX - radius;
    const minZLimit = bounds.minZ + radius;
    const maxZLimit = bounds.maxZ - radius;

    const consider = (cand: InternalSweepHit): void => {
        if (cand.t < 0 || cand.t > 1) return;
        if (!best || cand.t < best.t - 1e-12) {
            best = cand;
        }
    };

    // 1. 竞技场边界墙体
    if (dx < -1e-12) {
        const t = ox <= minXLimit + EPS ? 0 : (minXLimit - ox) / dx;
        if (t >= 0 && t <= 1) {
            consider({ t, nx: 1, nz: 0, snapX: minXLimit, snapZ: null, isBoundary: true });
        }
    } else if (dx > 1e-12) {
        const t = ox >= maxXLimit - EPS ? 0 : (maxXLimit - ox) / dx;
        if (t >= 0 && t <= 1) {
            consider({ t, nx: -1, nz: 0, snapX: maxXLimit, snapZ: null, isBoundary: true });
        }
    }

    if (dz < -1e-12) {
        const t = oz <= minZLimit + EPS ? 0 : (minZLimit - oz) / dz;
        if (t >= 0 && t <= 1) {
            consider({ t, nx: 0, nz: 1, snapX: null, snapZ: minZLimit, isBoundary: true });
        }
    } else if (dz > 1e-12) {
        const t = oz >= maxZLimit - EPS ? 0 : (maxZLimit - oz) / dz;
        if (t >= 0 && t <= 1) {
            consider({ t, nx: 0, nz: -1, snapX: null, snapZ: maxZLimit, isBoundary: true });
        }
    }

    // 2. 膨胀闵可夫斯基 AABB 障碍物
    for (let i = 0; i < obstacles.length; i++) {
        const obs = obstacles[i];
        const hit = sweepAgainstExpandedAabb(
            ox,
            oz,
            dx,
            dz,
            obs.minX - radius,
            obs.maxX + radius,
            obs.minZ - radius,
            obs.maxZ + radius
        );
        if (hit) {
            consider({
                t: hit.t,
                nx: hit.nx,
                nz: hit.nz,
                snapX: hit.snapX,
                snapZ: hit.snapZ,
                obstacleId: obs.id,
                isBoundary: false,
            });
        }
    }

    return best;
}

/**
 * 基于 Slab 法的精确线段/圆形扫掠检测，针对膨胀闵可夫斯基 AABB 与竞技场边界，
 * 在单个固定 dt 步长内最多支持 `maxSubReflections`（默认 2）次连续反射，实现 100% 确定性墙角反弹。
 */
export function traceSegmentWithBounce(
    startX: number,
    startZ: number,
    velX: number,
    velZ: number,
    dt: number,
    radius: number,
    bouncesRemaining: number,
    arena: ArenaMapLike,
    maxSubReflections = 2
): TraceBounceResult {
    let curX = sanitizeFinite(startX);
    let curZ = sanitizeFinite(startZ);
    let curVx = sanitizeFinite(velX);
    let curVz = sanitizeFinite(velZ);
    let remDt = Math.max(0, sanitizeFinite(dt));
    const r = Math.max(0, sanitizeFinite(radius));
    let remBounces = Math.max(0, Math.floor(sanitizeFinite(bouncesRemaining)));
    const maxRefs = Math.max(0, Math.floor(maxSubReflections));

    let bouncesUsed = 0;
    let stoppedByWall = false;
    const hits: BounceHit[] = [];
    const segments: TraceSegment[] = [];

    for (let iter = 0; iter <= maxRefs; iter++) {
        if (remDt <= 1e-12) {
            break;
        }
        const dx = curVx * remDt;
        const dz = curVz * remDt;
        if (dx * dx + dz * dz <= 1e-18) {
            break;
        }

        const hit = findEarliestSweepHit(curX, curZ, dx, dz, r, arena);
        if (!hit) {
            const nextX = curX + dx;
            const nextZ = curZ + dz;
            segments.push({ fromX: curX, fromZ: curZ, toX: nextX, toZ: nextZ });
            curX = nextX;
            curZ = nextZ;
            remDt = 0;
            break;
        }

        const hitX = hit.snapX !== null ? hit.snapX : curX + dx * hit.t;
        const hitZ = hit.snapZ !== null ? hit.snapZ : curZ + dz * hit.t;

        if (Math.hypot(hitX - curX, hitZ - curZ) > 1e-12 || segments.length === 0) {
            segments.push({ fromX: curX, fromZ: curZ, toX: hitX, toZ: hitZ });
        }

        hits.push({
            posX: hitX,
            posZ: hitZ,
            normalX: hit.nx,
            normalZ: hit.nz,
            obstacleId: hit.obstacleId,
            isBoundary: hit.isBoundary,
        });

        curX = hitX;
        curZ = hitZ;

        if (remBounces <= 0) {
            stoppedByWall = true;
            remDt = 0;
            break;
        }

        // 反射速度：v' = v - 2*(v·n)*n
        const dot = curVx * hit.nx + curVz * hit.nz;
        curVx = curVx - 2 * dot * hit.nx;
        curVz = curVz - 2 * dot * hit.nz;
        remBounces -= 1;
        bouncesUsed += 1;
        remDt = remDt * (1 - hit.t);

        if (iter === maxRefs) {
            // 达到单步长最大反射次数上限：速度已反射完成，留待下一 tick 继续前进
            break;
        }
    }

    return {
        endX: curX,
        endZ: curZ,
        velX: curVx,
        velZ: curVz,
        bouncesRemaining: remBounces,
        bouncesUsed,
        stoppedByWall,
        hits,
        segments,
    };
}

/**
 * 检测从 (x1, z1) 到 (x2, z2) 的直线段是否未被任何竞技场障碍物遮挡
 * （可选通过 `padding` 向外膨胀障碍物边界）。
 */
export function hasLineOfSight(
    x1: number,
    z1: number,
    x2: number,
    z2: number,
    arena: ArenaMapLike,
    padding = 0
): boolean {
    const sx = sanitizeFinite(x1);
    const sz = sanitizeFinite(z1);
    const ex = sanitizeFinite(x2);
    const ez = sanitizeFinite(z2);
    const pad = Math.max(0, sanitizeFinite(padding));
    const { bounds, obstacles } = arena;
    const minBx = bounds.minX + pad;
    const maxBx = bounds.maxX - pad;
    const minBz = bounds.minZ + pad;
    const maxBz = bounds.maxZ - pad;
    if (
        sx < minBx ||
        sx > maxBx ||
        sz < minBz ||
        sz > maxBz ||
        ex < minBx ||
        ex > maxBx ||
        ez < minBz ||
        ez > maxBz
    ) {
        return false;
    }
    const dx = ex - sx;
    const dz = ez - sz;

    for (let i = 0; i < obstacles.length; i++) {
        const obs = obstacles[i];
        const minX = obs.minX - pad;
        const maxX = obs.maxX + pad;
        const minZ = obs.minZ - pad;
        const maxZ = obs.maxZ + pad;

        if (Math.abs(dx) < 1e-12 && Math.abs(dz) < 1e-12) {
            if (sx >= minX && sx <= maxX && sz >= minZ && sz <= maxZ) {
                return false;
            }
            continue;
        }

        let txMin = -Infinity;
        let txMax = Infinity;
        if (Math.abs(dx) < 1e-12) {
            if (sx < minX || sx > maxX) continue;
        } else {
            const invDx = 1 / dx;
            const t1 = (minX - sx) * invDx;
            const t2 = (maxX - sx) * invDx;
            txMin = Math.min(t1, t2);
            txMax = Math.max(t1, t2);
        }

        let tzMin = -Infinity;
        let tzMax = Infinity;
        if (Math.abs(dz) < 1e-12) {
            if (sz < minZ || sz > maxZ) continue;
        } else {
            const invDz = 1 / dz;
            const t1 = (minZ - sz) * invDz;
            const t2 = (maxZ - sz) * invDz;
            tzMin = Math.min(t1, t2);
            tzMax = Math.max(t1, t2);
        }

        const tEnter = Math.max(txMin, tzMin);
        const tExit = Math.min(txMax, tzMax);
        if (tEnter <= tExit && tExit >= 0 && tEnter <= 1) {
            return false;
        }
    }

    return true;
}
