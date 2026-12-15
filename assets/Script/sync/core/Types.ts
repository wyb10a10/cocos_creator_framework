/**
 * Layer 1 (sync/core) 核心契约与公共枚举/类型定义
 * 零引擎（cc）依赖
 */

export type Constructor<T = any> = new (...args: any[]) => T;

export type ElementTypeCtor =
    | Constructor<any>
    | NumberConstructor
    | StringConstructor
    | BooleanConstructor
    | BigIntConstructor;

export type SimpleType = number | string | boolean | bigint | null | undefined;

export type NetEntityRef<T = any> = T | null;

export const NET_ENTITY_REF_MARKER = '__netEntityRef__';

export enum RepCond {
    Always = 0,
    InitialOnly = 1,
    OwnerOnly = 2,
    SkipOwner = 3,
}

export enum ContainerKind {
    Array = 'Array',
    LinkArray = 'LinkArray',
    Set = 'Set',
    Map = 'Map',
}

export enum RpcType {
    Server = 0,
    Client = 1,
    Multicast = 2,
}

export enum RpcPolicy {
    OwnerOnly = 'OwnerOnly',
    AnyClient = 'AnyClient',
}

export enum SendReliability {
    ReliableOrdered = 0,
    UnreliableSequenced = 1,
}

export interface OnRepMeta {
    isInitial: boolean;
    isResetFull: boolean;
}

export interface DiffFilterContext {
    /** 等价于 fromVersion === 0（向该连接进行首次同步） */
    isInitial: boolean;
    /** 目标连接是否为该实体的拥有者 */
    isOwner: boolean;
    /** 将实体/组件引用转换为对应的 NetGUID 整数（null 或未知对象返回 0） */
    resolveEntityToNetId?: (target: any) => number;
}

export interface ApplyContext {
    isInitial: boolean;
    isResetFull?: boolean;
    /** 延迟执行的 OnRep 回调队列，在同帧所有兄弟属性写入完成后统一触发 */
    pendingNotifies: Array<() => void>;
    /** 将 NetGUID 整数解析为实体引用（已绑定时同步赋值，未绑定时在绑定后异步回调） */
    bindNetIdToProperty?: (netId: number, assign: (resolvedObj: any) => void) => void;
}

export interface ReplicatedPropOption {
    cond?: RepCond;
    onRep?: string;
    setter?: string;
    container?: ContainerKind;
    elementType?: ElementTypeCtor;
    precision?: number;
    isEntityRef?: boolean;
}

export interface RpcOption {
    reliable?: boolean;
    policy?: RpcPolicy;
    maxRateHz?: number;
}

export interface IReplicator {
    /** [服务端，每帧调用一次] 采集目标对象的内存变更，并标记为 currentVersion */
    captureChanges(currentVersion: number): boolean;

    /** [服务端，按连接调用，纯只读] 按 RepCond 过滤并构建全量快照，若无可见属性则返回 null */
    buildFullSnapshot(ctx: DiffFilterContext): any | null;

    /**
     * [服务端，按连接调用，纯只读] 构建 (fromVersion, toVersion] 区间的增量差异。
     * 严格只读：严禁修改内部状态；若无可见变更则返回 null。
     */
    buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null;

    /** [客户端] 应用快照或增量差异，并将 OnRep 通知回调加入 ctx.pendingNotifies */
    applyDiff(diff: any, ctx: ApplyContext): void;

    /** [服务端，定期 GC] 清理版本号 <= minAckVersion 的历史变更日志 */
    pruneHistory(minAckVersion: number): void;

    /** 返回最近一次实际捕获到变更的版本号 */
    getLastChangeVersion(): number;

    getTarget(): any;
    setTarget(target: any): void;
}

export function isSimpleType(v: unknown): v is SimpleType {
    if (v === null || v === undefined) return true;
    const t = typeof v;
    return t === 'number' || t === 'string' || t === 'boolean' || t === 'bigint';
}

export function isSimpleElementType(ctor: unknown): boolean {
    return ctor === Number || ctor === String || ctor === Boolean || ctor === BigInt;
}

export function matchesRepCond(cond: RepCond, ctx: DiffFilterContext): boolean {
    switch (cond) {
        case RepCond.Always:
            return true;
        case RepCond.InitialOnly:
            return ctx.isInitial;
        case RepCond.OwnerOnly:
            return ctx.isOwner;
        case RepCond.SkipOwner:
            return !ctx.isOwner;
        default:
            return true;
    }
}

export function quantizeNumber(value: number, precision?: number): number {
    if (precision === undefined || precision <= 0 || !Number.isFinite(value)) {
        return value;
    }
    const q = Math.round(value / precision) * precision;
    return Object.is(q, -0) ? 0 : q;
}

/** 确定性 32 位无符号 FNV-1a 哈希 */
export function fnv1a32(input: string, seed = 0x811c9dc5): number {
    let hash = seed >>> 0;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}
