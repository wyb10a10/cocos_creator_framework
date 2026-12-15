import { instantiate, isValid, Node, Asset, Prefab } from "cc";
import { ResKeeper } from "./ResKeeper";
import { CompleteCallback, ProgressCallback } from "./ResLoader";
/**
 * 资源使用相关工具类
 * 2020-1-18 by 宝爷
 */

export class ResUtil {
    /**
     * 开始加载资源（若目标节点及父链无 ResKeeper，则在目标节点自动挂载）
     */
    public static load<T extends Asset>(attachNode: Node, url: string | string[], onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, url: string | string[], onProgess: ProgressCallback | null, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, url: string | string[], type: typeof Asset, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, url: string | string[], type: typeof Asset, onProgess: ProgressCallback | null, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, bundle: string, url: string | string[], onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, bundle: string, url: string | string[], onProgess: ProgressCallback | null, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, bundle: string, url: string | string[], type: typeof Asset, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, bundle: string, url: string | string[], type: typeof Asset, onProgess: ProgressCallback | null, onCompleted: CompleteCallback<T> | null): void;
    public static load<T extends Asset>(attachNode: Node, ...args: any[]): void {
        const keeper = ResUtil.getResKeeper(attachNode, true);
        if (!keeper) {
            console.error(`ResUtil.load failed: invalid attachNode ${attachNode}`);
            return;
        }
        (keeper.load as any).apply(keeper, args);
    }

    /**
     * 从目标节点或其父节点递归查找一个资源挂载组件
     * @param attachNode 目标节点
     * @param autoCreate 当找不到ResKeeper时是否在目标节点自动创建一个
     */
    public static getResKeeper(attachNode: Node | null, autoCreate?: boolean): ResKeeper | null {
        if (!attachNode || !isValid(attachNode)) {
            return null;
        }
        const ret = attachNode.getComponent(ResKeeper);
        if (ret) {
            return ret;
        }
        if (autoCreate) {
            return attachNode.addComponent(ResKeeper);
        }
        return ResUtil.getResKeeper(attachNode.parent, false);
    }

    /**
     * 赋值srcAsset，并使其跟随targetNode自动释放
     */
    public static assignWith<T extends Asset>(srcAsset: T, targetNode: Node, autoCreate?: boolean): T | null {
        const keeper = ResUtil.getResKeeper(targetNode, autoCreate);
        if (keeper && srcAsset instanceof Asset && isValid(srcAsset)) {
            keeper.cacheAsset(srcAsset);
            return srcAsset;
        }
        console.error(`assignWith ${srcAsset} to ${targetNode} failed`);
        return null;
    }

    /**
     * 实例化一个prefab，并带自动释放功能
     */
    public static instantiate(prefab: Prefab): Node {
        const node = instantiate(prefab);
        const keeper = ResUtil.getResKeeper(node, true);
        if (keeper) {
            keeper.cacheAsset(prefab);
        }
        return node;
    }

    /**
     * 从字符串中查找跳过前 num 次匹配后的下一个字符索引（0-based 第 num+1 次出现）
     */
    public static findCharPos(str: string, cha: string, num: number): number {
        if (!str) {
            return -1;
        }
        let x = str.indexOf(cha);
        let ret = x;
        for (let i = 0; i < num && x !== -1; i++) {
            x = str.indexOf(cha, x + 1);
            if (x !== -1) {
                ret = x;
            } else {
                return ret;
            }
        }
        return ret;
    }

    /**
     * 获取当前调用堆栈
     * @param popCount 要弹出的堆栈帧数量
     */
    public static getCallStack(popCount: number): string {
        let ret = new Error().stack ?? "";
        if (!ret) {
            return "";
        }
        const pos = ResUtil.findCharPos(ret, "\n", popCount);
        if (pos >= 0) {
            ret = ret.slice(pos);
        }
        return ret;
    }
}
