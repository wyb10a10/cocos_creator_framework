import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, Prefab, Vec3 } from 'cc';
import {
    BinaryCodec,
    ContainerKind,
    JsonCodec,
    netClass,
    PacketType,
    RepCond,
    replicated,
    SendReliability,
} from '../../assets/Script/sync/core';
import {
    ClientNetDriver,
    Grid2DAoiPolicy,
    LoopbackHub,
    NetMode,
    NetWorld,
    ServerNetDriver,
} from '../../assets/Script/sync/driver';
import {
    CocosPrefabSpawner,
    NetBehavior,
    NetIdentity,
    registerCocosTypes,
} from '../../assets/Script/sync/cocos';

registerCocosTypes();

@netClass('CRLinkItem')
class CRLinkItem {
    @replicated()
    public id: number = 0;

    @replicated()
    public val: number = 0;

    constructor(id = 0, val = 0) {
        this.id = id;
        this.val = val;
    }
}

@netClass('CRHeroComp')
class CRHeroComp extends NetBehavior {
    @replicated({ container: ContainerKind.LinkArray, elementType: CRLinkItem })
    public bag: CRLinkItem[] = [];

    @replicated({ cond: RepCond.OwnerOnly })
    public gold: number = 0;

    @replicated({ cond: RepCond.SkipOwner })
    public skipPos: number = 0;

    @replicated({ elementType: Vec3 })
    public nullableAim: Vec3 | null = null;
}

function makeHeroNode(name: string): { node: Node; identity: NetIdentity; hero: CRHeroComp } {
    const node = new Node(name);
    const identity = node.addComponent(NetIdentity);
    identity.prefabKey = 'CRHero';
    const hero = node.addComponent(CRHeroComp);
    return { node, identity, hero };
}

test('Cross-CR #1 (P0): overlapping in-flight ticks on LinkArray do NOT duplicate structural inserts/deletes', async () => {
    // 60ms latency with 20ms server ticks -> ACK takes >120ms RTT, so 5 consecutive ticks overlap in-flight!
    const hub = new LoopbackHub({ latencyMs: 60, jitterMs: 0, packetLossRate: 0, seed: 42 });
    const codec = new BinaryCodec();

    const sWorld = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 0 });
    const sDriver = new ServerNetDriver(sWorld, hub.server, { codec });

    const cRoot = new Node('ClientRoot');
    const cWorld = new NetWorld({ mode: NetMode.Client, worldIndex: 1 });
    const spawner = new CocosPrefabSpawner(
        cRoot,
        async () => new Prefab('CRHero', () => makeHeroNode('ClientHero').node)
    );
    const cDriver = new ClientNetDriver(cWorld, hub.createClient(), spawner, { codec });

    await hub.server.start();
    const connectP = cDriver.connect();
    for (let i = 0; i < 10; i++) {
        hub.advanceTime(20);
        sDriver.tick(20);
        cDriver.tick(20);
    }
    await connectP;

    const { identity: sId, hero: sHero } = makeHeroNode('ServerHero');
    sHero.bag.push(new CRLinkItem(1, 10));
    const netId = sWorld.spawnServerEntity(sId, { ownerConnId: cDriver.localConnId });

    // Deliver initial spawn and flush async prefab instantiation microtask
    for (let i = 0; i < 8; i++) {
        hub.advanceTime(20);
        sDriver.tick(20);
        cDriver.tick(20);
        await new Promise((r) => setTimeout(r, 2));
    }

    // Mutate LinkArray across 4 consecutive 20ms ticks BEFORE any ACK can return across 120ms RTT!
    const item2 = new CRLinkItem(2, 20);
    const item3 = new CRLinkItem(3, 30);
    const item4 = new CRLinkItem(4, 40);

    sHero.bag.push(item2);
    sDriver.tick(20);
    hub.advanceTime(20);

    sHero.bag.push(item3);
    item2.val = 200;
    sDriver.tick(20);
    hub.advanceTime(20);

    sHero.bag.splice(0, 1); // delete item 1 while previous inserts are still un-ACKed!
    sHero.bag.push(item4);
    sDriver.tick(20);
    hub.advanceTime(20);

    // Swap remaining items
    const tmp = sHero.bag[0];
    sHero.bag[0] = sHero.bag[2];
    sHero.bag[2] = tmp;
    sDriver.tick(20);

    // Flush all packets and ACKs
    for (let i = 0; i < 15; i++) {
        hub.advanceTime(20);
        cDriver.tick(20);
        sDriver.tick(20);
    }

    const cEntity = cWorld.getEntity(netId) as NetIdentity;
    assert.ok(cEntity);
    const cHero = cEntity.node.getComponent(CRHeroComp)!;
    assert.deepEqual(
        cHero.bag.map((it) => ({ id: it.id, val: it.val })),
        sHero.bag.map((it) => ({ id: it.id, val: it.val }))
    );
});

test('Cross-CR #2 & #3 & #4: out-of-order state packet before SpawnOp is NOT prematurely ACKed, stale conditionEpoch is rejected, and stale FullResetOp does not roll back newer state', async () => {
    const codec = new JsonCodec();
    const hub = new LoopbackHub({ latencyMs: 0, packetLossRate: 0 });
    const sWorld = new NetWorld({ mode: NetMode.DedicatedServer });
    const sDriver = new ServerNetDriver(sWorld, hub.server, { codec });

    const cRoot = new Node('CRClientRoot');
    const cWorld = new NetWorld({ mode: NetMode.Client });
    const spawner = new CocosPrefabSpawner(
        cRoot,
        async () => new Prefab('CRHero', () => makeHeroNode('CHero').node)
    );
    const transportClient = hub.createClient();
    const cDriver = new ClientNetDriver(cWorld, transportClient, spawner, { codec });

    await hub.server.start();
    const cp = cDriver.connect();
    hub.advanceTime(5);
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await cp;

    // Intercept packets delivered to client to force exact cross-stream arrival inversion!
    const origOnMessage = transportClient.onMessage!;
    const heldReliable: Array<string | Uint8Array> = [];
    let holdControl = true;
    transportClient.onMessage = (raw) => {
        const decoded = codec.decodePacket(raw);
        if (holdControl && decoded.type === PacketType.ReliableControl) {
            heldReliable.push(raw);
            return;
        }
        origOnMessage(raw);
    };

    // Tick N: Spawn entity (gold=10, skipPos=5) -> ReliableControl held!
    const { identity: sId, hero: sHero } = makeHeroNode('SHero');
    sHero.gold = 10;
    sHero.skipPos = 5;
    const netId = sWorld.spawnServerEntity(sId, { ownerConnId: 0 });
    sDriver.tick(20);
    hub.advanceTime(5);

    // Tick N+1: Mutate skipPos=99 and nullableAim -> UnreliableState arrives BEFORE SpawnOp!
    sHero.skipPos = 99;
    sHero.nullableAim = new Vec3(7, 8, 9);
    sDriver.tick(20);
    hub.advanceTime(5);
    cDriver.tick(20); // Client must NOT ACK packetSeq for unknown netId!
    hub.advanceTime(5);
    sDriver.tick(20); // Server receives upstream: must NOT advance ackVersion to N+1!

    // Now release the delayed SpawnOp!
    holdControl = false;
    while (heldReliable.length > 0) {
        origOnMessage(heldReliable.shift()!);
    }
    await new Promise((r) => setTimeout(r, 10));

    // Subsequent server ticks must re-deliver the N+1 mutations (skipPos=99 & nullableAim=(7,8,9))
    for (let i = 0; i < 6; i++) {
        sDriver.tick(20);
        hub.advanceTime(10);
        cDriver.tick(20);
        hub.advanceTime(10);
    }

    const cEntity = cWorld.getEntity(netId) as NetIdentity;
    assert.ok(cEntity);
    const cHero = cEntity.node.getComponent(CRHeroComp)!;
    assert.equal(cHero.skipPos, 99);
    assert.ok(cHero.nullableAim instanceof Vec3);
    assert.deepEqual([cHero.nullableAim.x, cHero.nullableAim.y, cHero.nullableAim.z], [7, 8, 9]);

    // Test stale conditionEpoch rejection after setOwner:
    // Inject a synthetic stale UnreliableStatePacket with old conditionEpoch=0 trying to overwrite skipPos=777
    sWorld.setOwner(netId, cDriver.localConnId);
    sDriver.tick(20);
    hub.advanceTime(10);
    cDriver.tick(20);

    cHero.skipPos = 123; // local prediction value on AutonomousProxy
    origOnMessage(
        codec.encodePacket({
            type: PacketType.UnreliableState,
            packetSeq: 999,
            serverTick: sWorld.worldTick + 5,
            serverTimeMs: sWorld.serverTimeMs + 100,
            ackClientInputSeq: 0,
            channels: [
                {
                    netId,
                    spawnEpoch: 1,
                    conditionEpoch: 0, // stale pre-setOwner epoch!
                    diffs: { 0: { 3: 777 } },
                },
            ],
        })
    );
    assert.equal(cHero.skipPos, 123, 'stale conditionEpoch state frame must be ignored');

    // Test stale FullResetOp from an older serverTick does NOT overwrite newer applied state:
    origOnMessage(
        codec.encodePacket({
            type: PacketType.ReliableControl,
            serverTick: 1, // older than ch.lastAppliedTick!
            serverTimeMs: 20,
            fullResets: [
                {
                    netId,
                    spawnEpoch: 1,
                    resetEpoch: 1,
                    snapshot: { 0: { 1: 0 } }, // trying to reset gold back to 0
                },
            ],
        })
    );
    assert.equal(cHero.gold, 10, 'stale FullResetOp from older serverTick must not roll back state');
});

test('Cross-CR #5 & #6 & #7: lastResetEpoch resets across spawnEpoch, disconnect cleans channels for reconnect, and layoutHash mismatch is caught', async () => {
    const codec = new BinaryCodec();
    const hub = new LoopbackHub({ latencyMs: 0, packetLossRate: 0 });
    const aoi = new Grid2DAoiPolicy({ cellSize: 100 });
    const sWorld = new NetWorld({ mode: NetMode.DedicatedServer });
    const sDriver = new ServerNetDriver(sWorld, hub.server, {
        codec,
        aoiPolicy: aoi,
        maxHistoryTicks: 2,
        gcIntervalTicks: 2,
    });

    const cRoot = new Node('ReconnectRoot');
    const cWorld = new NetWorld({ mode: NetMode.Client });
    let injectCorruptLayout = false;
    const spawner = new CocosPrefabSpawner(
        cRoot,
        async () =>
            new Prefab('CRHero', () => {
                const { node } = makeHeroNode('CHero');
                if (injectCorruptLayout) {
                    // Add an extra replicated child component on client only -> layoutHash mismatch!
                    const badChild = new Node('ExtraMismatch');
                    badChild.addComponent(CRHeroComp);
                    node.addChild(badChild);
                }
                return node;
            })
    );
    const tClient = hub.createClient();
    let spawnErrors = 0;
    const cDriver = new ClientNetDriver(cWorld, tClient, spawner, {
        codec,
        onSpawnError: () => {
            spawnErrors++;
        },
    });

    await hub.server.start();
    const cp1 = cDriver.connect();
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await cp1;

    aoi.setObserverPosition(cDriver.localConnId, 0, 0);
    const { identity: sId, hero: sHero } = makeHeroNode('SHero');
    sId.node.setPosition(0, 0, 0);
    sHero.skipPos = 10;
    const netId = sWorld.spawnServerEntity(sId);

    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await new Promise((r) => setTimeout(r, 10));

    // Trigger FullResetOp(resetEpoch=1) in spawnEpoch=1 by withholding client ticks during mutations
    for (let i = 0; i < 4; i++) {
        sHero.skipPos = 20 + i;
        sDriver.tick(10);
        hub.advanceTime(5);
    }
    cDriver.tick(10);
    assert.equal((cWorld.getEntity(netId) as NetIdentity).node.getComponent(CRHeroComp)!.skipPos, 23);

    // Move entity out of AOI -> DeactivateOp, then back into AOI -> SpawnOp(spawnEpoch=2)
    sId.node.setPosition(9999, 0, 0);
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    assert.equal(cWorld.getEntity(netId), null);

    sId.node.setPosition(0, 0, 0);
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(cWorld.getEntity(netId));

    // Trigger first FullResetOp(resetEpoch=1) in spawnEpoch=2 -> MUST NOT be dropped by stale lastResetEpoch=1!
    for (let i = 0; i < 4; i++) {
        sHero.skipPos = 50 + i;
        sDriver.tick(10);
        hub.advanceTime(5);
    }
    cDriver.tick(10);
    assert.equal((cWorld.getEntity(netId) as NetIdentity).node.getComponent(CRHeroComp)!.skipPos, 53);

    // Disconnect and reconnect on same ClientNetDriver: old channels must be torn down so new epoch=1 SpawnOp works!
    cDriver.disconnect();
    assert.equal(cWorld.getEntity(netId), null);

    const cp2 = cDriver.connect();
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await cp2;
    aoi.setObserverPosition(cDriver.localConnId, 0, 0);
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(cWorld.getEntity(netId), 'reconnected ClientNetDriver must accept fresh epoch=1 SpawnOp');

    // Verify layoutHash mismatch detection on newly spawned entity
    spawner.clearCache();
    injectCorruptLayout = true;
    const { identity: badServerId } = makeHeroNode('MismatchServerHero');
    const badNetId = sWorld.spawnServerEntity(badServerId);
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(spawnErrors, 1);
    assert.equal(cWorld.getEntity(badNetId), null);
});
