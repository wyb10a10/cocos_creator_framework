import {
    ContainerKind,
    ElementTypeCtor,
    fnv1a32,
    RepCond,
    ReplicatedPropOption,
    RpcOption,
    RpcPolicy,
    RpcType,
} from './Types';

export const MAX_PROPS_PER_CLASS = 255;
export const MAX_RPCS_PER_CLASS = 255;

export interface PropMeta {
    readonly propIndex: number;
    readonly name: string;
    readonly cond: RepCond;
    readonly onRep?: string;
    readonly setter?: string;
    readonly container?: ContainerKind;
    readonly elementType?: ElementTypeCtor;
    readonly precision?: number;
    readonly isEntityRef?: boolean;
}

export interface RpcMeta {
    readonly rpcIndex: number;
    readonly methodName: string;
    readonly rpcType: RpcType;
    readonly reliable: boolean;
    readonly policy: RpcPolicy;
    readonly maxRateHz?: number;
}

interface PropDraft {
    name: string;
    cond: RepCond;
    onRep?: string;
    setter?: string;
    container?: ContainerKind;
    elementType?: ElementTypeCtor;
    precision?: number;
    isEntityRef?: boolean;
}

interface RpcDraft {
    methodName: string;
    rpcType: RpcType;
    reliable: boolean;
    policy: RpcPolicy;
    maxRateHz?: number;
}

interface ClassDraftStore {
    props: Map<string, PropDraft>;
    rpcs: Map<string, RpcDraft>;
}

const classDrafts = new WeakMap<Function, ClassDraftStore>();

function getOrCreateDraft(ctor: Function): ClassDraftStore {
    let store = classDrafts.get(ctor);
    if (!store) {
        store = {
            props: new Map<string, PropDraft>(),
            rpcs: new Map<string, RpcDraft>(),
        };
        classDrafts.set(ctor, store);
    }
    return store;
}

function asciiCompare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function getInheritanceChain(ctor: Function): Function[] {
    const chain: Function[] = [];
    let cur: any = ctor;
    while (typeof cur === 'function' && cur !== Function.prototype && cur !== Object) {
        chain.push(cur);
        const parent = Object.getPrototypeOf(cur);
        if (!parent || parent === cur) break;
        cur = parent;
    }
    chain.reverse();
    return chain;
}

function describeElementType(elementType?: ElementTypeCtor): string {
    if (!elementType) return '';
    const layout = NetClassRegistry.getLayout(elementType);
    if (layout) return layout.netClassTag;
    return elementType.name || 'Anonymous';
}

export class ClassRepLayout {
    public readonly netClassTag: string;
    public readonly ctor: Function;

    private _props: PropMeta[] = [];
    private _rpcs: RpcMeta[] = [];
    private _propsByName = new Map<string, PropMeta>();
    private _rpcsByName = new Map<string, RpcMeta>();
    private _schemaHash: number = 0;
    private _finalized: boolean = false;
    private _draftVersion: number = -1;

    constructor(netClassTag: string, ctor: Function) {
        if (!netClassTag || netClassTag.length === 0) {
            throw new Error('ClassRepLayout requires a non-empty netClassTag');
        }
        this.netClassTag = netClassTag;
        this.ctor = ctor;
    }

    public get schemaHash(): number {
        this.ensureFinalized();
        return this._schemaHash;
    }

    public registerProp(name: string, opt: ReplicatedPropOption = {}): this {
        const draft = getOrCreateDraft(this.ctor);
        draft.props.set(name, {
            name,
            cond: opt.cond ?? RepCond.Always,
            onRep: opt.onRep,
            setter: opt.setter,
            container: opt.container,
            elementType: opt.elementType,
            precision: opt.precision,
            isEntityRef: opt.isEntityRef,
        });
        NetClassRegistry.bumpDraftVersion();
        this._finalized = false;
        return this;
    }

    public registerRpc(methodName: string, rpcType: RpcType, opt: RpcOption = {}): this {
        const draft = getOrCreateDraft(this.ctor);
        draft.rpcs.set(methodName, {
            methodName,
            rpcType,
            reliable: opt.reliable ?? true,
            policy: opt.policy ?? RpcPolicy.OwnerOnly,
            maxRateHz: opt.maxRateHz,
        });
        NetClassRegistry.bumpDraftVersion();
        this._finalized = false;
        return this;
    }

    public finalize(): this {
        const currentDraftVersion = NetClassRegistry.getDraftVersion();
        if (this._finalized && this._draftVersion === currentDraftVersion) {
            return this;
        }

        const chain = getInheritanceChain(this.ctor);

        const orderedPropDrafts: PropDraft[] = [];
        const propIndexMap = new Map<string, number>();

        const orderedRpcDrafts: RpcDraft[] = [];
        const rpcIndexMap = new Map<string, number>();

        for (const cls of chain) {
            const store = classDrafts.get(cls);
            if (!store) continue;

            const propNames = Array.from(store.props.keys()).sort(asciiCompare);
            for (const name of propNames) {
                const draft = store.props.get(name)!;
                const existingIdx = propIndexMap.get(name);
                if (existingIdx !== undefined) {
                    orderedPropDrafts[existingIdx] = draft;
                } else {
                    propIndexMap.set(name, orderedPropDrafts.length);
                    orderedPropDrafts.push(draft);
                }
            }

            const rpcNames = Array.from(store.rpcs.keys()).sort(asciiCompare);
            for (const name of rpcNames) {
                const draft = store.rpcs.get(name)!;
                const existingIdx = rpcIndexMap.get(name);
                if (existingIdx !== undefined) {
                    orderedRpcDrafts[existingIdx] = draft;
                } else {
                    rpcIndexMap.set(name, orderedRpcDrafts.length);
                    orderedRpcDrafts.push(draft);
                }
            }
        }

        if (orderedPropDrafts.length > MAX_PROPS_PER_CLASS) {
            throw new Error(
                `Class "${this.netClassTag}" exceeds max ${MAX_PROPS_PER_CLASS} replicated properties (got ${orderedPropDrafts.length})`
            );
        }
        if (orderedRpcDrafts.length > MAX_RPCS_PER_CLASS) {
            throw new Error(
                `Class "${this.netClassTag}" exceeds max ${MAX_RPCS_PER_CLASS} RPC methods (got ${orderedRpcDrafts.length})`
            );
        }

        const props: PropMeta[] = [];
        const propsByName = new Map<string, PropMeta>();
        for (let i = 0; i < orderedPropDrafts.length; i++) {
            const d = orderedPropDrafts[i];
            if (d.container !== undefined && !d.elementType) {
                throw new Error(
                    `Class "${this.netClassTag}" property "${d.name}" declares container "${d.container}" without required elementType`
                );
            }
            if (d.precision !== undefined && (!Number.isFinite(d.precision) || d.precision <= 0)) {
                throw new Error(
                    `Class "${this.netClassTag}" property "${d.name}" has invalid precision: ${d.precision}`
                );
            }
            const meta: PropMeta = {
                propIndex: i,
                name: d.name,
                cond: d.cond,
                onRep: d.onRep,
                setter: d.setter,
                container: d.container,
                elementType: d.elementType,
                precision: d.precision,
                isEntityRef: d.isEntityRef,
            };
            props.push(meta);
            propsByName.set(meta.name, meta);
        }

        const rpcs: RpcMeta[] = [];
        const rpcsByName = new Map<string, RpcMeta>();
        for (let i = 0; i < orderedRpcDrafts.length; i++) {
            const d = orderedRpcDrafts[i];
            const meta: RpcMeta = {
                rpcIndex: i,
                methodName: d.methodName,
                rpcType: d.rpcType,
                reliable: d.reliable,
                policy: d.policy,
                maxRateHz: d.maxRateHz,
            };
            rpcs.push(meta);
            rpcsByName.set(meta.methodName, meta);
        }

        // Compute deterministic FNV-1a uint32 schemaHash
        const parts: string[] = [this.netClassTag];
        for (const p of props) {
            parts.push(
                `P:${p.propIndex}:${p.name}:${p.cond}:${p.container ?? ''}:${describeElementType(p.elementType)}:${p.isEntityRef ? 1 : 0}:${p.precision ?? ''}`
            );
        }
        for (const r of rpcs) {
            parts.push(`R:${r.rpcIndex}:${r.methodName}:${r.rpcType}:${r.reliable ? 1 : 0}:${r.policy}`);
        }

        this._props = props;
        this._rpcs = rpcs;
        this._propsByName = propsByName;
        this._rpcsByName = rpcsByName;
        this._schemaHash = fnv1a32(parts.join('|'));
        this._finalized = true;
        this._draftVersion = currentDraftVersion;
        return this;
    }

    public getProps(): readonly PropMeta[] {
        this.ensureFinalized();
        return this._props;
    }

    public getRpcs(): readonly RpcMeta[] {
        this.ensureFinalized();
        return this._rpcs;
    }

    public getPropByIndex(propIndex: number): PropMeta | undefined {
        this.ensureFinalized();
        return this._props[propIndex];
    }

    public getPropByName(name: string): PropMeta | undefined {
        this.ensureFinalized();
        return this._propsByName.get(name);
    }

    public getRpcByIndex(rpcIndex: number): RpcMeta | undefined {
        this.ensureFinalized();
        return this._rpcs[rpcIndex];
    }

    public getRpcByName(methodName: string): RpcMeta | undefined {
        this.ensureFinalized();
        return this._rpcsByName.get(methodName);
    }

    private ensureFinalized(): void {
        if (!this._finalized || this._draftVersion !== NetClassRegistry.getDraftVersion()) {
            this.finalize();
        }
    }
}

export class NetClassRegistry {
    private static readonly byTag = new Map<string, ClassRepLayout>();
    private static readonly byCtor = new Map<Function, ClassRepLayout>();
    private static readonly implicitLayouts = new WeakMap<Function, ClassRepLayout>();
    private static draftVersion = 0;

    public static bumpDraftVersion(): void {
        NetClassRegistry.draftVersion++;
    }

    public static getDraftVersion(): number {
        return NetClassRegistry.draftVersion;
    }

    /** Internal helper used by property/method decorators before @netClass runs. */
    public static recordDraftProp(ctor: Function, name: string, opt: ReplicatedPropOption = {}): void {
        const draft = getOrCreateDraft(ctor);
        draft.props.set(name, {
            name,
            cond: opt.cond ?? RepCond.Always,
            onRep: opt.onRep,
            setter: opt.setter,
            container: opt.container,
            elementType: opt.elementType,
            precision: opt.precision,
            isEntityRef: opt.isEntityRef,
        });
        NetClassRegistry.bumpDraftVersion();
    }

    /** Internal helper used by RPC decorators before @netClass runs. */
    public static recordDraftRpc(
        ctor: Function,
        methodName: string,
        rpcType: RpcType,
        opt: RpcOption = {}
    ): void {
        const draft = getOrCreateDraft(ctor);
        draft.rpcs.set(methodName, {
            methodName,
            rpcType,
            reliable: opt.reliable ?? true,
            policy: opt.policy ?? RpcPolicy.OwnerOnly,
            maxRateHz: opt.maxRateHz,
        });
        NetClassRegistry.bumpDraftVersion();
    }

    public static registerClass(tag: string, ctor: Function): ClassRepLayout {
        const existingByTag = NetClassRegistry.byTag.get(tag);
        if (existingByTag) {
            if (existingByTag.ctor !== ctor) {
                throw new Error(
                    `Duplicate @netClass tag "${tag}": already registered to ${existingByTag.ctor.name || 'another class'}`
                );
            }
            return existingByTag;
        }
        const existingByCtor = NetClassRegistry.byCtor.get(ctor);
        if (existingByCtor) {
            if (existingByCtor.netClassTag !== tag) {
                throw new Error(
                    `Class ${ctor.name || 'Anonymous'} already registered under tag "${existingByCtor.netClassTag}", cannot re-register as "${tag}"`
                );
            }
            return existingByCtor;
        }
        const layout = new ClassRepLayout(tag, ctor);
        NetClassRegistry.byTag.set(tag, layout);
        NetClassRegistry.byCtor.set(ctor, layout);
        return layout;
    }

    public static unregisterClass(ctorOrTag: Function | string): void {
        const layout = NetClassRegistry.getLayout(ctorOrTag);
        if (!layout) return;
        NetClassRegistry.byTag.delete(layout.netClassTag);
        NetClassRegistry.byCtor.delete(layout.ctor);
    }

    public static getLayout(ctorOrTag: Function | string): ClassRepLayout | undefined {
        if (typeof ctorOrTag === 'string') {
            return NetClassRegistry.byTag.get(ctorOrTag);
        }
        return NetClassRegistry.byCtor.get(ctorOrTag);
    }

    /**
     * Resolves a registered layout or builds an anonymous fallback layout for classes
     * that use @replicated without @netClass (e.g. inline data structs).
     */
    public static resolveLayout(ctor: Function): ClassRepLayout | undefined {
        const registered = NetClassRegistry.byCtor.get(ctor);
        if (registered) {
            return registered.finalize();
        }
        let implicit = NetClassRegistry.implicitLayouts.get(ctor);
        if (implicit) {
            return implicit.finalize();
        }
        // Check if any class in the inheritance chain has draft props or RPCs
        const chain = getInheritanceChain(ctor);
        const hasAny = chain.some((cls) => {
            const store = classDrafts.get(cls);
            return store !== undefined && (store.props.size > 0 || store.rpcs.size > 0);
        });
        if (!hasAny) {
            return undefined;
        }
        implicit = new ClassRepLayout(ctor.name || 'AnonymousNetClass', ctor).finalize();
        NetClassRegistry.implicitLayouts.set(ctor, implicit);
        return implicit;
    }

    public static getAllRegisteredLayouts(): ClassRepLayout[] {
        return Array.from(NetClassRegistry.byTag.values());
    }

    public static computeGlobalSchemaHash(): number {
        const tags = Array.from(NetClassRegistry.byTag.keys()).sort(asciiCompare);
        const parts: string[] = [];
        for (const tag of tags) {
            const layout = NetClassRegistry.byTag.get(tag)!.finalize();
            parts.push(`${tag}:${layout.schemaHash}`);
        }
        return fnv1a32(parts.join(';'));
    }
}
