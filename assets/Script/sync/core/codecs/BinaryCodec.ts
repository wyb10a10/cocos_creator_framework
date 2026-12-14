import {
    ChannelStateFrame,
    ClientRpcOp,
    ClientUpstreamPacket,
    EntityEpochOp,
    FullResetOp,
    HandshakeAckPacket,
    HandshakePacket,
    ICodec,
    NetPacket,
    OwnerChangeOp,
    PacketType,
    ReliableControlPacket,
    ReliableRpcOp,
    SpawnOp,
    UnreliableRpcOp,
    UnreliableStatePacket,
} from '../PacketTypes';

const MAX_RECURSION_DEPTH = 16;
const INT64_MIN = -(1n << 63n);
const INT64_MAX = (1n << 63n) - 1n;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

enum ValueTag {
    Null = 0,
    Undefined = 1,
    False = 2,
    True = 3,
    SVarInt = 4,
    Float64 = 5,
    BigInt64 = 6,
    BigIntStr = 7,
    StringUTF8 = 8,
    Array = 9,
    Uint8KeyObject = 10,
    StringKeyObject = 11,
}

function isUint8KeyString(key: string): boolean {
    if (key.length === 0 || key.length > 3) return false;
    if (key.length > 1 && key.charCodeAt(0) === 48) return false; // no leading zero like "01"
    let n = 0;
    for (let i = 0; i < key.length; i++) {
        const c = key.charCodeAt(i);
        if (c < 48 || c > 57) return false;
        n = n * 10 + (c - 48);
    }
    return n >= 0 && n <= 255;
}

class BinaryWriter {
    private buf: Uint8Array;
    private view: DataView;
    private offset: number = 0;
    private readonly maxBytes: number;

    constructor(maxBytes: number, initialCapacity = 256) {
        this.maxBytes = maxBytes;
        const cap = Math.min(Math.max(initialCapacity, 64), Math.max(maxBytes, 64));
        this.buf = new Uint8Array(cap);
        this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    }

    private ensure(extra: number): void {
        const needed = this.offset + extra;
        if (needed > this.maxBytes) {
            throw new Error(
                `BinaryCodec: encoded packet (${needed} bytes) exceeds maxPacketBytes (${this.maxBytes})`
            );
        }
        if (needed <= this.buf.byteLength) return;
        let nextCap = this.buf.byteLength * 2;
        while (nextCap < needed) nextCap *= 2;
        if (nextCap > this.maxBytes) nextCap = this.maxBytes;
        const nextBuf = new Uint8Array(nextCap);
        nextBuf.set(this.buf.subarray(0, this.offset));
        this.buf = nextBuf;
        this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
    }

    public writeUint8(v: number): void {
        this.ensure(1);
        this.buf[this.offset++] = v & 0xff;
    }

    public writeUint32(v: number): void {
        this.ensure(4);
        this.view.setUint32(this.offset, v >>> 0, true);
        this.offset += 4;
    }

    public writeFloat64(v: number): void {
        this.ensure(8);
        this.view.setFloat64(this.offset, v, true);
        this.offset += 8;
    }

    public writeBigInt64(v: bigint): void {
        this.ensure(8);
        this.view.setBigInt64(this.offset, v, true);
        this.offset += 8;
    }

    /** Unsigned LEB128 VarInt supporting 0 .. Number.MAX_SAFE_INTEGER */
    public writeUVarInt(value: number): void {
        if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
            throw new Error(`BinaryCodec: invalid unsigned varint value ${value}`);
        }
        let v = value;
        while (v >= 0x80) {
            this.writeUint8((v % 0x80) | 0x80);
            v = Math.floor(v / 0x80);
        }
        this.writeUint8(v);
    }

    /** Signed int32 ZigZag + LEB128 VarInt */
    public writeSVarInt(value: number): void {
        const zigzag = ((value << 1) ^ (value >> 31)) >>> 0;
        this.writeUVarInt(zigzag);
    }

    public writeString(str: string): void {
        const encoded = textEncoder.encode(str);
        this.writeUVarInt(encoded.byteLength);
        this.ensure(encoded.byteLength);
        this.buf.set(encoded, this.offset);
        this.offset += encoded.byteLength;
    }

    public writeValue(val: any, depth: number): void {
        if (depth > MAX_RECURSION_DEPTH) {
            throw new Error(`BinaryCodec: max recursion depth (${MAX_RECURSION_DEPTH}) exceeded`);
        }

        if (val === null) {
            this.writeUint8(ValueTag.Null);
            return;
        }
        if (val === undefined) {
            this.writeUint8(ValueTag.Undefined);
            return;
        }

        switch (typeof val) {
            case 'boolean':
                this.writeUint8(val ? ValueTag.True : ValueTag.False);
                return;

            case 'number': {
                if (
                    Number.isInteger(val) &&
                    !Object.is(val, -0) &&
                    val >= -2147483648 &&
                    val <= 2147483647
                ) {
                    this.writeUint8(ValueTag.SVarInt);
                    this.writeSVarInt(val);
                } else {
                    this.writeUint8(ValueTag.Float64);
                    this.writeFloat64(val);
                }
                return;
            }

            case 'bigint': {
                if (val >= INT64_MIN && val <= INT64_MAX) {
                    this.writeUint8(ValueTag.BigInt64);
                    this.writeBigInt64(val);
                } else {
                    this.writeUint8(ValueTag.BigIntStr);
                    this.writeString(val.toString());
                }
                return;
            }

            case 'string':
                this.writeUint8(ValueTag.StringUTF8);
                this.writeString(val);
                return;

            case 'object': {
                if (Array.isArray(val)) {
                    this.writeUint8(ValueTag.Array);
                    this.writeUVarInt(val.length);
                    for (let i = 0; i < val.length; i++) {
                        this.writeValue(val[i], depth + 1);
                    }
                    return;
                }

                const keys = Object.keys(val);
                let allUint8 = true;
                for (let i = 0; i < keys.length; i++) {
                    if (!isUint8KeyString(keys[i])) {
                        allUint8 = false;
                        break;
                    }
                }

                if (allUint8) {
                    this.writeUint8(ValueTag.Uint8KeyObject);
                    this.writeUVarInt(keys.length);
                    for (let i = 0; i < keys.length; i++) {
                        const k = keys[i];
                        this.writeUint8(Number(k));
                        this.writeValue(val[k], depth + 1);
                    }
                } else {
                    this.writeUint8(ValueTag.StringKeyObject);
                    this.writeUVarInt(keys.length);
                    for (let i = 0; i < keys.length; i++) {
                        const k = keys[i];
                        this.writeString(k);
                        this.writeValue(val[k], depth + 1);
                    }
                }
                return;
            }

            default:
                throw new Error(`BinaryCodec: unsupported value type "${typeof val}"`);
        }
    }

    public finish(): Uint8Array {
        return this.buf.slice(0, this.offset);
    }
}

class BinaryReader {
    private readonly buf: Uint8Array;
    private readonly view: DataView;
    private offset: number = 0;

    constructor(bytes: Uint8Array) {
        this.buf = bytes;
        this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    private ensureAvailable(count: number): void {
        if (count < 0 || this.offset + count > this.buf.byteLength) {
            throw new Error(
                `BinaryCodec: unexpected EOF (need ${count} bytes at offset ${this.offset}, length ${this.buf.byteLength})`
            );
        }
    }

    public remaining(): number {
        return this.buf.byteLength - this.offset;
    }

    public readUint8(): number {
        this.ensureAvailable(1);
        return this.buf[this.offset++];
    }

    public readUint32(): number {
        this.ensureAvailable(4);
        const v = this.view.getUint32(this.offset, true);
        this.offset += 4;
        return v >>> 0;
    }

    public readFloat64(): number {
        this.ensureAvailable(8);
        const v = this.view.getFloat64(this.offset, true);
        this.offset += 8;
        return v;
    }

    public readBigInt64(): bigint {
        this.ensureAvailable(8);
        const v = this.view.getBigInt64(this.offset, true);
        this.offset += 8;
        return v;
    }

    public readUVarInt(): number {
        let result = 0;
        let multiplier = 1;
        for (let i = 0; i < 8; i++) {
            const byte = this.readUint8();
            result += (byte & 0x7f) * multiplier;
            if ((byte & 0x80) === 0) {
                return result;
            }
            multiplier *= 128;
        }
        throw new Error('BinaryCodec: malformed varint (too many continuation bytes)');
    }

    public readSVarInt(): number {
        const zigzag = this.readUVarInt() >>> 0;
        return (zigzag >>> 1) ^ -(zigzag & 1);
    }

    public readString(): string {
        const byteLen = this.readUVarInt();
        this.ensureAvailable(byteLen);
        const slice = this.buf.subarray(this.offset, this.offset + byteLen);
        this.offset += byteLen;
        return textDecoder.decode(slice);
    }

    public readValue(depth: number): any {
        if (depth > MAX_RECURSION_DEPTH) {
            throw new Error(`BinaryCodec: max recursion depth (${MAX_RECURSION_DEPTH}) exceeded`);
        }

        const tag = this.readUint8();
        switch (tag) {
            case ValueTag.Null:
                return null;
            case ValueTag.Undefined:
                return undefined;
            case ValueTag.False:
                return false;
            case ValueTag.True:
                return true;
            case ValueTag.SVarInt:
                return this.readSVarInt();
            case ValueTag.Float64:
                return this.readFloat64();
            case ValueTag.BigInt64:
                return this.readBigInt64();
            case ValueTag.BigIntStr:
                return BigInt(this.readString());
            case ValueTag.StringUTF8:
                return this.readString();
            case ValueTag.Array: {
                const len = this.readUVarInt();
                if (len > this.remaining()) {
                    throw new Error(`BinaryCodec: declared array length ${len} exceeds remaining bytes`);
                }
                const arr = new Array<any>(len);
                for (let i = 0; i < len; i++) {
                    arr[i] = this.readValue(depth + 1);
                }
                return arr;
            }
            case ValueTag.Uint8KeyObject: {
                const count = this.readUVarInt();
                if (count * 2 > this.remaining()) {
                    throw new Error(`BinaryCodec: declared object size ${count} exceeds remaining bytes`);
                }
                const obj: Record<number, any> = {};
                for (let i = 0; i < count; i++) {
                    const key = this.readUint8();
                    obj[key] = this.readValue(depth + 1);
                }
                return obj;
            }
            case ValueTag.StringKeyObject: {
                const count = this.readUVarInt();
                if (count * 2 > this.remaining()) {
                    throw new Error(`BinaryCodec: declared object size ${count} exceeds remaining bytes`);
                }
                const obj: Record<string, any> = {};
                for (let i = 0; i < count; i++) {
                    const key = this.readString();
                    obj[key] = this.readValue(depth + 1);
                }
                return obj;
            }
            default:
                throw new Error(`BinaryCodec: unknown ValueTag ${tag}`);
        }
    }
}

/**
 * Compact binary wire codec using LEB128/ZigZag VarInts, uint8-key object maps,
 * strict bounds checks, recursion depth limit (<= 16), and maxPacketBytes enforcement.
 */
export class BinaryCodec implements ICodec {
    public readonly isBinary = true;
    public readonly maxPacketBytes: number;

    constructor(maxPacketBytes = 256 * 1024) {
        if (!Number.isFinite(maxPacketBytes) || maxPacketBytes <= 0) {
            throw new Error(`BinaryCodec invalid maxPacketBytes: ${maxPacketBytes}`);
        }
        this.maxPacketBytes = maxPacketBytes;
    }

    public encodePacket(pkt: NetPacket): Uint8Array {
        const w = new BinaryWriter(this.maxPacketBytes);
        w.writeUint8(pkt.type);

        switch (pkt.type) {
            case PacketType.Handshake:
                this.encodeHandshake(w, pkt);
                break;
            case PacketType.HandshakeAck:
                this.encodeHandshakeAck(w, pkt);
                break;
            case PacketType.ReliableControl:
                this.encodeReliableControl(w, pkt);
                break;
            case PacketType.UnreliableState:
                this.encodeUnreliableState(w, pkt);
                break;
            case PacketType.ClientUpstream:
                this.encodeClientUpstream(w, pkt);
                break;
            default:
                throw new Error(`BinaryCodec: unknown PacketType ${(pkt as any)?.type}`);
        }

        return w.finish();
    }

    public decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket {
        if (typeof raw === 'string') {
            throw new Error('BinaryCodec: expected Uint8Array or ArrayBuffer, received string');
        }
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        if (bytes.byteLength > this.maxPacketBytes) {
            throw new Error(
                `BinaryCodec: incoming packet (${bytes.byteLength} bytes) exceeds maxPacketBytes (${this.maxPacketBytes})`
            );
        }
        const r = new BinaryReader(bytes);
        const type = r.readUint8();

        switch (type) {
            case PacketType.Handshake:
                return this.decodeHandshake(r);
            case PacketType.HandshakeAck:
                return this.decodeHandshakeAck(r);
            case PacketType.ReliableControl:
                return this.decodeReliableControl(r);
            case PacketType.UnreliableState:
                return this.decodeUnreliableState(r);
            case PacketType.ClientUpstream:
                return this.decodeClientUpstream(r);
            default:
                throw new Error(`BinaryCodec: unknown PacketType ${type}`);
        }
    }

    private encodeHandshake(w: BinaryWriter, pkt: HandshakePacket): void {
        w.writeUVarInt(pkt.protocolVersion);
        w.writeUint32(pkt.schemaHash);
        const flags = pkt.clientVersion !== undefined ? 1 : 0;
        w.writeUint8(flags);
        if (pkt.clientVersion !== undefined) {
            w.writeString(pkt.clientVersion);
        }
    }

    private decodeHandshake(r: BinaryReader): HandshakePacket {
        const protocolVersion = r.readUVarInt();
        const schemaHash = r.readUint32();
        const flags = r.readUint8();
        const pkt: HandshakePacket = {
            type: PacketType.Handshake,
            protocolVersion,
            schemaHash,
        };
        if ((flags & 1) !== 0) {
            pkt.clientVersion = r.readString();
        }
        return pkt;
    }

    private encodeHandshakeAck(w: BinaryWriter, pkt: HandshakeAckPacket): void {
        let flags = pkt.accepted ? 1 : 0;
        if (pkt.reason !== undefined) flags |= 2;
        w.writeUint8(flags);
        w.writeUVarInt(pkt.assignedConnId);
        w.writeUint32(pkt.serverSchemaHash);
        w.writeFloat64(pkt.serverTimeMs);
        if (pkt.reason !== undefined) {
            w.writeString(pkt.reason);
        }
    }

    private decodeHandshakeAck(r: BinaryReader): HandshakeAckPacket {
        const flags = r.readUint8();
        const assignedConnId = r.readUVarInt();
        const serverSchemaHash = r.readUint32();
        const serverTimeMs = r.readFloat64();
        const pkt: HandshakeAckPacket = {
            type: PacketType.HandshakeAck,
            accepted: (flags & 1) !== 0,
            assignedConnId,
            serverSchemaHash,
            serverTimeMs,
        };
        if ((flags & 2) !== 0) {
            pkt.reason = r.readString();
        }
        return pkt;
    }

    private encodeReliableControl(w: BinaryWriter, pkt: ReliableControlPacket): void {
        w.writeUVarInt(pkt.serverTick);
        w.writeFloat64(pkt.serverTimeMs);

        let mask = 0;
        if (pkt.spawns !== undefined) mask |= 1 << 0;
        if (pkt.ownerChanges !== undefined) mask |= 1 << 1;
        if (pkt.fullResets !== undefined) mask |= 1 << 2;
        if (pkt.deactivates !== undefined) mask |= 1 << 3;
        if (pkt.destroys !== undefined) mask |= 1 << 4;
        if (pkt.reliableRpcs !== undefined) mask |= 1 << 5;
        w.writeUint8(mask);

        if (pkt.spawns !== undefined) {
            w.writeUVarInt(pkt.spawns.length);
            for (const s of pkt.spawns) {
                w.writeUVarInt(s.netId);
                w.writeUVarInt(s.spawnEpoch);
                w.writeString(s.prefabKey);
                w.writeUVarInt(s.parentNetId);
                w.writeUVarInt(s.ownerConnId);
                w.writeUVarInt(s.conditionEpoch);
                let sFlags = 0;
                if (s.pos !== undefined) sFlags |= 1;
                if (s.rotY !== undefined) sFlags |= 2;
                if (s.initialSnapshot !== undefined) sFlags |= 4;
                if (s.layoutHash !== undefined) sFlags |= 8;
                w.writeUint8(sFlags);
                if (s.pos !== undefined) {
                    w.writeFloat64(s.pos[0]);
                    w.writeFloat64(s.pos[1]);
                    w.writeFloat64(s.pos[2]);
                }
                if (s.rotY !== undefined) {
                    w.writeFloat64(s.rotY);
                }
                if (s.initialSnapshot !== undefined) {
                    w.writeValue(s.initialSnapshot, 0);
                }
                if (s.layoutHash !== undefined) {
                    w.writeUint32(s.layoutHash >>> 0);
                }
            }
        }

        if (pkt.ownerChanges !== undefined) {
            w.writeUVarInt(pkt.ownerChanges.length);
            for (const o of pkt.ownerChanges) {
                w.writeUVarInt(o.netId);
                w.writeUVarInt(o.spawnEpoch);
                w.writeUVarInt(o.ownerConnId);
                w.writeUVarInt(o.conditionEpoch);
                const hasSnap = o.condSnapshot !== undefined ? 1 : 0;
                w.writeUint8(hasSnap);
                if (o.condSnapshot !== undefined) {
                    w.writeValue(o.condSnapshot, 0);
                }
            }
        }

        if (pkt.fullResets !== undefined) {
            w.writeUVarInt(pkt.fullResets.length);
            for (const f of pkt.fullResets) {
                w.writeUVarInt(f.netId);
                w.writeUVarInt(f.spawnEpoch);
                w.writeUVarInt(f.resetEpoch);
                w.writeValue(f.snapshot, 0);
            }
        }

        if (pkt.deactivates !== undefined) {
            w.writeUVarInt(pkt.deactivates.length);
            for (const d of pkt.deactivates) {
                w.writeUVarInt(d.netId);
                w.writeUVarInt(d.spawnEpoch);
            }
        }

        if (pkt.destroys !== undefined) {
            w.writeUVarInt(pkt.destroys.length);
            for (const d of pkt.destroys) {
                w.writeUVarInt(d.netId);
                w.writeUVarInt(d.spawnEpoch);
            }
        }

        if (pkt.reliableRpcs !== undefined) {
            w.writeUVarInt(pkt.reliableRpcs.length);
            for (const rpc of pkt.reliableRpcs) {
                w.writeUVarInt(rpc.netId);
                w.writeUVarInt(rpc.spawnEpoch);
                w.writeUint8(rpc.compIndex);
                w.writeUint8(rpc.rpcIndex);
                w.writeValue(rpc.args, 0);
            }
        }
    }

    private decodeReliableControl(r: BinaryReader): ReliableControlPacket {
        const serverTick = r.readUVarInt();
        const serverTimeMs = r.readFloat64();
        const mask = r.readUint8();

        const pkt: ReliableControlPacket = {
            type: PacketType.ReliableControl,
            serverTick,
            serverTimeMs,
        };

        if ((mask & (1 << 0)) !== 0) {
            const count = r.readUVarInt();
            const spawns: SpawnOp[] = [];
            for (let i = 0; i < count; i++) {
                const netId = r.readUVarInt();
                const spawnEpoch = r.readUVarInt();
                const prefabKey = r.readString();
                const parentNetId = r.readUVarInt();
                const ownerConnId = r.readUVarInt();
                const conditionEpoch = r.readUVarInt();
                const sFlags = r.readUint8();
                const op: SpawnOp = {
                    netId,
                    spawnEpoch,
                    prefabKey,
                    parentNetId,
                    ownerConnId,
                    conditionEpoch,
                };
                if ((sFlags & 1) !== 0) {
                    op.pos = [r.readFloat64(), r.readFloat64(), r.readFloat64()];
                }
                if ((sFlags & 2) !== 0) {
                    op.rotY = r.readFloat64();
                }
                if ((sFlags & 4) !== 0) {
                    op.initialSnapshot = r.readValue(0);
                }
                if ((sFlags & 8) !== 0) {
                    op.layoutHash = r.readUint32();
                }
                spawns.push(op);
            }
            pkt.spawns = spawns;
        }

        if ((mask & (1 << 1)) !== 0) {
            const count = r.readUVarInt();
            const ownerChanges: OwnerChangeOp[] = [];
            for (let i = 0; i < count; i++) {
                const netId = r.readUVarInt();
                const spawnEpoch = r.readUVarInt();
                const ownerConnId = r.readUVarInt();
                const conditionEpoch = r.readUVarInt();
                const hasSnap = r.readUint8();
                const op: OwnerChangeOp = { netId, spawnEpoch, ownerConnId, conditionEpoch };
                if (hasSnap !== 0) {
                    op.condSnapshot = r.readValue(0);
                }
                ownerChanges.push(op);
            }
            pkt.ownerChanges = ownerChanges;
        }

        if ((mask & (1 << 2)) !== 0) {
            const count = r.readUVarInt();
            const fullResets: FullResetOp[] = [];
            for (let i = 0; i < count; i++) {
                const netId = r.readUVarInt();
                const spawnEpoch = r.readUVarInt();
                const resetEpoch = r.readUVarInt();
                const snapshot = r.readValue(0);
                fullResets.push({ netId, spawnEpoch, resetEpoch, snapshot });
            }
            pkt.fullResets = fullResets;
        }

        if ((mask & (1 << 3)) !== 0) {
            const count = r.readUVarInt();
            const deactivates: EntityEpochOp[] = [];
            for (let i = 0; i < count; i++) {
                deactivates.push({ netId: r.readUVarInt(), spawnEpoch: r.readUVarInt() });
            }
            pkt.deactivates = deactivates;
        }

        if ((mask & (1 << 4)) !== 0) {
            const count = r.readUVarInt();
            const destroys: EntityEpochOp[] = [];
            for (let i = 0; i < count; i++) {
                destroys.push({ netId: r.readUVarInt(), spawnEpoch: r.readUVarInt() });
            }
            pkt.destroys = destroys;
        }

        if ((mask & (1 << 5)) !== 0) {
            const count = r.readUVarInt();
            const reliableRpcs: ReliableRpcOp[] = [];
            for (let i = 0; i < count; i++) {
                reliableRpcs.push({
                    netId: r.readUVarInt(),
                    spawnEpoch: r.readUVarInt(),
                    compIndex: r.readUint8(),
                    rpcIndex: r.readUint8(),
                    args: r.readValue(0),
                });
            }
            pkt.reliableRpcs = reliableRpcs;
        }

        return pkt;
    }

    private encodeUnreliableState(w: BinaryWriter, pkt: UnreliableStatePacket): void {
        w.writeUVarInt(pkt.packetSeq);
        w.writeUVarInt(pkt.serverTick);
        w.writeFloat64(pkt.serverTimeMs);
        w.writeUVarInt(pkt.ackClientInputSeq);

        let flags = 0;
        if (pkt.ackedControlEpoch !== undefined) flags |= 1;
        if (pkt.channels !== undefined) flags |= 2;
        w.writeUint8(flags);

        if (pkt.ackedControlEpoch !== undefined) {
            w.writeUVarInt(pkt.ackedControlEpoch);
        }

        if (pkt.channels !== undefined) {
            w.writeUVarInt(pkt.channels.length);
            for (const ch of pkt.channels) {
                w.writeUVarInt(ch.netId);
                w.writeUVarInt(ch.spawnEpoch);
                w.writeUVarInt(ch.conditionEpoch);
                let cFlags = 0;
                if (ch.diffs !== undefined) cFlags |= 1;
                if (ch.unreliableRpcs !== undefined) cFlags |= 2;
                if (ch.resetEpoch !== undefined && ch.resetEpoch > 0) cFlags |= 4;
                w.writeUint8(cFlags);
                if (ch.diffs !== undefined) {
                    w.writeValue(ch.diffs, 0);
                }
                if (ch.unreliableRpcs !== undefined) {
                    w.writeUVarInt(ch.unreliableRpcs.length);
                    for (const rpc of ch.unreliableRpcs) {
                        w.writeUint8(rpc.compIndex);
                        w.writeUint8(rpc.rpcIndex);
                        w.writeValue(rpc.args, 0);
                    }
                }
                if (ch.resetEpoch !== undefined && ch.resetEpoch > 0) {
                    w.writeUVarInt(ch.resetEpoch);
                }
            }
        }
    }

    private decodeUnreliableState(r: BinaryReader): UnreliableStatePacket {
        const packetSeq = r.readUVarInt();
        const serverTick = r.readUVarInt();
        const serverTimeMs = r.readFloat64();
        const ackClientInputSeq = r.readUVarInt();
        const flags = r.readUint8();

        const pkt: UnreliableStatePacket = {
            type: PacketType.UnreliableState,
            packetSeq,
            serverTick,
            serverTimeMs,
            ackClientInputSeq,
        };

        if ((flags & 1) !== 0) {
            pkt.ackedControlEpoch = r.readUVarInt();
        }

        if ((flags & 2) !== 0) {
            const count = r.readUVarInt();
            const channels: ChannelStateFrame[] = [];
            for (let i = 0; i < count; i++) {
                const netId = r.readUVarInt();
                const spawnEpoch = r.readUVarInt();
                const conditionEpoch = r.readUVarInt();
                const cFlags = r.readUint8();
                const ch: ChannelStateFrame = { netId, spawnEpoch, conditionEpoch };
                if ((cFlags & 1) !== 0) {
                    ch.diffs = r.readValue(0);
                }
                if ((cFlags & 2) !== 0) {
                    const rpcCount = r.readUVarInt();
                    const rpcs: UnreliableRpcOp[] = [];
                    for (let j = 0; j < rpcCount; j++) {
                        rpcs.push({
                            compIndex: r.readUint8(),
                            rpcIndex: r.readUint8(),
                            args: r.readValue(0),
                        });
                    }
                    ch.unreliableRpcs = rpcs;
                }
                if ((cFlags & 4) !== 0) {
                    ch.resetEpoch = r.readUVarInt();
                }
                channels.push(ch);
            }
            pkt.channels = channels;
        }

        return pkt;
    }

    private encodeClientUpstream(w: BinaryWriter, pkt: ClientUpstreamPacket): void {
        w.writeUVarInt(pkt.ackPacketSeq);
        w.writeUint32(pkt.ackPacketBitfield);
        w.writeFloat64(pkt.clientTimeMs);

        const hasRpcs = pkt.rpcs !== undefined ? 1 : 0;
        w.writeUint8(hasRpcs);
        if (pkt.rpcs !== undefined) {
            w.writeUVarInt(pkt.rpcs.length);
            for (const rpc of pkt.rpcs) {
                w.writeUVarInt(rpc.netId);
                w.writeUint8(rpc.compIndex);
                w.writeUint8(rpc.rpcIndex);
                w.writeUint8(rpc.reliable ? 1 : 0);
                w.writeValue(rpc.args, 0);
            }
        }
    }

    private decodeClientUpstream(r: BinaryReader): ClientUpstreamPacket {
        const ackPacketSeq = r.readUVarInt();
        const ackPacketBitfield = r.readUint32();
        const clientTimeMs = r.readFloat64();
        const hasRpcs = r.readUint8();

        const pkt: ClientUpstreamPacket = {
            type: PacketType.ClientUpstream,
            ackPacketSeq,
            ackPacketBitfield,
            clientTimeMs,
        };

        if (hasRpcs !== 0) {
            const count = r.readUVarInt();
            const rpcs: ClientRpcOp[] = [];
            for (let i = 0; i < count; i++) {
                rpcs.push({
                    netId: r.readUVarInt(),
                    compIndex: r.readUint8(),
                    rpcIndex: r.readUint8(),
                    reliable: r.readUint8() !== 0,
                    args: r.readValue(0),
                });
            }
            pkt.rpcs = rpcs;
        }

        return pkt;
    }
}
