import { error, instantiate, isValid, Node, Prefab } from "cc";
import { resLoader } from "./ResLoader";

/**
 * Prefab的实例对象管理，目标为减少instantiate的次数，复用Node
 *
 * 2020-1-19 by 宝爷
 */
export type NodePoolCallback = (error: Error | null, nodePool: NodePool) => void;

export class NodePool {
    private _isReady: boolean = false;
    private _createCount: number = 0;
    private _warterMark: number = 10;
    private _res: Prefab | null = null;
    private _nodes: Node[] = [];
    private _pooledSet: Set<Node> = new Set();
    private _ownedNodes: WeakSet<Node> = new WeakSet();
    private _initEpoch: number = 0;

    public isReady(): boolean {
        return this._isReady;
    }

    /**
     * 初始化NodePool，可以传入使用resloader加载的prefab，或者传入url异步加载
     * 如果使用url来初始化，需要检查isReady()，否则获取node会返回null
     */
    public init(prefab: Prefab): void;
    public init(url: string, finishCallback: NodePoolCallback): void;
    public init(urlOrPrefab: Prefab | string, finishCallback?: NodePoolCallback): void {
        this.destroy();
        const epoch = ++this._initEpoch;

        if (urlOrPrefab instanceof Prefab) {
            this._res = urlOrPrefab;
            urlOrPrefab.addRef();
            this._isReady = true;
            return;
        }

        if (typeof urlOrPrefab === "string") {
            resLoader.load(urlOrPrefab, Prefab, (err, prefab) => {
                if (epoch !== this._initEpoch) {
                    return;
                }
                if (!err && prefab) {
                    prefab.addRef();
                    this._res = prefab;
                    this._isReady = true;
                }
                if (finishCallback) {
                    finishCallback(err, this);
                }
            });
            return;
        }

        console.error(`NodePool init error ${urlOrPrefab}`);
    }

    /**
     * 获取或创建一个Prefab实例Node
     */
    public getNode(): Node | null {
        if (!this.isReady() || !this._res || !isValid(this._res)) {
            return null;
        }
        while (this._nodes.length > 0) {
            const node = this._nodes.pop()!;
            this._pooledSet.delete(node);
            if (isValid(node)) {
                return node;
            }
            if (this._ownedNodes.has(node)) {
                this._ownedNodes.delete(node);
                this._createCount--;
            }
        }
        this._createCount++;
        const inst = instantiate(this._res);
        this._ownedNodes.add(inst);
        return inst;
    }

    /**
     * 回收Node实例
     * @param node 要回收的Prefab实例
     */
    public freeNode(node: Node): void {
        if (!(node && isValid(node))) {
            error("[ERROR] PrefabPool: freePrefab: invalid node");
            if (node && this._ownedNodes.has(node)) {
                this._ownedNodes.delete(node);
                this._createCount--;
            }
            return;
        }
        if (this._pooledSet.has(node)) {
            return;
        }
        if (!this._isReady || this._nodes.length >= this._warterMark) {
            if (this._ownedNodes.has(node)) {
                this._ownedNodes.delete(node);
                this._createCount--;
            }
            node.destroy();
        } else {
            node.removeFromParent();
            this._nodes.push(node);
            this._pooledSet.add(node);
        }
    }

    /**
     * 设置回收水位
     * @param waterMark 水位上限
     */
    public setWaterMark(waterMark: number): void {
        this._warterMark = Math.max(0, waterMark);
    }

    /**
     * 池子里的prefab是否都没有在外部使用
     */
    public isUnuse(): boolean {
        if (this._nodes.length > this._createCount) {
            error("PrefabPool: _nodes.length > _createCount");
        }
        return this._nodes.length === this._createCount;
    }

    /**
     * 清空NodePool并释放持有的Prefab引用
     */
    public destroy(): void {
        this._initEpoch++;
        for (const node of this._nodes) {
            if (this._ownedNodes.has(node)) {
                this._ownedNodes.delete(node);
                this._createCount--;
            }
            if (isValid(node)) {
                node.destroy();
            }
        }
        this._nodes.length = 0;
        this._pooledSet.clear();
        this._createCount = 0;
        this._isReady = false;
        if (this._res) {
            const res = this._res;
            this._res = null;
            if (isValid(res)) {
                res.decRef();
            }
        }
    }

    /** @deprecated Use destroy() instead */
    public destory(): void {
        this.destroy();
    }
}
