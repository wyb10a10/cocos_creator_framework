import { Asset, Component, isValid, _decorator } from "cc";
import { AssetType, CompleteCallback, ProgressCallback, resLoader } from "./ResLoader";
/**
 * 资源引用类
 * 1. 提供加载功能，并记录加载过的资源
 * 2. 在node释放时自动清理加载过的资源
 * 3. 支持手动添加记录
 *
 * 2019-12-13 by 宝爷
 */
const { ccclass } = _decorator;

@ccclass
export class ResKeeper extends Component {
    private resCache = new Set<Asset>();

    /**
     * 开始加载资源，并在加载成功且组件仍有效时自动纳入生命周期管理
     */
    public load<T extends Asset>(bundleName: string, paths: string | string[], type: AssetType<T> | null, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T> | null): void;
    public load<T extends Asset = any>(bundleName: string, paths: string | string[], onProgress: ProgressCallback | null, onComplete: CompleteCallback<T> | null): void;
    public load<T extends Asset = any>(bundleName: string, paths: string | string[], onComplete?: CompleteCallback<T> | null): void;
    public load<T extends Asset>(bundleName: string, paths: string | string[], type: AssetType<T> | null, onComplete?: CompleteCallback<T> | null): void;
    public load<T extends Asset>(paths: string | string[], type: AssetType<T> | null, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T> | null): void;
    public load<T extends Asset = any>(paths: string | string[], onProgress: ProgressCallback | null, onComplete: CompleteCallback<T> | null): void;
    public load<T extends Asset = any>(paths: string | string[], onComplete?: CompleteCallback<T> | null): void;
    public load<T extends Asset>(paths: string | string[], type: AssetType<T> | null, onComplete?: CompleteCallback<T> | null): void;
    public load<T extends Asset>(
        bundleName: string | string[],
        paths?: string | string[] | AssetType<T> | ProgressCallback | CompleteCallback | null,
        type?: AssetType<T> | ProgressCallback | CompleteCallback | null,
        onProgress?: ProgressCallback | CompleteCallback | null,
        onComplete?: CompleteCallback | null
    ): void {
        const args = resLoader.normalizeLoadArgs<T>(bundleName, paths, type, onProgress, onComplete);
        const userComplete = args.onComplete;
        args.onComplete = (err: Error | null, data: any) => {
            if (!isValid(this) || !isValid(this.node)) {
                return;
            }
            if (!err && data) {
                if (Array.isArray(data)) {
                    for (const item of data) {
                        if (item instanceof Asset) {
                            this.cacheAsset(item);
                        }
                    }
                } else if (data instanceof Asset) {
                    this.cacheAsset(data);
                }
            }
            userComplete?.(err, data);
        };
        resLoader.loadByArgs(args);
    }

    /**
     * 缓存资源（仅在当前组件与目标资源均有效时增加引用计数）
     */
    public cacheAsset(asset: Asset): void {
        if (!isValid(this) || !isValid(this.node) || !asset || !isValid(asset)) {
            return;
        }
        if (!this.resCache.has(asset)) {
            asset.addRef();
            this.resCache.add(asset);
        }
    }

    /**
     * 组件销毁时自动释放所有keep的资源
     */
    public onDestroy(): void {
        this.releaseAssets();
    }

    /**
     * 释放资源，组件销毁时自动调用
     */
    public releaseAssets(): void {
        this.resCache.forEach((element) => {
            if (isValid(element)) {
                element.decRef();
            }
        });
        this.resCache.clear();
    }
}
