/**
 * Minimal, idempotent DOM & Web API shim for running Cocos Creator engine logic
 * inside a headless Linux Node.js process with zero GPU, X11, or Chromium dependencies (Spec §9.1).
 */

export type LocalFileRouterHandler = (
    url: string,
    responseType: string
) => Promise<{ status: number; response: any; responseText?: string }>;

export interface DomShimHandle {
    readonly installed: boolean;
    setLocalFileRouter(handler: LocalFileRouterHandler | null): void;
    getLocalFileRouter(): LocalFileRouterHandler | null;
    restore(): void;
}

const noop = (): void => {};

function createStub2DContext(): Record<string, any> {
    return {
        canvas: null,
        fillStyle: '#000000',
        strokeStyle: '#000000',
        lineWidth: 1,
        font: '12px sans-serif',
        textAlign: 'left',
        textBaseline: 'alphabetic',
        globalAlpha: 1,
        save: noop,
        restore: noop,
        scale: noop,
        rotate: noop,
        translate: noop,
        transform: noop,
        setTransform: noop,
        resetTransform: noop,
        clearRect: noop,
        fillRect: noop,
        strokeRect: noop,
        beginPath: noop,
        closePath: noop,
        moveTo: noop,
        lineTo: noop,
        arc: noop,
        rect: noop,
        fill: noop,
        stroke: noop,
        clip: noop,
        setLineDash: noop,
        drawImage: noop,
        fillText: noop,
        strokeText: noop,
        measureText: (text: string) => ({ width: String(text ?? '').length * 7 }),
        getImageData: (_x: number, _y: number, w = 1, h = 1) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(Math.max(4, w * h * 4)),
        }),
        putImageData: noop,
        createImageData: (w = 1, h = 1) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(Math.max(4, w * h * 4)),
        }),
    };
}

function createStubWebGLContext(): Record<string, any> {
    return {
        canvas: null,
        drawingBufferWidth: 1,
        drawingBufferHeight: 1,
        getExtension: () => null,
        getParameter: (param: number) => (param === 0x1f02 ? 'Headless EmptyGL 1.0' : 0),
        getSupportedExtensions: () => [],
        createBuffer: () => ({}),
        bindBuffer: noop,
        bufferData: noop,
        deleteBuffer: noop,
        createTexture: () => ({}),
        bindTexture: noop,
        texImage2D: noop,
        texParameteri: noop,
        deleteTexture: noop,
        createProgram: () => ({}),
        createShader: () => ({}),
        shaderSource: noop,
        compileShader: noop,
        attachShader: noop,
        linkProgram: noop,
        useProgram: noop,
        getShaderParameter: () => true,
        getProgramParameter: () => true,
        getUniformLocation: () => ({}),
        getAttribLocation: () => 0,
        enableVertexAttribArray: noop,
        vertexAttribPointer: noop,
        viewport: noop,
        clear: noop,
        clearColor: noop,
        enable: noop,
        disable: noop,
        drawArrays: noop,
        drawElements: noop,
        flush: noop,
        finish: noop,
    };
}

export class HeadlessHTMLCanvasElement {
    public width: number = 1;
    public height: number = 1;
    public clientWidth: number = 1;
    public clientHeight: number = 1;
    public style: Record<string, string> = {};
    private readonly listeners = new Map<string, Set<Function>>();

    public getContext(contextId: string): Record<string, any> | null {
        const lower = String(contextId || '').toLowerCase();
        if (lower === '2d') {
            const ctx = createStub2DContext();
            ctx.canvas = this;
            return ctx;
        }
        if (lower === 'webgl' || lower === 'webgl2' || lower === 'experimental-webgl') {
            const ctx = createStubWebGLContext();
            ctx.canvas = this;
            return ctx;
        }
        return null;
    }

    public getBoundingClientRect(): { left: number; top: number; width: number; height: number } {
        return { left: 0, top: 0, width: this.width, height: this.height };
    }

    public addEventListener(type: string, fn: Function): void {
        let set = this.listeners.get(type);
        if (!set) {
            set = new Set();
            this.listeners.set(type, set);
        }
        set.add(fn);
    }

    public removeEventListener(type: string, fn: Function): void {
        this.listeners.get(type)?.delete(fn);
    }
}

export class HeadlessImage {
    public width: number = 1;
    public height: number = 1;
    public naturalWidth: number = 1;
    public naturalHeight: number = 1;
    public complete: boolean = false;
    public crossOrigin: string | null = null;
    public onload: (() => void) | null = null;
    public onerror: ((err: any) => void) | null = null;
    private _src: string = '';

    public get src(): string {
        return this._src;
    }

    public set src(value: string) {
        this._src = String(value ?? '');
        this.complete = true;
        queueMicrotask(() => {
            this.onload?.();
        });
    }
}

export class HeadlessAudioContext {
    public state: 'suspended' | 'running' | 'closed' = 'suspended';
    public sampleRate: number = 44100;
    public currentTime: number = 0;
    public destination: Record<string, any> = {};

    public createGain(): Record<string, any> {
        return { gain: { value: 1 }, connect: noop, disconnect: noop };
    }

    public createBufferSource(): Record<string, any> {
        return { buffer: null, loop: false, connect: noop, disconnect: noop, start: noop, stop: noop };
    }

    public decodeAudioData(
        _data: ArrayBuffer,
        successCb?: (buf: any) => void
    ): Promise<Record<string, any>> {
        const stubBuffer = { duration: 0, length: 0, numberOfChannels: 1, sampleRate: this.sampleRate };
        if (successCb) {
            queueMicrotask(() => successCb(stubBuffer));
        }
        return Promise.resolve(stubBuffer);
    }

    public resume(): Promise<void> {
        this.state = 'running';
        return Promise.resolve();
    }

    public close(): Promise<void> {
        this.state = 'closed';
        return Promise.resolve();
    }
}

let activeLocalFileRouter: LocalFileRouterHandler | null = null;

export class HeadlessXMLHttpRequest {
    public static readonly UNSENT = 0;
    public static readonly OPENED = 1;
    public static readonly HEADERS_RECEIVED = 2;
    public static readonly LOADING = 3;
    public static readonly DONE = 4;

    public readyState: number = HeadlessXMLHttpRequest.UNSENT;
    public status: number = 0;
    public responseType: string = '';
    public response: any = null;
    public responseText: string = '';
    public onload: (() => void) | null = null;
    public onerror: ((err: any) => void) | null = null;
    public onreadystatechange: (() => void) | null = null;

    private _url: string = '';
    private _headers = new Map<string, string>();

    public open(_method: string, url: string): void {
        this._url = url;
        this.readyState = HeadlessXMLHttpRequest.OPENED;
        this.onreadystatechange?.();
    }

    public setRequestHeader(key: string, value: string): void {
        this._headers.set(key.toLowerCase(), value);
    }

    public getResponseHeader(_key: string): string | null {
        return null;
    }

    public send(): void {
        const router = activeLocalFileRouter;
        if (!router) {
            this.status = 404;
            this.readyState = HeadlessXMLHttpRequest.DONE;
            this.onreadystatechange?.();
            this.onerror?.(new Error(`No local file router installed for XHR "${this._url}"`));
            return;
        }

        router(this._url, this.responseType).then(
            (res) => {
                this.status = res.status;
                this.response = res.response;
                this.responseText =
                    res.responseText ??
                    (typeof res.response === 'string' ? res.response : '');
                this.readyState = HeadlessXMLHttpRequest.DONE;
                this.onreadystatechange?.();
                if (this.status >= 200 && this.status < 300) {
                    this.onload?.();
                } else {
                    this.onerror?.(new Error(`XHR ${this.status} for "${this._url}"`));
                }
            },
            (err) => {
                this.status = 500;
                this.readyState = HeadlessXMLHttpRequest.DONE;
                this.onreadystatechange?.();
                this.onerror?.(err);
            }
        );
    }

    public abort(): void {
        this.readyState = HeadlessXMLHttpRequest.UNSENT;
    }
}

let shimInstalled = false;
const savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function defineGlobalIfMissing(key: string, value: any): void {
    const g = globalThis as Record<string, any>;
    if (!(key in g) || g[key] === undefined) {
        savedDescriptors.set(key, Object.getOwnPropertyDescriptor(g, key));
        Object.defineProperty(g, key, {
            value,
            writable: true,
            configurable: true,
            enumerable: false,
        });
    }
}

/**
 * Installs minimal browser/DOM globals on `globalThis` so Cocos Creator modules
 * can initialize cleanly in Node.js without a browser. Safe to call repeatedly.
 */
export function installHeadlessDomShim(): DomShimHandle {
    if (!shimInstalled) {
        const g = globalThis as Record<string, any>;

        const perf =
            typeof g.performance === 'object' && typeof g.performance?.now === 'function'
                ? g.performance
                : {
                      _startNs: process.hrtime.bigint(),
                      now(): number {
                          return Number(process.hrtime.bigint() - this._startNs) / 1e6;
                      },
                  };

        const rafHandles = new Map<number, ReturnType<typeof setTimeout>>();
        let nextRafId = 1;

        const raf = (cb: (ts: number) => void): number => {
            const id = nextRafId++;
            const timer = setTimeout(() => {
                rafHandles.delete(id);
                cb(perf.now());
            }, 16);
            if (typeof (timer as any).unref === 'function') {
                (timer as any).unref();
            }
            rafHandles.set(id, timer);
            return id;
        };

        const caf = (id: number): void => {
            const timer = rafHandles.get(id);
            if (timer !== undefined) {
                clearTimeout(timer);
                rafHandles.delete(id);
            }
        };

        const createElement = (tag: string): any => {
            const lower = String(tag || '').toLowerCase();
            if (lower === 'canvas') return new HeadlessHTMLCanvasElement();
            if (lower === 'img' || lower === 'image') return new HeadlessImage();
            return {
                tagName: lower.toUpperCase(),
                style: {},
                children: [],
                appendChild(child: any) {
                    this.children.push(child);
                    return child;
                },
                removeChild: noop,
                addEventListener: noop,
                removeEventListener: noop,
                getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
            };
        };

        const fakeDocument: Record<string, any> = {
            readyState: 'complete',
            hidden: false,
            visibilityState: 'visible',
            head: createElement('head'),
            body: createElement('body'),
            documentElement: createElement('html'),
            createElement,
            getElementById: () => null,
            querySelector: () => null,
            querySelectorAll: () => [],
            addEventListener: noop,
            removeEventListener: noop,
        };

        const fakeLocation: Record<string, any> = {
            protocol: 'http:',
            host: 'localhost',
            hostname: 'localhost',
            port: '',
            pathname: '/',
            search: '',
            hash: '',
            href: 'http://localhost/',
        };

        const fakeNavigator: Record<string, any> = {
            userAgent: `Node.js/${process.version} HeadlessCocosHost`,
            platform: process.platform,
            language: 'en-US',
            maxTouchPoints: 0,
        };

        const fakeWindow: Record<string, any> = {
            innerWidth: 1280,
            innerHeight: 720,
            devicePixelRatio: 1,
            document: fakeDocument,
            location: fakeLocation,
            navigator: fakeNavigator,
            performance: perf,
            HTMLCanvasElement: HeadlessHTMLCanvasElement,
            Image: HeadlessImage,
            AudioContext: HeadlessAudioContext,
            webkitAudioContext: HeadlessAudioContext,
            XMLHttpRequest: HeadlessXMLHttpRequest,
            requestAnimationFrame: raf,
            cancelAnimationFrame: caf,
            addEventListener: noop,
            removeEventListener: noop,
            dispatchEvent: () => true,
            setTimeout: globalThis.setTimeout,
            clearTimeout: globalThis.clearTimeout,
            setInterval: globalThis.setInterval,
            clearInterval: globalThis.clearInterval,
        };
        fakeWindow.window = fakeWindow;
        fakeWindow.self = fakeWindow;

        defineGlobalIfMissing('window', fakeWindow);
        defineGlobalIfMissing('self', fakeWindow);
        defineGlobalIfMissing('document', fakeDocument);
        defineGlobalIfMissing('navigator', fakeNavigator);
        defineGlobalIfMissing('location', fakeLocation);
        defineGlobalIfMissing('HTMLCanvasElement', HeadlessHTMLCanvasElement);
        defineGlobalIfMissing('Image', HeadlessImage);
        defineGlobalIfMissing('AudioContext', HeadlessAudioContext);
        defineGlobalIfMissing('webkitAudioContext', HeadlessAudioContext);
        defineGlobalIfMissing('XMLHttpRequest', HeadlessXMLHttpRequest);
        defineGlobalIfMissing('requestAnimationFrame', raf);
        defineGlobalIfMissing('cancelAnimationFrame', caf);
        defineGlobalIfMissing('performance', perf);

        shimInstalled = true;
    }

    return {
        get installed() {
            return shimInstalled;
        },
        setLocalFileRouter(handler: LocalFileRouterHandler | null) {
            activeLocalFileRouter = handler;
        },
        getLocalFileRouter() {
            return activeLocalFileRouter;
        },
        restore() {
            if (!shimInstalled) return;
            const g = globalThis as Record<string, any>;
            for (const [key, desc] of savedDescriptors.entries()) {
                if (desc === undefined) {
                    delete g[key];
                } else {
                    Object.defineProperty(g, key, desc);
                }
            }
            savedDescriptors.clear();
            activeLocalFileRouter = null;
            shimInstalled = false;
        },
    };
}
