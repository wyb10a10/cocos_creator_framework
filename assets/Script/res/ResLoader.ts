/**
 * ResLoader2，封装资源的加载和卸载接口，隐藏新老资源底层差异
 * 1. 加载资源接口
 * 2. 卸载资源接口
 *
 * 2021-1-24 by 宝爷
 */

import { Asset, js, error, Constructor, resources, assetManager, AssetManager } from "cc";

export type ProgressCallback = (finished: number, total: number, item?: any) => void;
export type CompleteCallback<T = any> = (err: Error | null, data: T) => void;
export type IRemoteOptions = Record<string, any>;
export type AssetType<T = Asset> = Constructor<T>;

export interface ILoadResArgs<T extends Asset> {
    bundle?: string;
    dir?: string;
    isDir?: boolean;
    paths: string | string[];
    type: AssetType<T> | null;
    onProgress: ProgressCallback | null;
    onComplete: CompleteCallback<any> | null;
}

export default class ResLoader {
    public parseLoadResArgs<T extends Asset>(
        paths: string | string[],
        type?: AssetType<T> | ProgressCallback | CompleteCallback | null,
        onProgress?: AssetType<T> | ProgressCallback | CompleteCallback | null,
        onComplete?: ProgressCallback | CompleteCallback | null
    ): ILoadResArgs<T> {
        const pathsOut: string | string[] = paths;
        let typeOut: any = type ?? null;
        let onProgressOut: any = onProgress ?? null;
        let onCompleteOut: any = onComplete ?? null;
        if (onComplete === undefined) {
            const isValidType = js.isChildClassOf(type as AssetType, Asset);
            if (onProgress) {
                onCompleteOut = onProgress as CompleteCallback;
                if (isValidType) {
                    onProgressOut = null;
                }
            } else if (onProgress === undefined && !isValidType) {
                onCompleteOut = (type as CompleteCallback) ?? null;
                onProgressOut = null;
                typeOut = null;
            }
            if (onProgress !== undefined && !isValidType) {
                onProgressOut = (type as ProgressCallback) ?? null;
                typeOut = null;
            }
        }
        return {
            paths: pathsOut,
            type: typeOut,
            onProgress: onProgressOut,
            onComplete: onCompleteOut,
        };
    }

    public normalizeLoadArgs<T extends Asset>(
        bundleName: string | string[],
        paths?: string | string[] | AssetType<T> | ProgressCallback | CompleteCallback | null,
        type?: AssetType<T> | ProgressCallback | CompleteCallback | null,
        onProgress?: ProgressCallback | CompleteCallback | null,
        onComplete?: CompleteCallback | null
    ): ILoadResArgs<T> {
        if (typeof bundleName === "string" && (typeof paths === "string" || Array.isArray(paths))) {
            const args = this.parseLoadResArgs<T>(paths, type, onProgress, onComplete);
            args.bundle = bundleName;
            return args;
        }
        return this.parseLoadResArgs<T>(
            bundleName,
            paths as AssetType<T> | ProgressCallback | CompleteCallback | null | undefined,
            type,
            onProgress
        );
    }

    private loadByBundleAndArgs<T extends Asset>(bundle: AssetManager.Bundle, args: ILoadResArgs<T>): void {
        if (args.isDir || args.dir !== undefined) {
            bundle.loadDir(args.paths as string, args.type as any, args.onProgress, args.onComplete as any);
        } else {
            bundle.load(args.paths as any, args.type as any, args.onProgress, args.onComplete as any);
        }
    }

    public loadByArgs<T extends Asset>(args: ILoadResArgs<T>): void {
        if (
            !args.bundle &&
            !args.isDir &&
            typeof args.paths === "string" &&
            /^https?:\/\//i.test(args.paths)
        ) {
            this.loadRemote(args.paths, args.onComplete);
            return;
        }

        if (args.bundle) {
            if (assetManager.bundles.has(args.bundle)) {
                const bundle = assetManager.bundles.get(args.bundle)!;
                this.loadByBundleAndArgs(bundle, args);
            } else {
                assetManager.loadBundle(args.bundle, (err, bundle) => {
                    if (err || !bundle) {
                        const loadErr = err ?? new Error(`Failed to load bundle: ${args.bundle}`);
                        error(loadErr);
                        args.onComplete?.(loadErr, null as any);
                        return;
                    }
                    this.loadByBundleAndArgs(bundle, args);
                });
            }
        } else {
            this.loadByBundleAndArgs(resources, args);
        }
    }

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
        const args = this.normalizeLoadArgs<T>(bundleName, paths, type, onProgress, onComplete);
        this.loadByArgs(args);
    }

    public loadDir<T extends Asset>(bundleName: string, dir: string, type: AssetType<T> | null, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(bundleName: string, dir: string, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(bundleName: string, dir: string, onComplete?: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(bundleName: string, dir: string, type: AssetType<T> | null, onComplete?: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(dir: string, type: AssetType<T> | null, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(dir: string, onProgress: ProgressCallback | null, onComplete: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(dir: string, onComplete?: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(dir: string, type: AssetType<T> | null, onComplete?: CompleteCallback<T[]> | null): void;
    public loadDir<T extends Asset>(
        bundleName: string,
        dir?: string | AssetType<T> | ProgressCallback | CompleteCallback | null,
        type?: AssetType<T> | ProgressCallback | CompleteCallback | null,
        onProgress?: ProgressCallback | CompleteCallback | null,
        onComplete?: CompleteCallback | null
    ): void {
        let args: ILoadResArgs<T>;
        if (typeof dir === "string") {
            args = this.parseLoadResArgs(dir, type, onProgress, onComplete);
            args.bundle = bundleName;
        } else {
            args = this.parseLoadResArgs(bundleName, dir, type, onProgress);
        }
        args.dir = args.paths as string;
        args.isDir = true;
        this.loadByArgs(args);
    }

    public loadRemote<T extends Asset>(url: string, options: IRemoteOptions | null, onComplete?: CompleteCallback<T> | null): void;
    public loadRemote<T extends Asset>(url: string, onComplete?: CompleteCallback<T> | null): void;
    public loadRemote(url: string, ...args: any[]): void {
        (assetManager.loadRemote as any)(url, ...args);
    }
}

export let resLoader = new ResLoader();
