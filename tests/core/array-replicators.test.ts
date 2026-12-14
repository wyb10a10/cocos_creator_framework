import test from 'node:test';
import assert from 'node:assert/strict';
import { netClass, replicated } from '../../assets/Script/sync/core/Decorators';
import { ApplyContext, ContainerKind, DiffFilterContext } from '../../assets/Script/sync/core/Types';
import { ObjectScannerReplicator } from '../../assets/Script/sync/core/ObjectScannerReplicator';
import {
    ArrayOp,
    LinkArrayReplicator,
    SimpleArrayReplicator,
    StructArrayReplicator,
} from '../../assets/Script/sync/core/containers/ArrayReplicators';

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

test('initial empty arrays [] construct valid container replicators and sync later pushes', () => {
    @netClass('EmptyArrPoint')
    class EmptyArrPoint {
        @replicated() public x: number = 0;
        @replicated() public y: number = 0;
        constructor(x = 0, y = 0) {
            this.x = x;
            this.y = y;
        }
    }

    @netClass('EmptyArrHolder')
    class EmptyArrHolder {
        @replicated({ container: ContainerKind.Array, elementType: Number })
        public nums: number[] = [];

        @replicated({ container: ContainerKind.Array, elementType: EmptyArrPoint })
        public points: EmptyArrPoint[] = [];

        @replicated({ container: ContainerKind.LinkArray, elementType: EmptyArrPoint })
        public linked: EmptyArrPoint[] = [];
    }

    const src = new EmptyArrHolder();
    const dst = new EmptyArrHolder();
    const sRep = new ObjectScannerReplicator(src);
    const dRep = new ObjectScannerReplicator(dst);

    src.nums.push(10, 0, -5);
    src.points.push(new EmptyArrPoint(3, 4));
    src.linked.push(new EmptyArrPoint(7, 8));

    assert.equal(sRep.captureChanges(1), true);
    const diff = sRep.buildDiff(0, 1, defaultFilter);
    assert.notEqual(diff, null);
    dRep.applyDiff(diff, makeApplyCtx());

    assert.deepEqual(dst.nums, [10, 0, -5]);
    assert.equal(dst.points.length, 1);
    assert.equal(dst.points[0].x, 3);
    assert.equal(dst.points[0].y, 4);
    assert.equal(dst.linked.length, 1);
    assert.equal(dst.linked[0].x, 7);
    assert.equal(dst.linked[0].y, 8);
});

test('StructArrayReplicator shrink then grow updates new element instead of stale zombie slot', () => {
    @netClass('ArrPoint')
    class ArrPoint {
        @replicated() public x: number = 0;
        constructor(x = 0) {
            this.x = x;
        }
    }

    const src = [new ArrPoint(1), new ArrPoint(2)];
    const dst = [new ArrPoint(1), new ArrPoint(2)];
    const sRep = new StructArrayReplicator(src, ArrPoint);
    const dRep = new StructArrayReplicator(dst, ArrPoint);

    src.splice(1, 1);
    assert.equal(sRep.captureChanges(1), true);
    dRep.applyDiff(sRep.buildDiff(0, 1, defaultFilter), makeApplyCtx());
    assert.equal(dst.length, 1);
    assert.equal(dst[0].x, 1);

    src.push(new ArrPoint(99));
    assert.equal(sRep.captureChanges(2), true);
    dRep.applyDiff(sRep.buildDiff(1, 2, defaultFilter), makeApplyCtx());
    assert.equal(dst.length, 2);
    assert.equal(dst[1].x, 99);
    assert.equal(dRep.getSlotCount(), dst.length);
});

test('LinkArrayReplicator bornVersion, non-mutated fromVersion, descending deletes, and duplicate ref throw', () => {
    @netClass('LinkPoint')
    class LinkPoint {
        @replicated() public x: number = 0;
        @replicated() public y: number = 0;
        constructor(x = 0, y = 0) {
            this.x = x;
            this.y = y;
        }
    }

    const existing = new LinkPoint(1, 2);
    const src = [existing];
    const dst = [new LinkPoint(1, 2)];
    const dstOrigRef = dst[0];
    const sRep = new LinkArrayReplicator(src, LinkPoint);
    const dRep = new LinkArrayReplicator(dst, LinkPoint);

    // Ticks 1..5: no changes
    for (let v = 1; v <= 5; v++) {
        assert.equal(sRep.captureChanges(v), false);
    }

    // Tick 6: insert at index 0; older element at index 1 did NOT change
    src.splice(0, 0, new LinkPoint(7, 8));
    assert.equal(sRep.captureChanges(6), true);

    // Build diff for client at ackVersion=4
    const diff = sRep.buildDiff(4, 6, defaultFilter);
    assert.notEqual(diff, null);
    assert.equal(Array.isArray(diff), true);

    // Verify older unchanged element (index 1) is NOT in UpdateElements
    const updateOp = (diff as any[]).find((op) => op[0] === ArrayOp.UpdateElements);
    if (updateOp) {
        const updatedIndices = (updateOp[1] as Array<[number, any]>).map((p) => p[0]);
        assert.equal(updatedIndices.includes(1), false);
    }

    // Repeat call must be identical (pure read-only)
    const diffAgain = sRep.buildDiff(4, 6, defaultFilter);
    assert.deepEqual(diff, diffAgain);

    dRep.applyDiff(diff, makeApplyCtx());
    assert.equal(dst.length, 2);
    assert.equal(dst[0].x, 7);
    assert.equal(dst[0].y, 8);
    assert.equal(dst[1], dstOrigRef); // existing element identity preserved!
    assert.equal(dst[1].x, 1);
    assert.equal(dst[1].y, 2);

    // Multiple deletions in one tick must emit descending indices and succeed cleanly
    const extra1 = new LinkPoint(10, 11);
    const extra2 = new LinkPoint(20, 21);
    src.push(extra1, extra2);
    sRep.captureChanges(7);
    dRep.applyDiff(sRep.buildDiff(6, 7, defaultFilter), makeApplyCtx());
    assert.equal(dst.length, 4);

    // Delete indices 0 and 2 simultaneously
    src.splice(2, 1);
    src.splice(0, 1);
    sRep.captureChanges(8);
    const delDiff = sRep.buildDiff(7, 8, defaultFilter) as any[];
    const delOp = delDiff.find((op) => op[0] === ArrayOp.BatchDelete);
    assert.ok(delOp);
    assert.deepEqual(delOp[1], [2, 0]); // strictly descending
    dRep.applyDiff(delDiff, makeApplyCtx());
    assert.deepEqual(
        dst.map((p) => [p.x, p.y]),
        src.map((p) => [p.x, p.y])
    );

    // Duplicate object reference must throw explicit error
    src.push(existing);
    assert.throws(() => {
        sRep.captureChanges(9);
    }, /LinkArrayReplicator requires unique object references/);
});

test('3-client multi-rate ACK + pruneHistory + mid-game join 300-round seeded fuzz for all array replicators', () => {
    @netClass('FuzzElem')
    class FuzzElem {
        @replicated() public a: number = 0;
        @replicated() public b: string = '';
        constructor(a = 0, b = '') {
            this.a = a;
            this.b = b;
        }
    }

    const rng = makeRng(20261214);
    const maxWindow = 20;

    // 1. SimpleArrayReplicator
    const sSimple: number[] = [];
    const sSimpleRep = new SimpleArrayReplicator(sSimple);
    // 2. StructArrayReplicator
    const sStruct: FuzzElem[] = [];
    const sStructRep = new StructArrayReplicator(sStruct, FuzzElem);
    // 3. LinkArrayReplicator
    const sLink: FuzzElem[] = [];
    const sLinkRep = new LinkArrayReplicator(sLink, FuzzElem);

    interface ClientState {
        name: string;
        ackEvery: number;
        joinAt: number;
        joined: boolean;
        ackVer: number;
        simple: number[];
        simpleRep: SimpleArrayReplicator;
        struct: FuzzElem[];
        structRep: StructArrayReplicator<FuzzElem>;
        link: FuzzElem[];
        linkRep: LinkArrayReplicator<FuzzElem>;
    }

    const makeClient = (name: string, ackEvery: number, joinAt: number): ClientState => {
        const simple: number[] = [];
        const struct: FuzzElem[] = [];
        const link: FuzzElem[] = [];
        return {
            name,
            ackEvery,
            joinAt,
            joined: joinAt === 0,
            ackVer: 0,
            simple,
            simpleRep: new SimpleArrayReplicator(simple),
            struct,
            structRep: new StructArrayReplicator(struct, FuzzElem),
            link,
            linkRep: new LinkArrayReplicator(link, FuzzElem),
        };
    };

    const clients: ClientState[] = [
        makeClient('fast', 1, 0),
        makeClient('medium', 4, 0),
        makeClient('lateJoinSlow', 12, 120),
    ];

    let nextId = 1;

    for (let ver = 1; ver <= 300; ver++) {
        // Mutate SimpleArray randomly
        const op1 = Math.floor(rng() * 4);
        if (op1 === 0 && sSimple.length < 12) {
            sSimple.push(Math.floor(rng() * 100) - 50);
        } else if (op1 === 1 && sSimple.length > 0) {
            sSimple.splice(Math.floor(rng() * sSimple.length), 1);
        } else if (op1 === 2 && sSimple.length > 0) {
            sSimple[Math.floor(rng() * sSimple.length)] = Math.floor(rng() * 200) - 100;
        } else if (op1 === 3 && rng() < 0.2) {
            sSimple.length = 0;
        }

        // Mutate StructArray randomly
        const op2 = Math.floor(rng() * 4);
        if (op2 === 0 && sStruct.length < 10) {
            sStruct.push(new FuzzElem(nextId++, `s${ver}`));
        } else if (op2 === 1 && sStruct.length > 0) {
            sStruct.pop();
        } else if (op2 === 2 && sStruct.length > 0) {
            const idx = Math.floor(rng() * sStruct.length);
            sStruct[idx].a = Math.floor(rng() * 500);
            if (rng() < 0.5) sStruct[idx].b = `u${ver}_${idx}`;
        } else if (op2 === 3 && sStruct.length > 0) {
            const idx = Math.floor(rng() * sStruct.length);
            sStruct[idx] = new FuzzElem(nextId++, `rep${ver}`);
        }

        // Mutate LinkArray randomly (insert, delete, move, mutate)
        const op3 = Math.floor(rng() * 5);
        if (op3 === 0 && sLink.length < 10) {
            const pos = Math.floor(rng() * (sLink.length + 1));
            sLink.splice(pos, 0, new FuzzElem(nextId++, `l${ver}`));
        } else if (op3 === 1 && sLink.length > 0) {
            const pos = Math.floor(rng() * sLink.length);
            sLink.splice(pos, 1);
        } else if (op3 === 2 && sLink.length >= 2) {
            const from = Math.floor(rng() * sLink.length);
            const to = Math.floor(rng() * sLink.length);
            const [item] = sLink.splice(from, 1);
            sLink.splice(to, 0, item);
        } else if (op3 === 3 && sLink.length > 0) {
            const idx = Math.floor(rng() * sLink.length);
            sLink[idx].a = Math.floor(rng() * 999);
            sLink[idx].b = `m${ver}`;
        } else if (op3 === 4 && sLink.length >= 3) {
            // Compound tick: delete + insert + mutate in a single tick
            sLink.splice(0, 1);
            sLink.splice(1, 0, new FuzzElem(nextId++, `c${ver}`));
            sLink[sLink.length - 1].a += 7;
        }

        sSimpleRep.captureChanges(ver);
        sStructRep.captureChanges(ver);
        sLinkRep.captureChanges(ver);

        // Sync clients at their respective ACK cadences
        for (const c of clients) {
            if (!c.joined) {
                if (ver === c.joinAt) {
                    c.joined = true;
                    c.simpleRep.applyDiff(sSimpleRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.structRep.applyDiff(sStructRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.linkRep.applyDiff(sLinkRep.buildFullSnapshot(defaultFilter), makeApplyCtx(true));
                    c.ackVer = ver;
                }
                continue;
            }
            if (ver % c.ackEvery === 0 || ver === 300) {
                const d1 = sSimpleRep.buildDiff(c.ackVer, ver, defaultFilter);
                const d2 = sStructRep.buildDiff(c.ackVer, ver, defaultFilter);
                const d3 = sLinkRep.buildDiff(c.ackVer, ver, defaultFilter);
                if (d1 !== null) c.simpleRep.applyDiff(d1, makeApplyCtx());
                if (d2 !== null) c.structRep.applyDiff(d2, makeApplyCtx());
                if (d3 !== null) c.linkRep.applyDiff(d3, makeApplyCtx());
                c.ackVer = ver;
            }
        }

        // Hard-window pruneHistory every 15 ticks
        if (ver % 15 === 0) {
            const pruneTo = Math.max(0, ver - maxWindow);
            sSimpleRep.pruneHistory(pruneTo);
            sStructRep.pruneHistory(pruneTo);
            sLinkRep.pruneHistory(pruneTo);

            assert.ok(sSimpleRep.getHistoryLength() <= maxWindow);
            assert.ok(sStructRep.getHistoryLength() <= maxWindow);
            assert.ok(sLinkRep.getHistoryLength() <= maxWindow);
        }
    }

    // Verify all 3 clients match server 100% deeply
    const snapStruct = sStruct.map((e) => ({ a: e.a, b: e.b }));
    const snapLink = sLink.map((e) => ({ a: e.a, b: e.b }));
    for (const c of clients) {
        assert.deepEqual(c.simple, sSimple, `${c.name} simple mismatch`);
        assert.deepEqual(
            c.struct.map((e) => ({ a: e.a, b: e.b })),
            snapStruct,
            `${c.name} struct mismatch`
        );
        assert.deepEqual(
            c.link.map((e) => ({ a: e.a, b: e.b })),
            snapLink,
            `${c.name} link mismatch`
        );
    }
});
