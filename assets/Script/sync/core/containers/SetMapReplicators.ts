import { ObjectScannerReplicator } from '../ObjectScannerReplicator';
import { globalTypeRegistry, TypeRegistry } from '../TypeRegistry';
import {
    ApplyContext,
    Constructor,
    DiffFilterContext,
    IReplicator,
    quantizeNumber,
    SimpleType,
} from '../Types';

export enum SetMapOp {
    ResetFull = 0,
    Clear = 1,
    Add = 2,
    Delete = 3,
    Update = 4,
}

function binaryDropLeq<T extends { version: number }>(arr: T[], minAckVersion: number): void {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (arr[mid].version <= minAckVersion) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if (lo > 0) {
        arr.splice(0, lo);
    }
}

interface SetTickLog {
    version: number;
    clear?: boolean;
    adds: SimpleType[];
    deletes: SimpleType[];
}

/**
 * Replicator for primitive Set<SimpleType>.
 * Fixes legacy empty-Set repeated Clear bug and supports read/write separation + pruneHistory GC.
 */
export class SimpleSetReplicator implements IReplicator {
    private target: Set<SimpleType>;
    private readonly precision?: number;
    private snapshot = new Set<SimpleType>();
    private history: SetTickLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;

    constructor(target: Set<SimpleType>, precision?: number) {
        if (!(target instanceof Set)) {
            throw new Error('SimpleSetReplicator requires a Set target');
        }
        this.target = target;
        this.precision = precision;
        this.syncSnapshotFromTarget();
    }

    private normalize(val: SimpleType): SimpleType {
        return typeof val === 'number' ? quantizeNumber(val, this.precision) : val;
    }

    private syncSnapshotFromTarget(): void {
        this.snapshot.clear();
        for (const item of this.target) {
            this.snapshot.add(this.normalize(item));
        }
    }

    public captureChanges(currentVersion: number): boolean {
        // Fix legacy bug: never emit Clear when already empty
        if (this.target.size === 0) {
            if (this.snapshot.size === 0) {
                return false;
            }
            this.snapshot.clear();
            this.history.push({ version: currentVersion, clear: true, adds: [], deletes: [] });
            this.lastChangeVersion = currentVersion;
            return true;
        }

        const normalizedTarget = new Set<SimpleType>();
        for (const item of this.target) {
            normalizedTarget.add(this.normalize(item));
        }

        const adds: SimpleType[] = [];
        const deletes: SimpleType[] = [];

        for (const item of normalizedTarget) {
            if (!this.snapshot.has(item)) {
                adds.push(item);
            }
        }
        for (const item of this.snapshot) {
            if (!normalizedTarget.has(item)) {
                deletes.push(item);
            }
        }

        if (adds.length === 0 && deletes.length === 0) {
            return false;
        }

        for (let i = 0; i < deletes.length; i++) {
            this.snapshot.delete(deletes[i]);
        }
        for (let i = 0; i < adds.length; i++) {
            this.snapshot.add(adds[i]);
        }

        this.history.push({ version: currentVersion, adds, deletes });
        this.lastChangeVersion = currentVersion;
        return true;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): any {
        const out: SimpleType[] = [];
        for (const item of this.target) {
            out.push(this.normalize(item));
        }
        return [SetMapOp.ResetFull, out];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        let cleared = false;
        const netDeletes = new Set<SimpleType>();
        const netAdds = new Set<SimpleType>();
        let matched = false;

        for (let i = 0; i < this.history.length; i++) {
            const entry = this.history[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;
            matched = true;

            if (entry.clear) {
                cleared = true;
                netDeletes.clear();
                netAdds.clear();
                continue;
            }
            for (let j = 0; j < entry.deletes.length; j++) {
                const d = entry.deletes[j];
                netAdds.delete(d);
                if (!cleared) {
                    netDeletes.add(d);
                }
            }
            for (let j = 0; j < entry.adds.length; j++) {
                const a = entry.adds[j];
                netDeletes.delete(a);
                netAdds.add(a);
            }
        }

        if (!matched) {
            return null;
        }

        const ops: any[] = [];
        if (cleared) {
            ops.push([SetMapOp.Clear]);
        }
        if (netDeletes.size > 0) {
            ops.push([SetMapOp.Delete, Array.from(netDeletes)]);
        }
        if (netAdds.size > 0) {
            ops.push([SetMapOp.Add, Array.from(netAdds)]);
        }
        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === SetMapOp.ResetFull) {
            const items: SimpleType[] = Array.isArray(diff[1]) ? diff[1] : [];
            this.target.clear();
            for (let i = 0; i < items.length; i++) {
                this.target.add(items[i]);
            }
            this.syncSnapshotFromTarget();
            return;
        }

        for (let i = 0; i < diff.length; i++) {
            const op = diff[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case SetMapOp.Clear:
                    this.target.clear();
                    break;
                case SetMapOp.Delete: {
                    const items = op[1] as SimpleType[];
                    for (let j = 0; j < items.length; j++) {
                        this.target.delete(items[j]);
                    }
                    break;
                }
                case SetMapOp.Add: {
                    const items = op[1] as SimpleType[];
                    for (let j = 0; j < items.length; j++) {
                        this.target.add(items[j]);
                    }
                    break;
                }
            }
        }
        this.syncSnapshotFromTarget();
    }

    public pruneHistory(minAckVersion: number): void {
        binaryDropLeq(this.history, minAckVersion);
        if (minAckVersion > this.earliestRetainedVersion) {
            this.earliestRetainedVersion = minAckVersion;
        }
    }

    public getHistoryLength(): number {
        return this.history.length;
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Set<SimpleType> {
        return this.target;
    }

    public setTarget(target: Set<SimpleType>): void {
        if (!(target instanceof Set)) {
            throw new Error('SimpleSetReplicator requires a Set target');
        }
        this.target = target;
        this.syncSnapshotFromTarget();
    }
}

interface SimpleMapTickLog {
    version: number;
    clear?: boolean;
    deletes: SimpleType[];
    sets: Array<[SimpleType, SimpleType]>;
}

/**
 * Replicator for primitive Map<SimpleType, SimpleType>.
 * Fixes legacy empty-Map repeated Clear bug and preserves falsy values (0, false, "").
 */
export class SimpleMapReplicator implements IReplicator {
    private target: Map<SimpleType, SimpleType>;
    private readonly precision?: number;
    private snapshot = new Map<SimpleType, SimpleType>();
    private history: SimpleMapTickLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;

    constructor(target: Map<SimpleType, SimpleType>, precision?: number) {
        if (!(target instanceof Map)) {
            throw new Error('SimpleMapReplicator requires a Map target');
        }
        this.target = target;
        this.precision = precision;
        this.syncSnapshotFromTarget();
    }

    private normalize(val: SimpleType): SimpleType {
        return typeof val === 'number' ? quantizeNumber(val, this.precision) : val;
    }

    private syncSnapshotFromTarget(): void {
        this.snapshot.clear();
        for (const [k, v] of this.target) {
            this.snapshot.set(k, this.normalize(v));
        }
    }

    public captureChanges(currentVersion: number): boolean {
        if (this.target.size === 0) {
            if (this.snapshot.size === 0) {
                return false;
            }
            this.snapshot.clear();
            this.history.push({ version: currentVersion, clear: true, deletes: [], sets: [] });
            this.lastChangeVersion = currentVersion;
            return true;
        }

        const deletes: SimpleType[] = [];
        const sets: Array<[SimpleType, SimpleType]> = [];

        for (const k of this.snapshot.keys()) {
            if (!this.target.has(k)) {
                deletes.push(k);
            }
        }
        for (const [k, rawV] of this.target) {
            const v = this.normalize(rawV);
            if (!this.snapshot.has(k) || !Object.is(this.snapshot.get(k), v)) {
                sets.push([k, v]);
            }
        }

        if (deletes.length === 0 && sets.length === 0) {
            return false;
        }

        for (let i = 0; i < deletes.length; i++) {
            this.snapshot.delete(deletes[i]);
        }
        for (let i = 0; i < sets.length; i++) {
            const [k, v] = sets[i];
            this.snapshot.set(k, v);
        }

        this.history.push({ version: currentVersion, deletes, sets });
        this.lastChangeVersion = currentVersion;
        return true;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): any {
        const entries: Array<[SimpleType, SimpleType]> = [];
        for (const [k, v] of this.target) {
            entries.push([k, this.normalize(v)]);
        }
        return [SetMapOp.ResetFull, entries];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        let cleared = false;
        const netDeletes = new Set<SimpleType>();
        const netSets = new Map<SimpleType, SimpleType>();
        let matched = false;

        for (let i = 0; i < this.history.length; i++) {
            const entry = this.history[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;
            matched = true;

            if (entry.clear) {
                cleared = true;
                netDeletes.clear();
                netSets.clear();
                continue;
            }
            for (let j = 0; j < entry.deletes.length; j++) {
                const d = entry.deletes[j];
                netSets.delete(d);
                if (!cleared) {
                    netDeletes.add(d);
                }
            }
            for (let j = 0; j < entry.sets.length; j++) {
                const [k, v] = entry.sets[j];
                netDeletes.delete(k);
                netSets.set(k, v);
            }
        }

        if (!matched) {
            return null;
        }

        const ops: any[] = [];
        if (cleared) {
            ops.push([SetMapOp.Clear]);
        }
        if (netDeletes.size > 0) {
            ops.push([SetMapOp.Delete, Array.from(netDeletes)]);
        }
        if (netSets.size > 0) {
            ops.push([SetMapOp.Add, Array.from(netSets.entries())]);
        }
        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === SetMapOp.ResetFull) {
            const entries: Array<[SimpleType, SimpleType]> = Array.isArray(diff[1]) ? diff[1] : [];
            this.target.clear();
            for (let i = 0; i < entries.length; i++) {
                const [k, v] = entries[i];
                this.target.set(k, v);
            }
            this.syncSnapshotFromTarget();
            return;
        }

        for (let i = 0; i < diff.length; i++) {
            const op = diff[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case SetMapOp.Clear:
                    this.target.clear();
                    break;
                case SetMapOp.Delete: {
                    const keys = op[1] as SimpleType[];
                    for (let j = 0; j < keys.length; j++) {
                        this.target.delete(keys[j]);
                    }
                    break;
                }
                case SetMapOp.Add:
                case SetMapOp.Update: {
                    const pairs = op[1] as Array<[SimpleType, SimpleType]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [k, v] = pairs[j];
                        this.target.set(k, v);
                    }
                    break;
                }
            }
        }
        this.syncSnapshotFromTarget();
    }

    public pruneHistory(minAckVersion: number): void {
        binaryDropLeq(this.history, minAckVersion);
        if (minAckVersion > this.earliestRetainedVersion) {
            this.earliestRetainedVersion = minAckVersion;
        }
    }

    public getHistoryLength(): number {
        return this.history.length;
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Map<SimpleType, SimpleType> {
        return this.target;
    }

    public setTarget(target: Map<SimpleType, SimpleType>): void {
        if (!(target instanceof Map)) {
            throw new Error('SimpleMapReplicator requires a Map target');
        }
        this.target = target;
        this.syncSnapshotFromTarget();
    }
}

interface ObjectMapEntry {
    bornVersion: number;
    rep: IReplicator;
}

interface ObjectMapStructuralLog {
    version: number;
    clear?: boolean;
    deletes: SimpleType[];
    replaces: SimpleType[];
}

/**
 * Replicator for Map<SimpleType, V> where V is a replicated object/struct.
 * Fixes legacy HashReplicator.ts:373 identity check bug by comparing entry.rep.getTarget() !== value,
 * preserving client object instances across in-place property updates.
 */
export class ObjectMapReplicator<V extends object> implements IReplicator {
    private target: Map<SimpleType, V>;
    private readonly valueCtor: Constructor<V>;
    private readonly registry: TypeRegistry;
    private entries = new Map<SimpleType, ObjectMapEntry>();
    private structuralHistory: ObjectMapStructuralLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;

    constructor(
        target: Map<SimpleType, V>,
        valueCtor: Constructor<V>,
        registry: TypeRegistry = globalTypeRegistry
    ) {
        if (!(target instanceof Map)) {
            throw new Error('ObjectMapReplicator requires a Map target');
        }
        this.target = target;
        this.valueCtor = valueCtor;
        this.registry = registry;
        this.rebuildEntries(0);
    }

    private createValueReplicator(val: V): IReplicator {
        const custom = this.registry.createCustom(val);
        if (custom) return custom;
        return new ObjectScannerReplicator(val, undefined, this.registry);
    }

    private rebuildEntries(bornVersion: number): void {
        this.entries.clear();
        for (const [k, v] of this.target) {
            this.entries.set(k, {
                bornVersion,
                rep: this.createValueReplicator(v),
            });
        }
    }

    public captureChanges(currentVersion: number): boolean {
        // Fix legacy empty Map repeated Clear bug
        if (this.target.size === 0) {
            if (this.entries.size === 0) {
                return false;
            }
            this.entries.clear();
            this.structuralHistory.push({
                version: currentVersion,
                clear: true,
                deletes: [],
                replaces: [],
            });
            this.lastChangeVersion = currentVersion;
            return true;
        }

        const deletes: SimpleType[] = [];
        const replaces: SimpleType[] = [];

        for (const k of this.entries.keys()) {
            if (!this.target.has(k)) {
                deletes.push(k);
            }
        }
        for (let i = 0; i < deletes.length; i++) {
            this.entries.delete(deletes[i]);
        }

        let hasValueDiff = false;
        for (const [k, value] of this.target) {
            const existing = this.entries.get(k);
            // CRITICAL FIX: compare entry.rep.getTarget() !== value (not replicator !== value)
            if (!existing || existing.rep.getTarget() !== value) {
                this.entries.set(k, {
                    bornVersion: currentVersion,
                    rep: this.createValueReplicator(value),
                });
                replaces.push(k);
            } else {
                if (existing.rep.captureChanges(currentVersion)) {
                    hasValueDiff = true;
                }
            }
        }

        const hasStructural = deletes.length > 0 || replaces.length > 0;
        if (hasStructural) {
            this.structuralHistory.push({
                version: currentVersion,
                deletes,
                replaces,
            });
        }

        if (hasStructural || hasValueDiff) {
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(ctx: DiffFilterContext): any {
        const out: Array<[SimpleType, any]> = [];
        for (const [k, value] of this.target) {
            const existing = this.entries.get(k);
            if (existing && existing.rep.getTarget() === value) {
                out.push([k, existing.rep.buildFullSnapshot(ctx)]);
            } else {
                out.push([k, this.createValueReplicator(value).buildFullSnapshot(ctx)]);
            }
        }
        return [SetMapOp.ResetFull, out];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        let cleared = false;
        const netDeletes = new Set<SimpleType>();

        for (let i = 0; i < this.structuralHistory.length; i++) {
            const entry = this.structuralHistory[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;

            if (entry.clear) {
                cleared = true;
                netDeletes.clear();
                continue;
            }
            for (let j = 0; j < entry.deletes.length; j++) {
                if (!cleared) {
                    netDeletes.add(entry.deletes[j]);
                }
            }
            for (let j = 0; j < entry.replaces.length; j++) {
                netDeletes.delete(entry.replaces[j]);
            }
        }

        const adds: Array<[SimpleType, any]> = [];
        const updates: Array<[SimpleType, any]> = [];

        for (const [k, entry] of this.entries) {
            if (entry.bornVersion > fromVersion && entry.bornVersion <= toVersion) {
                adds.push([k, entry.rep.buildFullSnapshot(ctx)]);
            } else if (entry.bornVersion <= fromVersion) {
                const valDiff = entry.rep.buildDiff(fromVersion, toVersion, ctx);
                if (valDiff !== null) {
                    updates.push([k, valDiff]);
                }
            }
        }

        const ops: any[] = [];
        if (cleared) {
            ops.push([SetMapOp.Clear]);
        }
        if (netDeletes.size > 0) {
            ops.push([SetMapOp.Delete, Array.from(netDeletes)]);
        }
        if (adds.length > 0) {
            ops.push([SetMapOp.Add, adds]);
        }
        if (updates.length > 0) {
            ops.push([SetMapOp.Update, updates]);
        }
        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === SetMapOp.ResetFull) {
            const pairs: Array<[SimpleType, any]> = Array.isArray(diff[1]) ? diff[1] : [];
            this.target.clear();
            this.entries.clear();
            const resetCtx: ApplyContext = { ...ctx, isResetFull: true };
            for (let i = 0; i < pairs.length; i++) {
                const [k, fullSnap] = pairs[i];
                const inst = new this.valueCtor();
                const rep = this.createValueReplicator(inst);
                if (fullSnap !== null && fullSnap !== undefined) {
                    rep.applyDiff(fullSnap, resetCtx);
                }
                this.target.set(k, inst);
                this.entries.set(k, { bornVersion: 0, rep });
            }
            return;
        }

        for (let i = 0; i < diff.length; i++) {
            const op = diff[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case SetMapOp.Clear:
                    this.target.clear();
                    this.entries.clear();
                    break;
                case SetMapOp.Delete: {
                    const keys = op[1] as SimpleType[];
                    for (let j = 0; j < keys.length; j++) {
                        this.target.delete(keys[j]);
                        this.entries.delete(keys[j]);
                    }
                    break;
                }
                case SetMapOp.Add: {
                    const pairs = op[1] as Array<[SimpleType, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [k, fullSnap] = pairs[j];
                        const inst = new this.valueCtor();
                        const rep = this.createValueReplicator(inst);
                        if (fullSnap !== null && fullSnap !== undefined) {
                            rep.applyDiff(fullSnap, ctx);
                        }
                        this.target.set(k, inst);
                        this.entries.set(k, { bornVersion: 0, rep });
                    }
                    break;
                }
                case SetMapOp.Update: {
                    const pairs = op[1] as Array<[SimpleType, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [k, valDiff] = pairs[j];
                        const entry = this.entries.get(k);
                        if (entry && valDiff !== null && valDiff !== undefined) {
                            entry.rep.applyDiff(valDiff, ctx);
                        }
                    }
                    break;
                }
            }
        }
    }

    public pruneHistory(minAckVersion: number): void {
        binaryDropLeq(this.structuralHistory, minAckVersion);
        if (minAckVersion > this.earliestRetainedVersion) {
            this.earliestRetainedVersion = minAckVersion;
        }
        for (const entry of this.entries.values()) {
            entry.rep.pruneHistory(minAckVersion);
        }
    }

    public getHistoryLength(): number {
        return this.structuralHistory.length;
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Map<SimpleType, V> {
        return this.target;
    }

    public setTarget(target: Map<SimpleType, V>): void {
        if (!(target instanceof Map)) {
            throw new Error('ObjectMapReplicator requires a Map target');
        }
        this.target = target;
        this.rebuildEntries(0);
    }
}
