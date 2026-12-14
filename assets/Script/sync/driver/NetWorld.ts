/**
 * Multi-instance isolated network world container (Spec §6.1).
 * Zero global mutable state; supports PIE multi-world spatial isolation via worldOriginOffset.
 * Zero engine ('cc') dependencies.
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

    /** Attached ServerNetDriver or ClientNetDriver instance (typed loosely to avoid circular imports). */
    public driver: any = null;

    /** Lifecycle callbacks wired by ServerNetDriver / ClientNetDriver. */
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

    /** @internal Used by ClientNetDriver when an entity enters Bound/Active state. */
    public registerClientEntity(entity: INetEntity): void {
        this.entities.set(entity.netId, entity);
    }

    /** @internal Used by ClientNetDriver when an entity is deactivated or destroyed. */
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
