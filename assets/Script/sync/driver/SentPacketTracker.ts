/**
 * Packet-level sent ledger and 32-bit wrap-safe receive sequence window (Spec §6.2).
 * Zero engine ('cc') dependencies.
 */

export interface DirtyEntityRecord {
    netId: number;
    spawnEpoch: number;
    conditionEpoch: number;
    toVersion: number;
}

export interface SentPacketRecord {
    packetSeq: number;
    serverTick: number;
    acked: boolean;
    dirtyEntities: DirtyEntityRecord[];
}

export const DEFAULT_LEDGER_CAPACITY = 64;

/**
 * Per-connection 64-slot ring buffer of sent UnreliableStatePacket records.
 * Only entities that actually emitted non-null state diffs in a packet are recorded.
 */
export class OutgoingPacketLedger {
    public readonly capacity: number;
    private readonly slots: Array<SentPacketRecord | null>;
    private nextSeq: number = 1;
    private highestAckedSeq: number = 0;

    constructor(capacity: number = DEFAULT_LEDGER_CAPACITY) {
        if (!Number.isInteger(capacity) || capacity < 33) {
            throw new Error(`OutgoingPacketLedger capacity must be an integer >= 33 (got ${capacity})`);
        }
        this.capacity = capacity;
        this.slots = new Array<SentPacketRecord | null>(capacity).fill(null);
    }

    public recordSent(serverTick: number, dirtyEntities: DirtyEntityRecord[]): number {
        const packetSeq = this.nextSeq;
        this.nextSeq = this.nextSeq + 1;

        const slotIdx = packetSeq % this.capacity;
        this.slots[slotIdx] = {
            packetSeq,
            serverTick,
            acked: false,
            dirtyEntities: dirtyEntities.slice(),
        };
        return packetSeq;
    }

    /**
     * Processes a client's (ackPacketSeq, ackBitfield) confirmation and returns
     * all DirtyEntityRecord items belonging to newly confirmed packets.
     */
    public processAck(ackPacketSeq: number, ackBitfield: number): DirtyEntityRecord[] {
        if (ackPacketSeq <= 0) {
            return [];
        }
        const mask = ackBitfield >>> 0;
        if (ackPacketSeq > this.highestAckedSeq) {
            this.highestAckedSeq = ackPacketSeq;
        }

        const newlyConfirmed: DirtyEntityRecord[] = [];

        // Check older packets in bitfield from oldest (bit 31) to newest (bit 0)
        for (let bit = 31; bit >= 0; bit--) {
            if (((mask >>> bit) & 1) !== 0) {
                const seq = ackPacketSeq - 1 - bit;
                if (seq > 0) {
                    this.confirmSeq(seq, newlyConfirmed);
                }
            }
        }

        // Check ackPacketSeq itself
        this.confirmSeq(ackPacketSeq, newlyConfirmed);

        return newlyConfirmed;
    }

    public isAcked(packetSeq: number): boolean {
        if (packetSeq <= 0) return false;
        const rec = this.slots[packetSeq % this.capacity];
        return rec !== null && rec.packetSeq === packetSeq && rec.acked;
    }

    public getRecord(packetSeq: number): SentPacketRecord | null {
        if (packetSeq <= 0) return null;
        const rec = this.slots[packetSeq % this.capacity];
        return rec !== null && rec.packetSeq === packetSeq ? rec : null;
    }

    public getHighestAckedSeq(): number {
        return this.highestAckedSeq;
    }

    public reset(): void {
        this.slots.fill(null);
        this.nextSeq = 1;
        this.highestAckedSeq = 0;
    }

    private confirmSeq(seq: number, out: DirtyEntityRecord[]): void {
        const rec = this.slots[seq % this.capacity];
        if (!rec || rec.packetSeq !== seq || rec.acked) {
            return;
        }
        rec.acked = true;
        for (let i = 0; i < rec.dirtyEntities.length; i++) {
            out.push(rec.dirtyEntities[i]);
        }
    }
}

export interface SequenceObserveResult {
    isDuplicateOrTooOld: boolean;
    ackPacketSeq: number;
    ackPacketBitfield: number;
}

/**
 * Client-side receive sequence tracker maintaining highest received packetSeq
 * and a 32-bit bitfield covering [highest - 32, highest - 1].
 *
 * Explicitly guards delta >= 33 and delta === 32 to avoid JavaScript's
 * modulo-32 shift wraparound trap (where `1 << 32 === 1`).
 */
export class IncomingSequenceWindow {
    private highestSeq: number = 0;
    private bitfield: number = 0;

    public observe(packetSeq: number): SequenceObserveResult {
        if (!Number.isInteger(packetSeq) || packetSeq <= 0) {
            return {
                isDuplicateOrTooOld: true,
                ackPacketSeq: this.highestSeq,
                ackPacketBitfield: this.bitfield,
            };
        }

        if (this.highestSeq === 0) {
            this.highestSeq = packetSeq;
            this.bitfield = 0;
            return {
                isDuplicateOrTooOld: false,
                ackPacketSeq: this.highestSeq,
                ackPacketBitfield: this.bitfield,
            };
        }

        if (packetSeq === this.highestSeq) {
            return {
                isDuplicateOrTooOld: true,
                ackPacketSeq: this.highestSeq,
                ackPacketBitfield: this.bitfield,
            };
        }

        if (packetSeq > this.highestSeq) {
            const delta = packetSeq - this.highestSeq;
            if (delta >= 33) {
                this.bitfield = 0;
            } else if (delta === 32) {
                this.bitfield = (1 << 31) >>> 0;
            } else {
                this.bitfield = (((this.bitfield << delta) | (1 << (delta - 1))) >>> 0);
            }
            this.highestSeq = packetSeq;
            return {
                isDuplicateOrTooOld: false,
                ackPacketSeq: this.highestSeq,
                ackPacketBitfield: this.bitfield,
            };
        }

        // Out-of-order older packet: packetSeq < highestSeq
        const diff = this.highestSeq - packetSeq;
        if (diff > 32) {
            return {
                isDuplicateOrTooOld: true,
                ackPacketSeq: this.highestSeq,
                ackPacketBitfield: this.bitfield,
            };
        }

        const bitIndex = diff - 1; // 0..31
        const mask = (1 << bitIndex) >>> 0;
        const alreadySeen = (this.bitfield & mask) !== 0;
        if (!alreadySeen) {
            this.bitfield = (this.bitfield | mask) >>> 0;
        }
        return {
            isDuplicateOrTooOld: alreadySeen,
            ackPacketSeq: this.highestSeq,
            ackPacketBitfield: this.bitfield,
        };
    }

    public getAckPacketSeq(): number {
        return this.highestSeq;
    }

    public getAckPacketBitfield(): number {
        return this.bitfield;
    }

    public reset(): void {
        this.highestSeq = 0;
        this.bitfield = 0;
    }
}
