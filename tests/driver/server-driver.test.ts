import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ApplyContext,
    DiffFilterContext,
    RepCond,
    RpcPolicy,
    SendReliability,
} from '../../assets/Script/sync/core/Types';
import { NetClassRegistry, RpcMeta } from '../../assets/Script/sync/core/ClassRepLayout';
import { netClass, replicated, serverRpc } from '../../assets/Script/sync/core/Decorators';
import { ObjectScannerReplicator } from '../../assets/Script/sync/core/ObjectScannerReplicator';
import { JsonCodec } from '../../assets/Script/sync/core/codecs/JsonCodec';
import {
    ClientUpstreamPacket,
    HandshakeAckPacket,
    HandshakePacket,
    NetPacket,
    PacketType,
    ReliableControlPacket,
    UnreliableStatePacket,
} from '../../assets/Script/sync/core/PacketTypes';
import { INetEntity, NetMode, NetRole } from '../../assets/Script/sync/driver/INetEntity';
import { ITransportServer } from '../../assets/Script/sync/driver/ITransport';
import { GlobalBroadcastAoiPolicy, Grid2DAoiPolicy } from '../../assets/Script/sync/driver/AoiPolicy';
import { NetWorld } from '../../assets/Script/sync/driver/NetWorld';
import { ServerNetDriver } from '../../assets/Script/sync/driver/ServerNetDriver';

/** Lightweight mock transport allowing per-packet inspection and deterministic packet dropping. */
class MockServerTransport implements ITransportServer {
    public onConnect: (connId: number) => void = () => {};
    public onDisconnect: (connId: number, reason: string) => void = () => {};
    public onMessage: (connId: number, data: string | Uint8Array) => void = () => {};

    public readonly codec = new JsonCodec();
    public readonly sent: Array<{ connId: number; pkt: NetPacket; reliability: SendReliability }> = [];
    public readonly disconnected: Array<{ connId: number; reason: string }> = [];

    public async start(): Promise<void> {}
    public stop(): void {}

    public connectClient(connId: number): void {
        this.onConnect(connId);
    }

    public injectFromClient(connId: number, pkt: NetPacket): void {
        this.onMessage(connId, this.codec.encodePacket(pkt));
    }

    public send(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        const pkt = this.codec.decodePacket(data);
        this.sent.push({ connId, pkt, reliability });
    }

    public disconnect(connId: number, reason: string = 'DISCONNECTED'): void {
        this.disconnected.push({ connId, reason });
        this.onDisconnect(connId, reason);
    }

    public drainSent(connId?: number): Array<{ connId: number; pkt: NetPacket; reliability: SendReliability }> {
        if (connId === undefined) {
            return this.sent.splice(0, this.sent.length);
        }
        const matched: Array<{ connId: number; pkt: NetPacket; reliability: SendReliability }> = [];
        for (let i = this.sent.length - 1; i >= 0; i--) {
            if (this.sent[i].connId === connId) {
                matched.unshift(this.sent[i]);
                this.sent.splice(i, 1);
            }
        }
        return matched;
    }
}

@netClass('ServerTestHeroModel')
class ServerTestHeroModel {
    @replicated() hp: number = 100;
    @replicated({ cond: RepCond.OwnerOnly }) gold: number = 500;
    @replicated({ cond: RepCond.SkipOwner }) authX: number = 10;

    public receivedCalls: Array<{ method: string; args: any[] }> = [];

    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public ownerAction(val: any): void {
        this.receivedCalls.push({ method: 'ownerAction', args: [val] });
    }

    @serverRpc({ reliable: true, policy: RpcPolicy.AnyClient })
    public publicPing(msg: string): void {
        this.receivedCalls.push({ method: 'publicPing', args: [msg] });
    }

    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public crashMe(): void {
        throw new Error('boom');
    }
}

class MockNetEntity implements INetEntity {
    public netId: number = 0;
    public spawnEpoch: number = 1;
    public prefabKey: string;
    public parentNetId: number = 0;
    public ownerConnId: number = 0;
    public conditionEpoch: number = 1;
    public netRole: NetRole = NetRole.Authority;
    public pos: [number, number, number] = [0, 0, 0];

    public readonly model: ServerTestHeroModel;
    public readonly rep: ObjectScannerReplicator;
    public prunedVersions: number[] = [];

    constructor(prefabKey = 'Hero') {
        this.prefabKey = prefabKey;
        this.model = new ServerTestHeroModel();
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
        this.prunedVersions.push(minAckVersion);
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
}

function performHandshake(
    transport: MockServerTransport,
    connId: number,
    schemaHash: number = NetClassRegistry.computeGlobalSchemaHash()
): HandshakeAckPacket | undefined {
    transport.connectClient(connId);
    const hs: HandshakePacket = {
        type: PacketType.Handshake,
        protocolVersion: 1,
        schemaHash,
    };
    transport.injectFromClient(connId, hs);
    const sent = transport.drainSent(connId);
    return sent.find((s) => s.pkt.type === PacketType.HandshakeAck)?.pkt as HandshakeAckPacket | undefined;
}

test('ServerNetDriver validates handshake schemaHash and rejects mismatches', () => {
    const world = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 2, worldSpacing: 5000 });
    assert.deepEqual(world.worldOriginOffset, [10000, 0, 0]);

    const transport = new MockServerTransport();
    const _driver = new ServerNetDriver(world, transport, { codec: transport.codec });

    const goodAck = performHandshake(transport, 1);
    assert.ok(goodAck);
    assert.equal(goodAck!.accepted, true);
    assert.equal(goodAck!.assignedConnId, 1);
    assert.equal(transport.disconnected.length, 0);

    const badAck = performHandshake(transport, 2, 0xdeadbeef);
    assert.ok(badAck);
    assert.equal(badAck!.accepted, false);
    assert.equal(transport.disconnected.length, 1);
    assert.equal(transport.disconnected[0].connId, 2);
    assert.equal(transport.disconnected[0].reason, 'SCHEMA_MISMATCH');
});

test('Spec P0-1: packet loss self-healing re-emits dropped entity diff after subsequent packet ACK', () => {
    const world = new NetWorld({ mode: NetMode.DedicatedServer });
    const transport = new MockServerTransport();
    const driver = new ServerNetDriver(world, transport, {
        codec: transport.codec,
        aoiPolicy: new GlobalBroadcastAoiPolicy(),
    });

    const entityX = new MockNetEntity('EntityX');
    const entityY = new MockNetEntity('EntityY');
    const netIdX = world.spawnServerEntity(entityX, { ownerConnId: 1 });
    const netIdY = world.spawnServerEntity(entityY, { ownerConnId: 1 });

    performHandshake(transport, 1);

    // Tick 1: Spawn X and Y via ReliableControlPacket
    driver.tick(50);
    const t1 = transport.drainSent(1);
    const ctrl1 = t1.find((m) => m.pkt.type === PacketType.ReliableControl)?.pkt as ReliableControlPacket;
    assert.ok(ctrl1);
    assert.equal(ctrl1.spawns?.length, 2);

    // Tick 2: Mutate Entity X -> UnreliableStatePacket(seq=1) is LOST in transit
    entityX.model.hp = 77;
    driver.tick(50);
    const t2 = transport.drainSent(1);
    const state1 = t2.find((m) => m.pkt.type === PacketType.UnreliableState)?.pkt as UnreliableStatePacket;
    assert.ok(state1);
    assert.equal(state1.packetSeq, 1);
    assert.equal(state1.channels?.some((c) => c.netId === netIdX), true);
    // Simulate seq=1 LOST (do NOT ack seq=1)

    // Tick 3: Entity X unchanged, Entity Y mutates -> seq=2 contains Y (not X)
    entityY.model.hp = 55;
    driver.tick(50);
    const t3 = transport.drainSent(1);
    const state2 = t3.find((m) => m.pkt.type === PacketType.UnreliableState)?.pkt as UnreliableStatePacket;
    assert.ok(state2);
    assert.equal(state2.packetSeq, 2);
    assert.equal(state2.channels?.some((c) => c.netId === netIdY), true);
    assert.equal(state2.channels?.some((c) => c.netId === netIdX), false);

    // Client receives ONLY seq=2 and sends ackPacketSeq=2, ackPacketBitfield=0
    const upstream: ClientUpstreamPacket = {
        type: PacketType.ClientUpstream,
        ackPacketSeq: 2,
        ackPacketBitfield: 0,
        clientTimeMs: 150,
    };
    transport.injectFromClient(1, upstream);

    // Tick 4: Server sees seq=1 was NOT confirmed -> MUST automatically re-emit Entity X's Tick 2 diff in seq=3!
    driver.tick(50);
    const t4 = transport.drainSent(1);
    const state3 = t4.find((m) => m.pkt.type === PacketType.UnreliableState)?.pkt as UnreliableStatePacket;
    assert.ok(state3);
    assert.equal(state3.packetSeq, 3);
    const chX = state3.channels?.find((c) => c.netId === netIdX);
    assert.ok(chX, 'Expected Entity X diff to be re-emitted in seq=3');
    const hpIdx = entityX.rep.getLayout().getPropByName('hp')!.propIndex;
    assert.equal(chX!.diffs?.[0]?.[hpIdx], 77);
});

test('Spec P0-4: dynamic setOwner delivers OwnerOnly truth to new owner and SkipOwner truth to previous owner', () => {
    const world = new NetWorld({ mode: NetMode.DedicatedServer });
    const transport = new MockServerTransport();
    const driver = new ServerNetDriver(world, transport, { codec: transport.codec });

    const hero = new MockNetEntity('Hero');
    hero.model.gold = 500;
    hero.model.authX = 10;
    const heroId = world.spawnServerEntity(hero, { ownerConnId: 1 });

    performHandshake(transport, 1); // Conn A (initial owner)
    performHandshake(transport, 2); // Conn B (non-owner)

    // Tick 1..4: spawn & advance without mutating gold or authX
    for (let i = 0; i < 4; i++) {
        driver.tick(50);
        transport.drainSent();
    }

    // Tick 5: transfer ownership from Conn 1 to Conn 2
    world.setOwner(heroId, 2);
    driver.tick(50);

    const layout = hero.rep.getLayout();
    const goldIdx = layout.getPropByName('gold')!.propIndex;
    const authXIdx = layout.getPropByName('authX')!.propIndex;

    const sentA = transport.drainSent(1);
    const ctrlA = sentA.find((m) => m.pkt.type === PacketType.ReliableControl)?.pkt as ReliableControlPacket;
    assert.ok(ctrlA?.ownerChanges?.length === 1);
    assert.equal(ctrlA.ownerChanges[0].ownerConnId, 2);
    assert.equal(ctrlA.ownerChanges[0].condSnapshot?.[0]?.[authXIdx], 10);
    assert.equal(ctrlA.ownerChanges[0].condSnapshot?.[0]?.[goldIdx], undefined);

    const sentB = transport.drainSent(2);
    const ctrlB = sentB.find((m) => m.pkt.type === PacketType.ReliableControl)?.pkt as ReliableControlPacket;
    assert.ok(ctrlB?.ownerChanges?.length === 1);
    assert.equal(ctrlB.ownerChanges[0].ownerConnId, 2);
    assert.equal(ctrlB.ownerChanges[0].condSnapshot?.[0]?.[goldIdx], 500);
    assert.equal(ctrlB.ownerChanges[0].condSnapshot?.[0]?.[authXIdx], undefined);
});

test('Spec §5.3: hard-window GC advances pruneHistory past lagging slow client and sends FullResetOp', () => {
    const world = new NetWorld({ mode: NetMode.DedicatedServer });
    const transport = new MockServerTransport();
    const driver = new ServerNetDriver(world, transport, {
        codec: transport.codec,
        maxHistoryTicks: 5,
        gcIntervalTicks: 5,
    });

    const entity = new MockNetEntity('Boss');
    world.spawnServerEntity(entity);

    performHandshake(transport, 1); // Slow client (never ACKs state packets)
    performHandshake(transport, 2); // Fast client (ACKs every state packet)

    let fastLastSeq = 0;

    // Run Ticks 1..10, mutating entity every tick
    for (let tick = 1; tick <= 10; tick++) {
        entity.model.hp = 100 + tick;
        driver.tick(50);
        const fastMsgs = transport.drainSent(2);
        const stateMsg = fastMsgs.find((m) => m.pkt.type === PacketType.UnreliableState)?.pkt as
            | UnreliableStatePacket
            | undefined;
        if (stateMsg) {
            fastLastSeq = stateMsg.packetSeq;
            transport.injectFromClient(2, {
                type: PacketType.ClientUpstream,
                ackPacketSeq: fastLastSeq,
                ackPacketBitfield: 0xffffffff,
                clientTimeMs: tick * 50,
            });
        }
        transport.drainSent(1);
    }

    // At Tick 10 (gcIntervalTicks=5), pruneHistory MUST have advanced to >= 5 (not pinned at Slow's ackVersion=1)
    assert.ok(entity.prunedVersions.length >= 2);
    const lastPruned = entity.prunedVersions[entity.prunedVersions.length - 1];
    assert.ok(lastPruned >= 5, `Expected pruneHistory >= 5, got ${lastPruned}`);

    // Tick 11: Slow client MUST receive ReliableControlPacket.fullResets
    driver.tick(50);
    const slowMsgs = transport.drainSent(1);
    const ctrlSlow = slowMsgs.find((m) => m.pkt.type === PacketType.ReliableControl)?.pkt as
        | ReliableControlPacket
        | undefined;
    assert.ok(ctrlSlow, 'Expected ReliableControlPacket for slow client');
    assert.equal(ctrlSlow!.fullResets?.length, 1);
    const hpIdx = entity.rep.getLayout().getPropByName('hp')!.propIndex;
    assert.equal(ctrlSlow!.fullResets![0].snapshot[0][hpIdx], 110);
});

test('Review Focus #4: malformed RPC args, unauthorized OwnerOnly RPC, throwing RPC handler, and rate limit kick', () => {
    const world = new NetWorld({ mode: NetMode.DedicatedServer });
    const transport = new MockServerTransport();
    const caughtErrors: unknown[] = [];
    const driver = new ServerNetDriver(world, transport, {
        codec: transport.codec,
        maxRpcsPerSec: 8,
        onRpcError: (_connId, _netId, err) => caughtErrors.push(err),
    });

    const heroA = new MockNetEntity('HeroA');
    const heroB = new MockNetEntity('HeroB');
    const idA = world.spawnServerEntity(heroA, { ownerConnId: 1 });
    const idB = world.spawnServerEntity(heroB, { ownerConnId: 2 });

    performHandshake(transport, 1);
    performHandshake(transport, 2);

    // Tick 1: initial spawn
    driver.tick(50);
    transport.drainSent();

    const layout = heroA.rep.getLayout();
    const ownerActionIdx = layout.getRpcByName('ownerAction')!.rpcIndex;
    const publicPingIdx = layout.getRpcByName('publicPing')!.rpcIndex;
    const crashMeIdx = layout.getRpcByName('crashMe')!.rpcIndex;

    // 1. Conn 1 sends NaN, oversized string, unauthorized OwnerOnly on heroB, valid AnyClient on heroB, and crashing RPC on heroA
    // Note: JsonCodec encodes NaN as null via JSON, so test Infinity/NaN directly via driver sanitizer & oversized string/array via wire
    transport.injectFromClient(1, {
        type: PacketType.ClientUpstream,
        ackPacketSeq: 0,
        ackPacketBitfield: 0,
        clientTimeMs: 50,
        rpcs: [
            // Oversized string (> 4096) -> rejected
            { netId: idA, compIndex: 0, rpcIndex: ownerActionIdx, reliable: true, args: ['x'.repeat(5000)] },
            // Oversized array (> 256) -> rejected
            { netId: idA, compIndex: 0, rpcIndex: ownerActionIdx, reliable: true, args: [new Array(300).fill(1)] },
            // Unauthorized OwnerOnly on heroB -> rejected
            { netId: idB, compIndex: 0, rpcIndex: ownerActionIdx, reliable: true, args: [123] },
            // Authorized AnyClient on heroB -> allowed
            { netId: idB, compIndex: 0, rpcIndex: publicPingIdx, reliable: true, args: ['hi'] },
            // Throwing handler on heroA -> caught & isolated
            { netId: idA, compIndex: 0, rpcIndex: crashMeIdx, reliable: true, args: [] },
        ],
    });

    // Also mutate heroB so we verify Conn 2's tick sync completes unharmed
    heroB.model.hp = 88;
    driver.tick(50);

    assert.equal(heroA.model.receivedCalls.length, 0);
    assert.deepEqual(heroB.model.receivedCalls, [{ method: 'publicPing', args: ['hi'] }]);
    assert.equal(caughtErrors.length, 1);

    // Conn 2 MUST still receive heroB state update on the exact same tick!
    const sentB = transport.drainSent(2);
    const stateB = sentB.find((m) => m.pkt.type === PacketType.UnreliableState)?.pkt as UnreliableStatePacket;
    assert.ok(stateB);
    const hpIdx = layout.getPropByName('hp')!.propIndex;
    assert.equal(stateB.channels?.find((c) => c.netId === idB)?.diffs?.[0]?.[hpIdx], 88);

    // Verify NaN / Infinity rejection directly on raw upstream packet (e.g. BinaryCodec)
    const rawNaNPacket: ClientUpstreamPacket = {
        type: PacketType.ClientUpstream,
        ackPacketSeq: 0,
        ackPacketBitfield: 0,
        clientTimeMs: 100,
        rpcs: [
            { netId: idA, compIndex: 0, rpcIndex: ownerActionIdx, reliable: true, args: [Number.NaN] },
            { netId: idA, compIndex: 0, rpcIndex: ownerActionIdx, reliable: true, args: [Number.POSITIVE_INFINITY] },
        ],
    };
    driver.processClientUpstreamForTest(1, rawNaNPacket);
    assert.equal(heroA.model.receivedCalls.length, 0);

    // 2. Flood Conn 1 past maxRpcsPerSec (5) -> auto disconnect
    transport.injectFromClient(1, {
        type: PacketType.ClientUpstream,
        ackPacketSeq: 0,
        ackPacketBitfield: 0,
        clientTimeMs: 100,
        rpcs: Array.from({ length: 10 }, () => ({
            netId: idA,
            compIndex: 0,
            rpcIndex: ownerActionIdx,
            reliable: true,
            args: [1],
        })),
    });
    driver.tick(50);
    assert.equal(transport.disconnected.some((d) => d.connId === 1), true);
});

test('Grid2DAoiPolicy emits DeactivateOp on AOI exit and increments spawnEpoch on re-entry', () => {
    const aoi = new Grid2DAoiPolicy({ cellSize: 10, viewRadiusCells: 1 });
    const world = new NetWorld({ mode: NetMode.DedicatedServer });
    const transport = new MockServerTransport();
    const driver = new ServerNetDriver(world, transport, {
        codec: transport.codec,
        aoiPolicy: aoi,
    });

    const player = new MockNetEntity('Player');
    player.pos = [0, 0, 0];
    const monster = new MockNetEntity('Monster');
    monster.pos = [5, 0, 5];

    world.spawnServerEntity(player, { ownerConnId: 1 });
    const monsterId = world.spawnServerEntity(monster, { ownerConnId: 0 });

    performHandshake(transport, 1);

    // Tick 1: monster is within AOI -> spawnEpoch = 1
    driver.tick(50);
    const ctrl1 = transport.drainSent(1).find((m) => m.pkt.type === PacketType.ReliableControl)
        ?.pkt as ReliableControlPacket;
    const spawn1 = ctrl1.spawns?.find((s) => s.netId === monsterId);
    assert.ok(spawn1);
    assert.equal(spawn1!.spawnEpoch, 1);

    // Tick 2: monster moves far away -> DeactivateOp(monsterId, epoch=1)
    monster.pos = [100, 0, 100];
    driver.tick(50);
    const ctrl2 = transport.drainSent(1).find((m) => m.pkt.type === PacketType.ReliableControl)
        ?.pkt as ReliableControlPacket;
    assert.equal(ctrl2.deactivates?.length, 1);
    assert.equal(ctrl2.deactivates![0].netId, monsterId);
    assert.equal(ctrl2.deactivates![0].spawnEpoch, 1);

    // Tick 3: monster returns into AOI -> SpawnOp with spawnEpoch = 2
    monster.pos = [3, 0, 3];
    driver.tick(50);
    const ctrl3 = transport.drainSent(1).find((m) => m.pkt.type === PacketType.ReliableControl)
        ?.pkt as ReliableControlPacket;
    const spawn2 = ctrl3.spawns?.find((s) => s.netId === monsterId);
    assert.ok(spawn2);
    assert.equal(spawn2!.spawnEpoch, 2);
});
