/**
 * Client-side per-entity replication channel with spawnEpoch generation lock
 * and 5-state async spawn barrier machine (Spec §6.3).
 * Zero engine ('cc') dependencies.
 */

import { UnreliableRpcOp } from '../core/PacketTypes';
import { INetEntity } from './INetEntity';

export enum ClientChannelState {
    Dormant = 0,
    Spawning = 1,
    Bound = 2,
    Active = 3,
    Destroyed = 4,
}

export type PendingChannelOp =
    | {
          kind: 'fullReset';
          serverTick: number;
          arrivalOrder: number;
          resetEpoch: number;
          snapshot: Record<number, any>;
      }
    | {
          kind: 'ownerChange';
          serverTick: number;
          arrivalOrder: number;
          ownerConnId: number;
          conditionEpoch: number;
          condSnapshot?: Record<number, any>;
      }
    | {
          kind: 'diff';
          serverTick: number;
          arrivalOrder: number;
          conditionEpoch: number;
          diffs?: Record<number, any>;
          unreliableRpcs?: UnreliableRpcOp[];
      }
    | {
          kind: 'reliableRpc';
          serverTick: number;
          arrivalOrder: number;
          compIndex: number;
          rpcIndex: number;
          args: any[];
      };

function getOpPhaseRank(op: PendingChannelOp): number {
    switch (op.kind) {
        case 'fullReset':
            return 0;
        case 'ownerChange':
            return 1;
        case 'diff':
            return 2;
        case 'reliableRpc':
            return 3;
    }
}

export class ClientActorChannel {
    public readonly netId: number;
    public state: ClientChannelState = ClientChannelState.Dormant;
    public spawnEpoch: number = 0;
    public conditionEpoch: number = 0;
    public lastResetEpoch: number = 0;
    public lastAppliedTick: number = 0;
    public expectedLayoutHash?: number;
    public ownerConnId: number = 0;
    public parentNetId: number = 0;
    public prefabKey: string = '';
    public pos?: [number, number, number];
    public rotY?: number;
    public initialSnapshot?: Record<number, any>;
    public entity: INetEntity | null = null;
    public spawnBatchId: number = 0;
    public parentAttached: boolean = false;
    public readonly waitingChildren = new Set<number>();
    public readonly pendingOps: PendingChannelOp[] = [];

    private nextArrivalOrder: number = 1;

    constructor(netId: number) {
        this.netId = netId;
    }

    public enqueuePendingOp(
        op:
            | Omit<Extract<PendingChannelOp, { kind: 'fullReset' }>, 'arrivalOrder'>
            | Omit<Extract<PendingChannelOp, { kind: 'ownerChange' }>, 'arrivalOrder'>
            | Omit<Extract<PendingChannelOp, { kind: 'diff' }>, 'arrivalOrder'>
            | Omit<Extract<PendingChannelOp, { kind: 'reliableRpc' }>, 'arrivalOrder'>
    ): void {
        this.pendingOps.push({
            ...op,
            arrivalOrder: this.nextArrivalOrder++,
        } as PendingChannelOp);
    }

    /**
     * Drains buffered operations sorted strictly by:
     * (serverTick asc, phaseRank asc [fullReset -> ownerChange -> diff -> reliableRpc], arrivalOrder asc).
     */
    public drainSortedPendingOps(): PendingChannelOp[] {
        if (this.pendingOps.length === 0) {
            return [];
        }
        const drained = this.pendingOps.splice(0, this.pendingOps.length);
        drained.sort((a, b) => {
            if (a.serverTick !== b.serverTick) {
                return a.serverTick - b.serverTick;
            }
            const rankDiff = getOpPhaseRank(a) - getOpPhaseRank(b);
            if (rankDiff !== 0) {
                return rankDiff;
            }
            return a.arrivalOrder - b.arrivalOrder;
        });
        return drained;
    }

    public clearPending(): void {
        this.pendingOps.length = 0;
        this.initialSnapshot = undefined;
    }
}
