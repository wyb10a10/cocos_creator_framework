/**
 * 无 `cc` 依赖的确定性类 UE-CMC 运动学移动核心：
 * - 固定 30Hz 步长（`FIXED_MOVE_DT`）
 * - 纯函数 `stepMove()`，支持 Idle、Moving、Dashing、ForcedKnockback、Stunned
 * - `PredictionBuffer`（128 槽环形缓冲，支持 controlEpoch 重置与重放）
 * - `AuthorityInputQueue`（先去重再扣减令牌桶、epoch 过滤、突发上限保护）
 * - `SnapshotInterpolator`（100ms 延迟插值、防穿墙外推、最短弧 Yaw 插值、动画状态推导）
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
 * 将任意角度（度）归一化到规范区间 (-180, 180]。
 */
export function normalizeAngleDeg(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    let a = (((deg + 180) % 360) + 360) % 360 - 180;
    if (a <= -180) a += 360;
    return a;
}

/**
 * 计算从 `fromDeg` 到 `toDeg` 的有符号最短角度差，范围 [-180, 180]。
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
 * 跨 ±180° / 0..360° 边界的最短弧角度插值。
 */
export function lerpAngleDeg(fromDeg: number, toDeg: number, t: number): number {
    const clampedT = t <= 0 ? 0 : t >= 1 ? 1 : t;
    const base = normalizeAngleDeg(fromDeg);
    const delta = shortestAngleDeltaDeg(base, toDeg);
    return normalizeAngleDeg(base + delta * clampedT);
}

/**
 * 将 XZ 平面方向向量转换为偏航角 Yaw（度：0° = +Z，+90° = +X，180° = -Z）。
 */
export function dirToYawDeg(dirX: number, dirZ: number): number {
    if (dirX * dirX + dirZ * dirZ <= 1e-12) return 0;
    return normalizeAngleDeg(Math.atan2(dirX, dirZ) * RAD_TO_DEG);
}

/**
 * 将偏航角 Yaw（度）转换回单位 XZ 方向向量。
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
 * 纯确定性固定步长运动学步进函数，由 AutonomousProxy 客户端预测与 Authority 服务端模拟完全共享。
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

    // 1. Stunned（眩晕）：速度清零，直至 forcedTimerMs 归零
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

    // 2. ForcedKnockback（强制击退）：无视摇杆输入，沿击退速度滑墙并按摩擦衰减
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

    // 3. Dashing（冲刺）：保持爆发速度直至冲刺时长结束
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

    // 4. 常规 Idle / Moving 状态（含冲刺起手）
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
 * 面向 AutonomousProxy 客户端预测与服务端校正（Reconciliation）的 128 槽环形缓冲区。
 */
export class PredictionBuffer {
    public readonly capacity: number;
    private readonly ring: Array<SavedMoveEntry | undefined>;
    private head = 0; // 最早有效槽位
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
            // 覆盖最早槽位
            this.ring[this.head] = entry;
            this.head = (this.head + 1) % this.capacity;
        }
        this.currentState = cloneSnapshot(state);
    }

    /**
     * 返回当前 controlEpoch 下最近至多 `maxCount` 条未确认预测指令，
     * 按从旧到新排序，用于不可靠上行链路的冗余发包。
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
     * 使用服务端权威快照对本地预测状态执行对账校正（Reconciliation）。
     */
    public reconcile(
        authSnapshot: MoveStateSnapshot,
        params: MoveParams,
        arena: ArenaMapLike,
        errorTolerance = 0.08
    ): ReconcileResult {
        const oldX = this.currentState.posX;
        const oldZ = this.currentState.posZ;

        // 忽略旧 controlEpoch 的过期快照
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

        // 更高的 controlEpoch：强制击退 / 眩晕 / 传送——清空全部过期 savedMoves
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

        // 同 controlEpoch 下忽略乱序到达的旧 ackSeq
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

        // 在 savedMoves 中查找对应 ackSeq 的预测记录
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

        // 若找到且位置误差在容忍阈值内且 moveMode 一致，则直接裁剪 <= ackSeq 的记录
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
            // ackSeq 已完全跌出 128 步缓冲窗口 -> 执行硬重置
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

        // 裁剪已确认记录（<= ackSeq），并重放同 epoch 下所有未确认输入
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
 * 服务端权威输入队列，具备以下特性：
 * - 拒绝过期 controlEpoch 的输入
 * - 冗余 seq 去重严格早于 timeCreditMs 令牌桶扣减
 * - 基于真实时间令牌桶防加速外挂（maxBurstMs = 200ms）
 * - 每个 20Hz 服务端 tick 最多消费 `maxStepsPerTick = 6` 步，确保 30Hz 客户端不会积压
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
     * 入队一条或多条客户端 MoveInputCmd（如 3 条冗余打包指令）。
     * 过期 controlEpoch 与重复 seq <= lastProcessedSeq 会在扣减 timeCreditMs 令牌桶之前被过滤。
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

            // 1. 控制纪元（controlEpoch）过滤
            if (cmd.controlEpoch !== this._state.controlEpoch) {
                this.droppedStaleEpochCount++;
                continue;
            }

            // 2. 严格先于令牌桶扣减执行去重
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
     * 用服务端真实流逝时间 `dtMs` 补充令牌桶，并按 `seq` 升序消费队列中的唯一指令。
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

                // 防御性复检 epoch 与 seq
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

                // 服务端强制眩晕/击退期间：仅确认客户端 seq，避免提前消耗 forcedTimerMs
                if (isServerForcedLock) {
                    this.pending.delete(seq);
                    this._lastProcessedSeq = seq;
                    this._state.ackSeq = seq;
                    continue;
                }

                // 防加速外挂令牌桶检查：正常抖动突发（剩余 <= 6 条指令，即 200ms 突发窗口）留待下帧消费；
                // 仅在积压超过 6 条指令的异常洪泛时丢弃并计入惩罚。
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

        // 严格按真实流逝时间 elapsedMs 推进服务端主导的强制状态（ForcedKnockback / Stunned / Dashing）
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
            // 空闲时保持 serverTimeMs 与服务端真实时钟同步
            this._state.serverTimeMs += elapsedMs;
        }

        return {
            state: cloneSnapshot(this._state),
            stepsExecuted,
            autonomousStepsExecuted,
        };
    }

    /**
     * 服务端强制击退：递增 controlEpoch、清空过期 epoch 队列指令，
     * 并切换至 MoveMode.ForcedKnockback。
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
     * 服务端强制眩晕：递增 controlEpoch、清空过期 epoch 队列指令、
     * 速度清零，并切换至 MoveMode.Stunned。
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
     * 服务端强制传送：递增 controlEpoch、清空过期 epoch 队列指令、
     * 瞬移坐标，并切换至 MoveMode.Idle。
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
     * 直接执行 AI 或服务端自主驱动的步进（如 NavAgentSync 怪物），
     * 不经过客户端输入队列。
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
 * 面向 SimulatedProxy 实体（远端英雄与怪物）的快照插值缓冲器。
 * 支持延迟平滑插值、防穿墙有界外推、跨 ±180° 最短弧 Yaw 插值及动画状态自动推导。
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
        // 忽略旧 epoch 的过期快照包
        if (copy.controlEpoch < last.controlEpoch) {
            return;
        }

        // 按 serverTimeMs 升序插入（时间戳相同时直接覆盖）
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

        // 早于最早快照或仅存单条快照时直接返回首帧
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

        // 处于插值窗口 [first, last] 内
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

            // 检测跨 epoch 传送跳变：直接瞬移对齐，避免线性插值穿墙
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

        // 超出最新快照时间戳时，执行防穿墙的有界外推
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
