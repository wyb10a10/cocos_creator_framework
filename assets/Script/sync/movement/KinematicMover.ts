/**
 * Zero-`cc` deterministic UE-CMC-inspired kinematic movement core:
 * - Fixed 30Hz quantum (`FIXED_MOVE_DT`)
 * - Pure `stepMove()` supporting Idle, Moving, Dashing, ForcedKnockback, Stunned
 * - `PredictionBuffer` (128-slot ring buffer + controlEpoch reset & replay)
 * - `AuthorityInputQueue` (dedup before token bucket, epoch filtering, burst cap)
 * - `SnapshotInterpolator` (100ms delay interpolation, wall-safe extrapolation, shortest-arc yaw, animState)
 */

import { ArenaMapLike, resolveCircleMove } from './ArenaCollision';

export const FIXED_MOVE_DT = 1 / 30;
export const FIXED_MOVE_DT_MS = FIXED_MOVE_DT * 1000;

export enum MoveMode {
    Idle = 0,
    Moving = 1,
    Dashing = 2,
    ForcedKnockback = 3,
    Stunned = 4,
}

export enum MoveInputFlags {
    None = 0,
    Dash = 1 << 0,
    StopAndShoot = 1 << 1,
}

export type MoveAnimState = 'idle' | 'running' | 'idleAim' | 'walkAim';

export interface MoveInputCmd {
    seq: number;
    controlEpoch: number;
    moveDirX: number;
    moveDirZ: number;
    aimYaw: number;
    flags: number;
}

export interface MoveStateSnapshot {
    controlEpoch: number;
    ackSeq: number;
    serverTimeMs: number;
    posX: number;
    posY: number;
    posZ: number;
    velX: number;
    velZ: number;
    yaw: number;
    moveMode: MoveMode;
    forcedTimerMs?: number;
    isAiming?: boolean;
}

export interface MoveParams {
    moveSpeed: number;
    radius: number;
    dashSpeedMultiplier?: number;
    dashDurationMs?: number;
    knockbackFriction?: number;
}

export interface SavedMoveEntry {
    cmd: MoveInputCmd;
    state: MoveStateSnapshot;
}

export interface ReconcileResult {
    reconciled: boolean;
    epochReset: boolean;
    state: MoveStateSnapshot;
    visualDeltaX: number;
    visualDeltaZ: number;
    replayedCount: number;
}

export interface AuthorityQueueOptions {
    initialState?: MoveStateSnapshot;
    maxBurstMs?: number;
    initialCreditMs?: number;
    maxStepsPerTick?: number;
    maxPendingCmds?: number;
}

export interface AuthorityTickResult {
    state: MoveStateSnapshot;
    stepsExecuted: number;
    autonomousStepsExecuted: number;
}

export interface InterpolatedMoveSample {
    posX: number;
    posY: number;
    posZ: number;
    velX: number;
    velZ: number;
    yaw: number;
    moveMode: MoveMode;
    animState: MoveAnimState;
    extrapolated: boolean;
}

const DEFAULT_DASH_SPEED_MULT = 2.4;
const DEFAULT_DASH_DURATION_MS = 220;
const DEFAULT_KNOCKBACK_FRICTION = 3.0;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

function finite(value: number, fallback = 0): number {
    return Number.isFinite(value) ? value : fallback;
}

/**
 * Normalizes any degree angle to the canonical interval (-180, 180].
 */
export function normalizeAngleDeg(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    let a = (((deg + 180) % 360) + 360) % 360 - 180;
    if (a <= -180) a += 360;
    return a;
}

/**
 * Signed shortest angular delta from `fromDeg` to `toDeg` in [-180, 180].
 */
export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
    const a = normalizeAngleDeg(fromDeg);
    const b = normalizeAngleDeg(toDeg);
    let delta = b - a;
    if (delta > 180) delta -= 360;
    if (delta < -180) delta += 360;
    return delta;
}

/**
 * Shortest-arc degree interpolation across ±180° / 0..360° boundaries.
 */
export function lerpAngleDeg(fromDeg: number, toDeg: number, t: number): number {
    const clampedT = t <= 0 ? 0 : t >= 1 ? 1 : t;
    const base = normalizeAngleDeg(fromDeg);
    const delta = shortestAngleDeltaDeg(base, toDeg);
    return normalizeAngleDeg(base + delta * clampedT);
}

/**
 * Converts XZ direction vector to yaw in degrees (0° = +Z, +90° = +X, 180° = -Z).
 */
export function dirToYawDeg(dirX: number, dirZ: number): number {
    if (dirX * dirX + dirZ * dirZ <= 1e-12) return 0;
    return normalizeAngleDeg(Math.atan2(dirX, dirZ) * RAD_TO_DEG);
}

/**
 * Converts yaw in degrees back to a unit XZ direction vector.
 */
export function yawDegToDir(yawDeg: number): { x: number; z: number } {
    const rad = normalizeAngleDeg(yawDeg) * DEG_TO_RAD;
    return { x: Math.sin(rad), z: Math.cos(rad) };
}

export function deriveMoveAnimState(
    velX: number,
    velZ: number,
    moveMode: MoveMode,
    isAiming = false
): MoveAnimState {
    const speedSq = velX * velX + velZ * velZ;
    const moving =
        (moveMode === MoveMode.Moving || moveMode === MoveMode.Dashing) &&
        speedSq > 0.01;
    if (moving) {
        return isAiming ? 'walkAim' : 'running';
    }
    return isAiming ? 'idleAim' : 'idle';
}

export function createInitialMoveState(
    posX = 0,
    posY = 0,
    posZ = 0,
    yaw = 0,
    controlEpoch = 1,
    serverTimeMs = 0
): MoveStateSnapshot {
    return {
        controlEpoch,
        ackSeq: 0,
        serverTimeMs,
        posX,
        posY,
        posZ,
        velX: 0,
        velZ: 0,
        yaw: normalizeAngleDeg(yaw),
        moveMode: MoveMode.Idle,
        forcedTimerMs: 0,
        isAiming: false,
    };
}

function cloneSnapshot(s: MoveStateSnapshot): MoveStateSnapshot {
    return {
        controlEpoch: s.controlEpoch,
        ackSeq: s.ackSeq,
        serverTimeMs: s.serverTimeMs,
        posX: s.posX,
        posY: s.posY,
        posZ: s.posZ,
        velX: s.velX,
        velZ: s.velZ,
        yaw: s.yaw,
        moveMode: s.moveMode,
        forcedTimerMs: s.forcedTimerMs ?? 0,
        isAiming: Boolean(s.isAiming),
    };
}

/**
 * Pure deterministic fixed-quantum kinematic step function shared identically
 * by AutonomousProxy client prediction and Authority server simulation.
 */
export function stepMove(
    prevState: MoveStateSnapshot,
    cmd: MoveInputCmd,
    params: MoveParams,
    arena: ArenaMapLike,
    dt = FIXED_MOVE_DT
): MoveStateSnapshot {
    const stepDt = dt > 0 && Number.isFinite(dt) ? dt : FIXED_MOVE_DT;
    const dtMs = stepDt * 1000;
    const nextAckSeq = Number.isFinite(cmd.seq) ? cmd.seq : prevState.ackSeq;
    const nextServerTimeMs = prevState.serverTimeMs + dtMs;
    const flags = Number.isFinite(cmd.flags) ? cmd.flags : 0;
    const aimingFlag = (flags & MoveInputFlags.StopAndShoot) !== 0;

    // 1. Stunned: zero velocity until forcedTimerMs expires
    if (prevState.moveMode === MoveMode.Stunned) {
        const remaining = Math.max(0, finite(prevState.forcedTimerMs ?? 0) - dtMs);
        const expired = remaining <= 1e-6;
        return {
            controlEpoch: prevState.controlEpoch,
            ackSeq: nextAckSeq,
            serverTimeMs: nextServerTimeMs,
            posX: prevState.posX,
            posY: prevState.posY,
            posZ: prevState.posZ,
            velX: 0,
            velZ: 0,
            yaw: prevState.yaw,
            moveMode: expired ? MoveMode.Idle : MoveMode.Stunned,
            forcedTimerMs: expired ? 0 : remaining,
            isAiming: false,
        };
    }

    // 2. ForcedKnockback: advance along forced knockback velocity with wall slide & decay, ignoring joystick
    if (prevState.moveMode === MoveMode.ForcedKnockback) {
        const vx = finite(prevState.velX);
        const vz = finite(prevState.velZ);
        const res = resolveCircleMove(
            prevState.posX,
            prevState.posZ,
            vx * stepDt,
            vz * stepDt,
            params.radius,
            arena
        );
        const friction = Math.max(0, finite(params.knockbackFriction ?? DEFAULT_KNOCKBACK_FRICTION));
        const decay = Math.exp(-friction * stepDt);
        const effVx = (res.actualDeltaX / stepDt) * decay;
        const effVz = (res.actualDeltaZ / stepDt) * decay;
        const remaining = Math.max(0, finite(prevState.forcedTimerMs ?? 0) - dtMs);
        const expired = remaining <= 1e-6;

        return {
            controlEpoch: prevState.controlEpoch,
            ackSeq: nextAckSeq,
            serverTimeMs: nextServerTimeMs,
            posX: res.posX,
            posY: prevState.posY,
            posZ: res.posZ,
            velX: expired ? 0 : effVx,
            velZ: expired ? 0 : effVz,
            yaw: prevState.yaw,
            moveMode: expired ? MoveMode.Idle : MoveMode.ForcedKnockback,
            forcedTimerMs: expired ? 0 : remaining,
            isAiming: false,
        };
    }

    // 3. Dashing: burst velocity until dash duration expires
    if (prevState.moveMode === MoveMode.Dashing) {
        const vx = finite(prevState.velX);
        const vz = finite(prevState.velZ);
        const res = resolveCircleMove(
            prevState.posX,
            prevState.posZ,
            vx * stepDt,
            vz * stepDt,
            params.radius,
            arena
        );
        const remaining = Math.max(0, finite(prevState.forcedTimerMs ?? 0) - dtMs);
        const expired = remaining <= 1e-6;

        return {
            controlEpoch: prevState.controlEpoch,
            ackSeq: nextAckSeq,
            serverTimeMs: nextServerTimeMs,
            posX: res.posX,
            posY: prevState.posY,
            posZ: res.posZ,
            velX: expired ? 0 : vx,
            velZ: expired ? 0 : vz,
            yaw: prevState.yaw,
            moveMode: expired ? MoveMode.Idle : MoveMode.Dashing,
            forcedTimerMs: expired ? 0 : remaining,
            isAiming: false,
        };
    }

    // 4. Normal Idle / Moving (and Dash initiation)
    let inX = finite(cmd.moveDirX);
    let inZ = finite(cmd.moveDirZ);
    const magSq = inX * inX + inZ * inZ;
    if (magSq > 1) {
        const inv = 1 / Math.sqrt(magSq);
        inX *= inv;
        inZ *= inv;
    } else if (magSq < 1e-6) {
        inX = 0;
        inZ = 0;
    }

    const moveSpeed = Math.max(0, finite(params.moveSpeed));

    if ((flags & MoveInputFlags.Dash) !== 0) {
        let dirX: number;
        let dirZ: number;
        if (inX !== 0 || inZ !== 0) {
            const len = Math.hypot(inX, inZ);
            dirX = inX / len;
            dirZ = inZ / len;
        } else {
            const d = yawDegToDir(prevState.yaw);
            dirX = d.x;
            dirZ = d.z;
        }
        const dashMult = Math.max(1, finite(params.dashSpeedMultiplier ?? DEFAULT_DASH_SPEED_MULT));
        const dashDurMs = Math.max(dtMs, finite(params.dashDurationMs ?? DEFAULT_DASH_DURATION_MS));
        const dashVx = dirX * moveSpeed * dashMult;
        const dashVz = dirZ * moveSpeed * dashMult;

        const res = resolveCircleMove(
            prevState.posX,
            prevState.posZ,
            dashVx * stepDt,
            dashVz * stepDt,
            params.radius,
            arena
        );
        const remaining = Math.max(0, dashDurMs - dtMs);
        const expired = remaining <= 1e-6;

        return {
            controlEpoch: prevState.controlEpoch,
            ackSeq: nextAckSeq,
            serverTimeMs: nextServerTimeMs,
            posX: res.posX,
            posY: prevState.posY,
            posZ: res.posZ,
            velX: expired ? 0 : dashVx,
            velZ: expired ? 0 : dashVz,
            yaw: dirToYawDeg(dirX, dirZ),
            moveMode: expired ? MoveMode.Idle : MoveMode.Dashing,
            forcedTimerMs: expired ? 0 : remaining,
            isAiming: false,
        };
    }

    if (inX === 0 && inZ === 0) {
        const yaw = Number.isFinite(cmd.aimYaw)
            ? normalizeAngleDeg(cmd.aimYaw)
            : prevState.yaw;
        return {
            controlEpoch: prevState.controlEpoch,
            ackSeq: nextAckSeq,
            serverTimeMs: nextServerTimeMs,
            posX: prevState.posX,
            posY: prevState.posY,
            posZ: prevState.posZ,
            velX: 0,
            velZ: 0,
            yaw,
            moveMode: MoveMode.Idle,
            forcedTimerMs: 0,
            isAiming: aimingFlag,
        };
    }

    const desVx = inX * moveSpeed;
    const desVz = inZ * moveSpeed;
    const res = resolveCircleMove(
        prevState.posX,
        prevState.posZ,
        desVx * stepDt,
        desVz * stepDt,
        params.radius,
        arena
    );
    const yaw = aimingFlag && Number.isFinite(cmd.aimYaw)
        ? normalizeAngleDeg(cmd.aimYaw)
        : dirToYawDeg(inX, inZ);

    return {
        controlEpoch: prevState.controlEpoch,
        ackSeq: nextAckSeq,
        serverTimeMs: nextServerTimeMs,
        posX: res.posX,
        posY: prevState.posY,
        posZ: res.posZ,
        velX: res.actualDeltaX / stepDt,
        velZ: res.actualDeltaZ / stepDt,
        yaw,
        moveMode: MoveMode.Moving,
        forcedTimerMs: 0,
        isAiming: aimingFlag,
    };
}

/**
 * 128-slot ring buffer for AutonomousProxy client-side prediction & server reconciliation.
 */
export class PredictionBuffer {
    public readonly capacity: number;
    private readonly ring: Array<SavedMoveEntry | undefined>;
    private head = 0; // oldest valid slot
    private count = 0;
    private localControlEpoch: number;
    private lastAckSeq = 0;
    private currentState: MoveStateSnapshot;

    constructor(initialState?: MoveStateSnapshot, capacity = 128) {
        this.capacity = Math.max(4, Math.floor(capacity));
        this.ring = new Array<SavedMoveEntry | undefined>(this.capacity);
        this.currentState = initialState
            ? cloneSnapshot(initialState)
            : createInitialMoveState();
        this.localControlEpoch = this.currentState.controlEpoch;
        this.lastAckSeq = this.currentState.ackSeq;
    }

    public get controlEpoch(): number {
        return this.localControlEpoch;
    }

    public get state(): MoveStateSnapshot {
        return cloneSnapshot(this.currentState);
    }

    public get size(): number {
        return this.count;
    }

    public clear(): void {
        this.ring.fill(undefined);
        this.head = 0;
        this.count = 0;
    }

    public reset(state: MoveStateSnapshot): void {
        this.clear();
        this.currentState = cloneSnapshot(state);
        this.localControlEpoch = this.currentState.controlEpoch;
        this.lastAckSeq = this.currentState.ackSeq;
    }

    public recordPredicted(cmd: MoveInputCmd, state: MoveStateSnapshot): void {
        const entry: SavedMoveEntry = {
            cmd: { ...cmd },
            state: cloneSnapshot(state),
        };
        if (this.count < this.capacity) {
            const idx = (this.head + this.count) % this.capacity;
            this.ring[idx] = entry;
            this.count++;
        } else {
            // Overwrite oldest slot
            this.ring[this.head] = entry;
            this.head = (this.head + 1) % this.capacity;
        }
        this.currentState = cloneSnapshot(state);
    }

    /**
     * Returns up to `maxCount` most recent predicted commands in the current controlEpoch
     * ordered oldest -> newest for redundant unreliable uplink packets.
     */
    public getRecentUnackedCmds(maxCount = 3): MoveInputCmd[] {
        const limit = Math.max(0, Math.floor(maxCount));
        if (limit === 0 || this.count === 0) return [];
        const result: MoveInputCmd[] = [];
        for (let i = this.count - 1; i >= 0 && result.length < limit; i--) {
            const entry = this.ring[(this.head + i) % this.capacity];
            if (entry && entry.cmd.controlEpoch === this.localControlEpoch) {
                result.push({ ...entry.cmd });
            }
        }
        result.reverse();
        return result;
    }

    public getAllEntries(): SavedMoveEntry[] {
        const out: SavedMoveEntry[] = [];
        for (let i = 0; i < this.count; i++) {
            const entry = this.ring[(this.head + i) % this.capacity];
            if (entry) {
                out.push({ cmd: { ...entry.cmd }, state: cloneSnapshot(entry.state) });
            }
        }
        return out;
    }

    private pruneUpToSeq(ackSeq: number): void {
        while (this.count > 0) {
            const entry = this.ring[this.head];
            if (
                !entry ||
                entry.cmd.controlEpoch < this.localControlEpoch ||
                (entry.cmd.controlEpoch === this.localControlEpoch && entry.cmd.seq <= ackSeq)
            ) {
                this.ring[this.head] = undefined;
                this.head = (this.head + 1) % this.capacity;
                this.count--;
            } else {
                break;
            }
        }
    }

    /**
     * Reconciles local predicted state against an authoritative server snapshot.
     */
    public reconcile(
        authSnapshot: MoveStateSnapshot,
        params: MoveParams,
        arena: ArenaMapLike,
        errorTolerance = 0.08
    ): ReconcileResult {
        const oldX = this.currentState.posX;
        const oldZ = this.currentState.posZ;

        // Ignore stale packet from an older controlEpoch
        if (authSnapshot.controlEpoch < this.localControlEpoch) {
            return {
                reconciled: false,
                epochReset: false,
                state: cloneSnapshot(this.currentState),
                visualDeltaX: 0,
                visualDeltaZ: 0,
                replayedCount: 0,
            };
        }

        // Higher controlEpoch: forced knockback / stun / teleport — purge ALL stale savedMoves!
        if (authSnapshot.controlEpoch > this.localControlEpoch) {
            this.localControlEpoch = authSnapshot.controlEpoch;
            this.lastAckSeq = authSnapshot.ackSeq;
            this.clear();
            this.currentState = cloneSnapshot(authSnapshot);
            return {
                reconciled: true,
                epochReset: true,
                state: cloneSnapshot(this.currentState),
                visualDeltaX: oldX - this.currentState.posX,
                visualDeltaZ: oldZ - this.currentState.posZ,
                replayedCount: 0,
            };
        }

        // Same controlEpoch: ignore out-of-order older ackSeq
        if (authSnapshot.ackSeq < this.lastAckSeq) {
            return {
                reconciled: false,
                epochReset: false,
                state: cloneSnapshot(this.currentState),
                visualDeltaX: 0,
                visualDeltaZ: 0,
                replayedCount: 0,
            };
        }
        this.lastAckSeq = authSnapshot.ackSeq;

        // Look up ackSeq in savedMoves
        let ackEntry: SavedMoveEntry | undefined;
        let oldestSeq = Infinity;
        for (let i = 0; i < this.count; i++) {
            const entry = this.ring[(this.head + i) % this.capacity];
            if (!entry || entry.cmd.controlEpoch !== this.localControlEpoch) continue;
            if (entry.cmd.seq < oldestSeq) oldestSeq = entry.cmd.seq;
            if (entry.cmd.seq === authSnapshot.ackSeq) {
                ackEntry = entry;
                break;
            }
        }

        // If found and within tolerance & matching moveMode, prune <= ackSeq cleanly
        if (ackEntry) {
            const posErr = Math.hypot(
                ackEntry.state.posX - authSnapshot.posX,
                ackEntry.state.posZ - authSnapshot.posZ
            );
            if (posErr < errorTolerance && ackEntry.state.moveMode === authSnapshot.moveMode) {
                this.pruneUpToSeq(authSnapshot.ackSeq);
                return {
                    reconciled: false,
                    epochReset: false,
                    state: cloneSnapshot(this.currentState),
                    visualDeltaX: 0,
                    visualDeltaZ: 0,
                    replayedCount: 0,
                };
            }
        } else if (this.count >= this.capacity && oldestSeq > authSnapshot.ackSeq) {
            // ackSeq fell completely outside the 128-move window -> hard reset
            this.clear();
            this.currentState = cloneSnapshot(authSnapshot);
            return {
                reconciled: true,
                epochReset: false,
                state: cloneSnapshot(this.currentState),
                visualDeltaX: oldX - this.currentState.posX,
                visualDeltaZ: oldZ - this.currentState.posZ,
                replayedCount: 0,
            };
        }

        // Prune confirmed entries (<= ackSeq) and replay all newer entries in same epoch
        this.pruneUpToSeq(authSnapshot.ackSeq);

        let replayState = cloneSnapshot(authSnapshot);
        let replayedCount = 0;
        for (let i = 0; i < this.count; i++) {
            const slotIdx = (this.head + i) % this.capacity;
            const entry = this.ring[slotIdx];
            if (!entry || entry.cmd.controlEpoch !== this.localControlEpoch) continue;
            replayState = stepMove(replayState, entry.cmd, params, arena, FIXED_MOVE_DT);
            entry.state = cloneSnapshot(replayState);
            replayedCount++;
        }

        this.currentState = cloneSnapshot(replayState);
        return {
            reconciled: true,
            epochReset: false,
            state: cloneSnapshot(this.currentState),
            visualDeltaX: oldX - this.currentState.posX,
            visualDeltaZ: oldZ - this.currentState.posZ,
            replayedCount,
        };
    }
}

/**
 * Server-side authoritative input queue with:
 * - Stale controlEpoch rejection
 * - Redundant seq deduplication strictly BEFORE timeCreditMs token bucket deduction
 * - Speed-hack prevention via real-time token bucket (maxBurstMs = 200ms)
 * - Up to `maxStepsPerTick = 6` digestion per 20Hz server tick so 30Hz clients never backlog
 */
export class AuthorityInputQueue {
    public readonly maxBurstMs: number;
    public readonly maxStepsPerTick: number;
    public readonly maxPendingCmds: number;

    private _state: MoveStateSnapshot;
    private _lastProcessedSeq: number;
    private _timeCreditMs: number;
    private _forcedAccumMs = 0;
    private readonly pending = new Map<number, MoveInputCmd>();

    public processedCount = 0;
    public droppedDuplicateCount = 0;
    public droppedStaleEpochCount = 0;
    public droppedSpeedHackCount = 0;

    constructor(options: AuthorityQueueOptions = {}) {
        this.maxBurstMs = Math.max(FIXED_MOVE_DT_MS, options.maxBurstMs ?? 200);
        this.maxStepsPerTick = Math.max(1, Math.floor(options.maxStepsPerTick ?? 6));
        this.maxPendingCmds = Math.max(8, Math.floor(options.maxPendingCmds ?? 64));
        this._state = options.initialState
            ? cloneSnapshot(options.initialState)
            : createInitialMoveState();
        this._lastProcessedSeq = this._state.ackSeq;
        const initCredit = options.initialCreditMs ?? Math.min(100, this.maxBurstMs);
        this._timeCreditMs = Math.max(0, Math.min(this.maxBurstMs, initCredit));
    }

    public get state(): MoveStateSnapshot {
        return cloneSnapshot(this._state);
    }

    public get controlEpoch(): number {
        return this._state.controlEpoch;
    }

    public get lastProcessedSeq(): number {
        return this._lastProcessedSeq;
    }

    public get timeCreditMs(): number {
        return this._timeCreditMs;
    }

    public get pendingCount(): number {
        return this.pending.size;
    }

    /**
     * Enqueues one or more client MoveInputCmds (e.g. a 3-cmd redundant packet).
     * Stale controlEpoch and duplicate seq <= lastProcessedSeq are filtered BEFORE
     * touching the timeCreditMs token bucket.
     */
    public enqueue(cmds: MoveInputCmd | ReadonlyArray<MoveInputCmd>): number {
        const list = Array.isArray(cmds) ? cmds : [cmds];
        let accepted = 0;

        for (let i = 0; i < list.length; i++) {
            const cmd = list[i];
            if (
                !cmd ||
                !Number.isFinite(cmd.seq) ||
                !Number.isFinite(cmd.controlEpoch) ||
                cmd.seq <= 0
            ) {
                continue;
            }
            const seq = Math.floor(cmd.seq);

            // 1. Control epoch filter
            if (cmd.controlEpoch !== this._state.controlEpoch) {
                this.droppedStaleEpochCount++;
                continue;
            }

            // 2. Deduplication strictly BEFORE token bucket deduction
            if (seq <= this._lastProcessedSeq || this.pending.has(seq)) {
                this.droppedDuplicateCount++;
                continue;
            }

            if (this.pending.size >= this.maxPendingCmds) {
                this.droppedSpeedHackCount++;
                continue;
            }

            this.pending.set(seq, {
                seq,
                controlEpoch: cmd.controlEpoch,
                moveDirX: finite(cmd.moveDirX),
                moveDirZ: finite(cmd.moveDirZ),
                aimYaw: finite(cmd.aimYaw),
                flags: finite(cmd.flags),
            });
            accepted++;
        }

        return accepted;
    }

    /**
     * Replenishes the token bucket with real server elapsed `dtMs` and consumes
     * queued unique commands in ascending `seq` order.
     */
    public tick(
        dtMs: number,
        params: MoveParams,
        arena: ArenaMapLike
    ): AuthorityTickResult {
        const elapsedMs = Math.max(0, finite(dtMs));
        this._timeCreditMs = Math.min(this.maxBurstMs, this._timeCreditMs + elapsedMs);

        let stepsExecuted = 0;
        let autonomousStepsExecuted = 0;

        const isServerForcedLock =
            this._state.moveMode === MoveMode.ForcedKnockback ||
            this._state.moveMode === MoveMode.Stunned;

        if (this.pending.size > 0) {
            const sortedSeqs = Array.from(this.pending.keys()).sort((a, b) => a - b);

            for (let i = 0; i < sortedSeqs.length && stepsExecuted < this.maxStepsPerTick; i++) {
                const seq = sortedSeqs[i];
                const cmd = this.pending.get(seq);
                if (!cmd) continue;

                // Re-check epoch & seq defensively
                if (cmd.controlEpoch !== this._state.controlEpoch) {
                    this.pending.delete(seq);
                    this.droppedStaleEpochCount++;
                    continue;
                }
                if (seq <= this._lastProcessedSeq) {
                    this.pending.delete(seq);
                    this.droppedDuplicateCount++;
                    continue;
                }

                // During server-forced stun/knockback, acknowledge client seq without burning forcedTimerMs!
                if (isServerForcedLock) {
                    this.pending.delete(seq);
                    this._lastProcessedSeq = seq;
                    this._state.ackSeq = seq;
                    continue;
                }

                // Speed-hack token bucket check: keep normal jitter bursts (<= 6 remaining cmds = 200ms burst window)
                // queued for next tick, only drop and penalize excessive speed-hack floods (> 6 unconsumed cmds).
                if (this._timeCreditMs + 1e-6 < FIXED_MOVE_DT_MS) {
                    if (this.pending.size > 6) {
                        this.pending.delete(seq);
                        this.droppedSpeedHackCount++;
                        continue;
                    }
                    break;
                }

                this.pending.delete(seq);
                this._state = stepMove(this._state, cmd, params, arena, FIXED_MOVE_DT);
                this._timeCreditMs = Math.max(0, this._timeCreditMs - FIXED_MOVE_DT_MS);
                this._lastProcessedSeq = seq;
                this.processedCount++;
                stepsExecuted++;
            }

            if (stepsExecuted > 0) {
                this._forcedAccumMs = 0;
            }
        }

        // Advance server-driven forced states (ForcedKnockback / Stunned / Dashing) strictly by real elapsedMs
        if (
            isServerForcedLock ||
            (stepsExecuted === 0 && this._state.moveMode === MoveMode.Dashing)
        ) {
            this._forcedAccumMs += elapsedMs;
            while (
                this._forcedAccumMs + 1e-6 >= FIXED_MOVE_DT_MS &&
                autonomousStepsExecuted < this.maxStepsPerTick &&
                (this._state.moveMode === MoveMode.ForcedKnockback ||
                    this._state.moveMode === MoveMode.Stunned ||
                    this._state.moveMode === MoveMode.Dashing)
            ) {
                this._forcedAccumMs -= FIXED_MOVE_DT_MS;
                const noopCmd: MoveInputCmd = {
                    seq: this._lastProcessedSeq,
                    controlEpoch: this._state.controlEpoch,
                    moveDirX: 0,
                    moveDirZ: 0,
                    aimYaw: this._state.yaw,
                    flags: MoveInputFlags.None,
                };
                this._state = stepMove(this._state, noopCmd, params, arena, FIXED_MOVE_DT);
                autonomousStepsExecuted++;
            }
            if (
                this._state.moveMode !== MoveMode.ForcedKnockback &&
                this._state.moveMode !== MoveMode.Stunned &&
                this._state.moveMode !== MoveMode.Dashing
            ) {
                this._forcedAccumMs = 0;
            }
        } else if (stepsExecuted === 0) {
            // Keep serverTimeMs tracking real server time even while idle
            this._state.serverTimeMs += elapsedMs;
        }

        return {
            state: cloneSnapshot(this._state),
            stepsExecuted,
            autonomousStepsExecuted,
        };
    }

    /**
     * Server-forced knockback: increments controlEpoch, discards queued stale-epoch cmds,
     * and transitions to MoveMode.ForcedKnockback.
     */
    public triggerForcedKnockback(
        velX: number,
        velZ: number,
        durationMs: number
    ): MoveStateSnapshot {
        this.pending.clear();
        this._forcedAccumMs = 0;
        this._state = {
            ...this._state,
            controlEpoch: this._state.controlEpoch + 1,
            velX: finite(velX),
            velZ: finite(velZ),
            moveMode: MoveMode.ForcedKnockback,
            forcedTimerMs: Math.max(FIXED_MOVE_DT_MS, finite(durationMs)),
            isAiming: false,
        };
        return cloneSnapshot(this._state);
    }

    /**
     * Server-forced stun: increments controlEpoch, discards queued stale-epoch cmds,
     * zeroes velocity, and transitions to MoveMode.Stunned.
     */
    public triggerStun(durationMs: number): MoveStateSnapshot {
        this.pending.clear();
        this._forcedAccumMs = 0;
        this._state = {
            ...this._state,
            controlEpoch: this._state.controlEpoch + 1,
            velX: 0,
            velZ: 0,
            moveMode: MoveMode.Stunned,
            forcedTimerMs: Math.max(FIXED_MOVE_DT_MS, finite(durationMs)),
            isAiming: false,
        };
        return cloneSnapshot(this._state);
    }

    /**
     * Server-forced teleport: increments controlEpoch, discards queued stale-epoch cmds,
     * snaps coordinates, and transitions to MoveMode.Idle.
     */
    public triggerTeleport(x: number, y: number, z: number, yaw?: number): MoveStateSnapshot {
        this.pending.clear();
        this._forcedAccumMs = 0;
        this._state = {
            ...this._state,
            controlEpoch: this._state.controlEpoch + 1,
            posX: finite(x),
            posY: finite(y),
            posZ: finite(z),
            velX: 0,
            velZ: 0,
            yaw: yaw !== undefined ? normalizeAngleDeg(yaw) : this._state.yaw,
            moveMode: MoveMode.Idle,
            forcedTimerMs: 0,
            isAiming: false,
        };
        return cloneSnapshot(this._state);
    }

    /**
     * Directly applies an AI/server-authored velocity step (e.g., NavAgentSync monster)
     * without going through client input queues.
     */
    public stepServerAutonomous(
        moveDirX: number,
        moveDirZ: number,
        aimYaw: number,
        flags: number,
        params: MoveParams,
        arena: ArenaMapLike,
        dt = FIXED_MOVE_DT
    ): MoveStateSnapshot {
        const cmd: MoveInputCmd = {
            seq: this._lastProcessedSeq,
            controlEpoch: this._state.controlEpoch,
            moveDirX: finite(moveDirX),
            moveDirZ: finite(moveDirZ),
            aimYaw: finite(aimYaw),
            flags: finite(flags),
        };
        this._state = stepMove(this._state, cmd, params, arena, dt);
        return cloneSnapshot(this._state);
    }
}

/**
 * Snapshot interpolation buffer for SimulatedProxy entities (remote heroes & monsters).
 * Supports delayed smooth interpolation, wall-safe bounded extrapolation, shortest-arc
 * yaw interpolation across ±180°, and automatic animation state derivation.
 */
export class SnapshotInterpolator {
    public readonly capacity: number;
    private readonly snapshots: MoveStateSnapshot[] = [];

    constructor(capacity = 16) {
        this.capacity = Math.max(2, Math.floor(capacity));
    }

    public get size(): number {
        return this.snapshots.length;
    }

    public clear(): void {
        this.snapshots.length = 0;
    }

    public push(snapshot: MoveStateSnapshot): void {
        const copy = cloneSnapshot(snapshot);
        if (this.snapshots.length === 0) {
            this.snapshots.push(copy);
            return;
        }

        const last = this.snapshots[this.snapshots.length - 1];
        // Ignore stale epoch packets
        if (copy.controlEpoch < last.controlEpoch) {
            return;
        }

        // Insert in ascending serverTimeMs order (replace if identical timestamp)
        let inserted = false;
        for (let i = this.snapshots.length - 1; i >= 0; i--) {
            const cur = this.snapshots[i];
            if (Math.abs(cur.serverTimeMs - copy.serverTimeMs) < 1e-6) {
                if (
                    copy.controlEpoch > cur.controlEpoch ||
                    copy.ackSeq >= cur.ackSeq
                ) {
                    this.snapshots[i] = copy;
                }
                inserted = true;
                break;
            }
            if (cur.serverTimeMs < copy.serverTimeMs) {
                this.snapshots.splice(i + 1, 0, copy);
                inserted = true;
                break;
            }
        }
        if (!inserted) {
            this.snapshots.unshift(copy);
        }

        while (this.snapshots.length > this.capacity) {
            this.snapshots.shift();
        }
    }

    public sample(
        renderServerTimeMs: number,
        arena?: ArenaMapLike,
        interpDelayMs = 100,
        maxExtrapolateMs = 150,
        radius = 0.45,
        isAimingOverride?: boolean
    ): InterpolatedMoveSample {
        if (this.snapshots.length === 0) {
            const aiming = Boolean(isAimingOverride);
            return {
                posX: 0,
                posY: 0,
                posZ: 0,
                velX: 0,
                velZ: 0,
                yaw: 0,
                moveMode: MoveMode.Idle,
                animState: deriveMoveAnimState(0, 0, MoveMode.Idle, aiming),
                extrapolated: false,
            };
        }

        const targetTime = renderServerTimeMs - Math.max(0, interpDelayMs);
        const first = this.snapshots[0];
        const last = this.snapshots[this.snapshots.length - 1];

        // Before earliest snapshot or single snapshot
        if (this.snapshots.length === 1 || targetTime <= first.serverTimeMs) {
            const aiming = isAimingOverride ?? Boolean(first.isAiming);
            return {
                posX: first.posX,
                posY: first.posY,
                posZ: first.posZ,
                velX: first.velX,
                velZ: first.velZ,
                yaw: normalizeAngleDeg(first.yaw),
                moveMode: first.moveMode,
                animState: deriveMoveAnimState(first.velX, first.velZ, first.moveMode, aiming),
                extrapolated: false,
            };
        }

        // Interpolation window [first, last]
        if (targetTime <= last.serverTimeMs) {
            let s0 = first;
            let s1 = last;
            for (let i = 0; i < this.snapshots.length - 1; i++) {
                const a = this.snapshots[i];
                const b = this.snapshots[i + 1];
                if (targetTime >= a.serverTimeMs && targetTime <= b.serverTimeMs) {
                    s0 = a;
                    s1 = b;
                    break;
                }
            }

            const span = s1.serverTimeMs - s0.serverTimeMs;
            const t = span > 1e-6 ? Math.max(0, Math.min(1, (targetTime - s0.serverTimeMs) / span)) : 1;

            // Detect teleport jump across epoch boundary: snap instead of lerping through walls
            const isTeleportJump =
                s1.controlEpoch > s0.controlEpoch &&
                s1.moveMode === MoveMode.Idle &&
                Math.hypot(s1.posX - s0.posX, s1.posZ - s0.posZ) > 4.0;

            if (isTeleportJump) {
                const active = t >= 0.5 ? s1 : s0;
                const aiming = isAimingOverride ?? Boolean(active.isAiming);
                return {
                    posX: active.posX,
                    posY: active.posY,
                    posZ: active.posZ,
                    velX: active.velX,
                    velZ: active.velZ,
                    yaw: normalizeAngleDeg(active.yaw),
                    moveMode: active.moveMode,
                    animState: deriveMoveAnimState(active.velX, active.velZ, active.moveMode, aiming),
                    extrapolated: false,
                };
            }

            const posX = s0.posX + (s1.posX - s0.posX) * t;
            const posY = s0.posY + (s1.posY - s0.posY) * t;
            const posZ = s0.posZ + (s1.posZ - s0.posZ) * t;
            const velX = s0.velX + (s1.velX - s0.velX) * t;
            const velZ = s0.velZ + (s1.velZ - s0.velZ) * t;
            const yaw = lerpAngleDeg(s0.yaw, s1.yaw, t);
            const moveMode = t < 0.5 ? s0.moveMode : s1.moveMode;
            const aiming = isAimingOverride ?? Boolean(t < 0.5 ? s0.isAiming : s1.isAiming);

            return {
                posX,
                posY,
                posZ,
                velX,
                velZ,
                yaw,
                moveMode,
                animState: deriveMoveAnimState(velX, velZ, moveMode, aiming),
                extrapolated: false,
            };
        }

        // Bounded wall-safe extrapolation beyond latest snapshot
        const extrapMs = Math.min(
            Math.max(0, targetTime - last.serverTimeMs),
            Math.max(0, maxExtrapolateMs)
        );
        const extrapSec = extrapMs / 1000;
        const deltaX = last.velX * extrapSec;
        const deltaZ = last.velZ * extrapSec;

        let posX = last.posX + deltaX;
        let posZ = last.posZ + deltaZ;
        if (arena && (deltaX !== 0 || deltaZ !== 0)) {
            const res = resolveCircleMove(last.posX, last.posZ, deltaX, deltaZ, radius, arena);
            posX = res.posX;
            posZ = res.posZ;
        }

        const aiming = isAimingOverride ?? Boolean(last.isAiming);
        return {
            posX,
            posY: last.posY,
            posZ,
            velX: last.velX,
            velZ: last.velZ,
            yaw: normalizeAngleDeg(last.yaw),
            moveMode: last.moveMode,
            animState: deriveMoveAnimState(last.velX, last.velZ, last.moveMode, aiming),
            extrapolated: true,
        };
    }
}
