/**
 * 供 ServerNetDriver 进行实体可见性过滤的 AOI（Area-Of-Interest）策略。
 * 不依赖引擎（cc）。
 */

import { INetEntity } from './INetEntity';

export interface IAoiPolicy {
    gatherRelevantEntities(connId: number, allEntities: Iterable<INetEntity>): Set<INetEntity>;
}

/**
 * 全图广播策略：将世界中的所有实体同步给所有连接。
 * 适合小房间/竞技场类游戏（如弓箭传说、乱斗、合作 Boss 房）。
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
    /** 从 entity.getWorldPosition() 取用的平面轴：'xz'（3D 默认）或 'xy'（2D） */
    plane?: 'xz' | 'xy';
    /** 静态场景实体是否无视距离始终可见 */
    alwaysRelevantStatic?: boolean;
}

/**
 * 2D 空间网格 AOI 策略。
 * 若通过 setObserverPosition() 注册了显式观察点则优先使用；
 * 否则自动根据 `connId` 所拥有的实体位置推导观察者所在格子。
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

            // 自身拥有的实体及（按配置）静态场景实体始终保持可见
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

        // 保证可见父实体的子实体保持可见，同时可见子实体的父实体也被纳入集合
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
