/**
 * 多实例隔离的网络世界容器（Spec §6.1）。
 * 无全局可变状态；通过 worldOriginOffset 支持 PIE 多世界空间隔离。
 * 不依赖引擎（cc）。
 */

import { INetEntity, NetMode, NetRole } from './INetEntity';
import { PackageMap } from './PackageMap';

export const DEFAULT_WORLD_SPACING = 5000;

export interface NetWorldOptions {
    mode: NetMode;
    worldIndex?: number;
    worldSpacing?: number;
}

export interface SpawnServerEntityOptions {
    ownerConnId?: number;
    parentNetId?: number;
    prefabKey?: string;
}

export class NetWorld {
    public readonly mode: NetMode;
    public readonly worldIndex: number;
    public readonly worldOriginOffset: [number, number, number];
    public readonly packageMap: PackageMap = new PackageMap();

    public worldTick: number = 0;
    public serverTimeMs: number = 0;

    /** 绑定的 ServerNetDriver 或 ClientNetDriver 实例（使用宽松类型以避免循环引用） */
    public driver: any = null;

    /** 由 ServerNetDriver / ClientNetDriver 挂载的生命周期回调 */
    public onEntitySpawned?: (entity: INetEntity) => void;
    public onEntityDestroyed?: (entity: INetEntity) => void;
    public onEntityOwnerChanged?: (
        entity: INetEntity,
        newOwnerConnId: number,
        oldOwnerConnId: number
    ) => void;

    private readonly entities = new Map<number, INetEntity>();

    constructor(opts: NetWorldOptions) {
        this.mode = opts.mode;
        this.worldIndex = opts.worldIndex ?? 0;
        const spacing = opts.worldSpacing ?? DEFAULT_WORLD_SPACING;
        this.worldOriginOffset = [this.worldIndex * spacing, 0, 0];
    }

    public get isServer(): boolean {
        return this.mode === NetMode.DedicatedServer || this.mode === NetMode.ListenServer;
    }

    public get isClient(): boolean {
        return this.mode === NetMode.Client || this.mode === NetMode.ListenServer;
    }

    public get isDedicatedServer(): boolean {
        return this.mode === NetMode.DedicatedServer;
    }

    public registerStaticEntity(netId: number, entity: INetEntity): void {
        this.packageMap.registerStatic(netId, entity);
        entity.spawnEpoch = Math.max(1, entity.spawnEpoch || 1);
        entity.conditionEpoch = Math.max(1, entity.conditionEpoch || 1);
        entity.netRole = this.isServer ? NetRole.Authority : NetRole.SimulatedProxy;
        this.entities.set(netId, entity);
        entity.onNetBound?.(this, entity.netRole);
        if (this.isServer) {
            entity.onNetStart?.();
            this.onEntitySpawned?.(entity);
        }
    }

    public spawnServerEntity(entity: INetEntity, opts?: SpawnServerEntityOptions): number {
        if (!this.isServer) {
            throw new Error('spawnServerEntity can only be called on a Server NetWorld');
        }
        const netId = this.packageMap.allocateDynamicId();
        entity.netId = netId;
        entity.spawnEpoch = 1;
        entity.conditionEpoch = Math.max(1, entity.conditionEpoch || 1);
        entity.ownerConnId = opts?.ownerConnId ?? entity.ownerConnId ?? 0;
        entity.parentNetId = opts?.parentNetId ?? entity.parentNetId ?? 0;
        if (opts?.prefabKey !== undefined) {
            entity.prefabKey = opts.prefabKey;
        }
        entity.netRole = NetRole.Authority;
        entity.isStaticSceneEntity = false;

        this.packageMap.bindEntity(netId, entity);
        this.entities.set(netId, entity);
        entity.onNetBound?.(this, NetRole.Authority);
        entity.onNetStart?.();
        this.onEntitySpawned?.(entity);
        return netId;
    }

    public destroyServerEntity(netId: number): void {
        if (!this.isServer) {
            throw new Error('destroyServerEntity can only be called on a Server NetWorld');
        }
        const entity = this.entities.get(netId);
        if (!entity) return;

        this.entities.delete(netId);
        this.packageMap.unbindEntity(netId);
        this.onEntityDestroyed?.(entity);
        entity.onNetDestroy?.();
    }

    public setOwner(netId: number, newOwnerConnId: number): void {
        if (!this.isServer) {
            throw new Error('setOwner can only be called on a Server NetWorld');
        }
        const entity = this.entities.get(netId);
        if (!entity) {
            throw new Error(`Entity with netId ${netId} not found in NetWorld`);
        }
        const oldOwnerConnId = entity.ownerConnId;
        if (oldOwnerConnId === newOwnerConnId) {
            return;
        }
        entity.ownerConnId = newOwnerConnId;
        entity.conditionEpoch = (entity.conditionEpoch || 0) + 1;
        this.onEntityOwnerChanged?.(entity, newOwnerConnId, oldOwnerConnId);
    }

    /** @internal 供 ClientNetDriver 在实体进入 Bound/Active 状态时调用 */
    public registerClientEntity(entity: INetEntity): void {
        this.entities.set(entity.netId, entity);
    }

    /** @internal 供 ClientNetDriver 在实体停用或销毁时调用 */
    public unregisterClientEntity(netId: number): void {
        this.entities.delete(netId);
    }

    public getEntity(netId: number): INetEntity | null {
        return this.entities.get(netId) ?? null;
    }

    public getAllEntities(): IterableIterator<INetEntity> {
        return this.entities.values();
    }

    public get entityCount(): number {
        return this.entities.size;
    }
}
