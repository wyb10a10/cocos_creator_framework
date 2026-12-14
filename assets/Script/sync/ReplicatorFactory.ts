/**
 * Legacy compatibility facade bridging ReplicatorFactory.createReplicator
 * onto the v2 sync/core + sync/cocos replicators.
 */

import { Color, Node, Quat, Vec2, Vec3 } from 'cc';
import { ClassRepLayout, NetClassRegistry } from './core/ClassRepLayout';
import {
    LinkArrayReplicator,
    SimpleArrayReplicator,
    StructArrayReplicator,
} from './core/containers/ArrayReplicators';
import {
    ObjectMapReplicator,
    SimpleMapReplicator,
    SimpleSetReplicator,
} from './core/containers/SetMapReplicators';
import { ObjectScannerReplicator } from './core/ObjectScannerReplicator';
import { ObjectTriggerReplicator } from './core/ObjectTriggerReplicator';
import { globalTypeRegistry } from './core/TypeRegistry';
import {
    ApplyContext,
    Constructor,
    DiffFilterContext,
    IReplicator as CoreIReplicator,
} from './core/Types';
import {
    CCColorReplicator,
    CCQuatReplicator,
    CCVec2Replicator,
    CCVec3Replicator,
    registerCocosTypes,
} from './cocos/CocosTypeAdapters';
import { EntityReplicator } from './cocos/EntityReplicator';
import ReplicateMark, { ReplicateType, getReplicateMark } from './ReplicateMark';
import { IReplicator as LegacyIReplicator, isSimpleType } from './SyncUtil';

registerCocosTypes(globalTypeRegistry);

class LegacyReplicatorAdapter implements LegacyIReplicator {
    private readonly inner: CoreIReplicator;
    private readonly layout?: ClassRepLayout;

    constructor(inner: CoreIReplicator, layout?: ClassRepLayout) {
        this.inner = inner;
        this.layout = layout;
    }

    public genDiff(fromVersion: number, toVersion: number): any {
        if (toVersion < fromVersion) {
            return false;
        }
        this.inner.captureChanges(toVersion);
        const ctx: DiffFilterContext = {
            isInitial: fromVersion === 0,
            isOwner: true,
        };
        const diff = this.inner.buildDiff(fromVersion, toVersion, ctx);
        return diff === null ? false : diff;
    }

    public applyDiff(diff: any): void {
        if (!diff) return;
        const ctx: ApplyContext = {
            isInitial: false,
            isResetFull: false,
            pendingNotifies: [],
        };
        this.inner.applyDiff(diff, ctx);

        // Legacy SyncExample compatibility: invoke Setter methods even on sub-replicator value props (e.g. Vec3 -> setPosition)
        if (this.layout && typeof diff === 'object') {
            const target = this.inner.getTarget();
            const keys = Object.keys(diff);
            for (let i = 0; i < keys.length; i++) {
                const propIdx = Number(keys[i]);
                const meta = this.layout.getPropByIndex(propIdx);
                if (meta?.setter && typeof target?.[meta.setter] === 'function') {
                    target[meta.setter](target[meta.name]);
                }
            }
        }

        for (let i = 0; i < ctx.pendingNotifies.length; i++) {
            ctx.pendingNotifies[i]();
        }
    }

    public getVersion(): number {
        return this.inner.getLastChangeVersion();
    }

    public getTarget(): any {
        return this.inner.getTarget();
    }

    public setTarget(target: any): void {
        this.inner.setTarget(target);
    }
}

class LegacyEntityReplicatorAdapter implements LegacyIReplicator {
    private inner: EntityReplicator;

    constructor(node: Node) {
        this.inner = new EntityReplicator(node, null, globalTypeRegistry);
    }

    public genDiff(fromVersion: number, toVersion: number): any {
        if (toVersion < fromVersion) return false;
        this.inner.captureChanges(toVersion);
        const diff = this.inner.buildDiff(fromVersion, toVersion, {
            isInitial: fromVersion === 0,
            isOwner: true,
        });
        return diff === null ? false : diff;
    }

    public applyDiff(diff: any): void {
        if (!diff || typeof diff !== 'object') return;
        const ctx: ApplyContext = {
            isInitial: false,
            isResetFull: false,
            pendingNotifies: [],
        };
        this.inner.applyDiff(diff, ctx);
        for (let i = 0; i < ctx.pendingNotifies.length; i++) {
            ctx.pendingNotifies[i]();
        }
    }

    public getVersion(): number {
        return this.inner.getLastChangeVersion();
    }

    public getTarget(): any {
        return this.inner.rootNode;
    }

    public setTarget(target: any): void {
        if (target instanceof Node) {
            this.inner = new EntityReplicator(target, null, globalTypeRegistry);
        }
    }
}

function buildLayoutFromLegacyMark(target: any, mark: ReplicateMark): ClassRepLayout {
    if (!mark.init) {
        mark.initMark(target);
    }
    const ctor: Function = typeof target?.constructor === 'function' ? target.constructor : Object;
    const tag = `LegacyMark_${ctor.name || 'Object'}`;
    const layout = new ClassRepLayout(tag, ctor);
    for (const [key, info] of mark.getMarks()) {
        layout.registerProp(key, {
            setter: info.option?.Setter,
        });
    }
    return layout.finalize();
}

export function createReplicator(target: any, mark?: ReplicateMark): LegacyIReplicator | null {
    if (target === null || target === undefined) {
        return null;
    }

    if (Array.isArray(target)) {
        const objMark = mark?.getObjMark();
        const elemCtor = objMark?.Constructor as Constructor<any> | undefined;
        if (objMark) {
            if (objMark.Type === ReplicateType.REPLICATE_SIMPLE_ARRAY) {
                return new LegacyReplicatorAdapter(new SimpleArrayReplicator(target));
            }
            if (objMark.Type === ReplicateType.REPLICATE_ARRAY && elemCtor) {
                return new LegacyReplicatorAdapter(
                    new StructArrayReplicator(target, elemCtor, globalTypeRegistry)
                );
            }
            if (objMark.Type === ReplicateType.REPLICATE_LINK_ARRAY && elemCtor) {
                return new LegacyReplicatorAdapter(
                    new LinkArrayReplicator(target, elemCtor, globalTypeRegistry)
                );
            }
        }
        if (target.length > 0) {
            if (isSimpleType(target[0])) {
                return new LegacyReplicatorAdapter(new SimpleArrayReplicator(target));
            }
            const inferredCtor = elemCtor ?? (target[0]?.constructor as Constructor<any>);
            if (typeof inferredCtor === 'function') {
                return new LegacyReplicatorAdapter(
                    new StructArrayReplicator(target, inferredCtor, globalTypeRegistry)
                );
            }
        }
        return new LegacyReplicatorAdapter(new SimpleArrayReplicator(target));
    }

    if (target instanceof Vec3) {
        return new LegacyReplicatorAdapter(new CCVec3Replicator(target));
    }
    if (target instanceof Vec2) {
        return new LegacyReplicatorAdapter(new CCVec2Replicator(target));
    }
    if (target instanceof Quat) {
        return new LegacyReplicatorAdapter(new CCQuatReplicator(target));
    }
    if (target instanceof Color) {
        return new LegacyReplicatorAdapter(new CCColorReplicator(target));
    }

    if (target instanceof Set) {
        return new LegacyReplicatorAdapter(new SimpleSetReplicator(target));
    }

    if (target instanceof Map) {
        const objMark = mark?.getObjMark();
        const valCtor = objMark?.Constructor as Constructor<any> | undefined;
        if (objMark?.Type === ReplicateType.REPLICATE_SIMPLE_HASH) {
            return new LegacyReplicatorAdapter(new SimpleMapReplicator(target));
        }
        if (objMark?.Type === ReplicateType.REPLICATE_HASH && valCtor) {
            return new LegacyReplicatorAdapter(
                new ObjectMapReplicator(target, valCtor, globalTypeRegistry)
            );
        }
        if (target.size > 0) {
            const firstVal = target.values().next().value;
            if (isSimpleType(firstVal)) {
                return new LegacyReplicatorAdapter(new SimpleMapReplicator(target));
            }
            const inferredCtor = valCtor ?? (firstVal?.constructor as Constructor<any>);
            if (typeof inferredCtor === 'function') {
                return new LegacyReplicatorAdapter(
                    new ObjectMapReplicator(target, inferredCtor, globalTypeRegistry)
                );
            }
        }
        return new LegacyReplicatorAdapter(new SimpleMapReplicator(target));
    }

    if (target instanceof Node) {
        // Legacy SyncExample attaches explicit ReplicateMark({ SyncProperty: [...] }) to a Node
        if (mark && (mark.getMarks().size > 0 || mark.getObjMark()?.SyncProperty)) {
            const layout = buildLayoutFromLegacyMark(target, mark);
            return new LegacyReplicatorAdapter(
                new ObjectScannerReplicator(target, layout, globalTypeRegistry),
                layout
            );
        }
        return new LegacyEntityReplicatorAdapter(target);
    }

    if (typeof target === 'object') {
        const v2Layout =
            typeof target.constructor === 'function'
                ? NetClassRegistry.resolveLayout(target.constructor)
                : undefined;

        const resolvedMark =
            mark ??
            (typeof target.constructor === 'function'
                ? getReplicateMark(target.constructor, false)
                : undefined);

        const layout =
            resolvedMark && (resolvedMark.getMarks().size > 0 || resolvedMark.getObjMark()?.SyncProperty)
                ? buildLayoutFromLegacyMark(target, resolvedMark)
                : v2Layout;

        if (!layout) {
            return null;
        }

        const objMark = resolvedMark?.getObjMark();
        if (objMark && objMark.Type === ReplicateType.REPLICATE_TRIGGER) {
            return new LegacyReplicatorAdapter(
                new ObjectTriggerReplicator(target, layout, globalTypeRegistry),
                layout
            );
        }

        return new LegacyReplicatorAdapter(
            new ObjectScannerReplicator(target, layout, globalTypeRegistry),
            layout
        );
    }

    return null;
}
