/**
 * Layer 3 (sync/cocos) subtree component aggregator for a NetIdentity (Spec §7.1).
 *
 * Guarantees:
 * - Nested NetIdentity truncation: stops recursion at any child Node carrying its own NetIdentity.
 * - Deterministic compIndex (<= 255): anchor keys are derived strictly along branches that
 *   actually contain replicated NetBehaviors (replicated-branch index path + netClassTag +
 *   explicit netSlot or same-node order), making compIndex immune to duplicate sibling node
 *   names and client-only VFX/UI child nodes.
 */

import { Component, Node } from 'cc';
import { ClassRepLayout, NetClassRegistry, RpcMeta } from '../core/ClassRepLayout';
import { invokeRawRpcMethod } from '../core/Decorators';
import { ObjectScannerReplicator } from '../core/ObjectScannerReplicator';
import { globalTypeRegistry, TypeRegistry } from '../core/TypeRegistry';
import {
    ApplyContext,
    DiffFilterContext,
    fnv1a32,
    RepCond,
} from '../core/Types';
import { registerCocosTypes } from './CocosTypeAdapters';
import { isNetIdentityComponent, NetBehavior } from './NetBehavior';
import type { NetIdentity } from './NetIdentity';

export const MAX_COMPONENTS_PER_ENTITY = 255;

export interface ReplicatedComponentEntry {
    readonly compIndex: number;
    readonly anchorKey: string;
    readonly component: NetBehavior;
    readonly layout: ClassRepLayout;
    readonly replicator: ObjectScannerReplicator;
}

function getNodeComponents(node: Node): readonly Component[] {
    const anyNode = node as any;
    if (Array.isArray(anyNode.components)) {
        return anyNode.components as readonly Component[];
    }
    if (typeof anyNode.getAllComponents === 'function') {
        return anyNode.getAllComponents() as readonly Component[];
    }
    return node.getComponents(Component);
}

function hasNestedNetIdentity(node: Node): boolean {
    const comps = getNodeComponents(node);
    for (let i = 0; i < comps.length; i++) {
        if (isNetIdentityComponent(comps[i])) {
            return true;
        }
    }
    return false;
}

function asciiCompare(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

export class EntityReplicator {
    public readonly rootNode: Node;
    public readonly layoutHash: number;

    private readonly entries: ReplicatedComponentEntry[] = [];
    private readonly allBehaviors: NetBehavior[] = [];
    private readonly compIndexMap = new WeakMap<NetBehavior, number>();
    private readonly registry: TypeRegistry;
    private lastChangeVersion: number = 0;

    constructor(
        rootNode: Node,
        ownerIdentity: NetIdentity | null = null,
        registry: TypeRegistry = globalTypeRegistry
    ) {
        registerCocosTypes(registry);
        this.rootNode = rootNode;
        this.registry = registry;

        // Pass 1: Determine which non-truncated nodes lie on a replicated branch
        const replicatedBranchCache = new Map<Node, boolean>();
        const computeHasReplicatedSubtree = (node: Node, isRoot: boolean): boolean => {
            const cached = replicatedBranchCache.get(node);
            if (cached !== undefined) return cached;

            if (!isRoot && hasNestedNetIdentity(node)) {
                replicatedBranchCache.set(node, false);
                return false;
            }

            let hasRep = false;
            const comps = getNodeComponents(node);
            for (let i = 0; i < comps.length; i++) {
                const c = comps[i];
                if (c instanceof NetBehavior) {
                    const layout = NetClassRegistry.resolveLayout(c.constructor);
                    if (layout) {
                        hasRep = true;
                        break;
                    }
                }
            }

            for (let i = 0; i < node.children.length; i++) {
                if (computeHasReplicatedSubtree(node.children[i], false)) {
                    hasRep = true;
                }
            }

            replicatedBranchCache.set(node, hasRep);
            return hasRep;
        };

        computeHasReplicatedSubtree(rootNode, true);

        // Pass 2: DFS scan with nested NetIdentity truncation & replicated-branch relative indices
        const seenAnchorKeys = new Set<string>();
        const hashParts: string[] = [];

        const scanNode = (node: Node, path: string, isRoot: boolean): void => {
            if (!isRoot && hasNestedNetIdentity(node)) {
                return;
            }

            const comps = getNodeComponents(node);
            const nodeReplicated: Array<{
                comp: NetBehavior;
                layout: ClassRepLayout;
                originalOrder: number;
            }> = [];

            for (let i = 0; i < comps.length; i++) {
                const comp = comps[i];
                if (!(comp instanceof NetBehavior)) continue;
                this.allBehaviors.push(comp);
                const layout = NetClassRegistry.resolveLayout(comp.constructor);
                if (layout) {
                    nodeReplicated.push({
                        comp,
                        layout: layout.finalize(),
                        originalOrder: i,
                    });
                } else {
                    comp._bindNetIdentity(ownerIdentity, -1);
                }
            }

            // Deterministic intra-node ordering: explicit netSlot first, then netClassTag, then declaration order
            nodeReplicated.sort((a, b) => {
                const aHasSlot = a.comp.netSlot >= 0 ? 0 : 1;
                const bHasSlot = b.comp.netSlot >= 0 ? 0 : 1;
                if (aHasSlot !== bHasSlot) return aHasSlot - bHasSlot;
                if (aHasSlot === 0 && a.comp.netSlot !== b.comp.netSlot) {
                    return a.comp.netSlot - b.comp.netSlot;
                }
                const tagCmp = asciiCompare(a.layout.netClassTag, b.layout.netClassTag);
                if (tagCmp !== 0) return tagCmp;
                return a.originalOrder - b.originalOrder;
            });

            const sameTagCounter = new Map<string, number>();
            for (let i = 0; i < nodeReplicated.length; i++) {
                const item = nodeReplicated[i];
                const tag = item.layout.netClassTag;
                let slotSegment: string;
                if (item.comp.netSlot >= 0) {
                    slotSegment = `slot:${item.comp.netSlot}`;
                } else {
                    const ord = sameTagCounter.get(tag) ?? 0;
                    sameTagCounter.set(tag, ord + 1);
                    slotSegment = String(ord);
                }

                const anchorKey = `${path}#${tag}#${slotSegment}`;
                if (seenAnchorKeys.has(anchorKey)) {
                    throw new Error(
                        `Duplicate replicated component anchorKey "${anchorKey}" under NetIdentity "${rootNode.name}"`
                    );
                }
                seenAnchorKeys.add(anchorKey);

                const compIndex = this.entries.length;
                if (compIndex >= MAX_COMPONENTS_PER_ENTITY) {
                    throw new Error(
                        `NetIdentity "${rootNode.name}" exceeds maximum ${MAX_COMPONENTS_PER_ENTITY} replicated components`
                    );
                }

                const replicator = new ObjectScannerReplicator(
                    item.comp,
                    item.layout,
                    this.registry
                );
                item.comp._bindNetIdentity(ownerIdentity, compIndex);
                this.compIndexMap.set(item.comp, compIndex);
                this.entries.push({
                    compIndex,
                    anchorKey,
                    component: item.comp,
                    layout: item.layout,
                    replicator,
                });
                hashParts.push(`${compIndex}:${anchorKey}:${item.layout.schemaHash}`);
            }

            let replicatedChildIdx = 0;
            for (let i = 0; i < node.children.length; i++) {
                const child = node.children[i];
                if (hasNestedNetIdentity(child)) {
                    continue;
                }
                if (replicatedBranchCache.get(child)) {
                    scanNode(child, `${path}/${replicatedChildIdx}`, false);
                    replicatedChildIdx++;
                } else {
                    // Still bind any non-replicated NetBehaviors on non-truncated client-only nodes
                    this.bindNonReplicatedBehaviors(child, ownerIdentity);
                }
            }
        };

        scanNode(rootNode, 'root', true);
        this.layoutHash = fnv1a32(hashParts.join(';'));
    }

    private bindNonReplicatedBehaviors(node: Node, ownerIdentity: NetIdentity | null): void {
        if (hasNestedNetIdentity(node)) return;
        const comps = getNodeComponents(node);
        for (let i = 0; i < comps.length; i++) {
            const comp = comps[i];
            if (comp instanceof NetBehavior) {
                this.allBehaviors.push(comp);
                comp._bindNetIdentity(ownerIdentity, -1);
            }
        }
        for (let i = 0; i < node.children.length; i++) {
            this.bindNonReplicatedBehaviors(node.children[i], ownerIdentity);
        }
    }

    public getEntries(): readonly ReplicatedComponentEntry[] {
        return this.entries;
    }

    public getBehaviors(): readonly NetBehavior[] {
        return this.allBehaviors;
    }

    public getComponentByIndex(compIndex: number): NetBehavior | undefined {
        return this.entries[compIndex]?.component;
    }

    public getAnchorKey(compIndex: number): string | undefined {
        return this.entries[compIndex]?.anchorKey;
    }

    public getCompIndex(component: NetBehavior): number {
        return this.compIndexMap.get(component) ?? -1;
    }

    public captureChanges(currentVersion: number): boolean {
        let dirty = false;
        for (let i = 0; i < this.entries.length; i++) {
            if (this.entries[i].replicator.captureChanges(currentVersion)) {
                dirty = true;
            }
        }
        if (dirty) {
            this.lastChangeVersion = currentVersion;
        }
        return dirty;
    }

    public buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null {
        const out: Record<number, any> = {};
        let hasAny = false;
        for (let i = 0; i < this.entries.length; i++) {
            const entry = this.entries[i];
            const snap = entry.replicator.buildFullSnapshot(ctx);
            if (snap !== null) {
                out[entry.compIndex] = snap;
                hasAny = true;
            }
        }
        return hasAny ? out : null;
    }

    public buildConditionSnapshot(
        cond: RepCond,
        ctx: DiffFilterContext
    ): Record<number, any> | null {
        const out: Record<number, any> = {};
        let hasAny = false;

        for (let i = 0; i < this.entries.length; i++) {
            const entry = this.entries[i];
            const snap = entry.replicator.buildFullSnapshot(ctx);
            if (!snap) continue;

            const filtered: Record<number, any> = {};
            let hasProps = false;
            const keys = Object.keys(snap);
            for (let j = 0; j < keys.length; j++) {
                const propIdx = Number(keys[j]);
                const propMeta = entry.layout.getPropByIndex(propIdx);
                if (propMeta && propMeta.cond === cond) {
                    filtered[propIdx] = snap[propIdx];
                    hasProps = true;
                }
            }
            if (hasProps) {
                out[entry.compIndex] = filtered;
                hasAny = true;
            }
        }

        return hasAny ? out : null;
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        ctx: DiffFilterContext
    ): Record<number, any> | null {
        if (this.lastChangeVersion <= fromVersion) {
            return null;
        }
        const out: Record<number, any> = {};
        let hasAny = false;

        for (let i = 0; i < this.entries.length; i++) {
            const entry = this.entries[i];
            const diff = entry.replicator.buildDiff(fromVersion, toVersion, ctx);
            if (diff !== null) {
                out[entry.compIndex] = diff;
                hasAny = true;
            }
        }

        return hasAny ? out : null;
    }

    public applyDiff(compDiffs: Record<number, any>, ctx: ApplyContext): void {
        if (!compDiffs || typeof compDiffs !== 'object') {
            return;
        }
        const keys = Object.keys(compDiffs);
        for (let i = 0; i < keys.length; i++) {
            const compIdx = Number(keys[i]);
            const entry = this.entries[compIdx];
            if (!entry) continue;
            entry.replicator.applyDiff(compDiffs[compIdx], ctx);
        }
    }

    public pruneHistory(minAckVersion: number): void {
        for (let i = 0; i < this.entries.length; i++) {
            this.entries[i].replicator.pruneHistory(minAckVersion);
        }
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getRpcMeta(compIndex: number, rpcIndex: number): RpcMeta | undefined {
        const entry = this.entries[compIndex];
        if (!entry) return undefined;
        return entry.layout.getRpcByIndex(rpcIndex);
    }

    public invokeRpc(compIndex: number, rpcIndex: number, args: any[]): void {
        const entry = this.entries[compIndex];
        if (!entry) return;
        const rpcMeta = entry.layout.getRpcByIndex(rpcIndex);
        if (!rpcMeta) return;
        invokeRawRpcMethod(entry.component, rpcMeta.methodName, args);
    }
}
