import test from 'node:test';
import assert from 'node:assert/strict';
import { Asset, Node, Prefab, assetManager, resources } from 'cc';
import { resLoader } from '../../assets/Script/res/ResLoader';
import { ResKeeper } from '../../assets/Script/res/ResKeeper';
import { ResUtil } from '../../assets/Script/res/ResUtil';
import { NodePool } from '../../assets/Script/res/NodePool';
import { ResLeakChecker } from '../../assets/Script/res/ResLeakChecker';

function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

test('ResLoader.loadRemote spreads arguments, routes http(s) in load(), propagates loadBundle errors, and handles empty dir in loadDir', async () => {
    (assetManager as any).clearAll();
    const remoteTex = new Asset('RemoteTree');
    (assetManager as any).registerRemote('http://example.com/tree.png', remoteTex);

    // 1. loadRemote with options + callback
    const loadedWithOpts = await new Promise<Asset | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 30);
        resLoader.loadRemote<Asset>('http://example.com/tree.png', { ext: '.png' }, (err, data) => {
            clearTimeout(timer);
            assert.equal(err, null);
            resolve(data);
        });
    });
    assert.equal(loadedWithOpts, remoteTex);
    assert.deepEqual((remoteTex as any).__remoteOptions, { ext: '.png' });

    // 2. resLoader.load with http:// URL routes to loadRemote
    const loadedViaLoad = await new Promise<Asset | null>((resolve) => {
        resLoader.load<Asset>('http://example.com/tree.png', (err, data) => {
            assert.equal(err, null);
            resolve(data ?? null);
        });
    });
    assert.equal(loadedViaLoad, remoteTex);

    // 3. loadBundle failure must invoke onComplete(err) instead of hanging forever
    const bundleErr = await new Promise<Error | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 30);
        resLoader.load('non_existent_bundle', 'some/asset', (err) => {
            clearTimeout(timer);
            resolve(err);
        });
    });
    assert.ok(bundleErr instanceof Error);

    // 4. loadDir with empty string "" root directory loads all items in bundle
    const uiBundle = (assetManager as any).registerBundle('ui_bundle');
    const p1 = new Prefab('P1');
    const p2 = new Prefab('P2');
    uiBundle.register('a', p1);
    uiBundle.register('sub/b', p2);
    const dirItems = await new Promise<Prefab[]>((resolve) => {
        resLoader.loadDir('ui_bundle', '', Prefab, (err, list) => {
            assert.equal(err, null);
            resolve(list);
        });
    });
    assert.equal(dirItems.length, 2);
});

test('ResKeeper.load & ResUtil.load auto-cache assets, release on destroy, guard post-destroy async loads, and auto-create ResKeeper', async () => {
    (assetManager as any).clearAll();
    const assetA = new Asset('IconA');
    const assetB = new Asset('IconB');
    resources.register('icons/a', assetA);
    resources.register('icons/b', assetB);

    // 1. ResUtil.load on a bare Node without pre-attached ResKeeper must auto-create ResKeeper and cache loaded asset
    const node = new Node('Holder');
    await new Promise<void>((resolve) => {
        ResUtil.load<Asset>(node, 'icons/a', (err, loaded) => {
            assert.equal(err, null);
            assert.equal(loaded, assetA);
            resolve();
        });
    });
    assert.ok(node.getComponent(ResKeeper) !== null);
    assert.equal(assetA.refCount, 1);

    // Destroy node -> ResKeeper automatically releases assetA
    node.destroy();
    assert.equal(assetA.refCount, 0);

    // 2. Calling cacheAsset on an already-destroyed ResKeeper must NOT pin refCount
    const deadKeeper = new Node('Dead').addComponent(ResKeeper);
    deadKeeper.node.destroy();
    deadKeeper.cacheAsset(assetB);
    assert.equal(assetB.refCount, 0);

    // 3. Node destroyed WHILE keeper.load is still in flight must NOT leak refCount
    const transientNode = new Node('Transient');
    const transientKeeper = transientNode.addComponent(ResKeeper);
    let callbackFiredOnDead = false;
    transientKeeper.load('icons/b', () => {
        callbackFiredOnDead = true;
    });
    transientNode.destroy();
    await flushMicrotasks();
    assert.equal(assetB.refCount, 0);
    assert.equal(callbackFiredOnDead, false);
});

test('NodePool handles sync/async init readiness, refCount symmetry, duplicate freeNode guard, watermark, and idempotent destroy', async () => {
    (assetManager as any).clearAll();

    // 1. Sync init(prefab): sets isReady() === true and emits zero console.error
    const syncPrefab = new Prefab('BulletPrefab', () => new Node('Bullet'));
    const errors: any[][] = [];
    const origError = console.error;
    console.error = (...args: any[]) => errors.push(args);
    let syncPool: NodePool;
    try {
        syncPool = new NodePool();
        syncPool.init(syncPrefab);
    } finally {
        console.error = origError;
    }
    assert.equal(errors.length, 0);
    assert.equal(syncPool.isReady(), true);
    assert.equal(syncPrefab.refCount, 1);

    // 2. Async init(url): before load finishes, getNode() must return null instead of instantiating null
    const asyncPrefab = new Prefab('EnemyPrefab', () => new Node('Enemy'));
    asyncPrefab.addRef(); // External owner holds 1 ref
    resources.register('prefabs/enemy', asyncPrefab);

    const asyncPool = new NodePool();
    let asyncReadyErr: Error | null = new Error('not called');
    asyncPool.init('prefabs/enemy', (err) => {
        asyncReadyErr = err;
    });
    assert.equal(asyncPool.isReady(), false);
    assert.equal(asyncPool.getNode(), null);

    await flushMicrotasks();
    assert.equal(asyncReadyErr, null);
    assert.equal(asyncPool.isReady(), true);
    assert.equal(asyncPrefab.refCount, 2); // External (1) + Pool (1)

    // 3. Duplicate freeNode & foreign node safety + watermark boundary
    asyncPool.setWaterMark(2);
    const n1 = asyncPool.getNode()!;
    const n2 = asyncPool.getNode()!;
    const n3 = asyncPool.getNode()!;
    assert.notEqual(n1, null);
    assert.notEqual(n2, null);
    assert.notEqual(n3, null);

    // Passing a destroyed/foreign node must NOT corrupt _createCount
    const foreign = new Node('Foreign');
    foreign.destroy();
    asyncPool.freeNode(foreign);

    // Duplicate freeNode(n1) must NOT push n1 twice
    asyncPool.freeNode(n1);
    asyncPool.freeNode(n1);
    const a = asyncPool.getNode();
    const b = asyncPool.getNode();
    assert.notEqual(a, b);

    // Return a, n2, n3 while b is still borrowed -> isUnuse() must be false until b is also returned
    asyncPool.freeNode(a!);
    asyncPool.freeNode(n2);
    asyncPool.freeNode(n3);
    assert.equal(asyncPool.isUnuse(), false);
    asyncPool.freeNode(b!);
    assert.equal(asyncPool.isUnuse(), true);

    // 4. Idempotent destroy() (and destory() alias): releases pool's 1 ref without dropping external owner's ref
    (asyncPool as any).destroy();
    (asyncPool as any).destroy();
    assert.equal(asyncPrefab.refCount, 1);
    assert.equal(asyncPool.isReady(), false);
    assert.equal(asyncPool.getNode(), null);
});

test('ResLeakChecker tracks net addRef/decRef without pinning refCount > 0 and dumps asset name + stack -> netCount', () => {
    const checker = new ResLeakChecker();
    checker.startCheck();

    const asset = new Asset('HeroSprite');
    checker.traceAsset(asset);
    // Tracing itself must NOT artificially inflate refCount
    assert.equal(asset.refCount, 0);

    asset.addRef();
    asset.addRef();
    asset.decRef(false);
    assert.equal(asset.refCount, 1);

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(' '));
    try {
        checker.dump();
    } finally {
        console.log = origLog;
    }

    const joined = logs.join('\n');
    assert.ok(joined.includes('HeroSprite'), `expected dump to include asset name, got: ${joined}`);
    // Net count across +2 and -1 should not report +3 total calls without sign distinction
    let netSum = 0;
    for (const count of asset.traceMap!.values()) {
        netSum += count;
    }
    assert.equal(netSum, 1);

    checker.reset();
    assert.equal(asset.traceMap, undefined);
    assert.equal(asset.resetTrace, undefined);
});
