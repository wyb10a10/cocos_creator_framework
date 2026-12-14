/**
 * Layer 3 (sync/cocos) asynchronous Prefab spawner implementing INetEntitySpawner.
 * Instantiates prefabs in an inactive state so ClientNetDriver's Bound -> Active barrier
 * controls parent attachment, activation, and initial OnRep flushing.
 */

import { instantiate, Node, Prefab, resources } from 'cc';
import { INetEntity, INetEntitySpawner, SpawnEntityDesc } from '../driver/INetEntity';
import { NetIdentity } from './NetIdentity';

export type PrefabLoader = (prefabKey: string) => Promise<Prefab>;

export class CocosPrefabSpawner implements INetEntitySpawner {
    public readonly rootNode: Node;

    private readonly customLoader?: PrefabLoader;
    private readonly prefabCache = new Map<string, Prefab>();

    constructor(rootNode: Node, customLoader?: PrefabLoader) {
        this.rootNode = rootNode;
        this.customLoader = customLoader;
    }

    public clearCache(): void {
        this.prefabCache.clear();
    }

    public async spawnEntity(desc: SpawnEntityDesc): Promise<INetEntity> {
        const prefab = await this.loadPrefab(desc.prefabKey);
        const node = instantiate(prefab);
        node.active = false;

        if (this.rootNode.isValid) {
            this.rootNode.addChild(node);
        }

        const identity = node.getComponent(NetIdentity);
        if (!identity) {
            node.destroy();
            throw new Error(
                `CocosPrefabSpawner: prefab "${desc.prefabKey}" is missing a NetIdentity (or NodeSync) component`
            );
        }

        identity.prefabKey = desc.prefabKey;
        identity.worldOriginOffset = [
            desc.worldOriginOffset[0],
            desc.worldOriginOffset[1],
            desc.worldOriginOffset[2],
        ];
        return identity;
    }

    public attachToParent(child: INetEntity, parent: INetEntity): void {
        if (!(child instanceof NetIdentity) || !(parent instanceof NetIdentity)) {
            return;
        }
        if (!child.node?.isValid || !parent.node?.isValid) {
            return;
        }
        child.node.setParent(parent.node, true);
    }

    public detachFromParent(child: INetEntity): void {
        if (!(child instanceof NetIdentity) || !child.node?.isValid) {
            return;
        }
        if (this.rootNode.isValid) {
            child.node.setParent(this.rootNode, true);
        } else {
            child.node.removeFromParent();
        }
    }

    public activateEntity(entity: INetEntity): void {
        if (entity instanceof NetIdentity && entity.node?.isValid) {
            entity.node.active = true;
        }
    }

    public deactivateEntity(entity: INetEntity): void {
        if (entity instanceof NetIdentity && entity.node?.isValid) {
            entity.node.active = false;
            entity.node.removeFromParent();
        }
    }

    public destroyEntity(entity: INetEntity): void {
        if (entity instanceof NetIdentity && entity.node?.isValid) {
            entity.node.destroy();
        }
    }

    private loadPrefab(prefabKey: string): Promise<Prefab> {
        const cached = this.prefabCache.get(prefabKey);
        if (cached) {
            return Promise.resolve(cached);
        }

        if (this.customLoader) {
            return this.customLoader(prefabKey).then((prefab) => {
                this.prefabCache.set(prefabKey, prefab);
                return prefab;
            });
        }

        return new Promise<Prefab>((resolve, reject) => {
            resources.load(prefabKey, Prefab, (err: Error | null, prefab: Prefab) => {
                if (err || !prefab) {
                    reject(err ?? new Error(`Failed to load prefab "${prefabKey}"`));
                    return;
                }
                this.prefabCache.set(prefabKey, prefab);
                resolve(prefab);
            });
        });
    }
}
