/**
 * Zero-`cc` lightweight 2D Grid A* pathfinder built from ArenaCollision,
 * with obstacle inflation by agent radius, string-pulling waypoint smoothing
 * via `hasLineOfSight`, and sharp-turn detection for AI snapshot synchronization.
 */

import {
    ArenaMapLike,
    clamp,
    hasLineOfSight,
    isPointBlocked,
    isPointInsideObstacle,
} from './ArenaCollision';

export interface GridPoint {
    gx: number;
    gz: number;
}

export interface WorldPoint2D {
    x: number;
    z: number;
}

export interface GridPathfinderOptions {
    cellSize?: number;
    agentRadius?: number;
}

export interface PathSteeringResult {
    reachable: boolean;
    dirX: number;
    dirZ: number;
    sharpTurn: boolean;
    nextWaypointX: number;
    nextWaypointZ: number;
    waypoints: WorldPoint2D[];
}

interface HeapNode {
    index: number;
    f: number;
    g: number;
}

class MinHeap {
    private readonly data: HeapNode[] = [];

    public get size(): number {
        return this.data.length;
    }

    public push(node: HeapNode): void {
        this.data.push(node);
        this.siftUp(this.data.length - 1);
    }

    public pop(): HeapNode | undefined {
        if (this.data.length === 0) return undefined;
        const top = this.data[0];
        const last = this.data.pop()!;
        if (this.data.length > 0) {
            this.data[0] = last;
            this.siftDown(0);
        }
        return top;
    }

    private siftUp(idx: number): void {
        let i = idx;
        while (i > 0) {
            const p = (i - 1) >> 1;
            if (this.less(this.data[i], this.data[p])) {
                const tmp = this.data[i];
                this.data[i] = this.data[p];
                this.data[p] = tmp;
                i = p;
            } else {
                break;
            }
        }
    }

    private siftDown(idx: number): void {
        let i = idx;
        const n = this.data.length;
        while (true) {
            let smallest = i;
            const l = (i << 1) + 1;
            const r = l + 1;
            if (l < n && this.less(this.data[l], this.data[smallest])) {
                smallest = l;
            }
            if (r < n && this.less(this.data[r], this.data[smallest])) {
                smallest = r;
            }
            if (smallest !== i) {
                const tmp = this.data[i];
                this.data[i] = this.data[smallest];
                this.data[smallest] = tmp;
                i = smallest;
            } else {
                break;
            }
        }
    }

    private less(a: HeapNode, b: HeapNode): boolean {
        if (a.f !== b.f) return a.f < b.f;
        if (a.g !== b.g) return a.g > b.g; // prefer deeper nodes on tie
        return a.index < b.index;
    }
}

const DIRS: ReadonlyArray<{ dx: number; dz: number; cost: number }> = [
    { dx: 1, dz: 0, cost: 1 },
    { dx: -1, dz: 0, cost: 1 },
    { dx: 0, dz: 1, cost: 1 },
    { dx: 0, dz: -1, cost: 1 },
    { dx: 1, dz: 1, cost: Math.SQRT2 },
    { dx: 1, dz: -1, cost: Math.SQRT2 },
    { dx: -1, dz: 1, cost: Math.SQRT2 },
    { dx: -1, dz: -1, cost: Math.SQRT2 },
];

export class GridPathfinder {
    public readonly arena: ArenaMapLike;
    public readonly cellSize: number;
    public readonly agentRadius: number;
    public readonly cols: number;
    public readonly rows: number;
    private readonly blocked: Uint8Array;

    constructor(arena: ArenaMapLike, options: GridPathfinderOptions = {}) {
        this.arena = arena;
        this.cellSize = Math.max(0.1, options.cellSize ?? 0.5);
        this.agentRadius = Math.max(0, options.agentRadius ?? 0.45);

        const width = Math.max(this.cellSize, arena.bounds.maxX - arena.bounds.minX);
        const depth = Math.max(this.cellSize, arena.bounds.maxZ - arena.bounds.minZ);
        this.cols = Math.max(1, Math.ceil(width / this.cellSize));
        this.rows = Math.max(1, Math.ceil(depth / this.cellSize));
        this.blocked = new Uint8Array(this.cols * this.rows);

        this.rebuildGrid();
    }

    public rebuildGrid(): void {
        const { bounds, obstacles } = this.arena;
        const pad = this.agentRadius;

        for (let gz = 0; gz < this.rows; gz++) {
            const wz = bounds.minZ + (gz + 0.5) * this.cellSize;
            for (let gx = 0; gx < this.cols; gx++) {
                const wx = bounds.minX + (gx + 0.5) * this.cellSize;
                const idx = gz * this.cols + gx;

                if (
                    wx < bounds.minX + pad ||
                    wx > bounds.maxX - pad ||
                    wz < bounds.minZ + pad ||
                    wz > bounds.maxZ - pad
                ) {
                    this.blocked[idx] = 1;
                    continue;
                }

                let isBlocked = 0;
                for (let i = 0; i < obstacles.length; i++) {
                    if (isPointInsideObstacle(wx, wz, obstacles[i], pad)) {
                        isBlocked = 1;
                        break;
                    }
                }
                this.blocked[idx] = isBlocked;
            }
        }
    }

    public isCellWalkable(gx: number, gz: number): boolean {
        if (gx < 0 || gx >= this.cols || gz < 0 || gz >= this.rows) {
            return false;
        }
        return this.blocked[gz * this.cols + gx] === 0;
    }

    public worldToGrid(x: number, z: number): GridPoint {
        const gx = clamp(
            Math.floor((x - this.arena.bounds.minX) / this.cellSize),
            0,
            this.cols - 1
        );
        const gz = clamp(
            Math.floor((z - this.arena.bounds.minZ) / this.cellSize),
            0,
            this.rows - 1
        );
        return { gx, gz };
    }

    public gridToWorld(gx: number, gz: number): WorldPoint2D {
        return {
            x: this.arena.bounds.minX + (gx + 0.5) * this.cellSize,
            z: this.arena.bounds.minZ + (gz + 0.5) * this.cellSize,
        };
    }

    private findNearestWalkableCell(gx: number, gz: number, maxRadius = 6): GridPoint | null {
        if (this.isCellWalkable(gx, gz)) {
            return { gx, gz };
        }
        for (let r = 1; r <= maxRadius; r++) {
            let best: GridPoint | null = null;
            let bestDistSq = Infinity;
            for (let dz = -r; dz <= r; dz++) {
                for (let dx = -r; dx <= r; dx++) {
                    if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
                    const nx = gx + dx;
                    const nz = gz + dz;
                    if (!this.isCellWalkable(nx, nz)) continue;
                    const dSq = dx * dx + dz * dz;
                    if (dSq < bestDistSq) {
                        bestDistSq = dSq;
                        best = { gx: nx, gz: nz };
                    }
                }
            }
            if (best) return best;
        }
        return null;
    }

    /**
     * Finds a smoothed 2D path from `(startX, startZ)` to `(goalX, goalZ)`.
     * Returns empty array if unreachable.
     */
    public findPath(
        startX: number,
        startZ: number,
        goalX: number,
        goalZ: number
    ): WorldPoint2D[] {
        const startBlocked = isPointBlocked(startX, startZ, this.arena, this.agentRadius);
        const goalBlocked = isPointBlocked(goalX, goalZ, this.arena, this.agentRadius);

        // Fast path: direct unobstructed line of sight when both endpoints are valid walkable coordinates
        if (
            !startBlocked &&
            !goalBlocked &&
            hasLineOfSight(startX, startZ, goalX, goalZ, this.arena, this.agentRadius)
        ) {
            return [
                { x: startX, z: startZ },
                { x: goalX, z: goalZ },
            ];
        }

        const startRaw = this.worldToGrid(startX, startZ);
        const goalRaw = this.worldToGrid(goalX, goalZ);
        const start = this.findNearestWalkableCell(startRaw.gx, startRaw.gz);
        const goal = this.findNearestWalkableCell(goalRaw.gx, goalRaw.gz);
        if (!start || !goal) {
            return [];
        }

        const total = this.cols * this.rows;
        const gScore = new Float64Array(total);
        gScore.fill(Infinity);
        const cameFrom = new Int32Array(total);
        cameFrom.fill(-1);
        const closed = new Uint8Array(total);

        const startIdx = start.gz * this.cols + start.gx;
        const goalIdx = goal.gz * this.cols + goal.gx;

        const heuristic = (gx: number, gz: number): number => {
            const dx = Math.abs(gx - goal.gx);
            const dz = Math.abs(gz - goal.gz);
            return dx + dz + (Math.SQRT2 - 2) * Math.min(dx, dz);
        };

        const open = new MinHeap();
        gScore[startIdx] = 0;
        open.push({ index: startIdx, g: 0, f: heuristic(start.gx, start.gz) });

        let found = false;
        while (open.size > 0) {
            const cur = open.pop()!;
            if (closed[cur.index]) continue;
            closed[cur.index] = 1;

            if (cur.index === goalIdx) {
                found = true;
                break;
            }

            const cx = cur.index % this.cols;
            const cz = (cur.index - cx) / this.cols;

            for (let i = 0; i < DIRS.length; i++) {
                const d = DIRS[i];
                const nx = cx + d.dx;
                const nz = cz + d.dz;
                if (!this.isCellWalkable(nx, nz)) continue;

                // Disallow cutting across blocked obstacle corners on diagonal moves
                if (d.dx !== 0 && d.dz !== 0) {
                    if (!this.isCellWalkable(cx + d.dx, cz) || !this.isCellWalkable(cx, cz + d.dz)) {
                        continue;
                    }
                }

                const nIdx = nz * this.cols + nx;
                if (closed[nIdx]) continue;

                const tentativeG = cur.g + d.cost;
                if (tentativeG < gScore[nIdx]) {
                    gScore[nIdx] = tentativeG;
                    cameFrom[nIdx] = cur.index;
                    open.push({
                        index: nIdx,
                        g: tentativeG,
                        f: tentativeG + heuristic(nx, nz),
                    });
                }
            }
        }

        if (!found) {
            return [];
        }

        // Reconstruct raw grid waypoints
        const rawPoints: WorldPoint2D[] = [];
        let cursor = goalIdx;
        while (cursor !== -1) {
            const gx = cursor % this.cols;
            const gz = (cursor - gx) / this.cols;
            rawPoints.push(this.gridToWorld(gx, gz));
            cursor = cameFrom[cursor];
        }
        rawPoints.reverse();

        // Anchor exact start & goal only when they are not embedded inside obstacles / out of bounds
        const fullPoints: WorldPoint2D[] = [];
        if (!startBlocked) {
            fullPoints.push({ x: startX, z: startZ });
        }
        fullPoints.push(...rawPoints);
        if (!goalBlocked) {
            fullPoints.push({ x: goalX, z: goalZ });
        }

        return this.smoothPath(fullPoints);
    }

    /**
     * String-pulling waypoint smoothing via `hasLineOfSight`.
     */
    public smoothPath(points: ReadonlyArray<WorldPoint2D>): WorldPoint2D[] {
        if (points.length <= 2) {
            return points.map((p) => ({ x: p.x, z: p.z }));
        }

        const smoothed: WorldPoint2D[] = [{ x: points[0].x, z: points[0].z }];
        let anchor = 0;

        while (anchor < points.length - 1) {
            let farthest = anchor + 1;
            for (let probe = points.length - 1; probe > anchor + 1; probe--) {
                if (
                    hasLineOfSight(
                        points[anchor].x,
                        points[anchor].z,
                        points[probe].x,
                        points[probe].z,
                        this.arena,
                        this.agentRadius
                    )
                ) {
                    farthest = probe;
                    break;
                }
            }
            smoothed.push({ x: points[farthest].x, z: points[farthest].z });
            anchor = farthest;
        }

        return smoothed;
    }

    /**
     * Computes the normalized steering direction along the smoothed A* path
     * and flags sharp turns (e.g. > 35°) so server NavAgentSync can emit
     * immediate snapshots to prevent client interpolation corner-cutting.
     */
    public computeSteering(
        fromX: number,
        fromZ: number,
        targetX: number,
        targetZ: number,
        prevDirX = 0,
        prevDirZ = 0,
        sharpTurnDeg = 35
    ): PathSteeringResult {
        const waypoints = this.findPath(fromX, fromZ, targetX, targetZ);
        if (waypoints.length === 0) {
            return {
                reachable: false,
                dirX: 0,
                dirZ: 0,
                sharpTurn: false,
                nextWaypointX: fromX,
                nextWaypointZ: fromZ,
                waypoints: [],
            };
        }

        // Select first waypoint meaningfully ahead of current position
        let nextWp = waypoints[waypoints.length - 1];
        for (let i = 1; i < waypoints.length; i++) {
            const dist = Math.hypot(waypoints[i].x - fromX, waypoints[i].z - fromZ);
            if (dist > 0.12) {
                nextWp = waypoints[i];
                break;
            }
        }

        const dx = nextWp.x - fromX;
        const dz = nextWp.z - fromZ;
        const len = Math.hypot(dx, dz);
        if (len <= 1e-6) {
            return {
                reachable: true,
                dirX: 0,
                dirZ: 0,
                sharpTurn: false,
                nextWaypointX: nextWp.x,
                nextWaypointZ: nextWp.z,
                waypoints,
            };
        }

        const dirX = dx / len;
        const dirZ = dz / len;

        let sharpTurn = false;
        const prevLen = Math.hypot(prevDirX, prevDirZ);
        if (prevLen > 1e-6) {
            const pnx = prevDirX / prevLen;
            const pnz = prevDirZ / prevLen;
            const dot = pnx * dirX + pnz * dirZ;
            const thresholdCos = Math.cos((sharpTurnDeg * Math.PI) / 180);
            if (dot < thresholdCos) {
                sharpTurn = true;
            }
        }

        return {
            reachable: true,
            dirX,
            dirZ,
            sharpTurn,
            nextWaypointX: nextWp.x,
            nextWaypointZ: nextWp.z,
            waypoints,
        };
    }
}
