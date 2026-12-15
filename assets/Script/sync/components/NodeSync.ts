/**
 * 兼容旧版的 NodeSync 组件，继承自 Layer 3 的 NetIdentity。
 *
 * 严格保留原有文件路径与 @ccclass('NodeSync') 类名，确保已有 Cocos Creator 预制体
 * （SyncCapsule.prefab、SyncSphere.prefab、SyncPlayerPrefab.prefab）无需在编辑器重新绑定组件 UUID。
 */

import { _decorator } from 'cc';
import { ApplyContext } from '../core/Types';
import { NetRole } from '../driver/INetEntity';
import { NetWorld } from '../driver/NetWorld';
import { NetIdentity } from '../cocos/NetIdentity';

const { ccclass, property } = _decorator;

@ccclass('NodeSync')
export class NodeSync extends NetIdentity {
    @property
    public instanceId: number = -1;

    @property
    public prefabPath: string = '';

    public childrenNodeSync: NodeSync[] = [];
    private _legacyVersion: number = 0;

    public setInstanceId(id: number): void {
        this.instanceId = id;
    }

    public setPrefabPath(path: string): void {
        this.prefabPath = path;
        if (path) {
            this.prefabKey = path;
        }
    }

    public addChildNodeSync(nodeSync: NodeSync): void {
        if (this.childrenNodeSync.indexOf(nodeSync) === -1) {
            this.childrenNodeSync.push(nodeSync);
        }
    }

    public override onLoad(): void {
        this.syncPrefabKeyAlias();
    }

    public override onEnable(): void {
        this.syncPrefabKeyAlias();
    }

    public override onNetBound(world: NetWorld, role: NetRole): void {
        this.syncPrefabKeyAlias();
        super.onNetBound(world, role);
    }

    /**
     * 兼容旧版的差异生成入口，底层委托给 v2 EntityReplicator。
     */
    public genDiff(fromVersion: number, toVersion: number): any {
        if (toVersion < fromVersion) {
            return null;
        }
        this.captureChanges(toVersion);
        if (fromVersion === 0) {
            const snap = this.buildFullSnapshot({
                isInitial: true,
                isOwner: true,
            });
            if (snap !== null) {
                this._legacyVersion = Math.max(this._legacyVersion, toVersion);
            }
            return snap;
        }
        const diff = this.buildDiff(fromVersion, toVersion, {
            isInitial: false,
            isOwner: true,
        });
        if (diff !== null) {
            this._legacyVersion = Math.max(this._legacyVersion, toVersion);
        }
        return diff;
    }

    /**
     * 同时兼容 v2 的 `applyDiff(compDiffs, ctx)`（由 ClientNetDriver 调用）
     * 与旧版单参数 `applyDiff(diff)`（由 ClientReplicator 或直接调用方使用）。
     */
    public override applyDiff(diff: Record<number, any>, ctx?: ApplyContext): void {
        if (!diff) return;
        if (ctx) {
            super.applyDiff(diff, ctx);
            return;
        }
        const defaultCtx: ApplyContext = {
            isInitial: false,
            isResetFull: false,
            pendingNotifies: [],
        };
        super.applyDiff(diff, defaultCtx);
        for (let i = 0; i < defaultCtx.pendingNotifies.length; i++) {
            defaultCtx.pendingNotifies[i]();
        }
    }

    /**
     * 兼容旧版的版本号查询接口，底层基于 EntityReplicator.getLastChangeVersion()。
     */
    public getVersion(): number {
        return Math.max(this.getLastChangeVersion(), this._legacyVersion);
    }

    private syncPrefabKeyAlias(): void {
        if (!this.prefabKey && this.prefabPath) {
            this.prefabKey = this.prefabPath;
        } else if (!this.prefabPath && this.prefabKey) {
            this.prefabPath = this.prefabKey;
        }
    }
}
