/**
 * 面向 Linux Node.js 专用服务器的双模式无头 Cocos 引擎宿主（Spec §9.1）。
 *
 * 运行模式：
 * 1. **构建包模式（Build Bundle Mode，`buildDir` 包含 `cocos-js/cc.js` 或包 `config.json`）**：
 *    安装 `dom-shim`，将 `HeadlessAssetLoader` 挂载到 `cc.assetManager` 与 XHR，
 *    绑定 Empty GFX 设备，强制 `SkeletalAnimation.useBakedAnimation = false`，
 *    并修补 `Director.prototype.tick` / `director.root.frameMove` 以跳过渲染提交，
 *    同时保持 `Scheduler`、`AnimationManager`、`Physics` 与各组件正常 tick。
 *
 * 2. **源码直跑模式（Source Direct Mode，未执行 GUI 构建而直接从源码仓库启动时的默认模式）**：
 *    使用 Node 无头 `cc` 运行时（支持层级 `getWorldMatrix` 骨骼挂点传播与
 *    `SkeletalAnimation.useBakedAnimation = false`），并以高精度
 *    `process.hrtime.bigint()` 驱动固定频率服务端 tick 循环（默认 30Hz）。
 */

import fs from 'node:fs';
import path from 'node:path';
import * as ccStubModule from 'cc';
import { DomShimHandle, installHeadlessDomShim } from './dom-shim';
import { HeadlessAssetLoader, HeadlessAssetLoaderStats } from './fs-asset-loader';

export type HeadlessHostMode = 'build-bundle' | 'source-direct';

export interface HeadlessEngineHostOptions {
    /** 可选的 Cocos Creator Web 构建输出目录（例如 `build/web-desktop`）。 */
    buildDir?: string;
    /** 固定权威模拟 tick 频率，单位 Hz（默认 30）。 */
    tickHz?: number;
    /** 跳过渲染提交（`director.root.frameMove`）同时保留逻辑 tick（默认 true）。 */
    bypassRenderSubmission?: boolean;
    /** 强制 `SkeletalAnimation.useBakedAnimation = false` 以启用 CPU 实时骨骼挂点采样（默认 true）。 */
    enforceCpuSkeletalSampling?: boolean;
}

export interface HeadlessHostDiagnostics {
    mode: HeadlessHostMode;
    buildDir: string | null;
    tickHz: number;
    bootstrapped: boolean;
    running: boolean;
    ticksExecuted: number;
    renderFramesBypassed: number;
    cpuSkeletalEnforced: boolean;
    gfxBackend: string;
    assetStats: HeadlessAssetLoaderStats;
}

export class HeadlessEngineHost {
    public readonly tickHz: number;
    public readonly stepSec: number;
    public readonly bypassRenderSubmission: boolean;
    public readonly enforceCpuSkeletalSampling: boolean;

    private readonly configuredBuildDir?: string;
    private _mode: HeadlessHostMode = 'source-direct';
    private _resolvedBuildDir: string | null = null;
    private _bootstrapped: boolean = false;
    private _running: boolean = false;
    private _ticksExecuted: number = 0;
    private _renderFramesBypassed: number = 0;
    private _gfxBackend: string = 'EMPTY';

    private domShim: DomShimHandle | null = null;
    private _assetLoader: HeadlessAssetLoader | null = null;
    private _ccModule: any = null;
    private _gfxDevice: any = null;
    private _bundleConfig: any = null;

    private loopTimer: ReturnType<typeof setInterval> | null = null;
    private lastHrNs: bigint = BigInt(0);
    private accumSec: number = 0;
    private tickCallback: ((dtSec: number) => void) | null = null;
    private origDirectorFrameMove: ((dt: number) => void) | null = null;

    constructor(opts: HeadlessEngineHostOptions = {}) {
        this.configuredBuildDir = opts.buildDir;
        this.tickHz = Math.max(5, Math.min(120, Math.floor(opts.tickHz ?? 30)));
        this.stepSec = 1 / this.tickHz;
        this.bypassRenderSubmission = opts.bypassRenderSubmission ?? true;
        this.enforceCpuSkeletalSampling = opts.enforceCpuSkeletalSampling ?? true;
    }

    public get mode(): HeadlessHostMode {
        return this._mode;
    }

    public get cc(): any {
        return this._ccModule;
    }

    public get assetLoader(): HeadlessAssetLoader {
        if (!this._assetLoader) {
            this._assetLoader = new HeadlessAssetLoader(this._resolvedBuildDir ?? process.cwd());
        }
        return this._assetLoader;
    }

    public get bundleConfig(): any {
        return this._bundleConfig;
    }

    public get isRunning(): boolean {
        return this._running;
    }

    /**
     * 自动识别构建包模式与源码直跑模式，安装 DOM 垫片和资源加载器，
     * 初始化 Empty GFX 后端，强制 CPU 实时骨骼动画，并跳过 Director 渲染提交。
     */
    public async bootstrap(): Promise<HeadlessHostDiagnostics> {
        if (this._bootstrapped) {
            return this.getDiagnostics();
        }

        // 1. 安装最小化 Node.js DOM 垫片（幂等）
        this.domShim = installHeadlessDomShim();

        // 2. 检测构建包模式与源码直跑模式
        const detection = this.detectBuildBundleDir(this.configuredBuildDir);
        this._mode = detection.mode;
        this._resolvedBuildDir = detection.resolvedDir;

        // 3. 配置 HeadlessAssetLoader 并挂接 XHR 本地路由
        this._assetLoader = new HeadlessAssetLoader(this._resolvedBuildDir ?? process.cwd());
        this.domShim.setLocalFileRouter(this._assetLoader.createXhrRouter());

        // 4. 加载 Cocos 运行时模块（若构建包中的 `cocos-js/cc.js` 可加载则优先使用，否则退回 Node cc 运行时）
        this._ccModule = await this.loadCocosRuntime(detection);

        // 5. 将 HeadlessAssetLoader 挂载到 `cc.assetManager`
        this._assetLoader.attachToCocosAssetManager(this._ccModule);

        // 6. 初始化 Empty GFX 设备
        const EmptyDeviceCtor = this._ccModule?.gfx?.EmptyDevice;
        if (typeof EmptyDeviceCtor === 'function') {
            this._gfxDevice = new EmptyDeviceCtor();
            this._gfxDevice.initialize?.();
            this._gfxBackend = this._gfxDevice.gfxAPI ?? 'EMPTY';
        } else {
            this._gfxBackend = 'EMPTY_STUB';
        }

        // 7. 强制 CPU 实时 SkeletalAnimation（`useBakedAnimation = false`）
        if (this.enforceCpuSkeletalSampling) {
            this.patchSkeletalAnimationCpuRealtime(this._ccModule);
        }

        // 8. 跳过渲染提交（`director.root.frameMove`），同时保持逻辑 tick 正常运行
        if (this.bypassRenderSubmission) {
            this.patchDirectorRenderBypass(this._ccModule);
        }

        this._bootstrapped = true;
        return this.getDiagnostics();
    }

    /**
     * 对 `rootNode` 子树内所有 `SkeletalAnimation` 组件强制设置 `useBakedAnimation = false`
     * （确保无头服务端在 CPU 上实时计算骨骼挂点世界矩阵）。
     */
    public enforceCpuSkeletalOnSubtree(rootNode: any): number {
        if (!rootNode) return 0;
        const SkelCtor = this._ccModule?.SkeletalAnimation;
        let updated = 0;

        const visit = (node: any): void => {
            if (!node) return;
            const comps: any[] = node.components ?? node._components ?? [];
            for (let i = 0; i < comps.length; i++) {
                const c = comps[i];
                const isSkel =
                    (SkelCtor && c instanceof SkelCtor) ||
                    (c && typeof c === 'object' && 'useBakedAnimation' in c);
                if (isSkel) {
                    c.useBakedAnimation = false;
                    updated++;
                }
            }
            const children: any[] = node.children ?? [];
            for (let i = 0; i < children.length; i++) {
                visit(children[i]);
            }
        };

        visit(rootNode);
        return updated;
    }

    /**
     * 执行单次确定性无头引擎 tick（驱动跳过渲染提交的 Cocos Director，并回调用户游戏循环）。
     */
    public stepOnce(dtSec: number = this.stepSec): void {
        if (!this._bootstrapped) {
            throw new Error('HeadlessEngineHost.bootstrap() must be called before stepOnce()');
        }
        const director = this._ccModule?.director;
        if (director && typeof director.tick === 'function') {
            director.tick(dtSec);
        }
        this.tickCallback?.(dtSec);
        this._ticksExecuted++;
    }

    /**
     * 以 `this.tickHz` 频率启动高精度 `hrtime.bigint()` 固定步长服务端主循环。
     */
    public startLoop(onTick: (dtSec: number) => void): void {
        if (!this._bootstrapped) {
            throw new Error('HeadlessEngineHost.bootstrap() must be called before startLoop()');
        }
        this.tickCallback = onTick;
        if (this._running) return;

        this._running = true;
        this.lastHrNs = process.hrtime.bigint();
        this.accumSec = 0;

        // 以 2 倍 tick 频率轮询（钳制在 4..16ms），配合 hrtime 累加器降低定时抖动
        const pollMs = Math.max(4, Math.min(16, Math.floor((this.stepSec * 1000) / 2)));
        this.loopTimer = setInterval(() => {
            if (!this._running) return;
            const nowNs = process.hrtime.bigint();
            const elapsedSec = Math.min(0.25, Number(nowNs - this.lastHrNs) / 1e9);
            this.lastHrNs = nowNs;
            this.accumSec += elapsedSec;

            let steps = 0;
            while (this.accumSec + 1e-9 >= this.stepSec && steps < 4) {
                this.accumSec -= this.stepSec;
                this.stepOnce(this.stepSec);
                steps++;
            }
        }, pollMs);

        if (typeof (this.loopTimer as any).unref === 'function') {
            (this.loopTimer as any).unref();
        }
    }

    public stopLoop(): void {
        this._running = false;
        if (this.loopTimer !== null) {
            clearInterval(this.loopTimer);
            this.loopTimer = null;
        }
        this.tickCallback = null;
    }

    public shutdown(): void {
        this.stopLoop();
        const director = this._ccModule?.director;
        if (director?.root && this.origDirectorFrameMove) {
            director.root.frameMove = this.origDirectorFrameMove;
            this.origDirectorFrameMove = null;
        }
        this._gfxDevice?.destroy?.();
        this._gfxDevice = null;
        this._bootstrapped = false;
    }

    public getDiagnostics(): HeadlessHostDiagnostics {
        return {
            mode: this._mode,
            buildDir: this._resolvedBuildDir,
            tickHz: this.tickHz,
            bootstrapped: this._bootstrapped,
            running: this._running,
            ticksExecuted: this._ticksExecuted,
            renderFramesBypassed: this._renderFramesBypassed,
            cpuSkeletalEnforced: this.enforceCpuSkeletalSampling,
            gfxBackend: this._gfxBackend,
            assetStats: { ...this.assetLoader.stats },
        };
    }

    // ── 内部启动辅助方法 ─────────────────────────────────────────────────────

    private detectBuildBundleDir(buildDir?: string): {
        mode: HeadlessHostMode;
        resolvedDir: string | null;
        ccJsPath: string | null;
        configJsonPath: string | null;
    } {
        if (!buildDir) {
            return { mode: 'source-direct', resolvedDir: null, ccJsPath: null, configJsonPath: null };
        }
        const resolved = path.resolve(buildDir);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            return { mode: 'source-direct', resolvedDir: null, ccJsPath: null, configJsonPath: null };
        }

        const ccCandidates = [
            path.join(resolved, 'cocos-js', 'cc.js'),
            path.join(resolved, 'src', 'cocos-js', 'cc.js'),
        ];
        const ccJsPath = ccCandidates.find((p) => fs.existsSync(p)) ?? null;

        const cfgCandidates = [
            path.join(resolved, 'config.json'),
            path.join(resolved, 'assets', 'main', 'config.json'),
            path.join(resolved, 'assets', 'resources', 'config.json'),
        ];
        const configJsonPath = cfgCandidates.find((p) => fs.existsSync(p)) ?? null;

        if (ccJsPath || configJsonPath) {
            return { mode: 'build-bundle', resolvedDir: resolved, ccJsPath, configJsonPath };
        }
        return { mode: 'source-direct', resolvedDir: resolved, ccJsPath: null, configJsonPath: null };
    }

    private async loadCocosRuntime(detection: {
        mode: HeadlessHostMode;
        resolvedDir: string | null;
        ccJsPath: string | null;
        configJsonPath: string | null;
    }): Promise<any> {
        if (detection.configJsonPath && detection.resolvedDir && this._assetLoader) {
            const relCfg = path.relative(detection.resolvedDir, detection.configJsonPath);
            const loaded = await this._assetLoader.loadAsset(relCfg);
            if (!loaded.stubbed) {
                this._bundleConfig = loaded.data;
            }
        }

        if (detection.mode === 'build-bundle' && detection.ccJsPath) {
            try {
                // 若构建包中的 Cocos 运行时兼容 Node CommonJS，则直接加载
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const loadedMod = require(detection.ccJsPath);
                if (loadedMod && (loadedMod.Node || loadedMod.director || loadedMod.cc)) {
                    return loadedMod.cc ?? loadedMod;
                }
            } catch {
                // 无缝回退到 Node cc 运行时，同时保留构建包资源加载管线
            }
        }

        return ccStubModule;
    }

    private patchSkeletalAnimationCpuRealtime(ccMod: any): void {
        const Skel = ccMod?.SkeletalAnimation;
        if (!Skel) return;
        if ('defaultUseBakedAnimation' in Skel) {
            Skel.defaultUseBakedAnimation = false;
        }
        if (Skel.prototype && !Object.getOwnPropertyDescriptor(Skel.prototype, '__headlessBakedPatched')) {
            const proto = Skel.prototype;
            const origOnLoad = proto.onLoad;
            proto.onLoad = function (...args: any[]) {
                this.useBakedAnimation = false;
                if (typeof origOnLoad === 'function') {
                    return origOnLoad.apply(this, args);
                }
            };
            Object.defineProperty(proto, '__headlessBakedPatched', {
                value: true,
                enumerable: false,
            });
        }
    }

    private patchDirectorRenderBypass(ccMod: any): void {
        const director = ccMod?.director;
        if (!director || !director.root || typeof director.root.frameMove !== 'function') {
            return;
        }
        if (!this.origDirectorFrameMove) {
            this.origDirectorFrameMove = director.root.frameMove.bind(director.root);
        }
        director.root.frameMove = (_dt: number) => {
            this._renderFramesBypassed++;
        };
    }
}
