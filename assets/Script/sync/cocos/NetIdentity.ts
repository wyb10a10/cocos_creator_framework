/**
 * Layer 3 (sync/cocos) 网络实体锚点组件，实现 INetEntity 契约（Spec §7.1–7.2）。
 * 负责管理 NetGUID 身份、NetRole、PIE worldOriginOffset 坐标映射、
 * Bound 阶段冻结式组件扫描以及 RPC 委派。
 */

import { _decorator, Component } from 'cc';
import { RpcMeta } from '../core/ClassRepLayout';
import { globalTypeRegistry, TypeRegistry } from '../core/TypeRegistry';
import { ApplyContext, DiffFilterContext, RepCond } from '../core/Types';
import { INetEntity, NetRole } from '../driver/INetEntity';
import { NetWorld } from '../driver/NetWorld';
import { EntityReplicator } from './EntityReplicator';
import { NET_IDENTITY_MARKER } from './NetBehavior';

const { ccclass, property } = _decorator;

@ccclass('NetIdentity')
export class NetIdentity extends Component implements INetEntity {
    @property
    public prefabKey: string = '';

    @property
    public isStaticSceneEntity: boolean = false;

    @property
    public staticNetId: number = 0;

    public netId: number = 0;
    public spawnEpoch: number = 1;
    public parentNetId: number = 0;
    public ownerConnId: number = 0;
    public conditionEpoch: number = 1;
    public netRole: NetRole = NetRole.None;

    /** 在 Bound 生命周期阶段绑定的所属 NetWorld 引用 */
    public world: NetWorld | null = null;

    /** 缓存的 PIE 多世界空间隔离偏移量（Spec §9.2） */
    public worldOriginOffset: [number, number, number] = [0, 0, 0];

    /** 当前正在该实体上触发 @serverRpc 的客户端连接 ID（本地调用或无调用时为 0） */
    public lastRpcSenderConnId: number = 0;

    private _entityReplicator: EntityReplicator | null = null;
    private _frozen: boolean = false;

    public get entityReplicator(): EntityReplicator {
        return this.ensureReplicator();
    }

    public get isLayoutFrozen(): boolean {
        return this._frozen;
    }

    public ensureReplicator(registry: TypeRegistry = globalTypeRegistry): EntityReplicator {
        if (!this._entityReplicator) {
            this._entityReplicator = new EntityReplicator(this.node, this, registry);
        }
        return this._entityReplicator;
    }

    /**
     * 重新扫描节点子树中的同步 NetBehavior 组件。
     * 进入 Active 状态冻结布局后，除非显式传入 `force = true`，否则禁止修改布局。
     */
    public rebuildReplicator(
        registry: TypeRegistry = globalTypeRegistry,
        force: boolean = false
    ): EntityReplicator {
        if (this._frozen && !force) {
            throw new Error(
                `Cannot rebuild NetIdentity "${this.node?.name ?? this.netId}" layout after entering Active state`
            );
        }
        this._entityReplicator = new EntityReplicator(this.node, this, registry);
        return this._entityReplicator;
    }

    public getWorldPosition(): [number, number, number] {
        const offset = this.world?.worldOriginOffset ?? this.worldOriginOffset;
        if (!this.node) {
            return [0, 0, 0];
        }
        const wp = this.node.worldPosition;
        return [wp.x - offset[0], wp.y - offset[1], wp.z - offset[2]];
    }

    public getWorldRotY(): number {
        if (!this.node) return 0;
        return this.node.eulerAngles.y;
    }

    public setWorldTransform(pos?: [number, number, number], rotY?: number): void {
        if (!this.node) return;
        const offset = this.world?.worldOriginOffset ?? this.worldOriginOffset;
        if (pos) {
            this.node.setWorldPosition(
                pos[0] + offset[0],
                pos[1] + offset[1],
                pos[2] + offset[2]
            );
        }
        if (rotY !== undefined) {
            const e = this.node.eulerAngles;
            this.node.setRotationFromEuler(e.x, rotY, e.z);
        }
    }

    public captureChanges(currentVersion: number): boolean {
        return this.ensureReplicator().captureChanges(currentVersion);
    }

    public buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null {
        return this.ensureReplicator().buildFullSnapshot(ctx);
    }

    public buildConditionSnapshot(
        cond: RepCond,
        ctx: DiffFilterContext
    ): Record<number, any> | null {
        return this.ensureReplicator().buildConditionSnapshot(cond, ctx);
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        ctx: DiffFilterContext
    ): Record<number, any> | null {
        return this.ensureReplicator().buildDiff(fromVersion, toVersion, ctx);
    }

    public applyDiff(compDiffs: Record<number, any>, ctx: ApplyContext): void {
        this.ensureReplicator().applyDiff(compDiffs, ctx);
    }

    public pruneHistory(minAckVersion: number): void {
        this._entityReplicator?.pruneHistory(minAckVersion);
    }

    public getLastChangeVersion(): number {
        return this._entityReplicator?.getLastChangeVersion() ?? 0;
    }

    public getLayoutHash(): number {
        return this.ensureReplicator().layoutHash;
    }

    public getRpcMeta(compIndex: number, rpcIndex: number): RpcMeta | undefined {
        return this.ensureReplicator().getRpcMeta(compIndex, rpcIndex);
    }

    public invokeRpc(
        compIndex: number,
        rpcIndex: number,
        args: any[],
        senderConnId: number = 0
    ): void {
        const prevSender = this.lastRpcSenderConnId;
        this.lastRpcSenderConnId = senderConnId;
        try {
            this.ensureReplicator().invokeRpc(compIndex, rpcIndex, args);
        } finally {
            this.lastRpcSenderConnId = prevSender;
        }
    }

    public onNetBound(world: NetWorld, role: NetRole): void {
        this.world = world;
        this.worldOriginOffset = [
            world.worldOriginOffset[0],
            world.worldOriginOffset[1],
            world.worldOriginOffset[2],
        ];
        this.netRole = role;
        // 在 Bound 阶段（实体激活前）完成组件布局扫描并冻结
        if (!this._entityReplicator) {
            this._entityReplicator = new EntityReplicator(this.node, this, globalTypeRegistry);
        }
        this._frozen = true;
    }

    public onNetStart(): void {
        const behaviors = this.ensureReplicator().getBehaviors();
        for (let i = 0; i < behaviors.length; i++) {
            behaviors[i].onNetStart();
        }
    }

    public onRoleChanged(newRole: NetRole, oldRole: NetRole): void {
        this.netRole = newRole;
        const behaviors = this.ensureReplicator().getBehaviors();
        for (let i = 0; i < behaviors.length; i++) {
            behaviors[i].onRoleChanged(newRole, oldRole);
        }
    }

    public onNetDeactivate(): void {
        this.netRole = NetRole.None;
    }

    public onNetDestroy(): void {
        this.netRole = NetRole.None;
        if (this._entityReplicator) {
            const behaviors = this._entityReplicator.getBehaviors();
            for (let i = 0; i < behaviors.length; i++) {
                behaviors[i]._bindNetIdentity(null, -1);
            }
        }
        this.world = null;
    }
}

// 在 NetIdentity 原型上打标（NodeSync 及自定义子类均会继承），用于嵌套截断检测
(NetIdentity.prototype as any)[NET_IDENTITY_MARKER] = true;
