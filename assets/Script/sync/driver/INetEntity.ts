/**
 * Layer 2 (sync/driver) engine-agnostic entity and spawner contracts.
 * Zero engine ('cc') dependencies.
 */

import { ApplyContext, DiffFilterContext, RepCond } from '../core/Types';
import { RpcMeta } from '../core/ClassRepLayout';

export enum NetMode {
    DedicatedServer = 0,
    ListenServer = 1,
    Client = 2,
}

export enum NetRole {
    None = 0,
    Authority = 1,
    AutonomousProxy = 2,
    SimulatedProxy = 3,
}

export interface SpawnEntityDesc {
    netId: number;
    spawnEpoch: number;
    prefabKey: string;
    parentNetId: number;
    ownerConnId: number;
    conditionEpoch: number;
    pos?: [number, number, number];
    rotY?: number;
    worldOriginOffset: [number, number, number];
}

export interface INetEntity {
    netId: number;
    spawnEpoch: number;
    prefabKey: string;
    parentNetId: number;
    ownerConnId: number;
    conditionEpoch: number;
    netRole: NetRole;
    isStaticSceneEntity?: boolean;

    getWorldPosition?(): [number, number, number];
    getWorldRotY?(): number;
    setWorldTransform?(pos?: [number, number, number], rotY?: number): void;

    /** [Server, once per tick] Captures mutations across all replicated components on this entity. */
    captureChanges(currentVersion: number): boolean;

    /** [Server, per-connection, pure read-only] Builds full snapshot keyed by compIndex. */
    buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null;

    /**
     * [Server, optional] Builds a targeted snapshot containing only properties matching `cond`
     * (used by dynamic setOwner to deliver OwnerOnly truth to the new owner and SkipOwner truth to the old owner).
     */
    buildConditionSnapshot?(cond: RepCond, ctx: DiffFilterContext): Record<number, any> | null;

    /** [Server, per-connection, pure read-only] Builds incremental diffs in (fromVersion, toVersion] keyed by compIndex. */
    buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): Record<number, any> | null;

    /** [Client] Applies per-component snapshots/diffs and pushes OnRep callbacks into ctx.pendingNotifies. */
    applyDiff(compDiffs: Record<number, any>, ctx: ApplyContext): void;

    /** [Server, periodic GC] Prunes container change history <= minAckVersion. */
    pruneHistory(minAckVersion: number): void;

    /** Highest version at which this entity recorded an actual change. */
    getLastChangeVersion(): number;

    /** Optional component subtree layout hash for prefab compIndex mismatch detection. */
    getLayoutHash?(): number;

    /** Optional RPC metadata lookup for ownership & direction validation. */
    getRpcMeta?(compIndex: number, rpcIndex: number): RpcMeta | undefined;

    /** Executes an inbound RPC on component `compIndex` / method `rpcIndex`. */
    invokeRpc(compIndex: number, rpcIndex: number, args: any[], senderConnId?: number): void;

    /** Optional lifecycle hooks invoked by NetWorld / ClientNetDriver. */
    onNetBound?(world: any, role: NetRole): void;
    onNetStart?(): void;
    onRoleChanged?(newRole: NetRole, oldRole: NetRole): void;
    onNetDeactivate?(): void;
    onNetDestroy?(): void;
}

export interface INetEntitySpawner {
    /** Asynchronously instantiates (or retrieves from pool) an entity in an inactive state. */
    spawnEntity(desc: SpawnEntityDesc): Promise<INetEntity>;

    /** Attaches a child entity under its parent once both are Bound. */
    attachToParent(child: INetEntity, parent: INetEntity): void;

    /** Detaches a child entity from its parent when the parent is destroyed or deactivated. */
    detachFromParent?(child: INetEntity): void;

    /** Activates a Bound entity immediately prior to applying initial snapshot & OnRep flush. */
    activateEntity(entity: INetEntity): void;

    /** Deactivates or recycles an entity on AOI exit (falls back to destroyEntity if omitted). */
    deactivateEntity?(entity: INetEntity): void;

    /** Permanently destroys an entity (also used to discard stale async spawns). */
    destroyEntity(entity: INetEntity): void;
}
