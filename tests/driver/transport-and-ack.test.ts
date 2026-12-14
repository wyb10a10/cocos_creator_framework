import test from 'node:test';
import assert from 'node:assert/strict';
import { SendReliability } from '../../assets/Script/sync/core/Types';
import {
    DirtyEntityRecord,
    IncomingSequenceWindow,
    OutgoingPacketLedger,
} from '../../assets/Script/sync/driver/SentPacketTracker';
import {
    DYNAMIC_NET_ID_START,
    PackageMap,
    STATIC_NET_ID_MAX,
} from '../../assets/Script/sync/driver/PackageMap';
import { INetEntity, NetRole } from '../../assets/Script/sync/driver/INetEntity';
import { LoopbackHub } from '../../assets/Script/sync/driver/LoopbackTransport';
import {
    WebSocketTransportClient,
    WebSocketTransportServer,
} from '../../assets/Script/sync/driver/WebSocketTransport';

function createDummyEntity(netId = 0): INetEntity {
    return {
        netId,
        spawnEpoch: 1,
        prefabKey: 'Dummy',
        parentNetId: 0,
        ownerConnId: 0,
        conditionEpoch: 1,
        netRole: NetRole.Authority,
        captureChanges: () => false,
        buildFullSnapshot: () => null,
        buildDiff: () => null,
        applyDiff: () => {},
        pruneHistory: () => {},
        getLastChangeVersion: () => 0,
        invokeRpc: () => {},
    };
}

test('Spec P0-1: OutgoingPacketLedger only confirms entities carried in ACKed packets', () => {
    const ledger = new OutgoingPacketLedger();
    const win = new IncomingSequenceWindow();

    const seq1 = ledger.recordSent(2, [
        { netId: 10000, spawnEpoch: 1, conditionEpoch: 1, toVersion: 10 },
    ]);
    const seq2 = ledger.recordSent(3, [
        { netId: 10001, spawnEpoch: 1, conditionEpoch: 1, toVersion: 11 },
    ]);
    assert.equal(seq1, 1);
    assert.equal(seq2, 2);

    // seq1 is LOST; client only receives seq2
    const obs2 = win.observe(seq2);
    assert.equal(obs2.isDuplicateOrTooOld, false);
    assert.equal(obs2.ackPacketSeq, 2);
    assert.equal(obs2.ackPacketBitfield, 0);

    const confirmed = ledger.processAck(obs2.ackPacketSeq, obs2.ackPacketBitfield);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].netId, 10001);
    assert.equal(confirmed[0].toVersion, 11);
    assert.equal(confirmed.some((r) => r.netId === 10000), false);
    assert.equal(ledger.isAcked(seq1), false);
    assert.equal(ledger.isAcked(seq2), true);

    // Re-processing the same ACK must not re-emit already confirmed records
    const confirmedAgain = ledger.processAck(obs2.ackPacketSeq, obs2.ackPacketBitfield);
    assert.equal(confirmedAgain.length, 0);
});

test('Review Focus #2: IncomingSequenceWindow handles seq jumps >= 33 and == 32 without 32-bit shift wrap and handles out-of-order arrivals', () => {
    const win = new IncomingSequenceWindow();
    const obs1 = win.observe(1);
    assert.equal(obs1.ackPacketSeq, 1);
    assert.equal(obs1.ackPacketBitfield, 0);

    // Jump delta = 39 (>= 33): bitfield MUST be 0, never wrapped into low bits
    const jump = win.observe(40);
    assert.equal(jump.isDuplicateOrTooOld, false);
    assert.equal(jump.ackPacketSeq, 40);
    assert.equal(jump.ackPacketBitfield, 0);

    // Jump delta = 2 (gap at 41): bit 1 (for 40) is 1, bit 0 (for 41) is 0
    const obs42 = win.observe(42);
    assert.equal(obs42.ackPacketSeq, 42);
    assert.equal(obs42.ackPacketBitfield, 0b10);

    // Out-of-order arrival of 41: ackPacketSeq stays 42, bit 0 set
    const late41 = win.observe(41);
    assert.equal(late41.isDuplicateOrTooOld, false);
    assert.equal(late41.ackPacketSeq, 42);
    assert.equal(late41.ackPacketBitfield & 0b11, 0b11);

    // Duplicate 41 must be detected
    const dup41 = win.observe(41);
    assert.equal(dup41.isDuplicateOrTooOld, true);
    assert.equal(dup41.ackPacketSeq, 42);

    // Exact delta === 32 jump: 42 -> 74 sets only bit 31 (0x80000000)
    const jump32 = win.observe(74);
    assert.equal(jump32.isDuplicateOrTooOld, false);
    assert.equal(jump32.ackPacketSeq, 74);
    assert.equal(jump32.ackPacketBitfield, 0x80000000);

    // Exact oldest in-window arrival (74 - 32 = 42) is already set -> duplicate
    const dup42 = win.observe(42);
    assert.equal(dup42.isDuplicateOrTooOld, true);

    // Too old (74 - 33 = 41) is rejected without altering state
    const tooOld = win.observe(41);
    assert.equal(tooOld.isDuplicateOrTooOld, true);
    assert.equal(tooOld.ackPacketSeq, 74);
    assert.equal(tooOld.ackPacketBitfield, 0x80000000);
});

test('PackageMap enforces static/dynamic ID ranges, collision detection, and pending bindings', () => {
    const pm = new PackageMap();
    const e1 = createDummyEntity();
    const e2 = createDummyEntity();

    pm.registerStatic(1, e1);
    assert.equal(e1.netId, 1);
    assert.equal(pm.getEntity(1), e1);
    assert.equal(pm.getNetId(e1), 1);

    // Duplicate static ID collision must throw
    assert.throws(() => pm.registerStatic(1, e2), /already registered/i);
    // Out-of-range static ID must throw
    assert.throws(() => pm.registerStatic(0, e2), /static netId/i);
    assert.throws(() => pm.registerStatic(STATIC_NET_ID_MAX + 1, e2), /static netId/i);

    const dynId = pm.allocateDynamicId();
    assert.equal(dynId, DYNAMIC_NET_ID_START);

    let resolved: INetEntity | null = null;
    pm.registerPendingBinding(dynId, (ent) => {
        resolved = ent;
    });
    assert.equal(resolved, null);

    pm.bindEntity(dynId, e2);
    assert.equal(resolved, e2);
    assert.equal(pm.getEntity(dynId), e2);
    assert.equal(pm.getNetId(e2), dynId);

    pm.unbindEntity(dynId);
    assert.equal(pm.getEntity(dynId), null);
    assert.equal(pm.getNetId(e2), 0);
});

test('LoopbackHub virtual clock delivers ReliableOrdered 100% in order and applies deterministic loss & sequencing on UnreliableSequenced', async () => {
    const hub = new LoopbackHub({
        latencyMs: 50,
        jitterMs: 30,
        packetLossRate: 0.5,
        seed: 42,
    });
    await hub.server.start();

    let serverConnId = 0;
    hub.server.onConnect = (id) => {
        serverConnId = id;
    };

    const client = hub.createClient();
    const receivedReliable: number[] = [];
    const receivedUnreliable: number[] = [];

    client.onMessage = (data) => {
        const msg = JSON.parse(data as string);
        if (msg.ch === 'R') {
            receivedReliable.push(msg.seq);
        } else {
            receivedUnreliable.push(msg.seq);
        }
    };

    await client.connect();
    assert.ok(serverConnId > 0);

    const total = 40;
    for (let i = 1; i <= total; i++) {
        hub.server.send(serverConnId, JSON.stringify({ ch: 'R', seq: i }), SendReliability.ReliableOrdered);
        hub.server.send(serverConnId, JSON.stringify({ ch: 'U', seq: i }), SendReliability.UnreliableSequenced);
        hub.advanceTime(5);
    }

    // Advance enough virtual time to drain all in-flight packets (including reliable retransmit delays)
    hub.advanceTime(2000);

    // ReliableOrdered: 100% delivered and strictly ordered 1..40
    assert.equal(receivedReliable.length, total);
    for (let i = 0; i < total; i++) {
        assert.equal(receivedReliable[i], i + 1);
    }

    // UnreliableSequenced: some dropped under 50% loss, strictly increasing sequence (out-of-order filtered)
    assert.ok(receivedUnreliable.length > 0 && receivedUnreliable.length < total);
    for (let i = 1; i < receivedUnreliable.length; i++) {
        assert.ok(
            receivedUnreliable[i] > receivedUnreliable[i - 1],
            `Expected strictly increasing unreliable seq, got ${receivedUnreliable[i - 1]} -> ${receivedUnreliable[i]}`
        );
    }

    // Determinism check: identical seed produces identical unreliable delivery list
    const hub2 = new LoopbackHub({
        latencyMs: 50,
        jitterMs: 30,
        packetLossRate: 0.5,
        seed: 42,
    });
    await hub2.server.start();
    let conn2 = 0;
    hub2.server.onConnect = (id) => {
        conn2 = id;
    };
    const client2 = hub2.createClient();
    const receivedUnreliable2: number[] = [];
    client2.onMessage = (data) => {
        const msg = JSON.parse(data as string);
        if (msg.ch === 'U') receivedUnreliable2.push(msg.seq);
    };
    await client2.connect();
    for (let i = 1; i <= total; i++) {
        hub2.server.send(conn2, JSON.stringify({ ch: 'R', seq: i }), SendReliability.ReliableOrdered);
        hub2.server.send(conn2, JSON.stringify({ ch: 'U', seq: i }), SendReliability.UnreliableSequenced);
        hub2.advanceTime(5);
    }
    hub2.advanceTime(2000);
    assert.deepEqual(receivedUnreliable2, receivedUnreliable);
});

test('WebSocketTransport exchanges text and binary messages and coalesces UnreliableSequenced under backpressure', async () => {
    const server = new WebSocketTransportServer({ highWaterMarkBytes: 64 * 1024 });
    const client = new WebSocketTransportClient({ highWaterMarkBytes: 64 * 1024 });

    let acceptedConnId = 0;
    const serverReceived: Array<string | Uint8Array> = [];
    const clientReceived: Array<string | Uint8Array> = [];

    server.onConnect = (id) => {
        acceptedConnId = id;
    };
    server.onMessage = (_id, data) => {
        serverReceived.push(data);
    };
    client.onMessage = (data) => {
        clientReceived.push(data);
    };

    await server.start({ host: '127.0.0.1', port: 0 });
    const port = server.port;
    assert.ok(port > 0);

    await client.connect({ url: `ws://127.0.0.1:${port}` });

    // Wait briefly until server registers connection
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(acceptedConnId > 0);

    client.send('hello-json', SendReliability.ReliableOrdered);
    server.send(acceptedConnId, new Uint8Array([1, 2, 3, 4]), SendReliability.UnreliableSequenced);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(serverReceived.length, 1);
    assert.equal(serverReceived[0], 'hello-json');
    assert.equal(clientReceived.length, 1);
    assert.deepEqual(Array.from(clientReceived[0] as Uint8Array), [1, 2, 3, 4]);

    // Test backpressure coalescing directly using zero-byte highWaterMark + simulated bufferedAmount
    const congestedServer = new WebSocketTransportServer({ highWaterMarkBytes: 10 });
    const sentPayloads: Array<string | Uint8Array> = [];
    let mockBufferedAmount = 100;
    const fakeWs: any = {
        readyState: 1, // OPEN
        get bufferedAmount() {
            return mockBufferedAmount;
        },
        send(payload: string | Uint8Array) {
            sentPayloads.push(payload);
        },
        close() {},
        on() {},
    };
    congestedServer.attachRawSocketForTest(1, fakeWs);

    // Under congestion, UnreliableSequenced frames coalesce so only the latest survives
    congestedServer.send(1, 'u1', SendReliability.UnreliableSequenced);
    congestedServer.send(1, 'u2', SendReliability.UnreliableSequenced);
    congestedServer.send(1, 'u3', SendReliability.UnreliableSequenced);
    // ReliableOrdered MUST NOT be dropped or delayed by backpressure
    congestedServer.send(1, 'r1', SendReliability.ReliableOrdered);

    assert.deepEqual(sentPayloads, ['r1']);
    assert.equal(congestedServer.getCoalescedCount(1), 2);

    // When socket drains, only 'u3' is flushed
    mockBufferedAmount = 0;
    congestedServer.flushPending(1);
    assert.deepEqual(sentPayloads, ['r1', 'u3']);

    congestedServer.stop();
    client.disconnect();
    server.stop();
});
