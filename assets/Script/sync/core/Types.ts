/**
 * Layer 1 (sync/core) core contracts and shared enums/types.
 * Zero engine ('cc') dependencies.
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
    /** Equivalent to fromVersion === 0 (first replication to this connection). */
    isInitial: boolean;
    /** Whether the target connection owns this entity. */
    isOwner: boolean;
    /** Converts an entity/component reference to its NetGUID integer (0 for null/unknown). */
    resolveEntityToNetId?: (target: any) => number;
}

export interface ApplyContext {
    isInitial: boolean;
    isResetFull?: boolean;
    /** Deferred OnRep callbacks flushed after all sibling properties in the frame have been written. */
    pendingNotifies: Array<() => void>;
    /** Resolves a NetGUID integer to an entity reference (sync if bound, or async callback when bound). */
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
    /** [Server, once per tick] Captures changes from target memory and stamps them with currentVersion. */
    captureChanges(currentVersion: number): boolean;

    /** [Server, per-connection, pure read-only] Builds full snapshot filtered by RepCond; returns null if empty. */
    buildFullSnapshot(ctx: DiffFilterContext): any | null;

    /**
     * [Server, per-connection, pure read-only] Builds incremental diff for (fromVersion, toVersion].
     * Strictly read-only: MUST NOT mutate internal state. Returns null if no visible changes.
     */
    buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null;

    /** [Client] Applies snapshot or diff and enqueues OnRep notifications into ctx.pendingNotifies. */
    applyDiff(diff: any, ctx: ApplyContext): void;

    /** [Server, periodic GC] Prunes change logs with version <= minAckVersion. */
    pruneHistory(minAckVersion: number): void;

    /** Returns the highest version at which an actual change was captured. */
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

/** Deterministic 32-bit unsigned FNV-1a hash. */
export function fnv1a32(input: string, seed = 0x811c9dc5): number {
    let hash = seed >>> 0;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash >>> 0;
}
