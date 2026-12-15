/**
 * 资源泄露检查类，可以用于跟踪资源的引用情况（无观察者引用膨胀）
 *
 * 2021-1-31 by 宝爷
 */

import { Asset } from "cc";
import { ResUtil } from "./ResUtil";

export type FilterCallback = (asset: Asset) => boolean;

declare module "cc" {
    interface Asset {
        traceMap?: Map<string, number>;
        resetTrace?: () => void;
    }
}

export class ResLeakChecker {
    public resFilter: FilterCallback | null = null;
    private _checking: boolean = false;
    private traceAssets: Set<Asset> = new Set<Asset>();

    /**
     * 检查该资源是否符合过滤条件
     */
    public checkFilter(asset: Asset): boolean {
        if (!this._checking) {
            return false;
        }
        if (this.resFilter) {
            return this.resFilter(asset);
        }
        return true;
    }

    /**
     * 对资源进行引用的跟踪（不额外调用 addRef，避免阻止引擎正常回收资源）
     */
    public traceAsset(asset: Asset): void {
        if (!asset || !this.checkFilter(asset)) {
            return;
        }
        if (!this.traceAssets.has(asset)) {
            this.traceAssets.add(asset);
            if (!asset.resetTrace) {
                this.extendAsset(asset);
            }
        }
    }

    /**
     * 扩展asset，使其支持净引用计数追踪（addRef: +1, decRef: -1）
     */
    public extendAsset(asset: Asset): void {
        const addRefFunc = asset.addRef;
        const decRefFunc = asset.decRef;
        const traceMap = new Map<string, number>();
        asset.traceMap = traceMap;
        asset.addRef = function (...args: any[]): Asset {
            const stack = ResUtil.getCallStack(1);
            const cnt = (traceMap.get(stack) ?? 0) + 1;
            traceMap.set(stack, cnt);
            return addRefFunc.apply(asset, args as any);
        };
        asset.decRef = function (...args: any[]): Asset {
            const stack = ResUtil.getCallStack(1);
            const cnt = (traceMap.get(stack) ?? 0) - 1;
            if (cnt === 0) {
                traceMap.delete(stack);
            } else {
                traceMap.set(stack, cnt);
            }
            return decRefFunc.apply(asset, args as any);
        };
        asset.resetTrace = () => {
            asset.addRef = addRefFunc;
            asset.decRef = decRefFunc;
            delete asset.traceMap;
            delete asset.resetTrace;
        };
    }

    /**
     * 还原asset，使其恢复默认的引用计数功能
     */
    public resetAsset(asset: Asset): void {
        if (asset.resetTrace) {
            asset.resetTrace();
        }
    }

    public untraceAsset(asset: Asset): void {
        if (this.traceAssets.has(asset)) {
            this.resetAsset(asset);
            this.traceAssets.delete(asset);
        }
    }

    public startCheck(): void {
        this._checking = true;
    }

    public stopCheck(): void {
        this._checking = false;
    }

    public getTraceAssets(): Set<Asset> {
        return this.traceAssets;
    }

    public reset(): void {
        this.traceAssets.forEach((element) => {
            this.resetAsset(element);
        });
        this.traceAssets.clear();
    }

    public dump(): void {
        this.traceAssets.forEach((element) => {
            const traceMap = element.traceMap;
            console.log(
                `[ResLeakChecker] Asset: ${element.name || "(unnamed)"} (uuid=${element.uuid}, refCount=${element.refCount})`
            );
            if (traceMap) {
                traceMap.forEach((count, stack) => {
                    console.log(`  [net=${count}] ${stack}`);
                });
            }
        });
    }
}
