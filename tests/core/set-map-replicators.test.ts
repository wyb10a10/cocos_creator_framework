import test from 'node:test';
import assert from 'node:assert/strict';
import { netClass, replicated } from '../../assets/Script/sync/core/Decorators';
import { ApplyContext, ContainerKind, DiffFilterContext } from '../../assets/Script/sync/core/Types';
import { ObjectScannerReplicator } from '../../assets/Script/sync/core/ObjectScannerReplicator';
import {
    ObjectMapReplicator,
    SetMapOp,
    SimpleMapReplicator,
    SimpleSetReplicator,
} from '../../assets/Script/sync/core/containers/SetMapReplicators';

function makeRng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 0x100000000;
    };
}

function makeApplyCtx(isInitial = false, isResetFull = false): ApplyContext {
    return { isInitial, isResetFull, pendingNotifies: [] };
}

const defaultFilter: DiffFilterContext = { isInitial: false, isOwner: true };

test('ObjectMapReplicator preserves client object identity on in-place property update and stays silent when unchanged', () => {
    @netClass('MapHero')
    class MapHero {
        @replicated() public x: number = 0;
        @replicated() public name: string = '';
        constructor(x = 0, name = '') {
            this.x = x;
            this.name = name;
        }
    }

    const srcMap = new Map<string, MapHero>();
    const dstMap = new Map<string, MapHero>();
    const sRep = new ObjectMapReplicator(srcMap, MapHero);
    const dRep = new ObjectMapReplicator(dstMap, MapHero);

    const p1 = new MapHero(10, 'Archer');
    srcMap.set('hero', p1);
    assert.equal(sRep.captureChanges(1), true);
    dRep.applyDiff(sRep.buildDiff(0, 1, defaultFilter), makeApplyCtx());

    const refBefore = dstMap.get('hero');
    assert.ok(refBefore);
    assert.equal(refBefore.x, 10);
    assert.equal(refBefore.name, 'Archer');

    // Next tick: mutate p1 in-place without replacing instance
    p1.x = 42;
    assert.equal(sRep.captureChanges(2), true);
    const diff2 = sRep.buildDiff(1, 2, defaultFilter);
    assert.notEqual(diff2, null);
    // Must be Update, NOT Add
    assert.equal((diff2 as any[]).some((op) => op[0] === SetMapOp.Add), false);
    assert.equal((diff2 as any[]).some((op) => op[0] === SetMapOp.Update), true);

    dRep.applyDiff(diff2, makeApplyCtx());
    // Must preserve exact same client object reference!
    assert.equal(dstMap.get('hero'), refBefore);
    assert.equal(dstMap.get('hero')!.x, 42);

    // Next tick: completely unchanged -> captureChanges MUST return false
    assert.equal(sRep.captureChanges(3), false);
    assert.equal(sRep.buildDiff(2, 3, defaultFilter), null);

    // Replacing with a new MapHero instance DOES replace client instance
    srcMap.set('hero', new MapHero(99, 'Mage'));
    assert.equal(sRep.captureChanges(4), true);
    dRep.applyDiff(sRep.buildDiff(3, 4, defaultFilter), makeApplyCtx());
    assert.notEqual(dstMap.get('hero'), refBefore);
    assert.equal(dstMap.get('hero')!.x, 99);
    assert.equal(dstMap.get('hero')!.name, 'Mage');
});

test('empty Set and Map stay silent across ticks and do not repeatedly emit Clear', () => {
    @netClass('EmptyMapVal')
    class EmptyMapVal {
        @replicated() public v: number = 0;
    }

    const sSet = new Set<string>();
    const sMap = new Map<string, number>();
    const sObjMap = new Map<string, EmptyMapVal>();

    const setRep = new SimpleSetReplicator(sSet);
    const mapRep = new SimpleMapReplicator(sMap);
    const objMapRep = new ObjectMapReplicator(sObjMap, EmptyMapVal);

    // Initially empty: 5 ticks must all return false
    for (let v = 1; v <= 5; v++) {
        assert.equal(setRep.captureChanges(v), false);
        assert.equal(mapRep.captureChanges(v), false);
        assert.equal(objMapRep.captureChanges(v), false);
    }

    // Add then clear once
    sSet.add('a');
    sMap.set('k', 1);
    sObjMap.set('o', new EmptyMapVal());
    assert.equal(setRep.captureChanges(6), true);
    assert.equal(mapRep.captureChanges(6), true);
    assert.equal(objMapRep.captureChanges(6), true);

    sSet.clear();
    sMap.clear();
    sObjMap.clear();
    assert.equal(setRep.captureChanges(7), true);
    assert.equal(mapRep.captureChanges(7), true);
    assert.equal(objMapRep.captureChanges(7), true);

    // Next 5 ticks after clearing must all return false (no repeated Clear!)
    for (let v = 8; v <= 12; v++) {
        assert.equal(setRep.captureChanges(v), false);
        assert.equal(mapRep.captureChanges(v), false);
        assert.equal(objMapRep.captureChanges(v), false);
    }
});

test('ObjectScannerReplicator wires empty Set and Map properties via explicit ContainerKind', () => {
    @netClass('MapItem')
    class MapItem {
        @replicated() public qty: number = 0;
        constructor(qty = 0) {
            this.qty = qty;
        }
    }

    @netClass('InventoryHolder')
    class InventoryHolder {
        @replicated({ container: ContainerKind.Set, elementType: String })
        public buffs: Set<string> = new Set();

        @replicated({ container: ContainerKind.Map, elementType: Number })
        public counters: Map<string, number> = new Map();

        @replicated({ container: ContainerKind.Map, elementType: MapItem })
        public bag: Map<string, MapItem> = new Map();
    }

    const src = new InventoryHolder();
    const dst = new InventoryHolder();
    const sRep = new ObjectScannerReplicator(src);
    const dRep = new ObjectScannerReplicator(dst);

    src.buffs.add('haste');
    src.counters.set('kills', 0); // falsy 0 value!
    src.bag.set('potion', new MapItem(5));

    assert.equal(sRep.captureChanges(1), true);
    const diff = sRep.buildDiff(0, 1, defaultFilter);
    assert.notEqual(diff, null);
    dRep.applyDiff(diff, makeApplyCtx());

    assert.deepEqual(Array.from(dst.buffs), ['haste']);
    assert.equal(dst.counters.get('kills'), 0);
    assert.equal(dst.bag.get('potion')?.qty, 5);
});

test('3-client async ACK + pruneHistory + mid-game join 300-round seeded fuzz for Set and Map replicators', () => {
    @netClass('FuzzMapVal')
    class FuzzMapVal {
        @replicated() public hp: number = 0;
        @replicated() public tag: string = '';
        constructor(hp = 0, tag = '') {
            this.hp = hp;
            this.tag = tag;
        }
    }

    const rng = makeRng(987654321);
    const maxWindow = 20;
    const keyPool = ['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7'];

    const sSet = new Set<string>();
    const sSetRep = new SimpleSetReplicator(sSet);

    const sMap = new Map<string, number>();
    const sMapRep = new SimpleMapReplicator(sMap);

    const sObjMap = new Map<string, FuzzMapVal>();
    const sObjMapRep = new ObjectMapReplicator(sObjMap, FuzzMapVal);

    interface ClientState {
        name: string;
        ackEvery: number;
        joinAt: number;
        joined: boolean;
        ackVer: number;
        set: Set<string>;
        setRep: SimpleSetReplicator;
        map: Map<string, number>;
        mapRep: SimpleMapReplicator;
        objMap: Map<string, FuzzMapVal>;
        objMapRep: ObjectMapReplicator<FuzzMapVal>;
    }

    const makeClient = (name: string, ackEvery: number, joinAt: number): ClientState => {
        const set = new Set<string>();
        const map = new Map<string, number>();
        const objMap = new Map<string, FuzzMapVal>();
        return {
            name,
            ackEvery,
            joinAt,
            joined: joinAt === 0,
            ackVer: 0,
            set,
            setRep: new SimpleSetReplicator(set),
            map,
            mapRep: new SimpleMapReplicator(map),
            objMap,
            objMapRep: new ObjectMapReplicator(objMap, FuzzMapVal),
        };
    };

    const clients: ClientState[] = [
        makeClient('fast', 1, 0),
        makeClient('medium', 5, 0),
        makeClient('lateSlow', 11, 100),
    ];

    const pickKey = () => keyPool[Math.floor(rng() * keyPool.length)];

    for (let ver = 1; ver <= 300; ver++) {
        // Mutate Set
        const op1 = Math.floor(rng() * 4);
        if (op1 === 0) sSet.add(pickKey());
        else if (op1 === 1) sSet.delete(pickKey());
        else if (op1 === 2 && rng() < 0.15) sSet.clear();
        else {
            sSet.add(pickKey());
            sSet.delete(pickKey());
        }

        // Mutate SimpleMap
        const op2 = Math.floor(rng() * 4);
        if (op2 === 0) sMap.set(pickKey(), Math.floor(rng() * 100) - 50);
        else if (op2 === 1) sMap.delete(pickKey());
        else if (op2 === 2 && rng() < 0.15) sMap.clear();
        else {
            sMap.set(pickKey(), 0); // exercise falsy 0
        }

        // Mutate ObjectMap (add, replace, mutate in-place, delete, clear)
        const op3 = Math.floor(rng() * 5);
        const k = pickKey();
        if (op3 === 0) {
            sObjMap.set(k, new FuzzMapVal(Math.floor(rng() * 500), `v${ver}`));
        } else if (op3 === 1) {
            const existing = sObjMap.get(k);
            if (existing) {
                existing.hp = Math.floor(rng() * 500);
                if (rng() < 0.5) existing.tag = `u${ver}`;
            } else {
                sObjMap.set(k, new FuzzMapVal(ver, `n${ver}`));
            }
        } else if (op3 === 2) {
            sObjMap.delete(k);
        } else if (op3 === 3 && rng() < 0.12) {
            sObjMap.clear();
        } else {
            // Replace then mutate another key
            sObjMap.set(k, new FuzzMapVal(ver, `r${ver}`));
            const k2 = pickKey();
            if (k2 !== k) sObjMap.delete(k2);
        }

        sSetRep.captureChanges(ver);
        sMapRep.captureChanges(ver);
        sObjMapRep.captureChanges(ver);

        for (const c of clients) {
            if (!c.joined) {
                if (ver === c.joinAt) {
                    c.joined = true;
                    c.setRep.applyDiff(sSetRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.mapRep.applyDiff(sMapRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.objMapRep.applyDiff(sObjMapRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.ackVer = ver;
                }
                continue;
            }
            if (ver % c.ackEvery === 0 || ver === 300) {
                const d1 = sSetRep.buildDiff(c.ackVer, ver, defaultFilter);
                const d2 = sMapRep.buildDiff(c.ackVer, ver, defaultFilter);
                const d3 = sObjMapRep.buildDiff(c.ackVer, ver, defaultFilter);
                if (d1 !== null) c.setRep.applyDiff(d1, makeApplyCtx());
                if (d2 !== null) c.mapRep.applyDiff(d2, makeApplyCtx());
                if (d3 !== null) c.objMapRep.applyDiff(d3, makeApplyCtx());
                c.ackVer = ver;
            }
        }

        if (ver % 15 === 0) {
            const pruneTo = Math.max(0, ver - maxWindow);
            sSetRep.pruneHistory(pruneTo);
            sMapRep.pruneHistory(pruneTo);
            sObjMapRep.pruneHistory(pruneTo);

            assert.ok(sSetRep.getHistoryLength() <= maxWindow);
            assert.ok(sMapRep.getHistoryLength() <= maxWindow);
            assert.ok(sObjMapRep.getHistoryLength() <= maxWindow);
        }
    }

    const toSortedObjEntries = (m: Map<string, FuzzMapVal>) =>
        Array.from(m.entries())
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
            .map(([k, v]) => [k, { hp: v.hp, tag: v.tag }]);

    const expectedSet = Array.from(sSet).sort();
    const expectedMap = Array.from(sMap.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const expectedObjMap = toSortedObjEntries(sObjMap);

    for (const c of clients) {
        assert.deepEqual(Array.from(c.set).sort(), expectedSet, `${c.name} set mismatch`);
        assert.deepEqual(
            Array.from(c.map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
            expectedMap,
            `${c.name} map mismatch`
        );
        assert.deepEqual(toSortedObjEntries(c.objMap), expectedObjMap, `${c.name} objMap mismatch`);
    }
});
