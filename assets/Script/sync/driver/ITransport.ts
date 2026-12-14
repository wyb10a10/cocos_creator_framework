/**
 * Transport layer abstractions and weak-network simulation configuration (Spec §6.5).
 * Zero engine ('cc') dependencies.
 */

import { SendReliability } from '../core/Types';

export interface NetworkSimConfig {
    latencyMs: number;
    jitterMs: number;
    packetLossRate: number;
    seed?: number;
}

export interface ITransportServer {
    start(options?: any): Promise<void>;
    stop(): void;
    send(connId: number, data: string | Uint8Array, reliability: SendReliability): void;
    disconnect(connId: number, reason?: string): void;
    onConnect: (connId: number) => void;
    onDisconnect: (connId: number, reason: string) => void;
    onMessage: (connId: number, data: string | Uint8Array) => void;
}

export interface ITransportClient {
    connect(options?: any): Promise<void>;
    disconnect(): void;
    send(data: string | Uint8Array, reliability: SendReliability): void;
    onConnected: () => void;
    onDisconnected: (reason: string) => void;
    onMessage: (data: string | Uint8Array) => void;
}
