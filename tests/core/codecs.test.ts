import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ClientUpstreamPacket,
    HandshakeAckPacket,
    HandshakePacket,
    ICodec,
    PacketType,
    ReliableControlPacket,
    UnreliableStatePacket,
} from '../../assets/Script/sync/core/PacketTypes';
import { JsonCodec } from '../../assets/Script/sync/core/codecs/JsonCodec';
import { BinaryCodec } from '../../assets/Script/sync/core/codecs/BinaryCodec';

function runRoundTripSuite(name: string, codec: ICodec): void {
    test(`${name}: round-trips Handshake and HandshakeAck packets losslessly`, () => {
        const hs: HandshakePacket = {
            type: PacketType.Handshake,
            protocolVersion: 1,
            schemaHash: 0xdeadbeef,
            clientVersion: '1.2.3-beta',
        };
        const rawHs = codec.encodePacket(hs);
        assert.deepEqual(codec.decodePacket(rawHs), hs);

        const ackOk: HandshakeAckPacket = {
            type: PacketType.HandshakeAck,
            accepted: true,
            assignedConnId: 7,
            serverSchemaHash: 0xdeadbeef,
            serverTimeMs: 1734163200123.5,
        };
        assert.deepEqual(codec.decodePacket(codec.encodePacket(ackOk)), ackOk);

        const ackFail: HandshakeAckPacket = {
            type: PacketType.HandshakeAck,
            accepted: false,
            assignedConnId: 0,
            serverSchemaHash: 0x12345678,
            serverTimeMs: 1000,
            reason: 'SCHEMA_MISMATCH',
        };
        assert.deepEqual(codec.decodePacket(codec.encodePacket(ackFail)), ackFail);
    });

    test(`${name}: round-trips full ReliableControlPacket with all sections`, () => {
        const pkt: ReliableControlPacket = {
            type: PacketType.ReliableControl,
            serverTick: 42,
            serverTimeMs: 2100.25,
            spawns: [
                {
                    netId: 10001,
                    spawnEpoch: 2,
                    prefabKey: 'prefabs/Hero',
                    parentNetId: 0,
                    ownerConnId: 3,
                    conditionEpoch: 1,
                    pos: [12.5, 0, -8.75],
                    rotY: 180,
                    initialSnapshot: {
                        0: { 0: 100, 1: false, 2: '', 3: 0 },
                    },
                },
            ],
            ownerChanges: [
                {
                    netId: 10001,
                    spawnEpoch: 2,
                    ownerConnId: 4,
                    conditionEpoch: 2,
                    condSnapshot: { 0: { 5: 500 } },
                },
            ],
            fullResets: [
                {
                    netId: 10002,
                    spawnEpoch: 1,
                    resetEpoch: 3,
                    snapshot: { 0: { 0: 0, 1: 'reset' } },
                },
            ],
            deactivates: [{ netId: 10003, spawnEpoch: 1 }],
            destroys: [{ netId: 10004, spawnEpoch: 5 }],
            reliableRpcs: [
                {
                    netId: 10001,
                    spawnEpoch: 2,
                    compIndex: 0,
                    rpcIndex: 3,
                    args: ['fireball', -42, false, 0, [1, 2, 3]],
                },
            ],
        };

        const encoded = codec.encodePacket(pkt);
        const decoded = codec.decodePacket(encoded);
        assert.deepEqual(decoded, pkt);
    });

    test(`${name}: round-trips UnreliableStatePacket with falsy values, negatives, nested arrays, and bigint`, () => {
        const pkt: UnreliableStatePacket = {
            type: PacketType.UnreliableState,
            packetSeq: 123456,
            serverTick: 500,
            serverTimeMs: 25000,
            ackClientInputSeq: 789,
            ackedControlEpoch: 2,
            channels: [
                {
                    netId: 10001,
                    spawnEpoch: 1,
                    conditionEpoch: 1,
                    diffs: {
                        0: {
                            0: 0,
                            1: false,
                            2: '',
                            3: -2147483648,
                            4: 2147483647,
                            5: -123.456,
                            6: 9007199254740993n,
                            7: -42n,
                            8: [0, [1, -2, '中文🚀', null, true, false]],
                        },
                    },
                    unreliableRpcs: [
                        {
                            compIndex: 1,
                            rpcIndex: 0,
                            args: [0, false, -1, 3.14159],
                        },
                    ],
                },
            ],
        };

        const encoded = codec.encodePacket(pkt);
        const decoded = codec.decodePacket(encoded);
        assert.deepEqual(decoded, pkt);
    });

    test(`${name}: round-trips ClientUpstreamPacket with uint32 ackPacketBitfield`, () => {
        const pkt: ClientUpstreamPacket = {
            type: PacketType.ClientUpstream,
            ackPacketSeq: 99999,
            ackPacketBitfield: 0x80000001,
            clientTimeMs: 1234567.5,
            rpcs: [
                {
                    netId: 10001,
                    compIndex: 0,
                    rpcIndex: 1,
                    reliable: true,
                    args: [10, -5, 'cast'],
                },
                {
                    netId: 10001,
                    compIndex: 2,
                    rpcIndex: 0,
                    reliable: false,
                    args: [0.5, -0.5],
                },
            ],
        };

        const encoded = codec.encodePacket(pkt);
        const decoded = codec.decodePacket(encoded);
        assert.deepEqual(decoded, pkt);
    });
}

runRoundTripSuite('JsonCodec', new JsonCodec());
runRoundTripSuite('BinaryCodec', new BinaryCodec());

test('JsonCodec and BinaryCodec reject packets exceeding maxPacketBytes', () => {
    const smallJson = new JsonCodec(64);
    const smallBin = new BinaryCodec(64);

    const bigPayload = 'x'.repeat(200);
    const pkt: HandshakePacket = {
        type: PacketType.Handshake,
        protocolVersion: 1,
        schemaHash: 1,
        clientVersion: bigPayload,
    };

    assert.throws(() => smallJson.encodePacket(pkt), /maxPacketBytes/);
    assert.throws(() => smallBin.encodePacket(pkt), /maxPacketBytes/);

    // Decoding oversized raw payload directly must also throw before parsing
    const fullJson = new JsonCodec(1024).encodePacket(pkt);
    const fullBin = new BinaryCodec(1024).encodePacket(pkt);
    assert.throws(() => smallJson.decodePacket(fullJson), /maxPacketBytes/);
    assert.throws(() => smallBin.decodePacket(fullBin), /maxPacketBytes/);
});

test('BinaryCodec rejects deeply nested (>16) payloads, truncated buffers, and is more compact than JsonCodec', () => {
    const bin = new BinaryCodec();
    const json = new JsonCodec();

    // Build nested array of depth 20
    let deep: any = 1;
    for (let i = 0; i < 20; i++) {
        deep = [deep];
    }
    const deepPkt: ClientUpstreamPacket = {
        type: PacketType.ClientUpstream,
        ackPacketSeq: 1,
        ackPacketBitfield: 0,
        clientTimeMs: 10,
        rpcs: [{ netId: 1, compIndex: 0, rpcIndex: 0, reliable: true, args: [deep] }],
    };
    assert.throws(() => bin.encodePacket(deepPkt), /depth/);

    // Truncated packet must throw clean bounds error
    const validBin = bin.encodePacket({
        type: PacketType.Handshake,
        protocolVersion: 1,
        schemaHash: 12345,
        clientVersion: 'v1',
    }) as Uint8Array;
    assert.throws(() => bin.decodePacket(validBin.subarray(0, 3)), /EOF|truncated|bounds/i);

    // Compactness check on typical UnreliableStatePacket
    const typical: UnreliableStatePacket = {
        type: PacketType.UnreliableState,
        packetSeq: 400,
        serverTick: 400,
        serverTimeMs: 20000,
        ackClientInputSeq: 120,
        channels: [
            {
                netId: 10001,
                spawnEpoch: 1,
                conditionEpoch: 1,
                diffs: { 0: { 0: 95, 1: 120, 2: false, 3: 0 } },
            },
            {
                netId: 10002,
                spawnEpoch: 1,
                conditionEpoch: 1,
                diffs: { 0: { 0: 42, 1: -7 } },
            },
        ],
    };
    const binBytes = (bin.encodePacket(typical) as Uint8Array).byteLength;
    const jsonBytes = Buffer.byteLength(json.encodePacket(typical) as string, 'utf8');
    assert.ok(binBytes < jsonBytes, `Expected binary (${binBytes}B) < json (${jsonBytes}B)`);
});
