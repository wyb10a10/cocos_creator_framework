import { ICodec, NetPacket, PacketType } from '../PacketTypes';

const BIGINT_TAG = '__bi';
const BIGINT_REGEX = /^-?\d+$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function utf8ByteLength(str: string): number {
    return textEncoder.encode(str).byteLength;
}

function isValidPacketType(t: unknown): t is PacketType {
    return (
        t === PacketType.Handshake ||
        t === PacketType.HandshakeAck ||
        t === PacketType.ReliableControl ||
        t === PacketType.UnreliableState ||
        t === PacketType.ClientUpstream
    );
}

/**
 * Human-readable JSON wire codec with lossless bigint tagging and maxPacketBytes guard.
 */
export class JsonCodec implements ICodec {
    public readonly isBinary = false;
    public readonly maxPacketBytes: number;

    constructor(maxPacketBytes = 256 * 1024) {
        if (!Number.isFinite(maxPacketBytes) || maxPacketBytes <= 0) {
            throw new Error(`JsonCodec invalid maxPacketBytes: ${maxPacketBytes}`);
        }
        this.maxPacketBytes = maxPacketBytes;
    }

    public encodePacket(pkt: NetPacket): string {
        if (!pkt || !isValidPacketType(pkt.type)) {
            throw new Error(`JsonCodec: invalid packet type ${(pkt as any)?.type}`);
        }
        const json = JSON.stringify(pkt, (_key, value) => {
            if (typeof value === 'bigint') {
                return { [BIGINT_TAG]: value.toString() };
            }
            return value;
        });
        const byteLen = utf8ByteLength(json);
        if (byteLen > this.maxPacketBytes) {
            throw new Error(
                `JsonCodec: encoded packet (${byteLen} bytes) exceeds maxPacketBytes (${this.maxPacketBytes})`
            );
        }
        return json;
    }

    public decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket {
        let text: string;
        if (typeof raw === 'string') {
            const byteLen = utf8ByteLength(raw);
            if (byteLen > this.maxPacketBytes) {
                throw new Error(
                    `JsonCodec: incoming packet (${byteLen} bytes) exceeds maxPacketBytes (${this.maxPacketBytes})`
                );
            }
            text = raw;
        } else {
            const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
            if (bytes.byteLength > this.maxPacketBytes) {
                throw new Error(
                    `JsonCodec: incoming packet (${bytes.byteLength} bytes) exceeds maxPacketBytes (${this.maxPacketBytes})`
                );
            }
            text = textDecoder.decode(bytes);
        }

        const parsed = JSON.parse(text, (_key, value) => {
            if (
                value !== null &&
                typeof value === 'object' &&
                !Array.isArray(value) &&
                BIGINT_TAG in value &&
                typeof value[BIGINT_TAG] === 'string' &&
                Object.keys(value).length === 1 &&
                BIGINT_REGEX.test(value[BIGINT_TAG])
            ) {
                return BigInt(value[BIGINT_TAG]);
            }
            return value;
        });

        if (!parsed || typeof parsed !== 'object' || !isValidPacketType(parsed.type)) {
            throw new Error(`JsonCodec: decoded payload has invalid packet type ${(parsed as any)?.type}`);
        }
        return parsed as NetPacket;
    }
}
