/**
 * Layer 2 (sync/driver) 引擎无关的实体与生成器契约定义。
 * 不依赖引擎（cc）。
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

    /** [服务端，每 Tick 一次] 捕获该实体下所有同步组件的变更 */
    captureChanges(currentVersion: number): boolean;

    /** [服务端，按连接调用，纯只读] 构建按 compIndex 索引的全量快照 */
    buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null;

    /**
     * [服务端，可选] 构建仅包含满足 `cond` 条件的定向属性快照
     * （用于动态 setOwner 时，向新属主下发 OwnerOnly 真值，向旧属主下发 SkipOwner 真值）
     */
    buildConditionSnapshot?(cond: RepCond, ctx: DiffFilterContext): Record<number, any> | null;

    /** [服务端，按连接调用，纯只读] 构建 (fromVersion, toVersion] 区间内按 compIndex 索引的增量差异 */
    buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): Record<number, any> | null;

    /** [客户端] 应用各组件的快照或增量差异，并将 OnRep 回调压入 ctx.pendingNotifies */
    applyDiff(compDiffs: Record<number, any>, ctx: ApplyContext): void;

    /** [服务端，周期性 GC] 清理版本号 <= minAckVersion 的容器变更历史 */
    pruneHistory(minAckVersion: number): void;

    /** 返回该实体最近一次记录到实际变更的最高版本号 */
    getLastChangeVersion(): number;

    /** 可选的组件子树布局哈希，用于检测预制体 compIndex 不匹配 */
    getLayoutHash?(): number;

    /** 可选的 RPC 元数据查询，用于归属权与调用方向校验 */
    getRpcMeta?(compIndex: number, rpcIndex: number): RpcMeta | undefined;

    /** 在指定组件 `compIndex` 的 `rpcIndex` 方法上执行收到的 RPC 调用 */
    invokeRpc(compIndex: number, rpcIndex: number, args: any[], senderConnId?: number): void;

    /** 可选的网络生命周期钩子，由 NetWorld / ClientNetDriver 回调 */
    onNetBound?(world: any, role: NetRole): void;
    onNetStart?(): void;
    onRoleChanged?(newRole: NetRole, oldRole: NetRole): void;
    onNetDeactivate?(): void;
    onNetDestroy?(): void;
}

export interface INetEntitySpawner {
    /** 异步实例化（或从对象池取出）处于未激活状态的实体 */
    spawnEntity(desc: SpawnEntityDesc): Promise<INetEntity>;

    /** 当父子实体均进入 Bound 状态后，将子实体挂载到父实体下 */
    attachToParent(child: INetEntity, parent: INetEntity): void;

    /** 当父实体销毁或停用时，将子实体从父实体解除挂载 */
    detachFromParent?(child: INetEntity): void;

    /** 在应用初始快照和刷出 OnRep 回调前，激活已 Bound 的实体 */
    activateEntity(entity: INetEntity): void;

    /** 在实体离开 AOI 时停用或回收（未实现时回退到 destroyEntity） */
    deactivateEntity?(entity: INetEntity): void;

    /** 永久销毁实体（也用于丢弃过期的异步生成结果） */
    destroyEntity(entity: INetEntity): void;
}
