/**
 * Area-Of-Interest (AOI) policies for ServerNetDriver entity filtering.
 * Zero engine ('cc') dependencies.
 */

import { INetEntity } from './INetEntity';

export interface IAoiPolicy {
    gatherRelevantEntities(connId: number, allEntities: Iterable<INetEntity>): Set<INetEntity>;
}

/**
 * Broadcasts every entity in the world to every connection.
 * Ideal for small arena/room games (Archero, brawl, co-op boss rooms).
 */
export class GlobalBroadcastAoiPolicy implements IAoiPolicy {
    public gatherRelevantEntities(_connId: number, allEntities: Iterable<INetEntity>): Set<INetEntity> {
        const result = new Set<INetEntity>();
        for (const entity of allEntities) {
            result.add(entity);
        }
        return result;
    }
}

export interface Grid2DAoiOptions {
    cellSize?: number;
    viewRadiusCells?: number;
    /** Plane axes used from entity.getWorldPosition(): 'xz' (3D default) or 'xy' (2D). */
    plane?: 'xz' | 'xy';
    /** Whether static scene entities are always relevant regardless of distance. */
    alwaysRelevantStatic?: boolean;
}

/**
 * 2D spatial grid AOI policy.
 * Uses explicit observer positions when registered via setObserverPosition(),
 * or automatically derives observer cell(s) from entities owned by `connId`.
 */
export class Grid2DAoiPolicy implements IAoiPolicy {
    public readonly cellSize: number;
    public readonly viewRadiusCells: number;
    public readonly plane: 'xz' | 'xy';
    public readonly alwaysRelevantStatic: boolean;

    private readonly observerPositions = new Map<number, [number, number]>();

    constructor(opts?: Grid2DAoiOptions) {
        this.cellSize = Math.max(0.001, opts?.cellSize ?? 20);
        this.viewRadiusCells = Math.max(0, Math.floor(opts?.viewRadiusCells ?? 1));
        this.plane = opts?.plane ?? 'xz';
        this.alwaysRelevantStatic = opts?.alwaysRelevantStatic ?? true;
    }

    public setObserverPosition(connId: number, a: number, b: number): void {
        this.observerPositions.set(connId, [a, b]);
    }

    public removeObserver(connId: number): void {
        this.observerPositions.delete(connId);
    }

    public gatherRelevantEntities(connId: number, allEntities: Iterable<INetEntity>): Set<INetEntity> {
        const list: INetEntity[] = [];
        const byNetId = new Map<number, INetEntity>();
        const observerCells: Array<[number, number]> = [];

        const explicitPos = this.observerPositions.get(connId);
        if (explicitPos) {
            observerCells.push([
                Math.floor(explicitPos[0] / this.cellSize),
                Math.floor(explicitPos[1] / this.cellSize),
            ]);
        }

        for (const entity of allEntities) {
            list.push(entity);
            byNetId.set(entity.netId, entity);
            if (!explicitPos && entity.ownerConnId === connId) {
                const coords = this.getPlaneCoords(entity);
                observerCells.push([
                    Math.floor(coords[0] / this.cellSize),
                    Math.floor(coords[1] / this.cellSize),
                ]);
            }
        }

        const relevant = new Set<INetEntity>();
        for (let i = 0; i < list.length; i++) {
            const entity = list[i];

            // Owned entities and (optionally) static scene entities are always relevant
            if (entity.ownerConnId === connId) {
                relevant.add(entity);
                continue;
            }
            if (this.alwaysRelevantStatic && entity.isStaticSceneEntity) {
                relevant.add(entity);
                continue;
            }
            if (observerCells.length === 0) {
                continue;
            }

            const [ex, ey] = this.getPlaneCoords(entity);
            const ecx = Math.floor(ex / this.cellSize);
            const ecy = Math.floor(ey / this.cellSize);

            for (let j = 0; j < observerCells.length; j++) {
                const [ocx, ocy] = observerCells[j];
                if (
                    Math.abs(ecx - ocx) <= this.viewRadiusCells &&
                    Math.abs(ecy - ocy) <= this.viewRadiusCells
                ) {
                    relevant.add(entity);
                    break;
                }
            }
        }

        // Ensure children of relevant parents stay relevant (and parents of relevant children are included)
        let changed = true;
        while (changed) {
            changed = false;
            for (let i = 0; i < list.length; i++) {
                const entity = list[i];
                if (entity.parentNetId === 0) continue;
                const parent = byNetId.get(entity.parentNetId);
                if (!parent) continue;
                if (relevant.has(parent) && !relevant.has(entity)) {
                    relevant.add(entity);
                    changed = true;
                } else if (relevant.has(entity) && !relevant.has(parent)) {
                    relevant.add(parent);
                    changed = true;
                }
            }
        }

        return relevant;
    }

    private getPlaneCoords(entity: INetEntity): [number, number] {
        const pos = entity.getWorldPosition ? entity.getWorldPosition() : [0, 0, 0];
        return this.plane === 'xy' ? [pos[0], pos[1]] : [pos[0], pos[2]];
    }
}
