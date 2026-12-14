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

export enum ArrayOp {
    ResetFull = 0,
    SpliceLength = 1,
    SetElements = 2,
    BatchDelete = 3,
    BatchInsert = 4,
    BatchMove = 5,
    UpdateElements = 6,
    StepVersion = 7,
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

interface SimpleArrayTickLog {
    version: number;
    newLength?: number;
    sets: Array<[number, SimpleType]>;
}

/**
 * Replicator for primitive arrays (number[], string[], boolean[], bigint[]).
 * Supports initial empty arrays [], read/write separation, multi-client diffing, and pruneHistory GC.
 */
export class SimpleArrayReplicator implements IReplicator {
    private target: SimpleType[];
    private readonly precision?: number;
    private snapshot: SimpleType[] = [];
    private history: SimpleArrayTickLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;

    constructor(target: SimpleType[], precision?: number) {
        if (!Array.isArray(target)) {
            throw new Error('SimpleArrayReplicator requires an Array target');
        }
        this.target = target;
        this.precision = precision;
        this.syncSnapshotFromTarget();
    }

    private normalize(val: SimpleType): SimpleType {
        return typeof val === 'number' ? quantizeNumber(val, this.precision) : val;
    }

    private syncSnapshotFromTarget(): void {
        this.snapshot = new Array(this.target.length);
        for (let i = 0; i < this.target.length; i++) {
            this.snapshot[i] = this.normalize(this.target[i]);
        }
    }

    public captureChanges(currentVersion: number): boolean {
        const oldLen = this.snapshot.length;
        const newLen = this.target.length;
        const lengthChanged = newLen !== oldLen;
        const sets: Array<[number, SimpleType]> = [];

        for (let i = 0; i < newLen; i++) {
            const val = this.normalize(this.target[i]);
            if (i >= oldLen || !Object.is(this.snapshot[i], val)) {
                sets.push([i, val]);
            }
        }

        if (!lengthChanged && sets.length === 0) {
            return false;
        }

        this.snapshot.length = newLen;
        for (let i = 0; i < sets.length; i++) {
            const [idx, val] = sets[i];
            this.snapshot[idx] = val;
        }

        this.history.push({
            version: currentVersion,
            newLength: lengthChanged ? newLen : undefined,
            sets,
        });
        this.lastChangeVersion = currentVersion;
        return true;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): any {
        const out = new Array<SimpleType>(this.target.length);
        for (let i = 0; i < this.target.length; i++) {
            out[i] = this.normalize(this.target[i]);
        }
        return [ArrayOp.ResetFull, out];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        let finalLen: number | undefined = undefined;
        const latestSets = new Map<number, SimpleType>();
        let matched = false;

        for (let i = 0; i < this.history.length; i++) {
            const entry = this.history[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;
            matched = true;

            if (entry.newLength !== undefined) {
                finalLen = entry.newLength;
                for (const key of Array.from(latestSets.keys())) {
                    if (key >= finalLen) {
                        latestSets.delete(key);
                    }
                }
            }
            for (let j = 0; j < entry.sets.length; j++) {
                const [idx, val] = entry.sets[j];
                latestSets.set(idx, val);
            }
        }

        if (!matched) {
            return null;
        }

        const ops: any[] = [];
        if (finalLen !== undefined) {
            ops.push([ArrayOp.SpliceLength, finalLen]);
        }
        if (latestSets.size > 0) {
            const pairs = Array.from(latestSets.entries()).sort((a, b) => a[0] - b[0]);
            ops.push([ArrayOp.SetElements, pairs]);
        }
        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === ArrayOp.ResetFull) {
            const items: SimpleType[] = Array.isArray(diff[1]) ? diff[1] : [];
            this.target.length = items.length;
            for (let i = 0; i < items.length; i++) {
                this.target[i] = items[i];
            }
            this.syncSnapshotFromTarget();
            return;
        }

        for (let i = 0; i < diff.length; i++) {
            const op = diff[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case ArrayOp.SpliceLength: {
                    const newLen = op[1] as number;
                    this.target.length = newLen;
                    break;
                }
                case ArrayOp.SetElements: {
                    const pairs = op[1] as Array<[number, SimpleType]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [idx, val] = pairs[j];
                        this.target[idx] = val;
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

    public getTarget(): SimpleType[] {
        return this.target;
    }

    public setTarget(target: SimpleType[]): void {
        if (!Array.isArray(target)) {
            throw new Error('SimpleArrayReplicator requires an Array target');
        }
        this.target = target;
        this.syncSnapshotFromTarget();
    }
}

interface ElementSlot {
    bornVersion: number;
    rep: IReplicator;
}

interface LengthChangeLog {
    version: number;
    length: number;
}

/**
 * Replicator for index-addressed arrays of structs/objects (e.g. Point[], Vec3[]).
 * Fixes legacy shrink-then-grow zombie slot desync by splicing slots in lockstep with target.
 */
export class StructArrayReplicator<T extends object> implements IReplicator {
    private target: T[];
    private readonly elementCtor: Constructor<T>;
    private readonly registry: TypeRegistry;
    private slots: ElementSlot[] = [];
    private lengthHistory: LengthChangeLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;

    constructor(target: T[], elementCtor: Constructor<T>, registry: TypeRegistry = globalTypeRegistry) {
        if (!Array.isArray(target)) {
            throw new Error('StructArrayReplicator requires an Array target');
        }
        this.target = target;
        this.elementCtor = elementCtor;
        this.registry = registry;
        this.rebuildSlots(0);
    }

    private createElementReplicator(elem: T): IReplicator {
        const custom = this.registry.createCustom(elem);
        if (custom) return custom;
        return new ObjectScannerReplicator(elem, undefined, this.registry);
    }

    private rebuildSlots(bornVersion: number): void {
        this.slots = [];
        for (let i = 0; i < this.target.length; i++) {
            this.slots.push({
                bornVersion,
                rep: this.createElementReplicator(this.target[i]),
            });
        }
    }

    public captureChanges(currentVersion: number): boolean {
        let dirty = false;
        const prevLen = this.slots.length;
        const curLen = this.target.length;

        if (curLen < prevLen) {
            // Fix legacy zombie slot bug: immediately splice trailing slots
            this.slots.splice(curLen, prevLen - curLen);
            this.lengthHistory.push({ version: currentVersion, length: curLen });
            dirty = true;
        } else if (curLen > prevLen) {
            this.lengthHistory.push({ version: currentVersion, length: curLen });
            dirty = true;
        }

        for (let i = 0; i < curLen; i++) {
            const elem = this.target[i];
            if (i >= this.slots.length) {
                this.slots.push({
                    bornVersion: currentVersion,
                    rep: this.createElementReplicator(elem),
                });
                dirty = true;
            } else {
                const slot = this.slots[i];
                if (slot.rep.getTarget() !== elem) {
                    slot.rep = this.createElementReplicator(elem);
                    slot.bornVersion = currentVersion;
                    dirty = true;
                } else if (slot.rep.captureChanges(currentVersion)) {
                    dirty = true;
                }
            }
        }

        if (dirty) {
            this.lastChangeVersion = currentVersion;
        }
        return dirty;
    }

    public buildFullSnapshot(ctx: DiffFilterContext): any {
        const elems = new Array<any>(this.target.length);
        for (let i = 0; i < this.target.length; i++) {
            const elem = this.target[i];
            if (i < this.slots.length && this.slots[i].rep.getTarget() === elem) {
                elems[i] = this.slots[i].rep.buildFullSnapshot(ctx);
            } else {
                elems[i] = this.createElementReplicator(elem).buildFullSnapshot(ctx);
            }
        }
        return [ArrayOp.ResetFull, elems];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        let lenChange: number | undefined = undefined;
        for (let i = 0; i < this.lengthHistory.length; i++) {
            const entry = this.lengthHistory[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;
            lenChange = entry.length;
        }

        const sets: Array<[number, any]> = [];
        const updates: Array<[number, any]> = [];

        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            if (slot.bornVersion > fromVersion && slot.bornVersion <= toVersion) {
                sets.push([i, slot.rep.buildFullSnapshot(ctx)]);
            } else if (slot.bornVersion <= fromVersion) {
                const elemDiff = slot.rep.buildDiff(fromVersion, toVersion, ctx);
                if (elemDiff !== null) {
                    updates.push([i, elemDiff]);
                }
            }
        }

        const ops: any[] = [];
        if (lenChange !== undefined) {
            ops.push([ArrayOp.SpliceLength, lenChange]);
        }
        if (sets.length > 0) {
            ops.push([ArrayOp.SetElements, sets]);
        }
        if (updates.length > 0) {
            ops.push([ArrayOp.UpdateElements, updates]);
        }
        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === ArrayOp.ResetFull) {
            const elems: any[] = Array.isArray(diff[1]) ? diff[1] : [];
            if (this.target.length > elems.length) {
                this.target.splice(elems.length);
                this.slots.splice(elems.length);
            }
            const resetCtx: ApplyContext = { ...ctx, isResetFull: true };
            for (let i = 0; i < elems.length; i++) {
                if (i >= this.target.length) {
                    const inst = new this.elementCtor();
                    const rep = this.createElementReplicator(inst);
                    this.target.push(inst);
                    this.slots.push({ bornVersion: 0, rep });
                } else if (this.slots[i].rep.getTarget() !== this.target[i]) {
                    this.slots[i] = { bornVersion: 0, rep: this.createElementReplicator(this.target[i]) };
                }
                if (elems[i] !== null && elems[i] !== undefined) {
                    this.slots[i].rep.applyDiff(elems[i], resetCtx);
                }
            }
            return;
        }

        for (let i = 0; i < diff.length; i++) {
            const op = diff[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case ArrayOp.SpliceLength: {
                    const newLen = op[1] as number;
                    if (newLen < this.target.length) {
                        this.target.splice(newLen);
                        this.slots.splice(newLen);
                    } else {
                        while (this.target.length < newLen) {
                            const inst = new this.elementCtor();
                            const rep = this.createElementReplicator(inst);
                            this.target.push(inst);
                            this.slots.push({ bornVersion: 0, rep });
                        }
                    }
                    break;
                }
                case ArrayOp.SetElements: {
                    const pairs = op[1] as Array<[number, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [idx, fullSnap] = pairs[j];
                        while (this.target.length <= idx) {
                            const inst = new this.elementCtor();
                            const rep = this.createElementReplicator(inst);
                            this.target.push(inst);
                            this.slots.push({ bornVersion: 0, rep });
                        }
                        const fresh = new this.elementCtor();
                        const rep = this.createElementReplicator(fresh);
                        if (fullSnap !== null && fullSnap !== undefined) {
                            rep.applyDiff(fullSnap, ctx);
                        }
                        this.target[idx] = fresh;
                        this.slots[idx] = { bornVersion: 0, rep };
                    }
                    break;
                }
                case ArrayOp.UpdateElements: {
                    const pairs = op[1] as Array<[number, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [idx, elemDiff] = pairs[j];
                        if (idx >= 0 && idx < this.slots.length && elemDiff !== null) {
                            this.slots[idx].rep.applyDiff(elemDiff, ctx);
                        }
                    }
                    break;
                }
            }
        }
    }

    public pruneHistory(minAckVersion: number): void {
        binaryDropLeq(this.lengthHistory, minAckVersion);
        if (minAckVersion > this.earliestRetainedVersion) {
            this.earliestRetainedVersion = minAckVersion;
        }
        for (let i = 0; i < this.slots.length; i++) {
            this.slots[i].rep.pruneHistory(minAckVersion);
        }
    }

    public getHistoryLength(): number {
        return this.lengthHistory.length;
    }

    public getSlotCount(): number {
        return this.slots.length;
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): T[] {
        return this.target;
    }

    public setTarget(target: T[]): void {
        if (!Array.isArray(target)) {
            throw new Error('StructArrayReplicator requires an Array target');
        }
        this.target = target;
        this.rebuildSlots(0);
    }
}

interface LinkStructuralTickLog {
    version: number;
    deletes: number[]; // strictly descending indices
    moves: Array<[number, number]>; // [fromIdx, toIdx]
    inserts: number[]; // ascending indices
}

/**
 * Identity-preserving object array replicator supporting mid-array insert, delete, reorder/move,
 * and incremental per-element diffing.
 *
 * Fixes all legacy ArrayLinkReplicator bugs:
 * - New slots record bornVersion = currentVersion (never stale lastVersion)
 * - buildDiff never mutates outer fromVersion across element iterations
 * - BatchDelete indices are strictly sorted descending
 * - Duplicate object references throw an explicit Error instead of looping
 * - Supports ResetFull and hard-window pruneHistory(minAckVersion)
 */
export class LinkArrayReplicator<T extends object> implements IReplicator {
    private target: T[];
    private readonly elementCtor: Constructor<T>;
    private readonly registry: TypeRegistry;
    private slots: ElementSlot[] = [];
    private structuralHistory: LinkStructuralTickLog[] = [];
    private earliestRetainedVersion: number = 0;
    private lastChangeVersion: number = 0;
    private lastAppliedStructuralVersion: number = 0;

    constructor(target: T[], elementCtor: Constructor<T>, registry: TypeRegistry = globalTypeRegistry) {
        if (!Array.isArray(target)) {
            throw new Error('LinkArrayReplicator requires an Array target');
        }
        this.target = target;
        this.elementCtor = elementCtor;
        this.registry = registry;
        this.assertUniqueRefs(target);
        this.rebuildSlots(0);
    }

    private assertUniqueRefs(arr: T[]): Set<T> {
        const seen = new Set<T>();
        for (let i = 0; i < arr.length; i++) {
            const item = arr[i];
            if (seen.has(item)) {
                throw new Error('LinkArrayReplicator requires unique object references');
            }
            seen.add(item);
        }
        return seen;
    }

    private createElementReplicator(elem: T): IReplicator {
        const custom = this.registry.createCustom(elem);
        if (custom) return custom;
        return new ObjectScannerReplicator(elem, undefined, this.registry);
    }

    private rebuildSlots(bornVersion: number): void {
        this.slots = [];
        for (let i = 0; i < this.target.length; i++) {
            this.slots.push({
                bornVersion,
                rep: this.createElementReplicator(this.target[i]),
            });
        }
    }

    public captureChanges(currentVersion: number): boolean {
        const targetSet = this.assertUniqueRefs(this.target);

        const oldSlots = this.slots;
        const oldObjToIndex = new Map<T, number>();
        for (let i = 0; i < oldSlots.length; i++) {
            oldObjToIndex.set(oldSlots[i].rep.getTarget() as T, i);
        }

        // 1. Collect deletions in strictly descending order
        const deletes: number[] = [];
        for (let i = oldSlots.length - 1; i >= 0; i--) {
            const oldObj = oldSlots[i].rep.getTarget() as T;
            if (!targetSet.has(oldObj)) {
                deletes.push(i);
            }
        }

        const working: ElementSlot[] = oldSlots.slice();
        for (let i = 0; i < deletes.length; i++) {
            working.splice(deletes[i], 1);
        }

        // 2. Collect moves among surviving elements to match relative order in target
        const survivingInTargetOrder: T[] = [];
        for (let i = 0; i < this.target.length; i++) {
            const obj = this.target[i];
            if (oldObjToIndex.has(obj)) {
                survivingInTargetOrder.push(obj);
            }
        }

        const moves: Array<[number, number]> = [];
        for (let desiredIdx = 0; desiredIdx < survivingInTargetOrder.length; desiredIdx++) {
            const desiredObj = survivingInTargetOrder[desiredIdx];
            if (working[desiredIdx].rep.getTarget() === desiredObj) {
                continue;
            }
            let curIdx = -1;
            for (let j = desiredIdx + 1; j < working.length; j++) {
                if (working[j].rep.getTarget() === desiredObj) {
                    curIdx = j;
                    break;
                }
            }
            if (curIdx !== -1) {
                moves.push([curIdx, desiredIdx]);
                const [moved] = working.splice(curIdx, 1);
                working.splice(desiredIdx, 0, moved);
            }
        }

        // 3. Collect insertions in ascending target index order with bornVersion = currentVersion
        const inserts: number[] = [];
        for (let targetIdx = 0; targetIdx < this.target.length; targetIdx++) {
            const obj = this.target[targetIdx];
            if (!oldObjToIndex.has(obj)) {
                const newSlot: ElementSlot = {
                    bornVersion: currentVersion,
                    rep: this.createElementReplicator(obj),
                };
                working.splice(targetIdx, 0, newSlot);
                inserts.push(targetIdx);
            }
        }

        this.slots = working;

        const hasStructural = deletes.length > 0 || moves.length > 0 || inserts.length > 0;
        if (hasStructural) {
            this.structuralHistory.push({
                version: currentVersion,
                deletes,
                moves,
                inserts,
            });
        }

        // 4. Capture property diffs on surviving (pre-existing) elements
        let hasElemDiff = false;
        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            if (slot.bornVersion < currentVersion) {
                if (slot.rep.captureChanges(currentVersion)) {
                    hasElemDiff = true;
                }
            }
        }

        if (hasStructural || hasElemDiff) {
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(ctx: DiffFilterContext): any {
        const elems = new Array<any>(this.target.length);
        for (let i = 0; i < this.target.length; i++) {
            const elem = this.target[i];
            if (i < this.slots.length && this.slots[i].rep.getTarget() === elem) {
                elems[i] = this.slots[i].rep.buildFullSnapshot(ctx);
            } else {
                elems[i] = this.createElementReplicator(elem).buildFullSnapshot(ctx);
            }
        }
        return [ArrayOp.ResetFull, elems, this.lastChangeVersion];
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null {
        if (fromVersion < this.earliestRetainedVersion) {
            return this.buildFullSnapshot(ctx);
        }
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }

        const ops: any[] = [];

        // Replay structural ops in (fromVersion, toVersion], prefixed by StepVersion sentinel for idempotency
        for (let i = 0; i < this.structuralHistory.length; i++) {
            const entry = this.structuralHistory[i];
            if (entry.version <= fromVersion) continue;
            if (entry.version > toVersion) break;

            if (entry.deletes.length > 0 || entry.moves.length > 0 || entry.inserts.length > 0) {
                ops.push([ArrayOp.StepVersion, entry.version]);
                if (entry.deletes.length > 0) {
                    ops.push([ArrayOp.BatchDelete, entry.deletes.slice()]);
                }
                if (entry.moves.length > 0) {
                    ops.push([ArrayOp.BatchMove, entry.moves.map(([f, t]) => [f, t])]);
                }
                if (entry.inserts.length > 0) {
                    ops.push([ArrayOp.BatchInsert, entry.inserts.slice()]);
                }
            }
        }

        // Element sync pass: NEVER mutate fromVersion across iterations
        const sets: Array<[number, any]> = [];
        const updates: Array<[number, any]> = [];

        for (let i = 0; i < this.slots.length; i++) {
            const slot = this.slots[i];
            if (slot.bornVersion > fromVersion && slot.bornVersion <= toVersion) {
                const snap = slot.rep.buildFullSnapshot(ctx);
                if (snap !== null) {
                    sets.push([i, snap]);
                }
            } else if (slot.bornVersion <= fromVersion) {
                const elemDiff = slot.rep.buildDiff(fromVersion, toVersion, ctx);
                if (elemDiff !== null) {
                    updates.push([i, elemDiff]);
                }
            }
        }

        if (sets.length > 0) {
            ops.push([ArrayOp.SetElements, sets]);
        }
        if (updates.length > 0) {
            ops.push([ArrayOp.UpdateElements, updates]);
        }

        return ops.length > 0 ? ops : null;
    }

    public applyDiff(diff: any, ctx: ApplyContext): void {
        if (!Array.isArray(diff) || diff.length === 0) return;

        if (diff[0] === ArrayOp.ResetFull) {
            const elems: any[] = Array.isArray(diff[1]) ? diff[1] : [];
            if (typeof diff[2] === 'number' && diff[2] >= 0) {
                this.lastAppliedStructuralVersion = diff[2];
            }
            this.target.length = 0;
            this.slots.length = 0;
            const resetCtx: ApplyContext = { ...ctx, isResetFull: true };
            for (let i = 0; i < elems.length; i++) {
                const inst = new this.elementCtor();
                const rep = this.createElementReplicator(inst);
                if (elems[i] !== null && elems[i] !== undefined) {
                    rep.applyDiff(elems[i], resetCtx);
                }
                this.target.push(inst);
                this.slots.push({ bornVersion: 0, rep });
            }
            return;
        }

        this.applyOpList(diff, ctx);
    }

    private applyOpList(opsList: any[], ctx: ApplyContext): void {
        let skipCurrentStep = false;
        for (let i = 0; i < opsList.length; i++) {
            const op = opsList[i];
            if (!Array.isArray(op) || op.length === 0) continue;
            switch (op[0]) {
                case ArrayOp.StepVersion: {
                    const stepVer = op[1] as number;
                    if (stepVer <= this.lastAppliedStructuralVersion) {
                        skipCurrentStep = true;
                    } else {
                        skipCurrentStep = false;
                        this.lastAppliedStructuralVersion = stepVer;
                    }
                    break;
                }
                case ArrayOp.BatchDelete: {
                    if (skipCurrentStep) break;
                    const indices = op[1] as number[];
                    for (let j = 0; j < indices.length; j++) {
                        const idx = indices[j];
                        if (idx >= 0 && idx < this.target.length) {
                            this.target.splice(idx, 1);
                            this.slots.splice(idx, 1);
                        }
                    }
                    break;
                }
                case ArrayOp.BatchMove: {
                    if (skipCurrentStep) break;
                    const moves = op[1] as Array<[number, number]>;
                    for (let j = 0; j < moves.length; j++) {
                        const [fromIdx, toIdx] = moves[j];
                        if (fromIdx >= 0 && fromIdx < this.target.length) {
                            const [tItem] = this.target.splice(fromIdx, 1);
                            this.target.splice(toIdx, 0, tItem);
                            const [sItem] = this.slots.splice(fromIdx, 1);
                            this.slots.splice(toIdx, 0, sItem);
                        }
                    }
                    break;
                }
                case ArrayOp.BatchInsert: {
                    if (skipCurrentStep) break;
                    const indices = op[1] as number[];
                    for (let j = 0; j < indices.length; j++) {
                        const idx = indices[j];
                        const inst = new this.elementCtor();
                        const rep = this.createElementReplicator(inst);
                        this.target.splice(idx, 0, inst);
                        this.slots.splice(idx, 0, { bornVersion: 0, rep });
                    }
                    break;
                }
                case ArrayOp.SetElements: {
                    const pairs = op[1] as Array<[number, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [idx, fullSnap] = pairs[j];
                        if (idx >= 0 && idx < this.slots.length && fullSnap !== null && fullSnap !== undefined) {
                            this.slots[idx].rep.applyDiff(fullSnap, ctx);
                        }
                    }
                    break;
                }
                case ArrayOp.UpdateElements: {
                    const pairs = op[1] as Array<[number, any]>;
                    for (let j = 0; j < pairs.length; j++) {
                        const [idx, elemDiff] = pairs[j];
                        if (idx >= 0 && idx < this.slots.length && elemDiff !== null && elemDiff !== undefined) {
                            this.slots[idx].rep.applyDiff(elemDiff, ctx);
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
        for (let i = 0; i < this.slots.length; i++) {
            this.slots[i].rep.pruneHistory(minAckVersion);
        }
    }

    public getHistoryLength(): number {
        return this.structuralHistory.length;
    }

    public getSlotCount(): number {
        return this.slots.length;
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): T[] {
        return this.target;
    }

    public setTarget(target: T[]): void {
        if (!Array.isArray(target)) {
            throw new Error('LinkArrayReplicator requires an Array target');
        }
        this.assertUniqueRefs(target);
        this.target = target;
        this.rebuildSlots(0);
    }
}
