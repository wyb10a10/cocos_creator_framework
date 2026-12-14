/**
 * Legacy-compatible NodeSync component extending Layer 3 NetIdentity.
 *
 * Preserves the exact file path and @ccclass('NodeSync') class name so all existing
 * Cocos Creator prefabs (SyncCapsule.prefab, SyncSphere.prefab, SyncPlayerPrefab.prefab)
 * retain valid component UUID bindings without re-binding in the editor.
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
     * Legacy fallback diff generator backed by v2 EntityReplicator.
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
     * Supports both v2 `applyDiff(compDiffs, ctx)` (from ClientNetDriver) and
     * legacy 1-argument `applyDiff(diff)` (from ClientReplicator / direct callers).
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
     * Legacy version accessor backed by EntityReplicator.getLastChangeVersion().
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
