import { ClassRepLayout } from './ClassRepLayout';
import {
    createPropertyReplicator,
    ObjectScannerReplicator,
    PropSlot,
} from './ObjectScannerReplicator';
import { globalTypeRegistry, TypeRegistry } from './TypeRegistry';
import { ApplyContext, isSimpleType, quantizeNumber } from './Types';

interface TriggerPropSlot extends PropSlot {
    currentValue: any;
    dirtyPending: boolean;
}

/**
 * Setter-triggered object replicator aligned with read/write separation.
 * Installs property accessors on target so untouched scalar fields need not be scanned each tick,
 * while safely handling primitives (no `'genDiff' in primitive` TypeError) and nested sub-replicators.
 */
export class ObjectTriggerReplicator extends ObjectScannerReplicator {
    private isApplying!: boolean;
    private triggerSlots!: TriggerPropSlot[];

    constructor(target: any, layout?: ClassRepLayout, registry: TypeRegistry = globalTypeRegistry) {
        super(target, layout, registry);
    }

    protected override initSlots(): void {
        this.isApplying = false;
        this.slots = [];
        this.triggerSlots = [];
        const props = this.layout.getProps();

        for (const meta of props) {
            const initialVal = this.target[meta.name];
            const sub = meta.isEntityRef
                ? null
                : createPropertyReplicator(initialVal, meta, this.registry);

            const snapVal = meta.isEntityRef
                ? initialVal ?? null
                : sub
                  ? undefined
                  : typeof initialVal === 'number'
                    ? quantizeNumber(initialVal, meta.precision)
                    : initialVal;

            const slot: TriggerPropSlot = {
                meta,
                snapshotValue: snapVal,
                subReplicator: sub,
                subBornVersion: 0,
                lastChangeVersion: 0,
                currentValue: initialVal,
                dirtyPending: false,
            };

            this.slots.push(slot);
            this.triggerSlots.push(slot);
            this.installAccessor(slot);
        }
    }

    private installAccessor(slot: TriggerPropSlot): void {
        const propName = slot.meta.name;
        const existingDesc = Object.getOwnPropertyDescriptor(this.target, propName);
        if (existingDesc && existingDesc.configurable === false) {
            // Cannot redefine non-configurable property; fall back to polling in captureChanges
            slot.dirtyPending = true;
            return;
        }

        const prevGet = existingDesc?.get;
        const prevSet = existingDesc?.set;
        const self = this;

        Object.defineProperty(this.target, propName, {
            configurable: true,
            enumerable: existingDesc ? Boolean(existingDesc.enumerable) : true,
            get() {
                return prevGet ? prevGet.call(this) : slot.currentValue;
            },
            set(newVal: any) {
                if (prevSet) {
                    prevSet.call(this, newVal);
                }
                slot.currentValue = newVal;
                if (!self.isApplying) {
                    slot.dirtyPending = true;
                }
            },
        });
    }

    public override captureChanges(currentVersion: number): boolean {
        let dirty = false;
        for (let i = 0; i < this.triggerSlots.length; i++) {
            const slot = this.triggerSlots[i];
            if (!slot.dirtyPending && slot.subReplicator === null) {
                continue;
            }

            if (slot.dirtyPending) {
                slot.dirtyPending = false;
                if (this.captureTriggerSlot(slot, currentVersion)) {
                    dirty = true;
                }
            } else if (slot.subReplicator !== null) {
                // In-place mutation inside container or nested object
                if (slot.subReplicator.captureChanges(currentVersion)) {
                    slot.lastChangeVersion = currentVersion;
                    dirty = true;
                }
            }
        }
        if (dirty) {
            this.lastChangeVersion = currentVersion;
        }
        return dirty;
    }

    private captureTriggerSlot(slot: TriggerPropSlot, currentVersion: number): boolean {
        const meta = slot.meta;
        const rawVal = slot.currentValue;

        if (meta.isEntityRef) {
            const normalized = rawVal ?? null;
            if (!Object.is(slot.snapshotValue, normalized)) {
                slot.snapshotValue = normalized;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            return false;
        }

        // Safely guard primitives before any object/subReplicator inspection
        if (rawVal === null || rawVal === undefined || isSimpleType(rawVal)) {
            const qVal = typeof rawVal === 'number' ? quantizeNumber(rawVal, meta.precision) : rawVal;
            if (slot.subReplicator !== null || !Object.is(slot.snapshotValue, qVal)) {
                slot.subReplicator = null;
                slot.snapshotValue = qVal;
                slot.subBornVersion = currentVersion;
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            return false;
        }

        // Non-primitive object value
        if (slot.subReplicator !== null && rawVal === slot.subReplicator.getTarget()) {
            if (slot.subReplicator.captureChanges(currentVersion)) {
                slot.lastChangeVersion = currentVersion;
                return true;
            }
            return false;
        }

        const newSub = createPropertyReplicator(rawVal, meta, this.registry);
        if (newSub) {
            slot.subReplicator = newSub;
            slot.snapshotValue = undefined;
            slot.subBornVersion = currentVersion;
            slot.lastChangeVersion = currentVersion;
            return true;
        }

        if (!Object.is(slot.snapshotValue, rawVal)) {
            slot.subReplicator = null;
            slot.snapshotValue = rawVal;
            slot.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public override applyDiff(diff: any, ctx: ApplyContext): void {
        this.isApplying = true;
        try {
            super.applyDiff(diff, ctx);
        } finally {
            this.isApplying = false;
        }
    }
}
