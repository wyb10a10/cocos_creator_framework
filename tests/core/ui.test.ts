import test from 'node:test';
import assert from 'node:assert/strict';
import {
    BlockInputEvents,
    Node,
    Prefab,
    _decorator,
    assetManager,
    director,
    resources,
} from 'cc';
import { UIShowTypes, UIView } from '../../assets/Script/ui/UIView';
import { UIManager } from '../../assets/Script/ui/UIManager';

const { ccclass } = _decorator;

@ccclass('TestView')
class TestView extends UIView {
    public initCalls = 0;
    public openCalls = 0;
    public closeCalls = 0;
    public topCalls: Array<{ preId: number; arg: any }> = [];
    public seenIdInInit = -1;
    public closeReturnValue: any = undefined;
    public onOpenHook: (() => void) | null = null;

    public init(..._args: any[]): void {
        this.initCalls++;
        this.seenIdInInit = this.UIid;
    }

    public onOpen(_fromUI: number, ..._args: any[]): void {
        this.openCalls++;
        this.onOpenHook?.();
    }

    public onClose(): any {
        this.closeCalls++;
        return this.closeReturnValue;
    }

    public onTop(preId: number, ...args: any[]): void {
        this.topCalls.push({ preId, arg: args[0] });
    }
}

function setupSceneWithCanvas(): Node {
    const scene = new Node('Scene');
    const canvas = new Node('Canvas');
    scene.addChild(canvas);
    director.runScene(scene);
    return canvas;
}

function makeViewPrefab(
    name: string,
    configure?: (view: TestView, node: Node) => void
): Prefab {
    return new Prefab(name, () => {
        const n = new Node(name);
        const v = n.addComponent(TestView);
        const btn = new Node('ConfirmButton');
        n.addChild(btn);
        configure?.(v, n);
        return n;
    });
}

function flushAsync(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 10));
}

test('UIManager cleans up failed opens (unconfigured uiId, load error, missing UIView) without zombie stack items and continues queued opens', async () => {
    (assetManager as any).clearAll();
    setupSceneWithCanvas();

    const goodPrefab = makeViewPrefab('GoodUI');
    const noCompPrefab = new Prefab('NoUIViewComp', () => new Node('Bare'));
    noCompPrefab.addRef(); // External ref = 1; failing UIView check must NOT decRef external ref!

    resources.register('ui/good', goodPrefab);
    resources.register('ui/nocomp', noCompPrefab);

    const mgr = new UIManager();
    mgr.initUIConf({
        1: { prefab: 'ui/missing_asset', preventTouch: true },
        2: { prefab: 'ui/nocomp', preventTouch: true },
        3: { prefab: 'ui/good', preventTouch: true },
    });

    // Unconfigured uiId 999 must not throw or poison UIStack
    assert.doesNotThrow(() => {
        mgr.open(999);
    });
    assert.equal(mgr.getUIIndex(999), -1);

    // Queue 1 (load error) -> 2 (missing UIView) -> 3 (valid) concurrently
    mgr.open(1);
    mgr.open(2);
    mgr.open(3);

    await flushAsync();

    // Failed UIs 1 & 2 must be absent from stack; external ref on noCompPrefab untouched; UI 3 must be open on top!
    assert.equal(mgr.getUIIndex(1), -1);
    assert.equal(mgr.getUIIndex(2), -1);
    assert.equal(noCompPrefab.refCount, 1);
    assert.equal(mgr.isTopUI(3), true);
    const view3 = mgr.getUI(3) as TestView;
    assert.ok(view3 !== null);
    assert.equal(view3.seenIdInInit, 3);
    assert.equal(view3.UIid, 3);
});

test('UIManager prevents orphan Node and Prefab refCount leaks when closed mid-load or self-closed inside onOpen', async () => {
    (assetManager as any).clearAll();
    setupSceneWithCanvas();

    const slowPrefab = makeViewPrefab('SlowUI');
    const selfClosePrefab = makeViewPrefab('SelfCloseUI', (v) => {
        // Hook injected per manager below
        v.cache = false;
    });
    resources.register('ui/slow', slowPrefab);
    resources.register('ui/selfclose', selfClosePrefab);

    const mgr = new UIManager();
    mgr.initUIConf({
        10: { prefab: 'ui/slow' },
        11: { prefab: 'ui/selfclose' },
    });

    // 1. Start async open(10), then immediately closeAll() before microtask resolves
    mgr.open(10);
    mgr.closeAll();
    await flushAsync();
    assert.equal(slowPrefab.refCount, 0);
    assert.equal(mgr.getTopUI(), null);

    // 2. View closes itself synchronously inside onOpen() -> prefab refCount must return to 0!
    const selfCloseAutoPrefab = new Prefab('SelfCloseAuto', () => {
        const n = new Node('SelfCloseAuto');
        const v = n.addComponent(TestView);
        v.onOpenHook = () => {
            mgr.close(v);
        };
        return n;
    });
    resources.register('ui/selfclose_auto', selfCloseAutoPrefab);
    mgr.setUIConf(12, { prefab: 'ui/selfclose_auto' });

    mgr.open(12);
    await flushAsync();
    assert.equal(mgr.getTopUI(), null);
    assert.equal(selfCloseAutoPrefab.refCount, 0);
});

test('UIManager handles empty-stack replace, replace+open during isOpening, parameterless close during isOpening, and duplicate close without stalling queue', async () => {
    (assetManager as any).clearAll();
    setupSceneWithCanvas();

    resources.register('ui/login', makeViewPrefab('Login'));
    resources.register('ui/hall', makeViewPrefab('Hall'));
    resources.register('ui/notice', makeViewPrefab('Notice'));

    const mgr = new UIManager();
    mgr.initUIConf({
        1: { prefab: 'ui/login' },
        2: { prefab: 'ui/hall' },
        3: { prefab: 'ui/notice' },
    });

    // 1. replace() on empty stack must not crash; opens UI 1
    assert.doesNotThrow(() => {
        mgr.replace(1);
    });
    // While UI 1 is STILL opening (isOpening === true), call replace(2) + open(3) (UILogin pattern!)
    mgr.replace(2);
    mgr.open(3);
    await flushAsync();

    // UI 1 must be closed, UI 2 at index 0, UI 3 on top!
    assert.equal(mgr.getUIIndex(1), -1);
    assert.equal(mgr.getUIIndex(2), 0);
    assert.equal(mgr.isTopUI(3), true);

    // 2. Duplicate close(view3) + queued open(1) must NOT stall queue when 2nd close finds undefined!
    const view3 = mgr.getUI(3)!;
    mgr.open(1); // triggers closeToUI or queue; let's test on fresh stack:
    mgr.closeAll();

    mgr.open(2);
    await flushAsync();
    const hallView = mgr.getUI(2)!;
    // Open UI 3 (async isOpening = true), and while opening: double-close hallView + queue open(1)
    mgr.open(3);
    mgr.close(hallView);
    mgr.close(hallView); // duplicate in UICloseQueue!
    mgr.open(1);
    await flushAsync();

    assert.equal(mgr.getUIIndex(2), -1);
    assert.equal(mgr.isTopUI(1), true);

    // 3. Parameterless close() while isOpening must NOT be silently dropped
    mgr.closeAll();
    mgr.open(2); // async opening
    mgr.close(); // parameterless close requested during opening -> should close UI 2 once opened
    await flushAsync();
    assert.equal(mgr.getTopUI(), null);
});

test('UIManager loads from UIConf.bundle, skips false onTop on middle-UI close, safely manages UICache across clearCache/closeAll, and enforces Creator 3.7 sibling & quickClose rules', async () => {
    (assetManager as any).clearAll();
    const canvas = setupSceneWithCanvas();

    const subBundle = (assetManager as any).registerBundle('sub_ui');
    subBundle.register(
        'hall',
        makeViewPrefab('Hall', (v) => {
            v.showType = UIShowTypes.UIAddition;
        })
    );
    subBundle.register(
        'notice',
        makeViewPrefab('Notice', (v) => {
            v.showType = UIShowTypes.UIAddition;
            v.cache = true;
            v.quickClose = true;
        })
    );
    subBundle.register(
        'bag',
        makeViewPrefab('Bag', (v) => {
            v.showType = UIShowTypes.UIAddition;
            v.closeReturnValue = 'sword_01';
        })
    );

    const mgr = new UIManager();
    mgr.initUIConf({
        1: { bundle: 'sub_ui', prefab: 'hall' },
        2: { bundle: 'sub_ui', prefab: 'notice', preventTouch: true },
        3: { bundle: 'sub_ui', prefab: 'bag', preventTouch: true },
    });

    mgr.open(1);
    mgr.open(2);
    mgr.open(3);
    await flushAsync();

    const hall = mgr.getUI(1) as TestView;
    const notice = mgr.getUI(2) as TestView;
    const bag = mgr.getUI(3) as TestView;
    assert.ok(hall && notice && bag);

    // 1. Creator 3.7 preventTouch uses BlockInputEvents and sits below its UIView in Canvas children
    const blockNodes = canvas.children.filter((c) => c.getComponent(BlockInputEvents) !== null);
    assert.equal(blockNodes.length, 2);

    // 2. Creator 3.7 quickClose auto-created background sits at sibling index 0 (BELOW ConfirmButton, not above!)
    const bg = notice.node.getChildByName('background')!;
    const btn = notice.node.getChildByName('ConfirmButton')!;
    assert.ok(bg !== null);
    assert.equal(bg.getSiblingIndex(), 0);
    assert.ok(btn.getSiblingIndex() > bg.getSiblingIndex());
    assert.equal((bg as any).listenerCount(Node.EventType.TOUCH_START), 1);

    // 3. Closing middle UI (notice) must NOT trigger bag.onTop (bag was already on top!)
    mgr.close(notice);
    assert.equal(bag.topCalls.length, 0);

    // Closing top UI (bag) MUST trigger hall.onTop(3, 'sword_01')
    mgr.close(bag);
    assert.equal(hall.topCalls.length, 1);
    assert.deepEqual(hall.topCalls[0], { preId: 3, arg: 'sword_01' });

    // 4. Reopen cached UI (notice): clearCache() while notice is active must NOT destroy active notice!
    mgr.open(2);
    await flushAsync();
    const reopenedNotice = mgr.getUI(2) as TestView;
    assert.equal(reopenedNotice, notice);
    // quickClose listener count on reopened cached view must still be 1 (no stacked duplicate listeners!)
    assert.equal((bg as any).listenerCount(Node.EventType.TOUCH_START), 1);

    mgr.clearCache();
    assert.equal(reopenedNotice.node.isValid, true);
    assert.equal(mgr.isTopUI(2), true);

    // 5. closeAll() with cached view active must NOT leave a destroyed zombie in UICache
    mgr.closeAll();
    mgr.open(2);
    await flushAsync();
    const afterCloseAllNotice = mgr.getUI(2) as TestView;
    assert.ok(afterCloseAllNotice !== null && afterCloseAllNotice.node.isValid);

    // 6. Scene switch resets UIManager cleanly
    director.loadScene('NextScene');
    assert.equal(mgr.getTopUI(), null);
});
