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
 * 遵循读写分离原则的 Setter 触发式对象同步器
 * 通过在目标对象上安装属性访问器，避免每帧扫描未发生变动的标量字段，
 * 同时安全处理原始类型（规避 `'genDiff' in primitive` 类型异常）与嵌套子同步器。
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
            // 不可配置属性无法重定义，回退到在 captureChanges 中轮询检测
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
                // 检测容器或嵌套对象内部的原地修改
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

        // 在进行任何对象或子同步器检查前，先安全拦截原始类型与空值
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

        // 非原始类型的对象值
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
