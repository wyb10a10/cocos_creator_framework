/**
 * Static (1..9999) and Dynamic (10000+) NetGUID bidirectional registry
 * with deferred NetEntityRef binding support (Spec §6.4).
 * Zero engine ('cc') dependencies.
 */

import { INetEntity } from './INetEntity';

export const STATIC_NET_ID_MAX = 9999;
export const DYNAMIC_NET_ID_START = 10000;

export class PackageMap {
    private readonly idToEntity = new Map<number, INetEntity>();
    private readonly entityToId = new Map<any, number>();
    private readonly pendingBindings = new Map<number, Array<(entity: INetEntity | null) => void>>();
    private nextDynamicId: number = DYNAMIC_NET_ID_START;

    public registerStatic(netId: number, entity: INetEntity): void {
        if (!Number.isInteger(netId) || netId < 1 || netId > STATIC_NET_ID_MAX) {
            throw new Error(
                `Invalid static netId ${netId}: must be an integer in [1, ${STATIC_NET_ID_MAX}]`
            );
        }
        const existing = this.idToEntity.get(netId);
        if (existing && existing !== entity) {
            throw new Error(`Static netId ${netId} is already registered to another entity`);
        }
        entity.netId = netId;
        entity.isStaticSceneEntity = true;
        this.bindEntity(netId, entity);
    }

    public allocateDynamicId(): number {
        return this.nextDynamicId++;
    }

    public bindEntity(netId: number, entity: INetEntity): void {
        if (!Number.isInteger(netId) || netId <= 0) {
            throw new Error(`Invalid netId ${netId}: must be a positive integer`);
        }
        const prev = this.idToEntity.get(netId);
        if (prev && prev !== entity) {
            this.entityToId.delete(prev);
        }
        const prevIdForEntity = this.entityToId.get(entity);
        if (prevIdForEntity !== undefined && prevIdForEntity !== netId) {
            this.idToEntity.delete(prevIdForEntity);
        }

        entity.netId = netId;
        this.idToEntity.set(netId, entity);
        this.entityToId.set(entity, netId);

        const waiters = this.pendingBindings.get(netId);
        if (waiters && waiters.length > 0) {
            this.pendingBindings.delete(netId);
            for (let i = 0; i < waiters.length; i++) {
                waiters[i](entity);
            }
        }
    }

    public unbindEntity(netId: number): void {
        const entity = this.idToEntity.get(netId);
        if (!entity) return;
        this.idToEntity.delete(netId);
        this.entityToId.delete(entity);
    }

    public getEntity(netId: number): INetEntity | null {
        if (netId <= 0) return null;
        return this.idToEntity.get(netId) ?? null;
    }

    public getNetId(entity: any): number {
        if (!entity || typeof entity !== 'object') return 0;
        const direct = this.entityToId.get(entity);
        if (direct !== undefined) {
            return direct;
        }
        // Support Layer 3 NetBehavior instances exposing `.netIdentity`
        if ('netIdentity' in entity && entity.netIdentity) {
            return this.entityToId.get(entity.netIdentity) ?? 0;
        }
        return 0;
    }

    /**
     * Resolves `netId` immediately if already bound, or queues `callback` to fire
     * once `bindEntity(netId, entity)` is called.
     */
    public registerPendingBinding(
        netId: number,
        callback: (entity: INetEntity | null) => void
    ): void {
        if (netId <= 0) {
            callback(null);
            return;
        }
        const existing = this.idToEntity.get(netId);
        if (existing) {
            callback(existing);
            return;
        }
        let list = this.pendingBindings.get(netId);
        if (!list) {
            list = [];
            this.pendingBindings.set(netId, list);
        }
        list.push(callback);
    }

    public cancelPendingBindings(netId: number, notifyNull = false): void {
        const waiters = this.pendingBindings.get(netId);
        if (!waiters) return;
        this.pendingBindings.delete(netId);
        if (notifyNull) {
            for (let i = 0; i < waiters.length; i++) {
                waiters[i](null);
            }
        }
    }

    public getAllEntities(): IterableIterator<INetEntity> {
        return this.idToEntity.values();
    }

    public get size(): number {
        return this.idToEntity.size;
    }

    public clear(): void {
        this.idToEntity.clear();
        this.entityToId.clear();
        this.pendingBindings.clear();
        this.nextDynamicId = DYNAMIC_NET_ID_START;
    }
}
