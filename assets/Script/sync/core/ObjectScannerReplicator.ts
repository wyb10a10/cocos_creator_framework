import { ClassRepLayout, NetClassRegistry, PropMeta } from './ClassRepLayout';
import {
    LinkArrayReplicator,
    SimpleArrayReplicator,
    StructArrayReplicator,
} from './containers/ArrayReplicators';
import {
    ObjectMapReplicator,
    SimpleMapReplicator,
    SimpleSetReplicator,
} from './containers/SetMapReplicators';
import { globalTypeRegistry, TypeRegistry } from './TypeRegistry';
import {
    ApplyContext,
    Constructor,
    ContainerKind,
    DiffFilterContext,
    IReplicator,
    isSimpleElementType,
    isSimpleType,
    matchesRepCond,
    OnRepMeta,
    quantizeNumber,
} from './Types';

export type ContainerReplicatorBuilder = (
    value: any,
    propMeta: PropMeta,
    registry: TypeRegistry
) => IReplicator | null;

const containerBuilders = new Map<ContainerKind, ContainerReplicatorBuilder>();

/** Registers a container builder (wired by ArrayReplicators and SetMapReplicators). */
export function registerContainerBuilder(kind: ContainerKind, builder: ContainerReplicatorBuilder): void {
    containerBuilders.set(kind, builder);
}

/**
 * Creates a sub-replicator for a property value based on explicit container schema,
 * pluggable TypeRegistry custom adapters, or nested @netClass/@replicated layouts.
 * Returns null for scalar/primitive properties or entity references.
 */
export function createPropertyReplicator(
    value: any,
    propMeta?: PropMeta,
    registry: TypeRegistry = globalTypeRegistry
): IReplicator | null {
    if (propMeta?.isEntityRef) {
        return null;
    }

    if (propMeta?.container !== undefined) {
        if (propMeta.container === ContainerKind.Array) {
            if (!Array.isArray(value)) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.Array but value is not an Array`
                );
            }
            if (!propMeta.elementType) {
                throw new Error(`Property "${propMeta.name}" declared ContainerKind.Array without elementType`);
            }
            if (isSimpleElementType(propMeta.elementType)) {
                return new SimpleArrayReplicator(value, propMeta.precision);
            }
            return new StructArrayReplicator(value, propMeta.elementType as Constructor, registry);
        }
        if (propMeta.container === ContainerKind.LinkArray) {
            if (!Array.isArray(value)) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.LinkArray but value is not an Array`
                );
            }
            if (!propMeta.elementType) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.LinkArray without elementType`
                );
            }
            if (isSimpleElementType(propMeta.elementType)) {
                return new SimpleArrayReplicator(value, propMeta.precision);
            }
            return new LinkArrayReplicator(value, propMeta.elementType as Constructor, registry);
        }
        if (propMeta.container === ContainerKind.Set) {
            if (!(value instanceof Set)) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.Set but value is not a Set`
                );
            }
            return new SimpleSetReplicator(value, propMeta.precision);
        }
        if (propMeta.container === ContainerKind.Map) {
            if (!(value instanceof Map)) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.Map but value is not a Map`
                );
            }
            if (!propMeta.elementType) {
                throw new Error(
                    `Property "${propMeta.name}" declared ContainerKind.Map without elementType`
                );
            }
            if (isSimpleElementType(propMeta.elementType)) {
                return new SimpleMapReplicator(value, propMeta.precision);
            }
            return new ObjectMapReplicator(value, propMeta.elementType as Constructor, registry);
        }
        const builder = containerBuilders.get(propMeta.container);
        if (!builder) {
            throw new Error(`No container replicator registered for ContainerKind.${propMeta.container}`);
        }
        return builder(value, propMeta, registry);
    }

    if (value === null || value === undefined || isSimpleType(value)) {
        return null;
    }

    const custom = registry.createCustom(value, propMeta);
    if (custom) {
        return custom;
    }

    if (typeof value === 'object' && typeof value.constructor === 'function') {
        const subLayout = NetClassRegistry.resolveLayout(value.constructor);
        if (subLayout) {
            return new ObjectScannerReplicator(value, subLayout, registry);
        }
    }

    return null;
}

export interface PropSlot {
    readonly meta: PropMeta;
    snapshotValue: any;
    subReplicator: IReplicator | null;
    subBornVersion: number;
    lastChangeVersion: number;
    knownCtor?: Constructor;
    expectedRefNetId?: number;
}

export function shallowSnapshotForOnRep(value: any): any {
    if (value === null || value === undefined || isSimpleType(value)) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.slice();
    }
    if (value instanceof Set) {
        return new Set(value);
    }
    if (value instanceof Map) {
        return new Map(value);
    }
    if (typeof value.clone === 'function') {
        return value.clone();
    }
    return value;
}

export function hasShallowContainerChanged(before: any, after: any): boolean {
    if (Array.isArray(before) && Array.isArray(after)) {
        if (before.length !== after.length) return true;
        for (let i = 0; i < before.length; i++) {
            if (!Object.is(before[i], after[i])) return true;
        }
        return false;
    }
    if (before instanceof Set && after instanceof Set) {
        if (before.size !== after.size) return true;
        for (const item of before) {
            if (!after.has(item)) return true;
        }
        return false;
    }
    if (before instanceof Map && after instanceof Map) {
        if (before.size !== after.size) return true;
        for (const [k, v] of before) {
            if (!after.has(k) || !Object.is(after.get(k), v)) return true;
        }
        return false;
    }
    if (before && after && typeof before.equals === 'function') {
        return !before.equals(after);
    }
    return true;
}

/**
 * Polling/scanning object replicator following strict read/write separation:
 * - captureChanges(ver): single server-side mutation pass per tick
 * - buildFullSnapshot(ctx) / buildDiff(fromVer, toVer, ctx): pure read-only per-connection views
 * - applyDiff(diff, ctx): client-side application with batched OnRep notifications
 */
export class ObjectScannerReplicator implements IReplicator {
    protected target: any;
    protected readonly layout: ClassRepLayout;
    protected readonly registry: TypeRegistry;
    protected slots: PropSlot[] = [];
    protected lastChangeVersion: number = 0;

    constructor(target: any, layout?: ClassRepLayout, registry: TypeRegistry = globalTypeRegistry) {
        if (!target || typeof target !== 'object') {
            throw new Error('ObjectScannerReplicator requires a non-null object target');
        }
        const resolvedLayout = layout ?? NetClassRegistry.resolveLayout(target.constructor);
        if (!resolvedLayout) {
            throw new Error(
                `No ClassRepLayout found for "${target.constructor?.name ?? 'Unknown'}". Decorate with @netClass / @replicated or pass an explicit ClassRepLayout.`
            );
        }
        this.target = target;
        this.layout = resolvedLayout.finalize();
        this.registry = registry;
        this.initSlots();
    }

    protected initSlots(): void {
        this.slots = [];
        const props = this.layout.getProps();
        for (const meta of props) {
            const rawVal = this.target[meta.name];
            if (meta.isEntityRef) {
                this.slots.push({
                    meta,
                    snapshotValue: rawVal ?? null,
                    subReplicator: null,
                    subBornVersion: 0,
                    lastChangeVersion: 0,
                });
                continue;
            }
            const sub = createPropertyReplicator(rawVal, meta, this.registry);
            const snapVal = sub
                ? undefined
                : typeof rawVal === 'number'
                  ? quantizeNumber(rawVal, meta.precision)
                  : rawVal;
            const knownCtor =
                meta.container === undefined &&
                rawVal &&
                typeof rawVal === 'object' &&
                typeof rawVal.constructor === 'function' &&
                rawVal.constructor !== Object
                    ? (rawVal.constructor as Constructor)
                    : undefined;
            this.slots.push({
                meta,
                snapshotValue: snapVal,
                subReplicator: sub,
                subBornVersion: 0,
                lastChangeVersion: 0,
                knownCtor,
            });
        }
    }

    public captureChanges(currentVersion: number): boolean {
        let dirty = false;
        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            if (this.captureSlot(slot, currentVersion)) {
                dirty = true;
            }
        }
        if (dirty) {
            this.lastChangeVersion = currentVersion;
        }
        return dirty;
    }

    protected captureSlot(slot: PropSlot, currentVersion: number): boolean {
        const meta = slot.meta;
        const rawVal = this.target[meta.name];

        if (meta.isEntityRef) {
            const normalized = rawVal ?? null;
            if (!Object.is(slot.snapshotValue, normalized)) {
                slot.snapshotValue = normalized;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            return false;
        }

        if (slot.subReplicator !== null) {
            if (rawVal === slot.subReplicator.getTarget()) {
                if (slot.subReplicator.captureChanges(currentVersion)) {
                    slot.lastChangeVersion = currentVersion;
                    return true;
                }
                return false;
            }
            // Target object/container reference was replaced
            if (rawVal === null || rawVal === undefined || isSimpleType(rawVal)) {
                slot.subReplicator = null;
                slot.snapshotValue =
                    typeof rawVal === 'number' ? quantizeNumber(rawVal, meta.precision) : rawVal;
                slot.subBornVersion = currentVersion;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            const newSub = createPropertyReplicator(rawVal, meta, this.registry);
            slot.subReplicator = newSub;
            slot.snapshotValue = newSub ? undefined : rawVal;
            slot.subBornVersion = currentVersion;
            slot.lastChangeVersion = currentVersion;
            return true;
        }

        // Currently scalar / null
        if (rawVal !== null && rawVal !== undefined && !isSimpleType(rawVal)) {
            const newSub = createPropertyReplicator(rawVal, meta, this.registry);
            if (newSub) {
                slot.subReplicator = newSub;
                slot.snapshotValue = undefined;
                slot.subBornVersion = currentVersion;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            if (!Object.is(slot.snapshotValue, rawVal)) {
                slot.snapshotValue = rawVal;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            return false;
        }

        const quantized = typeof rawVal === 'number' ? quantizeNumber(rawVal, meta.precision) : rawVal;
        if (!Object.is(slot.snapshotValue, quantized)) {
            slot.snapshotValue = quantized;
            slot.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null {
        const out: Record<number, any> = {};
        let hasAny = false;

        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            const meta = slot.meta;
            if (!matchesRepCond(meta.cond, ctx)) {
                continue;
            }

            if (meta.isEntityRef) {
                const curRef = this.target[meta.name] ?? null;
                out[meta.propIndex] = this.encodeEntityRef(curRef, ctx);
                hasAny = true;
                continue;
            }

            const rawVal = this.target[meta.name];
            if (slot.subReplicator !== null && rawVal === slot.subReplicator.getTarget()) {
                const snap = slot.subReplicator.buildFullSnapshot(ctx);
                if (snap !== null) {
                    out[meta.propIndex] = snap;
                    hasAny = true;
                }
            } else if (rawVal !== null && rawVal !== undefined && !isSimpleType(rawVal)) {
                // Pure read-only fallback when mutated before captureChanges
                const tempSub = createPropertyReplicator(rawVal, meta, this.registry);
                if (tempSub) {
                    const snap = tempSub.buildFullSnapshot(ctx);
                    if (snap !== null) {
                        out[meta.propIndex] = snap;
                        hasAny = true;
                    }
                } else {
                    out[meta.propIndex] = rawVal;
                    hasAny = true;
                }
            } else {
                const val = typeof rawVal === 'number' ? quantizeNumber(rawVal, meta.precision) : rawVal;
                out[meta.propIndex] = val;
                hasAny = true;
            }
        }

        return hasAny ? out : null;
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): Record<number, any> | null {
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }
        const out: Record<number, any> = {};
        let hasAny = false;

        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            const meta = slot.meta;
            if (!matchesRepCond(meta.cond, ctx)) {
                continue;
            }
            if (slot.lastChangeVersion <= fromVersion) {
                continue;
            }

            if (slot.subReplicator !== null) {
                if (slot.subBornVersion > fromVersion && slot.subBornVersion <= toVersion) {
                    const full = slot.subReplicator.buildFullSnapshot(ctx);
                    if (full !== null) {
                        out[meta.propIndex] = full;
                        hasAny = true;
                    }
                } else {
                    const subDiff = slot.subReplicator.buildDiff(fromVersion, toVersion, ctx);
                    if (subDiff !== null) {
                        out[meta.propIndex] = subDiff;
                        hasAny = true;
                    }
                }
            } else if (slot.lastChangeVersion <= toVersion) {
                if (meta.isEntityRef) {
                    out[meta.propIndex] = this.encodeEntityRef(slot.snapshotValue, ctx);
                    hasAny = true;
                } else {
                    out[meta.propIndex] = slot.snapshotValue;
                    hasAny = true;
                }
            }
        }

        return hasAny ? out : null;
    }

    public applyDiff(diff: any, ctx: ApplyContext): void {
        if (diff === null || diff === undefined || typeof diff !== 'object') {
            return;
        }
        const isResetFull = Boolean(ctx.isResetFull);
        const repMeta: OnRepMeta = { isInitial: ctx.isInitial, isResetFull };

        const keys = Object.keys(diff);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const propIndex = Number(key);
            const slot = this.slots[propIndex];
            if (!slot) continue;

            const meta = slot.meta;
            const incoming = diff[key];

            if (meta.isEntityRef) {
                this.applyEntityRef(slot, incoming, ctx, repMeta);
                continue;
            }

            if (slot.subReplicator !== null) {
                if (incoming === null || incoming === undefined || isSimpleType(incoming)) {
                    const prev = this.target[meta.name];
                    slot.subReplicator = null;
                    slot.snapshotValue = incoming;
                    this.writeTargetProp(meta, incoming);
                    if (meta.onRep && this.shouldNotify(ctx.isInitial, isResetFull, prev, incoming)) {
                        ctx.pendingNotifies.push(() => this.invokeOnRep(meta.onRep!, incoming, prev, repMeta));
                    }
                } else {
                    const oldSnap = meta.onRep ? shallowSnapshotForOnRep(this.target[meta.name]) : undefined;
                    slot.subReplicator.applyDiff(incoming, ctx);
                    if (meta.onRep) {
                        const curAfter = this.target[meta.name];
                        const changed = isResetFull ? hasShallowContainerChanged(oldSnap, curAfter) : true;
                        if (changed || (ctx.isInitial && !isResetFull)) {
                            ctx.pendingNotifies.push(() => this.invokeOnRep(meta.onRep!, curAfter, oldSnap, repMeta));
                        }
                    }
                }
                continue;
            }

            // Container or nullable nested object becoming non-null
            if (incoming !== null && incoming !== undefined && typeof incoming === 'object') {
                if (meta.container !== undefined) {
                    const prev = this.target[meta.name];
                    const containerInst =
                        meta.container === ContainerKind.Set
                            ? new Set()
                            : meta.container === ContainerKind.Map
                              ? new Map()
                              : [];
                    const sub = createPropertyReplicator(containerInst, meta, this.registry);
                    if (sub) {
                        sub.applyDiff(incoming, { ...ctx, isResetFull: true });
                        slot.subReplicator = sub;
                        slot.snapshotValue = undefined;
                        this.writeTargetProp(meta, containerInst);
                        if (meta.onRep && this.shouldNotify(ctx.isInitial, isResetFull, prev, containerInst)) {
                            ctx.pendingNotifies.push(() =>
                                this.invokeOnRep(meta.onRep!, containerInst, prev, repMeta)
                            );
                        }
                        continue;
                    }
                }

                const candidateCtor =
                    meta.elementType && !isSimpleElementType(meta.elementType)
                        ? (meta.elementType as Constructor)
                        : slot.knownCtor;
                if (candidateCtor) {
                    const prev = this.target[meta.name];
                    const instance = new candidateCtor();
                    const sub = createPropertyReplicator(instance, meta, this.registry);
                    if (sub) {
                        slot.knownCtor = candidateCtor;
                        sub.applyDiff(incoming, ctx);
                        slot.subReplicator = sub;
                        slot.snapshotValue = undefined;
                        this.writeTargetProp(meta, instance);
                        if (meta.onRep && this.shouldNotify(ctx.isInitial, isResetFull, prev, instance)) {
                            ctx.pendingNotifies.push(() =>
                                this.invokeOnRep(meta.onRep!, instance, prev, repMeta)
                            );
                        }
                        continue;
                    }
                }
            }

            const prev = this.target[meta.name];
            this.writeTargetProp(meta, incoming);
            slot.snapshotValue = incoming;
            if (meta.onRep && this.shouldNotify(ctx.isInitial, isResetFull, prev, incoming)) {
                ctx.pendingNotifies.push(() => this.invokeOnRep(meta.onRep!, incoming, prev, repMeta));
            }
        }
    }

    public pruneHistory(minAckVersion: number): void {
        for (let i = 0; i < this.slots.length; i++) {
            const sub = this.slots[i].subReplicator;
            if (sub) {
                sub.pruneHistory(minAckVersion);
            }
        }
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): any {
        return this.target;
    }

    public setTarget(target: any): void {
        if (this.target === target) return;
        this.target = target;
        this.initSlots();
    }

    public getLayout(): ClassRepLayout {
        return this.layout;
    }

    protected encodeEntityRef(ref: any, ctx: DiffFilterContext): number {
        if (ref === null || ref === undefined) return 0;
        if (ctx.resolveEntityToNetId) {
            return ctx.resolveEntityToNetId(ref) || 0;
        }
        return typeof ref.netId === 'number' ? ref.netId : 0;
    }

    protected applyEntityRef(
        slot: PropSlot,
        incoming: any,
        ctx: ApplyContext,
        repMeta: OnRepMeta
    ): void {
        const meta = slot.meta;
        const isResetFull = repMeta.isResetFull;
        const netId = typeof incoming === 'number' ? incoming : 0;
        slot.expectedRefNetId = netId;

        let inSyncPhase = true;
        const assign = (resolvedObj: any) => {
            if (!inSyncPhase && slot.expectedRefNetId !== netId) {
                // Superseded by a newer reference assignment before late AOI bind completed!
                return;
            }
            const prev = this.target[meta.name] ?? null;
            const next = resolvedObj ?? null;
            this.writeTargetProp(meta, next);
            slot.snapshotValue = next;
            if (meta.onRep && this.shouldNotify(ctx.isInitial, isResetFull, prev, next)) {
                const cb = () => this.invokeOnRep(meta.onRep!, next, prev, repMeta);
                if (inSyncPhase) {
                    ctx.pendingNotifies.push(cb);
                } else {
                    cb();
                }
            }
        };

        if (ctx.bindNetIdToProperty) {
            ctx.bindNetIdToProperty(netId, assign);
        } else {
            assign(netId === 0 ? null : netId);
        }
        inSyncPhase = false;
    }

    protected shouldNotify(isInitial: boolean, isResetFull: boolean, prev: any, next: any): boolean {
        if (isInitial && !isResetFull) {
            return true;
        }
        return !Object.is(prev, next);
    }

    protected writeTargetProp(meta: PropMeta, value: any): void {
        if (meta.setter && typeof this.target[meta.setter] === 'function') {
            this.target[meta.setter](value);
        } else {
            this.target[meta.name] = value;
        }
    }

    protected invokeOnRep(methodName: string, newVal: any, oldVal: any, meta: OnRepMeta): void {
        const fn = this.target?.[methodName];
        if (typeof fn === 'function') {
            fn.call(this.target, newVal, oldVal, meta);
        }
    }
}
