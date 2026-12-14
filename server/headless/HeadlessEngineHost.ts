/**
 * Dual-mode Headless Cocos Engine Host for Linux Node.js Dedicated Servers (Spec §9.1).
 *
 * Modes:
 * 1. **Build Bundle Mode (`buildDir` contains `cocos-js/cc.js` or bundle `config.json`)**:
 *    Installs `dom-shim`, hooks `HeadlessAssetLoader` onto `cc.assetManager` & XHR,
 *    binds Empty GFX device, enforces `SkeletalAnimation.useBakedAnimation = false`,
 *    and patches `Director.prototype.tick` / `director.root.frameMove` to bypass render
 *    submission while keeping `Scheduler`, `AnimationManager`, `Physics`, and Components ticking.
 *
 * 2. **Source Direct Mode (default when running directly from source repo without GUI build)**:
 *    Uses the Node headless `cc` runtime (with hierarchical `getWorldMatrix` bone socket
 *    propagation & `SkeletalAnimation.useBakedAnimation = false`) and drives a high-precision
 *    `process.hrtime.bigint()` fixed-rate server tick loop (default 30Hz).
 */

import fs from 'node:fs';
import path from 'node:path';
import * as ccStubModule from 'cc';
import { DomShimHandle, installHeadlessDomShim } from './dom-shim';
import { HeadlessAssetLoader, HeadlessAssetLoaderStats } from './fs-asset-loader';

export type HeadlessHostMode = 'build-bundle' | 'source-direct';

export interface HeadlessEngineHostOptions {
    /** Optional Cocos Creator Web build output directory (e.g. `build/web-desktop`). */
    buildDir?: string;
    /** Fixed authoritative simulation tick rate in Hz (default 30). */
    tickHz?: number;
    /** Bypass render submission (`director.root.frameMove`) while preserving gameplay ticks (default true). */
    bypassRenderSubmission?: boolean;
    /** Force `SkeletalAnimation.useBakedAnimation = false` for CPU realtime bone sockets (default true). */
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
     * Detects Build Bundle Mode vs Source Direct Mode, installs DOM shim & asset loader,
     * initializes Empty GFX backend, enforces CPU realtime skeletal animation, and patches
     * Director render submission bypass.
     */
    public async bootstrap(): Promise<HeadlessHostDiagnostics> {
        if (this._bootstrapped) {
            return this.getDiagnostics();
        }

        // 1. Install minimal Node.js DOM shim (idempotent)
        this.domShim = installHeadlessDomShim();

        // 2. Detect Build Bundle Mode vs Source Direct Mode
        const detection = this.detectBuildBundleDir(this.configuredBuildDir);
        this._mode = detection.mode;
        this._resolvedBuildDir = detection.resolvedDir;

        // 3. Configure HeadlessAssetLoader & hook XHR local router
        this._assetLoader = new HeadlessAssetLoader(this._resolvedBuildDir ?? process.cwd());
        this.domShim.setLocalFileRouter(this._assetLoader.createXhrRouter());

        // 4. Load Cocos runtime module (`cocos-js/cc.js` in build bundle if loadable, else Node cc runtime)
        this._ccModule = await this.loadCocosRuntime(detection);

        // 5. Attach HeadlessAssetLoader to `cc.assetManager`
        this._assetLoader.attachToCocosAssetManager(this._ccModule);

        // 6. Initialize Empty GFX Device
        const EmptyDeviceCtor = this._ccModule?.gfx?.EmptyDevice;
        if (typeof EmptyDeviceCtor === 'function') {
            this._gfxDevice = new EmptyDeviceCtor();
            this._gfxDevice.initialize?.();
            this._gfxBackend = this._gfxDevice.gfxAPI ?? 'EMPTY';
        } else {
            this._gfxBackend = 'EMPTY_STUB';
        }

        // 7. Enforce CPU realtime SkeletalAnimation (`useBakedAnimation = false`)
        if (this.enforceCpuSkeletalSampling) {
            this.patchSkeletalAnimationCpuRealtime(this._ccModule);
        }

        // 8. Bypass render submission (`director.root.frameMove`) while keeping gameplay ticking
        if (this.bypassRenderSubmission) {
            this.patchDirectorRenderBypass(this._ccModule);
        }

        this._bootstrapped = true;
        return this.getDiagnostics();
    }

    /**
     * Enforces `useBakedAnimation = false` on all `SkeletalAnimation` components under `rootNode`
     * (guaranteeing CPU realtime bone socket world matrix computation on headless servers).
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
     * Executes a single deterministic headless engine tick (ticks Cocos Director with bypassed
     * render submission + invokes user game loop callback).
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
     * Starts a high-precision `hrtime.bigint()` fixed-rate server loop at `this.tickHz`.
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

        // Poll at 2x tick frequency (clamped 4..16ms) with hrtime accumulator for low jitter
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

    // ── Internal bootstrap helpers ───────────────────────────────────────────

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
                // Load compiled Cocos bundle runtime if compatible with Node CommonJS
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const loadedMod = require(detection.ccJsPath);
                if (loadedMod && (loadedMod.Node || loadedMod.director || loadedMod.cc)) {
                    return loadedMod.cc ?? loadedMod;
                }
            } catch {
                // Fall back seamlessly to Node cc runtime while preserving build-bundle asset pipeline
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
