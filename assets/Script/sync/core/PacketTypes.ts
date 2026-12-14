/**
 * Wire protocol packet definitions for the dual-stream architecture (Spec §6.6).
 * Zero engine ('cc') dependencies.
 */

export enum PacketType {
    Handshake = 1,
    HandshakeAck = 2,
    ReliableControl = 3,
    UnreliableState = 4,
    ClientUpstream = 5,
}

export interface HandshakePacket {
    type: PacketType.Handshake;
    protocolVersion: number;
    schemaHash: number;
    clientVersion?: string;
}

export interface HandshakeAckPacket {
    type: PacketType.HandshakeAck;
    accepted: boolean;
    assignedConnId: number;
    serverSchemaHash: number;
    serverTimeMs: number;
    reason?: string;
}

export interface SpawnOp {
    netId: number;
    spawnEpoch: number;
    prefabKey: string;
    parentNetId: number;
    ownerConnId: number;
    conditionEpoch: number;
    layoutHash?: number;
    pos?: [number, number, number];
    rotY?: number;
    initialSnapshot?: Record<number, any>;
}

export interface OwnerChangeOp {
    netId: number;
    spawnEpoch: number;
    ownerConnId: number;
    conditionEpoch: number;
    condSnapshot?: Record<number, any>;
}

export interface FullResetOp {
    netId: number;
    spawnEpoch: number;
    resetEpoch: number;
    snapshot: Record<number, any>;
}

export interface EntityEpochOp {
    netId: number;
    spawnEpoch: number;
}

export interface ReliableRpcOp {
    netId: number;
    spawnEpoch: number;
    compIndex: number;
    rpcIndex: number;
    args: any[];
}

/** [ReliableOrdered] Server -> Client control frame */
export interface ReliableControlPacket {
    type: PacketType.ReliableControl;
    serverTick: number;
    serverTimeMs: number;
    spawns?: SpawnOp[];
    ownerChanges?: OwnerChangeOp[];
    fullResets?: FullResetOp[];
    deactivates?: EntityEpochOp[];
    destroys?: EntityEpochOp[];
    reliableRpcs?: ReliableRpcOp[];
}

export interface UnreliableRpcOp {
    compIndex: number;
    rpcIndex: number;
    args: any[];
}

export interface ChannelStateFrame {
    netId: number;
    spawnEpoch: number;
    conditionEpoch: number;
    resetEpoch?: number;
    diffs?: Record<number, any>;
    unreliableRpcs?: UnreliableRpcOp[];
}

/** [UnreliableSequenced] Server -> Client latest state frame */
export interface UnreliableStatePacket {
    type: PacketType.UnreliableState;
    packetSeq: number;
    serverTick: number;
    serverTimeMs: number;
    ackClientInputSeq: number;
    ackedControlEpoch?: number;
    channels?: ChannelStateFrame[];
}

export interface ClientRpcOp {
    netId: number;
    compIndex: number;
    rpcIndex: number;
    reliable: boolean;
    args: any[];
}

/** Client -> Server upstream frame */
export interface ClientUpstreamPacket {
    type: PacketType.ClientUpstream;
    ackPacketSeq: number;
    ackPacketBitfield: number;
    clientTimeMs: number;
    rpcs?: ClientRpcOp[];
}

export type NetPacket =
    | HandshakePacket
    | HandshakeAckPacket
    | ReliableControlPacket
    | UnreliableStatePacket
    | ClientUpstreamPacket;

export interface ICodec {
    readonly isBinary: boolean;
    readonly maxPacketBytes: number;
    encodePacket(pkt: NetPacket): string | Uint8Array;
    decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket;
}
