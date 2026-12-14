import test from 'node:test';
import assert from 'node:assert/strict';
import { netClass, replicated } from '../../assets/Script/sync/core/Decorators';
import { ApplyContext, OnRepMeta, RepCond } from '../../assets/Script/sync/core/Types';
import { ObjectScannerReplicator } from '../../assets/Script/sync/core/ObjectScannerReplicator';
import { ObjectTriggerReplicator } from '../../assets/Script/sync/core/ObjectTriggerReplicator';

function flushNotifies(ctx: ApplyContext): void {
    const list = ctx.pendingNotifies.splice(0, ctx.pendingNotifies.length);
    for (const fn of list) fn();
}

test('multi-consumer read-only idempotency with RepCond OwnerOnly / SkipOwner / InitialOnly', () => {
    @netClass('CondHero')
    class CondHero {
        @replicated()
        public hp: number = 100;

        @replicated({ cond: RepCond.OwnerOnly })
        public gold: number = 50;

        @replicated({ cond: RepCond.SkipOwner })
        public remoteX: number = 1;

        @replicated({ cond: RepCond.InitialOnly })
        public heroId: string = 'archer';
    }

    const src = new CondHero();
    const rep = new ObjectScannerReplicator(src);

    src.hp = 80;
    src.gold = 999;
    src.remoteX = 42;
    src.heroId = 'mage';
    assert.equal(rep.captureChanges(1), true);

    const ownerDiff1 = rep.buildDiff(0, 1, { isInitial: false, isOwner: true });
    const ownerDiff2 = rep.buildDiff(0, 1, { isInitial: false, isOwner: true });
    const otherDiff1 = rep.buildDiff(0, 1, { isInitial: false, isOwner: false });
    const otherDiff2 = rep.buildDiff(0, 1, { isInitial: false, isOwner: false });

    assert.deepEqual(ownerDiff1, ownerDiff2);
    assert.deepEqual(otherDiff1, otherDiff2);

    // Apply to owner client and non-owner client
    const ownerDst = new CondHero();
    const otherDst = new CondHero();
    const ownerRep = new ObjectScannerReplicator(ownerDst);
    const otherRep = new ObjectScannerReplicator(otherDst);

    ownerRep.applyDiff(ownerDiff1, { isInitial: false, isResetFull: false, pendingNotifies: [] });
    otherRep.applyDiff(otherDiff1, { isInitial: false, isResetFull: false, pendingNotifies: [] });

    // Owner sees hp & gold, NOT remoteX or InitialOnly heroId (since isInitial=false)
    assert.equal(ownerDst.hp, 80);
    assert.equal(ownerDst.gold, 999);
    assert.equal(ownerDst.remoteX, 1);
    assert.equal(ownerDst.heroId, 'archer');

    // Non-owner sees hp & remoteX, NOT gold
    assert.equal(otherDst.hp, 80);
    assert.equal(otherDst.gold, 50);
    assert.equal(otherDst.remoteX, 42);
    assert.equal(otherDst.heroId, 'archer');

    // Full snapshot with isInitial=true includes heroId
    const initOwnerSnap = rep.buildFullSnapshot({ isInitial: true, isOwner: true });
    const freshOwner = new CondHero();
    new ObjectScannerReplicator(freshOwner).applyDiff(initOwnerSnap, {
        isInitial: true,
        isResetFull: false,
        pendingNotifies: [],
    });
    assert.equal(freshOwner.heroId, 'mage');
    assert.equal(freshOwner.gold, 999);
    assert.equal(freshOwner.remoteX, 1);
});

test('falsy transitions (0, false, empty string) sync accurately and NaN does not stay permanently dirty', () => {
    @netClass('FalsyModel')
    class FalsyModel {
        @replicated() public count: number = 10;
        @replicated() public flag: boolean = true;
        @replicated() public title: string = 'init';
        @replicated() public weird: number = Number.NaN;
    }

    const src = new FalsyModel();
    const dst = new FalsyModel();
    const srcRep = new ObjectScannerReplicator(src);
    const dstRep = new ObjectScannerReplicator(dst);

    src.count = 0;
    src.flag = false;
    src.title = '';
    assert.equal(srcRep.captureChanges(1), true);
    const diff = srcRep.buildDiff(0, 1, { isInitial: false, isOwner: true });
    assert.notEqual(diff, null);
    assert.equal(Object.keys(diff!).length, 3);

    const ctx: ApplyContext = { isInitial: false, isResetFull: false, pendingNotifies: [] };
    dstRep.applyDiff(diff, ctx);
    assert.equal(dst.count, 0);
    assert.equal(dst.flag, false);
    assert.equal(dst.title, '');

    // Next tick with unchanged NaN must NOT be dirty
    assert.equal(srcRep.captureChanges(2), false);
    assert.equal(srcRep.buildDiff(1, 2, { isInitial: false, isOwner: true }), null);
});

test('batched OnRep sees all sibling properties updated in the same frame atomically', () => {
    const events: Array<{ field: string; newVal: number; oldVal: number; seenHp: number; seenMaxHp: number; meta: OnRepMeta }> = [];

    @netClass('BatchedOnRepActor')
    class BatchedOnRepActor {
        @replicated({ onRep: 'onRepHp' })
        public hp: number = 100;

        @replicated({ onRep: 'onRepMaxHp' })
        public maxHp: number = 100;

        public onRepHp(newVal: number, oldVal: number, meta: OnRepMeta): void {
            events.push({ field: 'hp', newVal, oldVal, seenHp: this.hp, seenMaxHp: this.maxHp, meta });
        }

        public onRepMaxHp(newVal: number, oldVal: number, meta: OnRepMeta): void {
            events.push({ field: 'maxHp', newVal, oldVal, seenHp: this.hp, seenMaxHp: this.maxHp, meta });
        }
    }

    const src = new BatchedOnRepActor();
    const dst = new BatchedOnRepActor();
    const srcRep = new ObjectScannerReplicator(src);
    const dstRep = new ObjectScannerReplicator(dst);

    src.hp = 50;
    src.maxHp = 200;
    srcRep.captureChanges(1);
    const diff = srcRep.buildDiff(0, 1, { isInitial: false, isOwner: true });

    const ctx: ApplyContext = { isInitial: false, isResetFull: false, pendingNotifies: [] };
    dstRep.applyDiff(diff, ctx);
    // Nothing fired yet until pendingNotifies is flushed
    assert.equal(events.length, 0);
    flushNotifies(ctx);

    assert.equal(events.length, 2);
    const hpEvt = events.find((e) => e.field === 'hp')!;
    assert.equal(hpEvt.newVal, 50);
    assert.equal(hpEvt.oldVal, 100);
    assert.equal(hpEvt.seenMaxHp, 200);
    assert.equal(hpEvt.meta.isInitial, false);
    assert.equal(hpEvt.meta.isResetFull, false);
});

test('ResetFull deduplicates OnRep notifications for unchanged fields', () => {
    const notified: string[] = [];

    @netClass('ResetDedupActor')
    class ResetDedupActor {
        @replicated({ onRep: 'onA' }) public a: number = 1;
        @replicated({ onRep: 'onB' }) public b: string = 'same';
        @replicated({ onRep: 'onC' }) public c: boolean = true;

        public onA(n: number, o: number, meta: OnRepMeta): void {
            notified.push(`a:${o}->${n}:reset=${meta.isResetFull}`);
        }
        public onB(n: string, o: string, meta: OnRepMeta): void {
            notified.push(`b:${o}->${n}:reset=${meta.isResetFull}`);
        }
        public onC(n: boolean, o: boolean, meta: OnRepMeta): void {
            notified.push(`c:${o}->${n}:reset=${meta.isResetFull}`);
        }
    }

    const src = new ResetDedupActor();
    const dst = new ResetDedupActor();
    src.a = 99;
    // b and c remain unchanged ('same' and true)

    const srcRep = new ObjectScannerReplicator(src);
    const dstRep = new ObjectScannerReplicator(dst);
    srcRep.captureChanges(1);

    const fullSnap = srcRep.buildFullSnapshot({ isInitial: false, isOwner: true });
    const ctx: ApplyContext = { isInitial: false, isResetFull: true, pendingNotifies: [] };
    dstRep.applyDiff(fullSnap, ctx);
    flushNotifies(ctx);

    assert.deepEqual(notified, ['a:1->99:reset=true']);
});

test('isEntityRef resolves entity to netId on server and binds netId back to entity on client', () => {
    const targetEvents: Array<{ next: any; prev: any }> = [];

    @netClass('RefActor')
    class RefActor {
        @replicated({ isEntityRef: true, onRep: 'onTargetRep' })
        public target: any = null;

        public onTargetRep(next: any, prev: any): void {
            targetEvents.push({ next, prev });
        }
    }

    const serverEnemy = { netId: 10005, name: 'Boss' };
    const clientEnemy = { netId: 10005, name: 'ClientBoss' };

    const src = new RefActor();
    const dst = new RefActor();
    const srcRep = new ObjectScannerReplicator(src);
    const dstRep = new ObjectScannerReplicator(dst);

    src.target = serverEnemy;
    assert.equal(srcRep.captureChanges(1), true);

    const diff = srcRep.buildDiff(0, 1, {
        isInitial: false,
        isOwner: true,
        resolveEntityToNetId: (obj) => obj?.netId ?? 0,
    });
    assert.deepEqual(diff, { 0: 10005 });

    const ctx: ApplyContext = {
        isInitial: false,
        isResetFull: false,
        pendingNotifies: [],
        bindNetIdToProperty: (netId, assign) => {
            assign(netId === 10005 ? clientEnemy : null);
        },
    };
    dstRep.applyDiff(diff, ctx);
    flushNotifies(ctx);

    assert.equal(dst.target, clientEnemy);
    assert.equal(targetEvents.length, 1);
    assert.equal(targetEvents[0].next, clientEnemy);
    assert.equal(targetEvents[0].prev, null);
});

test('ObjectTriggerReplicator safely handles primitives and nested objects without TypeError', () => {
    @netClass('TriggerSub')
    class TriggerSub {
        @replicated() public score: number = 1;
    }

    @netClass('TriggerModel')
    class TriggerModel {
        @replicated() public num: number = 5;
        @replicated() public text: string = 'hello';
        @replicated() public ok: boolean = true;
        @replicated({ precision: 0.1 }) public coord: number = 1.0;
        @replicated() public sub: TriggerSub = new TriggerSub();
    }

    const src = new TriggerModel();
    const dst = new TriggerModel();
    const srcRep = new ObjectTriggerReplicator(src);
    const dstRep = new ObjectTriggerReplicator(dst);

    // No changes yet
    assert.equal(srcRep.captureChanges(1), false);

    // Mutate primitives including falsy transitions and nested object
    src.num = 0;
    src.text = '';
    src.ok = false;
    src.coord = 1.02; // quantizes to 1.0 (unchanged!)
    src.sub.score = 77;

    assert.equal(srcRep.captureChanges(2), true);
    const diff = srcRep.buildDiff(1, 2, { isInitial: false, isOwner: true });
    assert.notEqual(diff, null);

    const ctx: ApplyContext = { isInitial: false, isResetFull: false, pendingNotifies: [] };
    dstRep.applyDiff(diff, ctx);
    flushNotifies(ctx);

    assert.equal(dst.num, 0);
    assert.equal(dst.text, '');
    assert.equal(dst.ok, false);
    assert.equal(dst.coord, 1.0);
    assert.equal(dst.sub.score, 77);

    // Next tick unchanged -> false
    assert.equal(srcRep.captureChanges(3), false);

    // Precision boundary change: 1.0 -> 1.26 -> 1.3
    src.coord = 1.26;
    assert.equal(srcRep.captureChanges(4), true);
    const diff4 = srcRep.buildDiff(3, 4, { isInitial: false, isOwner: true });
    dstRep.applyDiff(diff4, { isInitial: false, isResetFull: false, pendingNotifies: [] });
    assert.ok(Math.abs(dst.coord - 1.3) < 1e-9);
});
