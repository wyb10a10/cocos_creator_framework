import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const BUNDLE_PATH = path.join(REPO_ROOT, 'preview', 'dist', 'archero-sandbox.js');
const SERVER_MODULE_PATH = path.join(REPO_ROOT, 'preview', 'serve-preview.js');

function httpGet(url: string): Promise<{ status: number; contentType: string; body: string }> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
                resolve({
                    status: res.statusCode ?? 0,
                    contentType: String(res.headers['content-type'] ?? ''),
                    body: Buffer.concat(chunks).toString('utf8'),
                });
            });
        }).on('error', reject);
    });
}

function createFakeCanvasContext(): Record<string, any> {
    const noop = () => {};
    return {
        save: noop,
        restore: noop,
        scale: noop,
        fillRect: noop,
        strokeRect: noop,
        beginPath: noop,
        moveTo: noop,
        lineTo: noop,
        arc: noop,
        stroke: noop,
        fill: noop,
        setLineDash: noop,
        fillText: noop,
        measureText: (txt: string) => ({ width: txt.length * 6 }),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    };
}

function createFakeElement(id: string): Record<string, any> {
    const listeners = new Map<string, Function[]>();
    const fakeCtx = createFakeCanvasContext();
    return {
        id,
        value: id === 'slider-rtt' ? '80' : id === 'slider-jitter' ? '15' : '5',
        checked: id === 'toggle-bounce',
        textContent: '',
        style: { transform: '' },
        width: 420,
        height: 315,
        clientWidth: 420,
        clientHeight: 315,
        getContext: () => fakeCtx,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 104, height: 104 }),
        setPointerCapture: () => {},
        addEventListener: (ev: string, fn: Function) => {
            const list = listeners.get(ev) ?? [];
            list.push(fn);
            listeners.set(ev, list);
        },
        removeEventListener: () => {},
        dispatch: (ev: string, payload: any = {}) => {
            const list = listeners.get(ev) ?? [];
            for (const fn of list) fn(payload);
        },
    };
}

test('Sandbox bundle builds via esbuild and executes cleanly inside a stubbed browser VM context', async () => {
    // 1. Build the IIFE browser bundle using the exact package.json script
    execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build:demo'], {
        cwd: REPO_ROOT,
        stdio: 'pipe',
    });

    assert.ok(fs.existsSync(BUNDLE_PATH), 'preview/dist/archero-sandbox.js must exist after build:demo');
    const bundleCode = fs.readFileSync(BUNDLE_PATH, 'utf8');
    assert.ok(bundleCode.length > 50_000, 'Bundle should contain full sync + archero runtime');

    // 2. Evaluate the actual IIFE bundle in an isolated VM simulating browser DOM + Canvas 2D
    const elements = new Map<string, any>();
    const getOrCreateEl = (id: string) => {
        let el = elements.get(id);
        if (!el) {
            el = createFakeElement(id);
            elements.set(id, el);
        }
        return el;
    };

    const rafCallbacks: Array<(ts: number) => void> = [];
    let rafSeq = 1;
    let fakeNowMs = 0;

    const fakeWindow: Record<string, any> = {
        devicePixelRatio: 1,
        addEventListener: () => {},
        removeEventListener: () => {},
    };
    const fakeDocument: Record<string, any> = {
        readyState: 'complete',
        getElementById: (id: string) => getOrCreateEl(id),
        addEventListener: () => {},
    };

    const sandboxGlobals: Record<string, any> = {
        window: fakeWindow,
        self: fakeWindow,
        document: fakeDocument,
        console,
        Math,
        Date,
        Map,
        Set,
        WeakMap,
        Array,
        Object,
        Promise,
        Number,
        String,
        Boolean,
        BigInt,
        Symbol,
        Error,
        TypeError,
        Uint8Array,
        Int32Array,
        Float64Array,
        DataView,
        ArrayBuffer,
        TextEncoder,
        TextDecoder,
        queueMicrotask,
        performance: { now: () => fakeNowMs },
        requestAnimationFrame: (cb: (ts: number) => void) => {
            rafCallbacks.push(cb);
            return rafSeq++;
        },
        cancelAnimationFrame: () => {},
    };
    fakeWindow.window = fakeWindow;
    fakeWindow.document = fakeDocument;
    fakeWindow.requestAnimationFrame = sandboxGlobals.requestAnimationFrame;
    fakeWindow.cancelAnimationFrame = sandboxGlobals.cancelAnimationFrame;
    fakeWindow.performance = sandboxGlobals.performance;

    vm.runInNewContext(bundleCode, sandboxGlobals, { filename: 'archero-sandbox.js' });

    // Allow async mountArcheroSandbox() microtasks to finish initializing the 1 Server + 2 Clients worlds
    for (let i = 0; i < 120; i++) {
        if (fakeWindow.__ARCHERO_SANDBOX__) break;
        await new Promise<void>((r) => setImmediate(r));
    }

    const handle = fakeWindow.__ARCHERO_SANDBOX__;
    assert.ok(handle, 'Bundle should auto-mount window.__ARCHERO_SANDBOX__ without throwing');

    // Step 60 simulated 60FPS frames via RAF / stepFrame
    for (let i = 0; i < 60; i++) {
        fakeNowMs += 16.67;
        handle.stepFrame(1 / 60);
    }

    const tel = handle.getTelemetry();
    assert.ok(tel.serverTick >= 15, `Sandbox server should tick cleanly (tick=${tel.serverTick})`);
    assert.ok(tel.totalBytes > 0, 'Sandbox should exchange real BinaryCodec packets');
    assert.ok(tel.hero1ShotsFired > 0, `Stopped hero in sandbox should auto-shoot monsters (shots=${tel.hero1ShotsFired})`);

    // Trigger knockback button in DOM & verify controlEpoch increments cleanly
    const epochBefore = tel.hero1ControlEpoch;
    getOrCreateEl('btn-knockback').dispatch('click');
    for (let i = 0; i < 20; i++) {
        handle.stepFrame(1 / 60);
    }
    const telAfter = handle.getTelemetry();
    assert.ok(
        telAfter.hero1ControlEpoch > epochBefore,
        'Clicking Force Knockback button should increment hero controlEpoch'
    );

    handle.destroy();
});

test('preview/serve-preview.js serves / (index.html) and /dist/archero-sandbox.js with HTTP 200 OK', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { startPreviewServer } = require(SERVER_MODULE_PATH);
    const { server, port } = await startPreviewServer(0, '127.0.0.1');

    try {
        const htmlRes = await httpGet(`http://127.0.0.1:${port}/`);
        assert.equal(htmlRes.status, 200);
        assert.ok(htmlRes.contentType.includes('text/html'));
        assert.ok(htmlRes.body.includes('canvas-client1'));
        assert.ok(htmlRes.body.includes('/dist/archero-sandbox.js'));

        const jsRes = await httpGet(`http://127.0.0.1:${port}/dist/archero-sandbox.js`);
        assert.equal(jsRes.status, 200);
        assert.ok(jsRes.contentType.includes('javascript'));
        assert.ok(jsRes.body.length > 50_000);

        const missingRes = await httpGet(`http://127.0.0.1:${port}/does-not-exist.txt`);
        assert.equal(missingRes.status, 404);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
