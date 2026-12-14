import test from 'node:test';
import assert from 'node:assert/strict';
import { Color, Node, Prefab, Quat, resources, Vec2, Vec3, _decorator } from 'cc';
import {
    ContainerKind,
    RepCond,
    RpcPolicy,
} from '../../assets/Script/sync/core/Types';
import {
    clientRpc,
    multicastRpc,
    netClass,
    replicated,
    serverRpc,
} from '../../assets/Script/sync/core/Decorators';
import { TypeRegistry } from '../../assets/Script/sync/core/TypeRegistry';
import { NetMode, NetRole } from '../../assets/Script/sync/driver/INetEntity';
import { LoopbackHub } from '../../assets/Script/sync/driver/LoopbackTransport';
import { NetWorld } from '../../assets/Script/sync/driver/NetWorld';
import { ServerNetDriver } from '../../assets/Script/sync/driver/ServerNetDriver';
import { ClientNetDriver } from '../../assets/Script/sync/driver/ClientNetDriver';
import {
    CCColorReplicator,
    CCQuatReplicator,
    CCVec2Replicator,
    CCVec3Replicator,
    registerCocosTypes,
} from '../../assets/Script/sync/cocos/CocosTypeAdapters';
import { EntityReplicator } from '../../assets/Script/sync/cocos/EntityReplicator';
import { NetBehavior } from '../../assets/Script/sync/cocos/NetBehavior';
import { NetIdentity } from '../../assets/Script/sync/cocos/NetIdentity';
import { CocosPrefabSpawner } from '../../assets/Script/sync/cocos/CocosPrefabSpawner';

const { ccclass } = _decorator;

async function flushMicrotasks(rounds = 6): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

@ccclass('E2ESubPart')
@netClass('E2ESubPart')
class SubPartBehavior extends NetBehavior {
    @replicated()
    public partLabel: string = 'init';

    @replicated()
    public charge: number = 0;
}

@ccclass('E2EWeaponSync')
@netClass('E2EWeaponSync')
class WeaponSyncBehavior extends NetBehavior {
    @replicated()
    public weaponDamage: number = 25;
}

@ccclass('E2EHeroCombat')
@netClass('E2EHeroCombat')
class HeroCombatBehavior extends NetBehavior {
    @replicated({ onRep: 'onRepAmmo' })
    public ammo: number = 30;

    @replicated({ cond: RepCond.OwnerOnly })
    public secretGold: number = 777;

    @replicated({ cond: RepCond.SkipOwner })
    public simulatedHint: number = 42;

    @replicated()
    public aimOffset: Vec3 = new Vec3(0, 0, 0);

    @replicated()
    public lookQuat: Quat = new Quat(0, 0, 0, 1);

    @replicated()
    public tint: Color = new Color(255, 255, 255, 255);

    @replicated({ container: ContainerKind.Array, elementType: Number })
    public cooldowns: number[] = [0, 0];

    public eventLog: string[] = [];
    public roleTransitions: Array<{ newRole: NetRole; oldRole: NetRole }> = [];
    public netStartedCount: number = 0;
    public serverFireCalls: number = 0;
    public clientHitNotices: number[] = [];

    public override onNetStart(): void {
        this.netStartedCount += 1;
    }

    public override onRoleChanged(newRole: NetRole, oldRole: NetRole): void {
        this.roleTransitions.push({ newRole, oldRole });
    }

    protected onRepAmmo(newVal: number, oldVal: number): void {
        this.eventLog.push(`OnRep:ammo:${oldVal}->${newVal}`);
    }

    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public requestFire(cost: number): void {
        this.serverFireCalls += 1;
        this.ammo -= cost;
        this.playFireFx(cost);
        this.notifyLocalHit(cost * 10);
    }

    @multicastRpc({ reliable: false })
    public playFireFx(cost: number): void {
        if (this.isDedicatedServer) return;
        this.eventLog.push(`Multicast:fire:${cost}:ammo=${this.ammo}`);
    }

    @clientRpc({ reliable: true })
    public notifyLocalHit(damage: number): void {
        if (this.isDedicatedServer) return;
        this.clientHitNotices.push(damage);
        this.eventLog.push(`ClientRpc:hit:${damage}`);
    }
}

function buildHeroNode(includeClientOnlyVfx: boolean): Node {
    const hero = new Node('Hero');
    hero.addComponent(NetIdentity);
    hero.addComponent(HeroCombatBehavior);

    if (includeClientOnlyVfx) {
        const vfx = new Node('ClientOnlyVFX');
        const vfxChild = new Node('Particles');
        vfx.addChild(vfxChild);
        hero.addChild(vfx);
    }

    // Two duplicate sibling nodes named 'Mount'
    const mountA = new Node('Mount');
    mountA.addComponent(SubPartBehavior);
    hero.addChild(mountA);

    if (includeClientOnlyVfx) {
        // Another client-only node placed BETWEEN the two Mount siblings!
        const hud = new Node('ClientOnlyHUD');
        hero.addChild(hud);
    }

    const mountB = new Node('Mount');
    mountB.addComponent(SubPartBehavior);
    hero.addChild(mountB);

    // Nested child node carrying its own NetIdentity -> MUST be truncated!
    const sword = new Node('Sword');
    sword.addComponent(NetIdentity);
    sword.addComponent(WeaponSyncBehavior);
    hero.addChild(sword);

    return hero;
}

test('CocosTypeAdapters are multi-consumer read-only safe and registerCocosTypes is idempotent', () => {
    const registry = new TypeRegistry();
    registerCocosTypes(registry);
    registerCocosTypes(registry); // idempotent

    assert.equal(registry.has(Vec2), true);
    assert.equal(registry.has(Vec3), true);
    assert.equal(registry.has(Quat), true);
    assert.equal(registry.has(Color), true);

    const v2 = new Vec2(1, 2);
    const r2 = new CCVec2Replicator(v2);
    v2.set(5, 6);
    assert.equal(r2.captureChanges(1), true);
    const filter = { isInitial: false, isOwner: true };
    const diffA = r2.buildDiff(0, 1, filter);
    const diffB = r2.buildDiff(0, 1, filter);
    assert.deepEqual(diffA, [5, 6]);
    assert.deepEqual(diffB, [5, 6]);
    assert.equal(r2.captureChanges(2), false);

    const v3 = new Vec3(0, 0, 0);
    const r3 = new CCVec3Replicator(v3);
    v3.set(1, 2, 3);
    assert.equal(r3.captureChanges(1), true);
    // Two independent consumers must both get [1, 2, 3]
    assert.deepEqual(r3.buildDiff(0, 1, filter), [1, 2, 3]);
    assert.deepEqual(r3.buildDiff(0, 1, filter), [1, 2, 3]);
    assert.equal(r3.buildDiff(1, 2, filter), null);

    // NaN must not stay permanently dirty
    v3.set(Number.NaN, 2, 3);
    assert.equal(r3.captureChanges(2), true);
    assert.equal(r3.captureChanges(3), false);

    const q = new Quat(0, 0, 0, 1);
    const rq = new CCQuatReplicator(q);
    q.set(0, 0.707, 0, 0.707);
    assert.equal(rq.captureChanges(1), true);
    assert.deepEqual(rq.buildDiff(0, 1, filter), [0, 0.707, 0, 0.707]);
    assert.deepEqual(rq.buildDiff(0, 1, filter), [0, 0.707, 0, 0.707]);

    const c = new Color(10, 20, 30, 255);
    const rc = new CCColorReplicator(c);
    c.set(200, 100, 50, 128);
    assert.equal(rc.captureChanges(1), true);
    assert.deepEqual(rc.buildDiff(0, 1, filter), [200, 100, 50, 128]);
    assert.deepEqual(rc.buildDiff(0, 1, filter), [200, 100, 50, 128]);
});

test('EntityReplicator truncates nested NetIdentity and keeps deterministic compIndex despite duplicate sibling names and client-only VFX nodes', () => {
    const serverHero = buildHeroNode(false);
    const clientHero = buildHeroNode(true);

    const serverRep = new EntityReplicator(serverHero, serverHero.getComponent(NetIdentity)!);
    const clientRep = new EntityReplicator(clientHero, clientHero.getComponent(NetIdentity)!);

    // Should contain HeroCombat + Mount[0].SubPart + Mount[1].SubPart = 3 components (NOT Sword.WeaponSync!)
    assert.equal(serverRep.getEntries().length, 3);
    assert.equal(clientRep.getEntries().length, 3);

    const serverKeys = serverRep.getEntries().map((e) => e.anchorKey);
    const clientKeys = clientRep.getEntries().map((e) => e.anchorKey);
    assert.deepEqual(serverKeys, clientKeys);
    assert.equal(serverRep.layoutHash, clientRep.layoutHash);

    // Verify Sword's WeaponSyncBehavior was NOT scanned into Hero's EntityReplicator
    const swordComp = serverHero.getChildByName('Sword')!.getComponent(WeaponSyncBehavior)!;
    assert.equal(serverRep.getCompIndex(swordComp), -1);

    // Mutate the two duplicate 'Mount' SubParts differently and verify they sync to the exact right Mount on client
    const serverMounts = serverHero.children.filter((c) => c.name === 'Mount');
    const clientMounts = clientHero.children.filter((c) => c.name === 'Mount');
    serverMounts[0].getComponent(SubPartBehavior)!.partLabel = 'LeftShoulder';
    serverMounts[0].getComponent(SubPartBehavior)!.charge = 11;
    serverMounts[1].getComponent(SubPartBehavior)!.partLabel = 'RightShoulder';
    serverMounts[1].getComponent(SubPartBehavior)!.charge = 22;

    assert.equal(serverRep.captureChanges(1), true);
    const diff = serverRep.buildDiff(0, 1, { isInitial: false, isOwner: true });
    assert.notEqual(diff, null);

    const ctx = { isInitial: false, isResetFull: false, pendingNotifies: [] as Array<() => void> };
    clientRep.applyDiff(diff!, ctx);

    assert.equal(clientMounts[0].getComponent(SubPartBehavior)!.partLabel, 'LeftShoulder');
    assert.equal(clientMounts[0].getComponent(SubPartBehavior)!.charge, 11);
    assert.equal(clientMounts[1].getComponent(SubPartBehavior)!.partLabel, 'RightShoulder');
    assert.equal(clientMounts[1].getComponent(SubPartBehavior)!.charge, 22);
});

test('End-to-end 1 Server + 2 Clients over LoopbackHub(40ms, 10% loss): CCVec3 multi-client, NetRole setOwner, RPC auth & ApplyDiff->OnRep->RPC order', async () => {
    registerCocosTypes();

    const hub = new LoopbackHub({ latencyMs: 40, jitterMs: 0, packetLossRate: 0.1, seed: 2026 });

    const serverWorld = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 0 });
    const client1World = new NetWorld({ mode: NetMode.Client, worldIndex: 1 });
    const client2World = new NetWorld({ mode: NetMode.Client, worldIndex: 2 });

    const serverRoot = new Node('ServerRoot');
    const client1Root = new Node('Client1Root');
    const client2Root = new Node('Client2Root');

    const heroPrefab = new Prefab('Hero', () => buildHeroNode(true));
    const loader = async (key: string) => {
        if (key === 'prefabs/Hero') return heroPrefab;
        throw new Error(`Unknown prefab: ${key}`);
    };

    const serverDriver = new ServerNetDriver(serverWorld, hub.server, {
        inFlightResendTicks: 2,
    });
    const spawner1 = new CocosPrefabSpawner(client1Root, loader);
    const spawner2 = new CocosPrefabSpawner(client2Root, loader);
    const client1Driver = new ClientNetDriver(client1World, hub.createClient(), spawner1);
    const client2Driver = new ClientNetDriver(client2World, hub.createClient(), spawner2);

    await hub.server.start();
    await client1Driver.connect();
    await client2Driver.connect();

    const stepAll = async (ticks: number, dtMs = 50) => {
        for (let i = 0; i < ticks; i++) {
            hub.advanceTime(dtMs);
            await flushMicrotasks();
            serverDriver.tick(dtMs);
            client1Driver.tick(dtMs);
            client2Driver.tick(dtMs);
            hub.advanceTime(0);
            await flushMicrotasks();
        }
    };

    // Complete handshake
    await stepAll(4);
    assert.equal(client1Driver.isHandshaked, true);
    assert.equal(client2Driver.isHandshaked, true);
    const conn1 = client1Driver.localConnId;
    const conn2 = client2Driver.localConnId;
    assert.ok(conn1 > 0 && conn2 > 0 && conn1 !== conn2);

    // Spawn Hero on server (initially unowned)
    const serverHeroNode = buildHeroNode(false);
    serverRoot.addChild(serverHeroNode);
    serverHeroNode.setWorldPosition(12, 0, -5);
    const serverHeroId = serverHeroNode.getComponent(NetIdentity)!;
    const heroNetId = serverWorld.spawnServerEntity(serverHeroId, {
        prefabKey: 'prefabs/Hero',
        ownerConnId: 0,
    });
    const serverCombat = serverHeroNode.getComponent(HeroCombatBehavior)!;
    assert.equal(serverCombat.hasAuthority, true);
    assert.equal(serverCombat.isDedicatedServer, true);
    assert.equal(serverCombat.netStartedCount, 1);

    // Let spawn reach both clients
    await stepAll(6);

    const c1Hero = client1World.getEntity(heroNetId) as NetIdentity | null;
    const c2Hero = client2World.getEntity(heroNetId) as NetIdentity | null;
    assert.ok(c1Hero && c2Hero, 'Both clients should have spawned Hero');
    assert.equal(c1Hero.node.active, true);
    assert.equal(c2Hero.node.active, true);

    // Verify worldOriginOffset spatial isolation: logical world pos matches (12, 0, -5) while node.worldPosition is offset by worldIndex * 5000
    assert.deepEqual(c1Hero.getWorldPosition(), [12, 0, -5]);
    assert.equal(c1Hero.node.worldPosition.x, 5000 + 12);
    assert.deepEqual(c2Hero.getWorldPosition(), [12, 0, -5]);
    assert.equal(c2Hero.node.worldPosition.x, 10000 + 12);

    const c1Combat = c1Hero.node.getComponent(HeroCombatBehavior)!;
    const c2Combat = c2Hero.node.getComponent(HeroCombatBehavior)!;
    assert.equal(c1Combat.isSimulated, true);
    assert.equal(c2Combat.isSimulated, true);
    assert.equal(c1Combat.netStartedCount, 1);
    assert.equal(c2Combat.netStartedCount, 1);

    // 1. Multi-client CCVec3Replicator + Quat + Color update
    serverCombat.aimOffset.set(1, 2, 3);
    serverCombat.lookQuat.set(0, 0.5, 0, 0.866);
    serverCombat.tint.set(10, 20, 30, 255);
    await stepAll(12);

    assert.equal(c1Combat.aimOffset.equals(new Vec3(1, 2, 3)), true);
    assert.equal(c2Combat.aimOffset.equals(new Vec3(1, 2, 3)), true);
    assert.equal(c1Combat.lookQuat.equals(new Quat(0, 0.5, 0, 0.866)), true);
    assert.equal(c2Combat.lookQuat.equals(new Quat(0, 0.5, 0, 0.866)), true);
    assert.equal(c1Combat.tint.equals(new Color(10, 20, 30, 255)), true);
    assert.equal(c2Combat.tint.equals(new Color(10, 20, 30, 255)), true);

    // 2. Dynamic setOwner(heroNetId, conn1) -> NetRole transitions & OwnerOnly catch-up
    serverCombat.secretGold = 999;
    serverWorld.setOwner(heroNetId, conn1);
    await stepAll(6);

    assert.equal(c1Combat.isLocalPlayer, true);
    assert.equal(c1Combat.isSimulated, false);
    assert.equal(c1Combat.secretGold, 999);
    assert.equal(c2Combat.isLocalPlayer, false);
    assert.equal(c2Combat.isSimulated, true);
    assert.equal(c2Combat.secretGold, 777); // never received OwnerOnly field
    assert.equal(c1Combat.roleTransitions.length, 1);
    assert.deepEqual(c1Combat.roleTransitions[0], {
        newRole: NetRole.AutonomousProxy,
        oldRole: NetRole.SimulatedProxy,
    });

    // 3. Unauthorized @serverRpc from Client 2 MUST be rejected both client-side and server-side
    c2Combat.requestFire(5); // rejected at client RpcInterceptor
    // Also attempt raw forged upstream RPC bypassing client interceptor -> rejected at server!
    client2Driver.sendServerRpc(heroNetId, c2Combat.compIndex, 0, true, [5]);
    await stepAll(6);
    assert.equal(serverCombat.serverFireCalls, 0);
    assert.equal(serverCombat.ammo, 30);

    // 4. Authorized @serverRpc from Client 1 -> mutates ammo + emits @multicastRpc & @clientRpc
    // Disable packet loss momentarily so the single unreliable multicast RPC is guaranteed delivered to check strict ApplyDiff->OnRep->RPC ordering
    hub.setSimConfig({ packetLossRate: 0 });
    c1Combat.eventLog.length = 0;
    c2Combat.eventLog.length = 0;

    c1Combat.requestFire(10);
    await stepAll(8);

    assert.equal(serverCombat.serverFireCalls, 1);
    assert.equal(serverCombat.ammo, 20);
    assert.equal(c1Combat.ammo, 20);
    assert.equal(c2Combat.ammo, 20);

    // Client 1 receives OnRep BEFORE Multicast, and Multicast reads ammo === 20; also receives @clientRpc notifyLocalHit(100)
    const c1OnRepIdx = c1Combat.eventLog.indexOf('OnRep:ammo:30->20');
    const c1MulticastIdx = c1Combat.eventLog.indexOf('Multicast:fire:10:ammo=20');
    assert.ok(c1OnRepIdx >= 0, `Expected OnRep on client1, got: ${JSON.stringify(c1Combat.eventLog)}`);
    assert.ok(c1MulticastIdx >= 0, `Expected Multicast on client1, got: ${JSON.stringify(c1Combat.eventLog)}`);
    assert.ok(c1OnRepIdx < c1MulticastIdx, `OnRep must precede Multicast RPC: ${JSON.stringify(c1Combat.eventLog)}`);
    assert.deepEqual(c1Combat.clientHitNotices, [100]);

    // Client 2 receives OnRep BEFORE Multicast with ammo === 20, and does NOT receive @clientRpc
    const c2OnRepIdx = c2Combat.eventLog.indexOf('OnRep:ammo:30->20');
    const c2MulticastIdx = c2Combat.eventLog.indexOf('Multicast:fire:10:ammo=20');
    assert.ok(c2OnRepIdx >= 0, `Expected OnRep on client2, got: ${JSON.stringify(c2Combat.eventLog)}`);
    assert.ok(c2MulticastIdx >= 0, `Expected Multicast on client2, got: ${JSON.stringify(c2Combat.eventLog)}`);
    assert.ok(c2OnRepIdx < c2MulticastIdx, `OnRep must precede Multicast RPC: ${JSON.stringify(c2Combat.eventLog)}`);
    assert.deepEqual(c2Combat.clientHitNotices, []);
});

test('Child NetIdentity attaches via parentNetId, CocosPrefabSpawner resources.load works, and ListenServer executes local RPCs', async () => {
    registerCocosTypes();
    resources.clear();

    const buildWeaponNode = () => {
        const w = new Node('DetachedSword');
        w.addComponent(NetIdentity);
        w.addComponent(WeaponSyncBehavior);
        return w;
    };
    resources.register('prefabs/HeroRes', new Prefab('HeroRes', () => buildHeroNode(true)));
    resources.register('prefabs/WeaponRes', new Prefab('WeaponRes', buildWeaponNode));

    const hub = new LoopbackHub({ latencyMs: 10, jitterMs: 0, packetLossRate: 0, seed: 99 });
    const listenWorld = new NetWorld({ mode: NetMode.ListenServer, worldIndex: 0 });
    const clientWorld = new NetWorld({ mode: NetMode.Client, worldIndex: 1 });

    const serverRoot = new Node('ListenRoot');
    const clientRoot = new Node('ClientRoot');

    const serverDriver = new ServerNetDriver(listenWorld, hub.server);
    // Use default resources.load spawner (no customLoader)
    const clientSpawner = new CocosPrefabSpawner(clientRoot);
    const clientDriver = new ClientNetDriver(clientWorld, hub.createClient(), clientSpawner);

    await hub.server.start();
    await clientDriver.connect();

    const step = async (ticks: number, dtMs = 20) => {
        for (let i = 0; i < ticks; i++) {
            hub.advanceTime(dtMs);
            await flushMicrotasks();
            serverDriver.tick(dtMs);
            clientDriver.tick(dtMs);
            hub.advanceTime(0);
            await flushMicrotasks();
        }
    };

    await step(4);
    assert.equal(clientDriver.isHandshaked, true);

    // Spawn Hero owned by ListenServer host (ownerConnId = 0)
    const hostHeroNode = buildHeroNode(false);
    serverRoot.addChild(hostHeroNode);
    const hostHeroId = hostHeroNode.getComponent(NetIdentity)!;
    const heroNetId = listenWorld.spawnServerEntity(hostHeroId, {
        prefabKey: 'prefabs/HeroRes',
        ownerConnId: 0,
    });

    // Spawn independent child Weapon NetIdentity with parentNetId = heroNetId
    const hostWeaponNode = buildWeaponNode();
    hostHeroNode.addChild(hostWeaponNode);
    const hostWeaponId = hostWeaponNode.getComponent(NetIdentity)!;
    const weaponNetId = listenWorld.spawnServerEntity(hostWeaponId, {
        prefabKey: 'prefabs/WeaponRes',
        parentNetId: heroNetId,
        ownerConnId: 0,
    });
    hostWeaponNode.getComponent(WeaponSyncBehavior)!.weaponDamage = 88;

    await step(6);

    const clientHero = clientWorld.getEntity(heroNetId) as NetIdentity | null;
    const clientWeapon = clientWorld.getEntity(weaponNetId) as NetIdentity | null;
    assert.ok(clientHero && clientWeapon);
    assert.equal(clientWeapon.node.parent, clientHero.node, 'Child weapon should be attached under parent hero node');
    assert.equal(clientWeapon.node.getComponent(WeaponSyncBehavior)!.weaponDamage, 88);

    // ListenServer calling @serverRpc locally executes directly, fires @clientRpc locally (ownerConnId === 0), and broadcasts @multicastRpc to remote client
    const hostCombat = hostHeroNode.getComponent(HeroCombatBehavior)!;
    const clientCombat = clientHero.node.getComponent(HeroCombatBehavior)!;
    assert.equal(hostCombat.isServer, true);
    assert.equal(hostCombat.isClient, true);
    assert.equal(hostCombat.isDedicatedServer, false);

    hostCombat.requestFire(3);
    assert.equal(hostCombat.ammo, 27);
    assert.deepEqual(hostCombat.clientHitNotices, [30]);
    assert.ok(hostCombat.eventLog.includes('Multicast:fire:3:ammo=27'));

    await step(6);
    assert.equal(clientCombat.ammo, 27);
    assert.ok(clientCombat.eventLog.includes('Multicast:fire:3:ammo=27'));
    // Remote client did not own Hero, so it did not get host's @clientRpc
    assert.deepEqual(clientCombat.clientHitNotices, []);

    // Out-of-bounds compIndex / rpcIndex must not crash invokeRpc
    hostHeroId.invokeRpc(99, 0, []);
    hostHeroId.invokeRpc(0, 99, []);

    resources.clear();
});
