import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ApplyContext,
    DiffFilterContext,
    OnRepMeta,
    RepCond,
    RpcPolicy,
} from '../../assets/Script/sync/core/Types';
import { RpcMeta } from '../../assets/Script/sync/core/ClassRepLayout';
import { clientRpc, multicastRpc, netClass, replicated, serverRpc } from '../../assets/Script/sync/core/Decorators';
import { ObjectScannerReplicator } from '../../assets/Script/sync/core/ObjectScannerReplicator';
import { BinaryCodec } from '../../assets/Script/sync/core/codecs/BinaryCodec';
import { JsonCodec } from '../../assets/Script/sync/core/codecs/JsonCodec';
import {
    INetEntity,
    INetEntitySpawner,
    NetMode,
    NetRole,
    SpawnEntityDesc,
} from '../../assets/Script/sync/driver/INetEntity';
import { LoopbackHub } from '../../assets/Script/sync/driver/LoopbackTransport';
import { NetWorld } from '../../assets/Script/sync/driver/NetWorld';
import { ServerNetDriver } from '../../assets/Script/sync/driver/ServerNetDriver';
import { Grid2DAoiPolicy } from '../../assets/Script/sync/driver/AoiPolicy';
import { ClientChannelState } from '../../assets/Script/sync/driver/ClientActorChannel';
import { ClientNetDriver } from '../../assets/Script/sync/driver/ClientNetDriver';

@netClass('AsyncClientActorModel')
class AsyncClientActorModel {
    @replicated({ onRep: 'onRepHp' })
    public hp: number = 100;

    @replicated({ isEntityRef: true, onRep: 'onRepTarget' })
    public target: INetEntity | null = null;

    @replicated({ cond: RepCond.OwnerOnly, onRep: 'onRepSecret' })
    public secretGold: number = 0;

    public events: string[] = [];
    public onRepTargetCalls: Array<{ next: INetEntity | null; prev: INetEntity | null; meta: OnRepMeta }> = [];

    public onRepHp(newVal: number, oldVal: number, meta: OnRepMeta): void {
        this.events.push(`onRepHp:${oldVal}->${newVal}:init=${meta.isInitial}`);
    }

    public onRepTarget(newVal: INetEntity | null, prev: INetEntity | null, meta: OnRepMeta): void {
        this.onRepTargetCalls.push({ next: newVal, prev, meta });
        this.events.push(`onRepTarget:${newVal ? newVal.netId : 'null'}`);
    }

    public onRepSecret(newVal: number): void {
        this.events.push(`onRepSecret:${newVal}`);
    }

    @multicastRpc({ reliable: true })
    public playReliableEvent(tag: string): void {
        this.events.push(`reliableRpc:${tag}:hp=${this.hp}`);
    }

    @multicastRpc({ reliable: false })
    public playUnreliableFx(tag: string): void {
        this.events.push(`unreliableRpc:${tag}:hp=${this.hp}`);
    }

    @clientRpc({ reliable: true })
    public notifyOwner(code: number): void {
        this.events.push(`clientRpc:${code}`);
    }

    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public requestDamage(amount: number): void {
        this.hp -= amount;
    }
}

class TestNetEntity implements INetEntity {
    public netId: number = 0;
    public spawnEpoch: number = 1;
    public prefabKey: string;
    public parentNetId: number = 0;
    public ownerConnId: number = 0;
    public conditionEpoch: number = 1;
    public netRole: NetRole = NetRole.None;
    public pos: [number, number, number] = [0, 0, 0];

    public readonly model: AsyncClientActorModel;
    public readonly rep: ObjectScannerReplicator;
    public readonly instanceTag: string;
    public activated: boolean = false;
    public deactivated: boolean = false;
    public destroyed: boolean = false;
    public attachedParent: INetEntity | null = null;
    public roleChanges: Array<{ newRole: NetRole; oldRole: NetRole }> = [];

    constructor(prefabKey: string, instanceTag = '') {
        this.prefabKey = prefabKey;
        this.instanceTag = instanceTag;
        this.model = new AsyncClientActorModel();
        this.rep = new ObjectScannerReplicator(this.model);
    }

    public getWorldPosition(): [number, number, number] {
        return this.pos;
    }

    public captureChanges(currentVersion: number): boolean {
        return this.rep.captureChanges(currentVersion);
    }

    public buildFullSnapshot(ctx: DiffFilterContext): Record<number, any> | null {
        const snap = this.rep.buildFullSnapshot(ctx);
        return snap ? { 0: snap } : null;
    }

    public buildConditionSnapshot(cond: RepCond, ctx: DiffFilterContext): Record<number, any> | null {
        const snap = this.rep.buildFullSnapshot(ctx);
        if (!snap) return null;
        const layout = this.rep.getLayout();
        const filtered: Record<number, any> = {};
        let hasAny = false;
        for (const key of Object.keys(snap)) {
            const idx = Number(key);
            const meta = layout.getPropByIndex(idx);
            if (meta && meta.cond === cond) {
                filtered[idx] = snap[idx];
                hasAny = true;
            }
        }
        return hasAny ? { 0: filtered } : null;
    }

    public buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): Record<number, any> | null {
        const diff = this.rep.buildDiff(fromVersion, toVersion, ctx);
        return diff ? { 0: diff } : null;
    }

    public applyDiff(compDiffs: Record<number, any>, ctx: ApplyContext): void {
        if (compDiffs[0]) {
            this.rep.applyDiff(compDiffs[0], ctx);
        }
    }

    public pruneHistory(minAckVersion: number): void {
        this.rep.pruneHistory(minAckVersion);
    }

    public getLastChangeVersion(): number {
        return this.rep.getLastChangeVersion();
    }

    public getRpcMeta(compIndex: number, rpcIndex: number): RpcMeta | undefined {
        if (compIndex !== 0) return undefined;
        return this.rep.getLayout().getRpcByIndex(rpcIndex);
    }

    public invokeRpc(compIndex: number, rpcIndex: number, args: any[]): void {
        if (compIndex !== 0) return;
        const meta = this.rep.getLayout().getRpcByIndex(rpcIndex);
        if (!meta) return;
        (this.model as any)[meta.methodName](...args);
    }

    public onRoleChanged(newRole: NetRole, oldRole: NetRole): void {
        this.roleChanges.push({ newRole, oldRole });
    }
}

interface DeferredSpawn {
    desc: SpawnEntityDesc;
    entity: TestNetEntity;
    resolve: () => void;
    reject: (err: Error) => void;
}

/** Controllable async spawner allowing tests to resolve each prefab load in any arbitrary order. */
class MockAsyncSpawner implements INetEntitySpawner {
    public spawnCallCount: number = 0;
    public readonly spawnCalls: SpawnEntityDesc[] = [];
    public readonly pendingSpawns: DeferredSpawn[] = [];
    public readonly activatedEntities: TestNetEntity[] = [];
    public readonly deactivatedEntities: TestNetEntity[] = [];
    public readonly destroyedEntities: TestNetEntity[] = [];
    public readonly attachCalls: Array<{ child: TestNetEntity; parent: TestNetEntity }> = [];
    public readonly detachCalls: TestNetEntity[] = [];
    public readonly globalTimeline: string[] = [];

    private seq = 0;

    public spawnEntity(desc: SpawnEntityDesc): Promise<INetEntity> {
        this.spawnCallCount++;
        this.spawnCalls.push({ ...desc });
        const entity = new TestNetEntity(desc.prefabKey, `${desc.prefabKey}#${++this.seq}_e${desc.spawnEpoch}`);
        return new Promise<INetEntity>((resolve, reject) => {
            this.pendingSpawns.push({
                desc: { ...desc },
                entity,
                resolve: () => resolve(entity),
                reject,
            });
        });
    }

    public resolveFirst(predicate?: (d: DeferredSpawn) => boolean): DeferredSpawn {
        const idx = predicate ? this.pendingSpawns.findIndex(predicate) : 0;
        assert.ok(idx >= 0, 'Expected a matching pending spawn');
        const item = this.pendingSpawns.splice(idx, 1)[0];
        item.resolve();
        return item;
    }

    public attachToParent(child: INetEntity, parent: INetEntity): void {
        const c = child as TestNetEntity;
        const p = parent as TestNetEntity;
        c.attachedParent = p;
        this.attachCalls.push({ child: c, parent: p });
        this.globalTimeline.push(`attach:${c.prefabKey}->${p.prefabKey}`);
    }

    public detachFromParent(child: INetEntity): void {
        const c = child as TestNetEntity;
        c.attachedParent = null;
        this.detachCalls.push(c);
        this.globalTimeline.push(`detach:${c.prefabKey}`);
    }

    public activateEntity(entity: INetEntity): void {
        const e = entity as TestNetEntity;
        e.activated = true;
        this.activatedEntities.push(e);
        this.globalTimeline.push(`activate:${e.prefabKey}`);
    }

    public deactivateEntity(entity: INetEntity): void {
        const e = entity as TestNetEntity;
        e.deactivated = true;
        this.deactivatedEntities.push(e);
        this.globalTimeline.push(`deactivate:${e.prefabKey}`);
    }

    public destroyEntity(entity: INetEntity): void {
        const e = entity as TestNetEntity;
        e.destroyed = true;
        this.destroyedEntities.push(e);
        this.globalTimeline.push(`destroy:${e.instanceTag}`);
    }
}

async function flushMicrotasks(): Promise<void> {
    await new Promise<void>((r) => setImmediate(r));
}

async function setupServerClientPair(opts?: {
    aoiPolicy?: Grid2DAoiPolicy;
    useBinary?: boolean;
    latencyMs?: number;
    packetLossRate?: number;
}) {
    const hub = new LoopbackHub({
        latencyMs: opts?.latencyMs ?? 0,
        jitterMs: 0,
        packetLossRate: opts?.packetLossRate ?? 0,
        seed: 7,
    });
    await hub.server.start();

    const codec = opts?.useBinary ? new BinaryCodec() : new JsonCodec();
    const serverWorld = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 0 });
    const clientWorld = new NetWorld({ mode: NetMode.Client, worldIndex: 1 });
    const spawner = new MockAsyncSpawner();

    const serverDriver = new ServerNetDriver(serverWorld, hub.server, {
        codec,
        aoiPolicy: opts?.aoiPolicy,
    });
    const clientTransport = hub.createClient();
    const clientDriver = new ClientNetDriver(clientWorld, clientTransport, spawner, { codec });

    await clientDriver.connect();
    // Deliver Handshake + HandshakeAck (allowing for simulated ReliableOrdered retransmit delay)
    hub.advanceTime(Math.max(10, (opts?.latencyMs ?? 0) * 10));
    assert.equal(clientDriver.isHandshaked, true);
    assert.ok(clientDriver.localConnId > 0);

    return { hub, serverWorld, clientWorld, serverDriver, clientDriver, spawner };
}

test('Task 9 #1: concurrent spawn deduplication and strict ordered replay across 4 server ticks', async () => {
    const { hub, serverWorld, serverDriver, clientDriver, spawner } = await setupServerClientPair();

    const srvHero = new TestNetEntity('Hero');
    srvHero.model.hp = 100;
    const heroId = serverWorld.spawnServerEntity(srvHero, { ownerConnId: clientDriver.localConnId });

    const layout = srvHero.rep.getLayout();
    const reliableRpcIdx = layout.getRpcByName('playReliableEvent')!.rpcIndex;
    const unreliableRpcIdx = layout.getRpcByName('playUnreliableFx')!.rpcIndex;

    // Tick 1: SpawnOp arrives -> starts async load (not yet resolved)
    serverDriver.tick(50);
    hub.advanceTime(50);
    assert.equal(spawner.spawnCallCount, 1);
    assert.equal(clientDriver.getChannel(heroId)?.state, ClientChannelState.Spawning);

    // Tick 2: hp -> 80 + reliable RPC
    srvHero.model.hp = 80;
    serverDriver.queueReliableRpc(heroId, 'multicast', 0, reliableRpcIdx, ['tick2']);
    serverDriver.tick(50);
    hub.advanceTime(50);

    // Tick 3: hp -> 60 + unreliable FX RPC
    srvHero.model.hp = 60;
    serverDriver.queueUnreliableRpc(heroId, 'multicast', 0, unreliableRpcIdx, ['tick3']);
    serverDriver.tick(50);
    hub.advanceTime(50);

    // Tick 4: hp -> 40
    srvHero.model.hp = 40;
    serverDriver.tick(50);
    hub.advanceTime(50);

    // Still only 1 spawnEntity call despite 4 ticks of incoming frames!
    assert.equal(spawner.spawnCallCount, 1);

    // Now resolve the prefab load
    const spawned = spawner.resolveFirst();
    await flushMicrotasks();

    assert.equal(clientDriver.getChannel(heroId)?.state, ClientChannelState.Active);
    assert.equal(spawned.entity.activated, true);
    assert.equal(spawned.entity.model.hp, 40);

    // Verify strict replay ordering: initial OnReps -> Frame 2 Diff/OnRep -> Frame 2 RPC -> Frame 3 Diff/OnRep -> Frame 3 RPC -> Frame 4 Diff/OnRep
    assert.deepEqual(spawned.entity.model.events, [
        'onRepHp:100->100:init=true',
        'onRepSecret:0',
        'onRepTarget:null',
        'onRepHp:100->80:init=false',
        'reliableRpc:tick2:hp=80',
        'onRepHp:80->60:init=false',
        'unreliableRpc:tick3:hp=60',
        'onRepHp:60->40:init=false',
    ]);
});

test('Task 9 #2 (Spec P0-3): spawnEpoch discards stale slow async load without harming newer epoch Active entity', async () => {
    const aoi = new Grid2DAoiPolicy({ cellSize: 10, viewRadiusCells: 1 });
    const { hub, serverWorld, clientWorld, serverDriver, clientDriver, spawner } =
        await setupServerClientPair({ aoiPolicy: aoi });

    const player = new TestNetEntity('Player');
    player.pos = [0, 0, 0];
    serverWorld.spawnServerEntity(player, { ownerConnId: clientDriver.localConnId });

    const monster = new TestNetEntity('Monster');
    monster.pos = [3, 0, 3];
    const monsterId = serverWorld.spawnServerEntity(monster, { ownerConnId: 0 });

    // Tick 1: Monster enters AOI (epoch=1) -> starts slow load P1
    serverDriver.tick(50);
    hub.advanceTime(50);
    // Resolve Player immediately, leave Monster P1 pending
    spawner.resolveFirst((d) => d.desc.prefabKey === 'Player');
    await flushMicrotasks();
    assert.equal(spawner.pendingSpawns.length, 1);
    const slowP1 = spawner.pendingSpawns[0];
    assert.equal(slowP1.desc.netId, monsterId);
    assert.equal(slowP1.desc.spawnEpoch, 1);

    // Tick 2: Monster exits AOI -> DeactivateOp(epoch=1)
    monster.pos = [200, 0, 200];
    serverDriver.tick(50);
    hub.advanceTime(50);
    assert.equal(clientDriver.getChannel(monsterId)?.state, ClientChannelState.Dormant);

    // Tick 3: Monster re-enters AOI -> SpawnOp(epoch=2) -> starts fast load P2
    monster.pos = [2, 0, 2];
    monster.model.hp = 250;
    serverDriver.tick(50);
    hub.advanceTime(50);
    assert.equal(spawner.pendingSpawns.length, 2);

    // Resolve P2 (epoch=2) FIRST -> Active!
    const fastP2 = spawner.resolveFirst((d) => d.desc.spawnEpoch === 2);
    await flushMicrotasks();
    assert.equal(clientDriver.getChannel(monsterId)?.state, ClientChannelState.Active);
    assert.equal(clientWorld.packageMap.getEntity(monsterId), fastP2.entity);
    assert.equal(fastP2.entity.model.hp, 250);

    // NOW slow P1 (epoch=1) finally resolves -> MUST be discarded via destroyEntity, P2 untouched!
    spawner.resolveFirst((d) => d.desc.spawnEpoch === 1);
    await flushMicrotasks();

    assert.equal(slowP1.entity.destroyed, true);
    assert.equal(slowP1.entity.activated, false);
    assert.equal(fastP2.entity.destroyed, false);
    assert.equal(fastP2.entity.activated, true);
    assert.equal(clientDriver.getChannel(monsterId)?.state, ClientChannelState.Active);
    assert.equal(clientWorld.packageMap.getEntity(monsterId), fastP2.entity);
});

test('Task 9 #3 (Spec P1-1): child resolving before parent waits in Bound until parent is Bound and attached', async () => {
    const { hub, serverWorld, serverDriver, clientDriver, spawner } = await setupServerClientPair();

    const hero = new TestNetEntity('Hero');
    const heroId = serverWorld.spawnServerEntity(hero, { ownerConnId: clientDriver.localConnId });

    const weapon = new TestNetEntity('Weapon');
    weapon.model.hp = 50;
    const weaponId = serverWorld.spawnServerEntity(weapon, {
        ownerConnId: clientDriver.localConnId,
        parentNetId: heroId,
    });

    serverDriver.tick(50);
    hub.advanceTime(50);

    // Resolve Weapon BEFORE Hero
    const weaponSpawn = spawner.resolveFirst((d) => d.desc.netId === weaponId);
    await flushMicrotasks();

    // Weapon MUST stay in Bound (NOT activated, NO OnRep yet!)
    assert.equal(clientDriver.getChannel(weaponId)?.state, ClientChannelState.Bound);
    assert.equal(weaponSpawn.entity.activated, false);
    assert.equal(weaponSpawn.entity.model.events.length, 0);

    // Now resolve Hero
    const heroSpawn = spawner.resolveFirst((d) => d.desc.netId === heroId);
    await flushMicrotasks();

    assert.equal(clientDriver.getChannel(heroId)?.state, ClientChannelState.Active);
    assert.equal(clientDriver.getChannel(weaponId)?.state, ClientChannelState.Active);
    assert.equal(weaponSpawn.entity.attachedParent, heroSpawn.entity);
    assert.equal(weaponSpawn.entity.activated, true);
    assert.equal(weaponSpawn.entity.model.hp, 50);

    // Verify attachToParent happened BEFORE Weapon activation
    const attachIdx = spawner.globalTimeline.indexOf('attach:Weapon->Hero');
    const activateWeaponIdx = spawner.globalTimeline.indexOf('activate:Weapon');
    assert.ok(attachIdx >= 0 && activateWeaponIdx > attachIdx);
});

test('Task 9 #4 (Review Focus #5): circular A <-> B NetEntityRef in same spawn batch fires OnRep ONCE with real instance and zero fake null', async () => {
    const { hub, serverWorld, serverDriver, clientDriver, spawner } = await setupServerClientPair();

    const entityA = new TestNetEntity('ActorA');
    const entityB = new TestNetEntity('ActorB');
    const idA = serverWorld.spawnServerEntity(entityA);
    const idB = serverWorld.spawnServerEntity(entityB);

    // Establish circular references before initial spawn tick
    entityA.model.target = entityB;
    entityB.model.target = entityA;

    serverDriver.tick(50);
    hub.advanceTime(50);

    // Resolve A first while B is still loading (simulates B 50ms slower)
    const spawnA = spawner.resolveFirst((d) => d.desc.netId === idA);
    await flushMicrotasks();

    // A MUST wait in Bound for B (same spawn batch) — zero premature null OnRep!
    assert.equal(clientDriver.getChannel(idA)?.state, ClientChannelState.Bound);
    assert.equal(spawnA.entity.model.onRepTargetCalls.length, 0);

    // Resolve B 50ms later
    hub.advanceTime(50);
    const spawnB = spawner.resolveFirst((d) => d.desc.netId === idB);
    await flushMicrotasks();

    // Both are now Active and mutually bound!
    assert.equal(clientDriver.getChannel(idA)?.state, ClientChannelState.Active);
    assert.equal(clientDriver.getChannel(idB)?.state, ClientChannelState.Active);
    assert.equal(spawnA.entity.model.target, spawnB.entity);
    assert.equal(spawnB.entity.model.target, spawnA.entity);

    // Each onRepTarget fired EXACTLY ONCE with the real peer instance (no fake null notification)
    assert.equal(spawnA.entity.model.onRepTargetCalls.length, 1);
    assert.equal(spawnA.entity.model.onRepTargetCalls[0].next, spawnB.entity);
    assert.equal(spawnB.entity.model.onRepTargetCalls.length, 1);
    assert.equal(spawnB.entity.model.onRepTargetCalls[0].next, spawnA.entity);
});

test('Task 9 #5 (Review Focus #3): short-lived entity destroyed while Spawning and parent destroyed while child waits in Bound', async () => {
    const { hub, serverWorld, serverDriver, clientDriver, spawner } = await setupServerClientPair();

    // Part A: Short-lived entity Spawn -> Diff + RPC -> Destroy all before spawner resolves
    const ephem = new TestNetEntity('Bullet');
    const ephemId = serverWorld.spawnServerEntity(ephem);
    const reliableRpcIdx = ephem.rep.getLayout().getRpcByName('playReliableEvent')!.rpcIndex;

    serverDriver.tick(50);
    hub.advanceTime(50);

    ephem.model.hp = 1;
    serverDriver.queueReliableRpc(ephemId, 'multicast', 0, reliableRpcIdx, ['neverRun']);
    serverDriver.tick(50);
    hub.advanceTime(50);

    serverWorld.destroyServerEntity(ephemId);
    serverDriver.tick(50);
    hub.advanceTime(50);

    const ephemSpawn = spawner.resolveFirst((d) => d.desc.netId === ephemId);
    await flushMicrotasks();

    assert.equal(ephemSpawn.entity.destroyed, true);
    assert.equal(ephemSpawn.entity.activated, false);
    assert.equal(ephemSpawn.entity.model.events.length, 0);
    assert.equal(clientDriver.getChannel(ephemId), undefined);

    // Part B: Parent destroyed while still Spawning and Child already waiting in Bound
    const parent = new TestNetEntity('Parent');
    const parentId = serverWorld.spawnServerEntity(parent);
    const child = new TestNetEntity('Child');
    const childId = serverWorld.spawnServerEntity(child, { parentNetId: parentId });

    serverDriver.tick(50);
    hub.advanceTime(50);

    // Child resolves first -> waits in Bound on Parent
    const childSpawn = spawner.resolveFirst((d) => d.desc.netId === childId);
    await flushMicrotasks();
    assert.equal(clientDriver.getChannel(childId)?.state, ClientChannelState.Bound);

    // Parent is destroyed on server before ever resolving on client
    serverWorld.destroyServerEntity(parentId);
    serverDriver.tick(50);
    hub.advanceTime(50);

    // Late Parent resolution must be cleanly destroyed without throwing
    const parentSpawn = spawner.resolveFirst((d) => d.desc.netId === parentId);
    await flushMicrotasks();
    assert.equal(parentSpawn.entity.destroyed, true);
    assert.equal(parentSpawn.entity.activated, false);

    // Child is safely unblocked without NPE (no dangling reference to destroyed parent)
    assert.equal(childSpawn.entity.attachedParent, null);
    assert.equal(clientDriver.getChannel(childId)?.state, ClientChannelState.Active);
});

test('End-to-end ServerNetDriver + ClientNetDriver over BinaryCodec with Loopback weak network, setOwner, and @serverRpc', async () => {
    const { hub, serverWorld, clientWorld, serverDriver, clientDriver, spawner } =
        await setupServerClientPair({
            useBinary: true,
            latencyMs: 30,
            packetLossRate: 0.15,
        });

    const srvHero = new TestNetEntity('Hero');
    srvHero.model.hp = 100;
    srvHero.model.secretGold = 999;
    const heroId = serverWorld.spawnServerEntity(srvHero, { ownerConnId: 0 });

    const reqDamageIdx = srvHero.rep.getLayout().getRpcByName('requestDamage')!.rpcIndex;

    // Tick 1: spawn (non-owner initially)
    serverDriver.tick(50);
    hub.advanceTime(150);
    const clientHeroSpawn = spawner.resolveFirst((d) => d.desc.netId === heroId);
    await flushMicrotasks();

    const clientHero = clientHeroSpawn.entity;
    assert.equal(clientHero.netRole, NetRole.SimulatedProxy);
    assert.equal(clientHero.model.secretGold, 0); // OwnerOnly hidden initially

    // Transfer ownership to client -> OwnerOnly secretGold=999 arrives and role changes to AutonomousProxy
    serverWorld.setOwner(heroId, clientDriver.localConnId);
    serverDriver.tick(50);
    hub.advanceTime(200);

    assert.equal(clientHero.netRole, NetRole.AutonomousProxy);
    assert.equal(clientHero.model.secretGold, 999);
    assert.equal(clientHero.roleChanges.length, 1);
    assert.deepEqual(clientHero.roleChanges[0], {
        newRole: NetRole.AutonomousProxy,
        oldRole: NetRole.SimulatedProxy,
    });

    // Client sends reliable @serverRpc to deduct 25 HP; run ticks under 15% loss until synced
    clientDriver.sendServerRpc(heroId, 0, reqDamageIdx, true, [25]);
    for (let i = 0; i < 15; i++) {
        clientDriver.tick(50);
        hub.advanceTime(50);
        serverDriver.tick(50);
        hub.advanceTime(50);
    }

    assert.equal(srvHero.model.hp, 75);
    assert.equal(clientHero.model.hp, 75);
    assert.equal(clientWorld.packageMap.getEntity(heroId), clientHero);
});
