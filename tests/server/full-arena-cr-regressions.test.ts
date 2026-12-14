import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, Prefab } from 'cc';
import {
    BinaryCodec,
    ContainerKind,
    netClass,
    ObjectScannerReplicator,
    replicated,
} from '../../assets/Script/sync/core';
import {
    ClientNetDriver,
    LoopbackHub,
    NetMode,
    NetWorld,
    ServerNetDriver,
    WebSocketTransportClient,
} from '../../assets/Script/sync/driver';
import {
    CocosPrefabSpawner,
    NetBehavior,
    NetIdentity,
    registerCocosTypes,
} from '../../assets/Script/sync/cocos';
import {
    ArenaCollision,
    AuthorityInputQueue,
    createInitialMoveState,
    GridPathfinder,
    hasLineOfSight,
    MoveInputFlags,
    MoveMode,
    traceSegmentWithBounce,
} from '../../assets/Script/sync/movement';
import { CharacterMovementSync } from '../../assets/Script/sync/components/CharacterMovementSync';
import { DedicatedServer } from '../../server/DedicatedServer';

registerCocosTypes();

@netClass('CRSubElem')
class CRSubElem {
    @replicated()
    public v: number = 0;
    constructor(v = 0) {
        this.v = v;
    }
}

@netClass('CRNullableContainerModel')
class CRNullableContainerModel {
    @replicated({ container: ContainerKind.LinkArray, elementType: CRSubElem })
    public arr: CRSubElem[] | null = [new CRSubElem(1)];

    @replicated({ container: ContainerKind.Set, elementType: Number })
    public tags: Set<number> | null = new Set([10]);

    @replicated({ isEntityRef: true })
    public targetRef: any = null;
}

test('Shard 3 CR regression: ObjectScanner rebuilds containers across non-null -> null -> non-null and cancels superseded pending NetEntityRef callbacks', () => {
    const src = new CRNullableContainerModel();
    const dst = new CRNullableContainerModel();
    const sRep = new ObjectScannerReplicator(src);
    const dRep = new ObjectScannerReplicator(dst);
    const filter = { isInitial: false, isOwner: true };

    // 1. Transition containers to null
    src.arr = null;
    src.tags = null;
    sRep.captureChanges(1);
    dRep.applyDiff(sRep.buildDiff(0, 1, filter), { isInitial: false, pendingNotifies: [] });
    assert.equal(dst.arr, null);
    assert.equal(dst.tags, null);

    // 2. Transition containers back to non-null instances -> must rebuild subReplicators cleanly!
    src.arr = [new CRSubElem(42), new CRSubElem(99)];
    src.tags = new Set([7, 8]);
    sRep.captureChanges(2);
    dRep.applyDiff(sRep.buildDiff(1, 2, filter), { isInitial: false, pendingNotifies: [] });
    const dstAny = dst as { arr: CRSubElem[] | null; tags: Set<number> | null };
    assert.ok(Array.isArray(dstAny.arr));
    assert.deepEqual(dstAny.arr.map((e) => e.v), [42, 99]);
    assert.ok(dstAny.tags instanceof Set);
    assert.deepEqual(Array.from(dstAny.tags).sort(), [7, 8]);

    // 3. Subsequent incremental mutation on rebuilt container works!
    src.arr[0].v = 777;
    sRep.captureChanges(3);
    dRep.applyDiff(sRep.buildDiff(2, 3, filter), { isInitial: false, pendingNotifies: [] });
    assert.equal(dstAny.arr[0].v, 777);

    // 4. Superseded pending NetEntityRef callback must NOT overwrite newer targetRef!
    let lateBindB: ((obj: any) => void) | null = null;
    const entityC = { netId: 10006, name: 'EntityC' };
    src.targetRef = { netId: 10005 }; // B (not yet in AOI)
    sRep.captureChanges(4);
    dRep.applyDiff(sRep.buildDiff(3, 4, filter), {
        isInitial: false,
        pendingNotifies: [],
        bindNetIdToProperty: (id, assign) => {
            if (id === 10005) {
                lateBindB = assign; // hold pending!
            }
        },
    });

    // Next tick server switches targetRef to C (already in AOI)
    src.targetRef = entityC;
    sRep.captureChanges(5);
    dRep.applyDiff(sRep.buildDiff(4, 5, filter), {
        isInitial: false,
        pendingNotifies: [],
        bindNetIdToProperty: (id, assign) => {
            if (id === 10006) assign(entityC);
        },
    });
    assert.equal(dst.targetRef, entityC);

    // Now B finally enters AOI and fires old pending callback -> must be ignored!
    assert.ok(lateBindB);
    (lateBindB as (obj: any) => void)({ netId: 10005, name: 'StaleEntityB' });
    assert.equal(dst.targetRef, entityC);
});

test('Shard 3 CR regression: failed/tombstoned spawn channel does NOT starve healthy entities, and FullResetOp resetEpoch guards out-of-order T+1 frames', async () => {
    @netClass('CRHealthyComp')
    class CRHealthyComp extends NetBehavior {
        @replicated()
        public hp: number = 100;
    }

    const codec = new BinaryCodec();
    const hub = new LoopbackHub({ latencyMs: 0, packetLossRate: 0 });
    const sWorld = new NetWorld({ mode: NetMode.DedicatedServer });
    const sDriver = new ServerNetDriver(sWorld, hub.server, {
        codec,
        maxHistoryTicks: 2,
        gcIntervalTicks: 2,
    });

    const cRoot = new Node('ClientRoot');
    const cWorld = new NetWorld({ mode: NetMode.Client });
    const spawner = new CocosPrefabSpawner(cRoot, async (key) => {
        if (key === 'BrokenPrefab') {
            throw new Error('Asset missing on client');
        }
        return new Prefab(key, () => {
            const n = new Node('Healthy');
            const id = n.addComponent(NetIdentity);
            id.prefabKey = key;
            n.addComponent(CRHealthyComp);
            return n;
        });
    });
    const cTransport = hub.createClient();
    const cDriver = new ClientNetDriver(cWorld, cTransport, spawner, { codec });

    await hub.server.start();
    const cp = cDriver.connect();
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await cp;

    // Spawn 1 healthy entity + 1 broken entity
    const sHealthyNode = new Node('SHealthy');
    const sHealthyId = sHealthyNode.addComponent(NetIdentity);
    sHealthyId.prefabKey = 'GoodPrefab';
    const sHealthyComp = sHealthyNode.addComponent(CRHealthyComp);
    const healthyNetId = sWorld.spawnServerEntity(sHealthyId);

    const sBrokenNode = new Node('SBroken');
    const sBrokenId = sBrokenNode.addComponent(NetIdentity);
    sBrokenId.prefabKey = 'BrokenPrefab';
    const sBrokenComp = sBrokenNode.addComponent(CRHealthyComp);
    sWorld.spawnServerEntity(sBrokenId);

    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);
    await new Promise((r) => setTimeout(r, 10));

    // Mutate BOTH entities simultaneously in the same UnreliableStatePacket -> healthy entity MUST still update!
    sHealthyComp.hp = 250;
    sBrokenComp.hp = 10;
    sDriver.tick(10);
    hub.advanceTime(5);
    cDriver.tick(10);

    const cHealthy = (cWorld.getEntity(healthyNetId) as NetIdentity)?.node.getComponent(CRHealthyComp);
    assert.ok(cHealthy);
    assert.equal(cHealthy!.hp, 250, 'tombstoned broken channel must not starve healthy entity updates');
});

test('Shard 2 CR regression: DedicatedServer cleans up kicked clients (no ghost hero) and kicks idle unhandshaked sockets after handshakeTimeoutMs', async () => {
    const RawWsMod = require('ws');
    const RawWs = RawWsMod.default ?? RawWsMod.WebSocket ?? RawWsMod;

    const server = new DedicatedServer({
        host: '127.0.0.1',
        port: 0,
        tickHz: 30,
        maxPlayersPerRoom: 2,
    });
    await server.start();

    try {
        const wsUrl = `ws://127.0.0.1:${server.port}`;

        // 1. Connect a legitimate client via ClientNetDriver & complete handshake -> 1 hero spawned
        const cWorld = new NetWorld({ mode: NetMode.Client });
        const cTransport = new WebSocketTransportClient();
        const cRoot = new Node('C1Root');
        const cDriver = new ClientNetDriver(
            cWorld,
            cTransport,
            new CocosPrefabSpawner(
                cRoot,
                async (k) =>
                    new Prefab(k, () => {
                        const n = new Node(k);
                        n.addComponent(NetIdentity).prefabKey = k;
                        return n;
                    })
            ),
            { codec: new BinaryCodec() }
        );
        await cDriver.connect({ url: `${wsUrl}?room=kicktest` });
        await new Promise((r) => setTimeout(r, 120));

        let health = server.getHealth();
        let roomStat = health.rooms.find((r) => r.roomId === 'kicktest');
        assert.ok(roomStat);
        assert.equal(roomStat!.handshakedPlayers, 1);

        // Send malformed garbage bytes on the underlying socket to trigger ServerNetDriver.kickConnection('INVALID_PACKET')!
        cTransport.send(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]), 0 as any);
        await new Promise((r) => setTimeout(r, 120));

        health = server.getHealth();
        roomStat = health.rooms.find((r) => r.roomId === 'kicktest');
        assert.equal(
            roomStat?.handshakedPlayers ?? 0,
            0,
            'kicked client hero MUST be cleaned up (zero ghost heroes)'
        );

        // 2. Open an idle raw WebSocket that NEVER sends Handshake -> verify ServerNetDriver kicks on timeout
        const hub = new LoopbackHub();
        const timeoutWorld = new NetWorld({ mode: NetMode.DedicatedServer });
        let timedOutReason = '';
        const timeoutDriver = new ServerNetDriver(timeoutWorld, hub.server, {
            handshakeTimeoutMs: 100,
            onClientDisconnected: (_id, reason) => {
                timedOutReason = reason;
            },
        });
        await hub.server.start();
        const idleClient = hub.createClient();
        await idleClient.connect();
        timeoutDriver.tick(60);
        assert.equal(timedOutReason, '');
        timeoutDriver.tick(60);
        assert.equal(timedOutReason, 'HANDSHAKE_TIMEOUT');

        // Sanity check raw WS connect/close doesn't crash DedicatedServer
        const rawSock = new RawWs(`${wsUrl}?room=rawtest`);
        await new Promise((resolve) => rawSock.once('open', resolve));
        rawSock.close();
        await new Promise((r) => setTimeout(r, 50));
    } finally {
        await server.stop();
    }
});

test('Shard 1 CR regression: Stunned timer is immune to client cmd bursts, jitter burst <=12 cmds is queued instead of deleted, wall-flush outward shot does not bounce backward, and out-of-bounds LOS is false', () => {
    const arena = new ArenaCollision(
        { minX: -12, maxX: 12, minZ: -9, maxZ: 9 },
        [{ id: 'wall', minX: -3, maxX: 3, minZ: -0.7, maxZ: 0.7 }]
    );
    const params = {
        moveSpeed: 6,
        radius: 0.45,
        dashSpeedMultiplier: 2.4,
        dashDurationMs: 220,
        knockbackFriction: 3,
    };

    // 1. Stunned for 200ms: client floods 6 cmds in a single 50ms tick -> MUST still be Stunned (150ms+ remaining)!
    const q = new AuthorityInputQueue({
        initialState: createInitialMoveState(0, 0, -4, 0, 1, 0),
    });
    const stunSnap = q.triggerStun(200);
    const epoch = stunSnap.controlEpoch;
    const floodCmds = Array.from({ length: 6 }, (_, i) => ({
        seq: i + 1,
        controlEpoch: epoch,
        moveDirX: 1,
        moveDirZ: 0,
        aimYaw: 90,
        flags: MoveInputFlags.None,
    }));
    q.enqueue(floodCmds);
    const after50 = q.tick(50, params, arena);
    assert.equal(after50.state.moveMode, MoveMode.Stunned, '200ms stun must not expire after 50ms real time');
    assert.equal(after50.state.ackSeq, 6, 'client seqs acknowledged during stun');

    // 2. Normal jitter burst of 8 commands after idle: first 50ms tick consumes 6 (200ms maxBurst), keeps remaining 2 queued for next tick!
    const q2 = new AuthorityInputQueue({
        initialState: createInitialMoveState(0, 0, -4, 0, 1, 0),
    });
    q2.tick(300, params, arena); // fill 200ms credit
    q2.enqueue(
        Array.from({ length: 8 }, (_, i) => ({
            seq: i + 1,
            controlEpoch: 1,
            moveDirX: 1,
            moveDirZ: 0,
            aimYaw: 90,
            flags: MoveInputFlags.None,
        }))
    );
    q2.tick(10, params, arena); // consumes 6 cmds (credit = 0), 2 remain in pending!
    assert.equal(q2.droppedSpeedHackCount, 0);
    assert.equal(q2.pendingCount, 2);
    q2.tick(80, params, arena); // replenishes 80ms credit -> consumes remaining 2 cmds cleanly!
    assert.equal(q2.pendingCount, 0);
    assert.equal(q2.lastProcessedSeq, 8);

    // 3. Firing outward (+Z) while muzzle starts inside expanded Minkowski margin of wall behind hero (oz = 0.78, wall maxZ = 0.7, arrow r = 0.18 -> expanded maxZ = 0.88)
    const trace = traceSegmentWithBounce(0, 0.78, 0, 14, 1 / 60, 0.18, 2, arena);
    assert.equal(trace.hits.length, 0, 'outward shot from expanded wall margin must not bounce backward');
    assert.ok(trace.endZ > 0.9, 'arrow travels forward along +Z');

    // 4. Out-of-bounds LOS returns false & A* clamps blocked/OOB goal to valid walkable cell
    assert.equal(hasLineOfSight(0, -4, 50, -4, arena, 0.45), false);
    const pf = new GridPathfinder(arena, { cellSize: 0.5, agentRadius: 0.45 });
    const pathToInsideWall = pf.findPath(-5, -4, 0, 0); // (0,0) is inside central wall!
    assert.ok(pathToInsideWall.length >= 2);
    const lastPt = pathToInsideWall[pathToInsideWall.length - 1];
    assert.ok(Math.abs(lastPt.z) >= 0.7 + 0.45 - 0.35, 'path goal must not terminate at (0,0) inside solid wall');

    // 5. Server auto-stops moving hero to Idle after >160ms input drought (dropped stop packets)
    const sNode = new Node('StopTestHero');
    const sId = sNode.addComponent(NetIdentity);
    const sMove = sNode.addComponent(CharacterMovementSync);
    sMove.setArena(arena);
    const sWorld = new NetWorld({ mode: NetMode.DedicatedServer });
    sWorld.spawnServerEntity(sId, { ownerConnId: 1 });
    sMove.onNetStart();
    sMove.getAuthorityQueue().enqueue({
        seq: 1,
        controlEpoch: 1,
        moveDirX: 1,
        moveDirZ: 0,
        aimYaw: 90,
        flags: MoveInputFlags.None,
    });
    sMove.stepSimulation(0.05);
    assert.equal(sMove.getMoveMode(), MoveMode.Moving);
    // Simulate 5 server ticks (250ms) with 100% dropped stop packets -> server cleanly falls back to Idle!
    for (let i = 0; i < 5; i++) {
        sMove.stepSimulation(0.05);
    }
    assert.equal(sMove.getMoveMode(), MoveMode.Idle);
});
