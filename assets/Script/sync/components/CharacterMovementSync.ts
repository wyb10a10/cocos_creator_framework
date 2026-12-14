/**
 * Layer 4 (sync/components) UE-CMC-inspired character movement replication component.
 *
 * Automatically routes simulation across all three NetRoles:
 * - AutonomousProxy (isLocalPlayer): fixed 30Hz client prediction, 0ms local latency,
 *   3-cmd redundant unreliable uplink RPCs, server reconciliation with controlEpoch
 *   reset, and exponential visualRoot smoothing (`Math.exp(-15 * dtSec)`).
 * - Authority (hasAuthority): deduplicated token-bucket AuthorityInputQueue for player
 *   entities or autonomous fixed-step drive for AI/NavAgentSync, plus forced knockback,
 *   stun, and teleport APIs incrementing `controlEpoch`.
 * - SimulatedProxy (isSimulated): 100ms SnapshotInterpolator with shortest-arc yaw,
 *   wall-safe extrapolation, and automatic `cc.Animation` state machine driving.
 */

import { _decorator, Animation, Node } from 'cc';
import { netClass, replicated, serverRpc } from '../core/Decorators';
import { OnRepMeta, RpcPolicy } from '../core/Types';
import { NetBehavior } from '../cocos/NetBehavior';
import { ClientNetDriver } from '../driver/ClientNetDriver';
import { NetRole } from '../driver/INetEntity';
import {
    ArenaCollision,
    ArenaMapLike,
    resolveCircleMove,
} from '../movement/ArenaCollision';
import {
    AuthorityInputQueue,
    createInitialMoveState,
    deriveMoveAnimState,
    FIXED_MOVE_DT,
    FIXED_MOVE_DT_MS,
    MoveAnimState,
    MoveInputCmd,
    MoveInputFlags,
    MoveMode,
    MoveParams,
    MoveStateSnapshot,
    normalizeAngleDeg,
    PredictionBuffer,
    SnapshotInterpolator,
    stepMove,
} from '../movement/KinematicMover';

const { ccclass, property } = _decorator;

const DEFAULT_FALLBACK_ARENA = new ArenaCollision(
    { minX: -100, maxX: 100, minZ: -100, maxZ: 100 },
    []
);

const MAX_LOCAL_STEPS_PER_FRAME = 4;
const MAX_VISUAL_OFFSET = 6.0;

export interface Vec3Like {
    x: number;
    y: number;
    z: number;
}

@ccclass('CharacterMovementSync')
@netClass('CharacterMovementSync')
export class CharacterMovementSync extends NetBehavior {
    // ── Tuning properties ────────────────────────────────────────────────────

    @property
    public moveSpeed: number = 6.0;

    @property
    public radius: number = 0.45;

    @property
    public dashSpeedMultiplier: number = 2.4;

    @property
    public dashDurationMs: number = 220;

    @property
    public knockbackFriction: number = 3.0;

    @property
    public interpDelayMs: number = 120;

    @property
    public maxExtrapolateMs: number = 150;

    @property
    public reconcileTolerance: number = 0.08;

    @property
    public visualSmoothRate: number = 15;

    @property
    public teleportSnapThreshold: number = 4.0;

    @property
    public autoStepInUpdate: boolean = true;

    @property(Node)
    public visualRoot: Node | null = null;

    // ── Replicated authoritative movement snapshot ───────────────────────────

    @replicated({ onRep: 'onAuthStateRep' })
    public authControlEpoch: number = 1;

    @replicated({ onRep: 'onAuthStateRep' })
    public authAckSeq: number = 0;

    @replicated({ precision: 1, onRep: 'onAuthStateRep' })
    public authServerTimeMs: number = 0;

    @replicated({ precision: 0.005, onRep: 'onAuthStateRep' })
    public authPosX: number = 0;

    @replicated({ precision: 0.005, onRep: 'onAuthStateRep' })
    public authPosY: number = 0;

    @replicated({ precision: 0.005, onRep: 'onAuthStateRep' })
    public authPosZ: number = 0;

    @replicated({ precision: 0.01, onRep: 'onAuthStateRep' })
    public authVelX: number = 0;

    @replicated({ precision: 0.01, onRep: 'onAuthStateRep' })
    public authVelZ: number = 0;

    @replicated({ precision: 0.1, onRep: 'onAuthStateRep' })
    public authYaw: number = 0;

    @replicated({ onRep: 'onAuthStateRep' })
    public authMoveMode: number = MoveMode.Idle;

    @replicated({ precision: 1, onRep: 'onAuthStateRep' })
    public authForcedTimerMs: number = 0;

    @replicated({ onRep: 'onAuthStateRep' })
    public authIsAiming: boolean = false;

    // ── Local & diagnostic state ─────────────────────────────────────────────

    public currentAnimState: MoveAnimState = 'idle';
    public reconcileCount: number = 0;
    public lastReconcileDelta: number = 0;
    public visualErrorOffsetX: number = 0;
    public visualErrorOffsetZ: number = 0;

    private arena: ArenaMapLike = DEFAULT_FALLBACK_ARENA;
    private authQueue: AuthorityInputQueue = new AuthorityInputQueue();
    private prediction: PredictionBuffer = new PredictionBuffer();
    private interpolator: SnapshotInterpolator = new SnapshotInterpolator(20);

    private _hasInitialSync: boolean = false;
    private _lastRepSig: string = '';

    // AutonomousProxy input & accumulator
    private _predAccumSec: number = 0;
    private _nextInputSeq: number = 0;
    private _localMoveDirX: number = 0;
    private _localMoveDirZ: number = 0;
    private _localAimYaw: number = 0;
    private _localFlags: number = MoveInputFlags.None;
    private _pendingDash: boolean = false;
    private _lastSentDirX: number = 0;
    private _lastSentDirZ: number = 0;
    private _lastSentAimYaw: number = 0;
    private _lastSentFlags: number = MoveInputFlags.None;
    private _idleSyncRemaining: number = 0;
    private _lastActiveSeq: number = 0;
    private _serverIdleTimeoutSec: number = 0;

    // Authority AI / server-autonomous drive
    private _aiAccumSec: number = 0;
    private _aiDriveDirX: number = 0;
    private _aiDriveDirZ: number = 0;
    private _aiDriveAimYaw: number = 0;
    private _aiDriveFlags: number = MoveInputFlags.None;
    private _forceSyncNextTick: boolean = false;

    // Cached local/simulated state for fast readouts
    private _logicalX: number = 0;
    private _logicalY: number = 0;
    private _logicalZ: number = 0;
    private _subTickOffsetX: number = 0;
    private _subTickOffsetZ: number = 0;
    private _velX: number = 0;
    private _velZ: number = 0;
    private _yaw: number = 0;
    private _moveMode: MoveMode = MoveMode.Idle;
    private _isAiming: boolean = false;

    private _animComp: Animation | null = null;
    private _lastAppliedAnimState: MoveAnimState | null = null;

    // ── Lifecycle & configuration ────────────────────────────────────────────

    public setArena(arena: ArenaMapLike): void {
        this.arena = arena;
    }

    public getArena(): ArenaMapLike {
        return this.arena;
    }

    public getMoveParams(): MoveParams {
        return {
            moveSpeed: this.moveSpeed,
            radius: this.radius,
            dashSpeedMultiplier: this.dashSpeedMultiplier,
            dashDurationMs: this.dashDurationMs,
            knockbackFriction: this.knockbackFriction,
        };
    }

    public getAuthorityQueue(): AuthorityInputQueue {
        return this.authQueue;
    }

    public getPredictionBuffer(): PredictionBuffer {
        return this.prediction;
    }

    public getInterpolator(): SnapshotInterpolator {
        return this.interpolator;
    }

    public override onNetStart(): void {
        this.resolveVisualAndAnimRefs();

        const pos = this.netIdentity?.getWorldPosition() ?? [0, 0, 0];
        const yaw = this.netIdentity?.getWorldRotY() ?? 0;
        const serverTime = this.getWorldServerTimeMs();

        if (this.hasAuthority) {
            const initSnap = createInitialMoveState(
                pos[0],
                pos[1],
                pos[2],
                yaw,
                Math.max(1, this.authControlEpoch || 1),
                serverTime
            );
            this.authQueue = new AuthorityInputQueue({ initialState: initSnap });
            this.writeAuthFieldsFromState(initSnap, true);
            this.applyLocalReadout(initSnap);
        } else {
            const snap = this.readAuthSnapshot();
            this._logicalX = pos[0];
            this._logicalY = pos[1];
            this._logicalZ = pos[2];
            this._yaw = yaw;
            if (this.isLocalPlayer) {
                this.prediction.reset(snap);
            } else {
                this.interpolator.clear();
            }
        }
    }

    public override onRoleChanged(newRole: NetRole, _oldRole: NetRole): void {
        const snap = this.readAuthSnapshot();
        this.visualErrorOffsetX = 0;
        this.visualErrorOffsetZ = 0;
        this._subTickOffsetX = 0;
        this._subTickOffsetZ = 0;
        this._predAccumSec = 0;
        this.syncVisualRootPosition();

        if (newRole === NetRole.AutonomousProxy) {
            this.prediction.reset(snap);
            this._hasInitialSync = true;
            this.applyLocalReadout(snap);
        } else if (newRole === NetRole.SimulatedProxy) {
            this.interpolator.clear();
            this.interpolator.push(snap);
            this._hasInitialSync = true;
            this.applyLocalReadout(snap);
        }
    }

    public override update(dt: number): void {
        if (this.autoStepInUpdate) {
            this.stepSimulation(dt);
        }
    }

    // ── Local player input API (AutonomousProxy) ─────────────────────────────

    public setLocalInput(
        moveDirX: number,
        moveDirZ: number,
        aimYaw?: number,
        flags?: number
    ): void {
        this._localMoveDirX = Number.isFinite(moveDirX) ? moveDirX : 0;
        this._localMoveDirZ = Number.isFinite(moveDirZ) ? moveDirZ : 0;
        if (aimYaw !== undefined && Number.isFinite(aimYaw)) {
            this._localAimYaw = normalizeAngleDeg(aimYaw);
        }
        if (flags !== undefined && Number.isFinite(flags)) {
            this._localFlags = flags;
        }
    }

    public setAimState(aimYaw: number, isAiming: boolean): void {
        if (Number.isFinite(aimYaw)) {
            this._localAimYaw = normalizeAngleDeg(aimYaw);
        }
        if (isAiming) {
            this._localFlags |= MoveInputFlags.StopAndShoot;
        } else {
            this._localFlags &= ~MoveInputFlags.StopAndShoot;
        }
    }

    public requestDash(): void {
        this._pendingDash = true;
    }

    // ── Authority control API (AI / Knockback / Stun / Teleport) ─────────────

    public setAutonomousDrive(
        dirX: number,
        dirZ: number,
        aimYaw?: number,
        flags: number = MoveInputFlags.None,
        forceSync: boolean = false
    ): void {
        if (!this.hasAuthority) return;
        this._aiDriveDirX = Number.isFinite(dirX) ? dirX : 0;
        this._aiDriveDirZ = Number.isFinite(dirZ) ? dirZ : 0;
        if (aimYaw !== undefined && Number.isFinite(aimYaw)) {
            this._aiDriveAimYaw = normalizeAngleDeg(aimYaw);
        }
        this._aiDriveFlags = flags;
        if (forceSync) {
            this._forceSyncNextTick = true;
        }
    }

    /**
     * [Authority] Synchronizes authoritative aim yaw & aiming state while Idle
     * (used by server-side auto-aim such as Archero Stop-and-Shoot).
     */
    public syncAuthorityAim(aimYaw: number, isAiming: boolean): void {
        if (!this.hasAuthority) return;
        const normYaw = normalizeAngleDeg(aimYaw);
        if (
            Math.abs(this.authYaw - normYaw) > 0.1 ||
            this.authIsAiming !== isAiming
        ) {
            this.authYaw = normYaw;
            this.authIsAiming = isAiming;
            this.authServerTimeMs = Math.round(this.getWorldServerTimeMs());
            this._yaw = normYaw;
            this._isAiming = isAiming;
            this.applyNodeTransform(this._logicalX, this._logicalY, this._logicalZ, normYaw);
            this.updateAnimationState(
                deriveMoveAnimState(this._velX, this._velZ, this._moveMode, isAiming)
            );
        }
    }

    public applyForcedKnockback(velX: number, velZ: number, durationMs: number): MoveStateSnapshot | null {
        if (!this.hasAuthority) return null;
        const next = this.authQueue.triggerForcedKnockback(velX, velZ, durationMs);
        next.serverTimeMs = this.getWorldServerTimeMs();
        this._forceSyncNextTick = true;
        this.writeAuthFieldsFromState(next, true);
        this.applyLocalReadout(next);
        this.applyNodeTransform(next.posX, next.posY, next.posZ, next.yaw);
        return next;
    }

    public applyStun(durationMs: number): MoveStateSnapshot | null {
        if (!this.hasAuthority) return null;
        const next = this.authQueue.triggerStun(durationMs);
        next.serverTimeMs = this.getWorldServerTimeMs();
        this._forceSyncNextTick = true;
        this.writeAuthFieldsFromState(next, true);
        this.applyLocalReadout(next);
        return next;
    }

    public teleportTo(x: number, y: number, z: number, yaw?: number): MoveStateSnapshot | null {
        if (!this.hasAuthority) return null;
        const next = this.authQueue.triggerTeleport(x, y, z, yaw);
        next.serverTimeMs = this.getWorldServerTimeMs();
        this._forceSyncNextTick = true;
        this.writeAuthFieldsFromState(next, true);
        this.applyLocalReadout(next);
        this.applyNodeTransform(next.posX, next.posY, next.posZ, next.yaw);
        return next;
    }

    // ── Readouts for gameplay & rendering ────────────────────────────────────

    public getLogicalPosition(): Vec3Like {
        return { x: this._logicalX, y: this._logicalY, z: this._logicalZ };
    }

    public getVisualPosition(): Vec3Like {
        return {
            x: this._logicalX + this._subTickOffsetX + this.visualErrorOffsetX,
            y: this._logicalY,
            z: this._logicalZ + this._subTickOffsetZ + this.visualErrorOffsetZ,
        };
    }

    /**
     * Computes a collision-safe sub-tick visual position for server-pane 60/120Hz rendering
     * without mutating authoritative logical coordinates.
     */
    public getServerSubTickVisualPosition(remSec: number): Vec3Like {
        const clampedRem = Math.max(0, Math.min(0.06, remSec));
        if (clampedRem <= 1e-5 || (Math.abs(this._velX) < 1e-4 && Math.abs(this._velZ) < 1e-4)) {
            return { x: this._logicalX, y: this._logicalY, z: this._logicalZ };
        }
        const sub = resolveCircleMove(
            this._logicalX,
            this._logicalZ,
            this._velX * clampedRem,
            this._velZ * clampedRem,
            this.radius,
            this.arena
        );
        return { x: sub.posX, y: this._logicalY, z: sub.posZ };
    }

    public getAuthoritativePosition(): Vec3Like {
        return { x: this.authPosX, y: this.authPosY, z: this.authPosZ };
    }

    public getVelocity(): { x: number; z: number } {
        return { x: this._velX, z: this._velZ };
    }

    public getYaw(): number {
        return this._yaw;
    }

    public getMoveMode(): MoveMode {
        return this._moveMode;
    }

    public getControlEpoch(): number {
        if (this.hasAuthority) return this.authQueue.controlEpoch;
        if (this.isLocalPlayer) return this.prediction.controlEpoch;
        return this.authControlEpoch;
    }

    public getIsAiming(): boolean {
        return this._isAiming;
    }

    // ── Main 3-role simulation driver ────────────────────────────────────────

    public stepSimulation(dtSec: number): void {
        if (!Number.isFinite(dtSec) || dtSec <= 0) return;

        if (this.hasAuthority) {
            this.stepAuthority(dtSec);
        } else if (this.isLocalPlayer) {
            this.stepAutonomousProxy(dtSec);
        } else if (this.isSimulated) {
            this.stepSimulatedProxy(dtSec);
        }
    }

    private stepAuthority(dtSec: number): void {
        const params = this.getMoveParams();
        const ownerConnId = this.netIdentity?.ownerConnId ?? 0;
        const worldTime = this.getWorldServerTimeMs();
        const force = this._forceSyncNextTick;
        this._forceSyncNextTick = false;

        let state: MoveStateSnapshot;
        if (ownerConnId > 0) {
            const res = this.authQueue.tick(dtSec * 1000, params, this.arena);
            const didStep = res.stepsExecuted > 0 || res.autonomousStepsExecuted > 0;
            state = res.state;

            if (didStep) {
                this._serverIdleTimeoutSec = 0;
            }

            if (!didStep && !force && state.moveMode !== MoveMode.Idle) {
                this._serverIdleTimeoutSec += dtSec;
                if (this._serverIdleTimeoutSec <= 0.16) {
                    // Moving client's next input packet hasn't arrived on this server tick due to jitter:
                    // wait briefly instead of emitting a fake stationary snapshot!
                    return;
                }
                // Client stopped sending move packets (e.g. all stop packets dropped in loss burst):
                // transition authoritative character cleanly to Idle so remote observers never get stuck running!
                this._serverIdleTimeoutSec = 0;
                state = this.authQueue.stepServerAutonomous(
                    0,
                    0,
                    state.yaw,
                    MoveInputFlags.None,
                    params,
                    this.arena,
                    FIXED_MOVE_DT
                );
                state.serverTimeMs = worldTime;
            } else if (!didStep || state.moveMode === MoveMode.Idle) {
                state.serverTimeMs = worldTime;
            } else if (Math.abs(worldTime - state.serverTimeMs) > 180) {
                // Prevent long-term clock drift while preserving exact dt proportionality per step
                state.serverTimeMs = worldTime;
            }
        } else {
            // AI / server-controlled entity: divide dtSec evenly so velocity is 100% uniform every tick
            const subSteps = Math.max(1, Math.min(6, Math.ceil(dtSec / FIXED_MOVE_DT)));
            const subDt = dtSec / subSteps;
            for (let s = 0; s < subSteps; s++) {
                this.authQueue.stepServerAutonomous(
                    this._aiDriveDirX,
                    this._aiDriveDirZ,
                    this._aiDriveAimYaw,
                    this._aiDriveFlags,
                    params,
                    this.arena,
                    subDt
                );
            }
            state = this.authQueue.state;
            state.serverTimeMs = worldTime;
        }

        this.writeAuthFieldsFromState(state, force);
        this.applyLocalReadout(state);
        this.applyNodeTransform(state.posX, state.posY, state.posZ, state.yaw);
        this.updateAnimationState(
            deriveMoveAnimState(state.velX, state.velZ, state.moveMode, Boolean(state.isAiming))
        );
    }

    private stepAutonomousProxy(dtSec: number): void {
        const params = this.getMoveParams();
        this._predAccumSec += dtSec;

        let steps = 0;
        while (this._predAccumSec + 1e-9 >= FIXED_MOVE_DT && steps < MAX_LOCAL_STEPS_PER_FRAME) {
            this._predAccumSec -= FIXED_MOVE_DT;
            steps++;

            let flags = this._localFlags;
            if (this._pendingDash) {
                flags |= MoveInputFlags.Dash;
                this._pendingDash = false;
            }

            const cmd: MoveInputCmd = {
                seq: ++this._nextInputSeq,
                controlEpoch: this.prediction.controlEpoch,
                moveDirX: this._localMoveDirX,
                moveDirZ: this._localMoveDirZ,
                aimYaw: this._localAimYaw,
                flags,
            };

            const nextState = stepMove(this.prediction.state, cmd, params, this.arena, FIXED_MOVE_DT);
            this.prediction.recordPredicted(cmd, nextState);

            const hasMoveInput =
                Math.abs(cmd.moveDirX) > 1e-4 ||
                Math.abs(cmd.moveDirZ) > 1e-4 ||
                (flags & MoveInputFlags.Dash) !== 0;
            const inputChanged =
                Math.abs(cmd.moveDirX - this._lastSentDirX) > 1e-3 ||
                Math.abs(cmd.moveDirZ - this._lastSentDirZ) > 1e-3 ||
                Math.abs(cmd.aimYaw - this._lastSentAimYaw) > 0.5 ||
                flags !== this._lastSentFlags;

            if (hasMoveInput || inputChanged || nextState.moveMode !== MoveMode.Idle) {
                this._idleSyncRemaining = 3;
                this._lastActiveSeq = cmd.seq;
            }

            const unackedStop = this.authAckSeq < this._lastActiveSeq && cmd.seq % 3 === 0;
            if (this._idleSyncRemaining > 0 || unackedStop) {
                if (
                    this._idleSyncRemaining > 0 &&
                    !hasMoveInput &&
                    !inputChanged &&
                    nextState.moveMode === MoveMode.Idle
                ) {
                    this._idleSyncRemaining--;
                }
                const redundant = this.prediction.getRecentUnackedCmds(3);
                if (redundant.length > 0) {
                    this.submitMoveInputsRpc(redundant);
                    this._lastSentDirX = cmd.moveDirX;
                    this._lastSentDirZ = cmd.moveDirZ;
                    this._lastSentAimYaw = cmd.aimYaw;
                    this._lastSentFlags = flags;
                }
            }
        }

        // Exponentially decay visual smoothing offset: Math.exp(-15 * dtSec)
        const decay = Math.exp(-this.visualSmoothRate * dtSec);
        this.visualErrorOffsetX *= decay;
        this.visualErrorOffsetZ *= decay;
        if (Math.abs(this.visualErrorOffsetX) < 1e-4) this.visualErrorOffsetX = 0;
        if (Math.abs(this.visualErrorOffsetZ) < 1e-4) this.visualErrorOffsetZ = 0;

        const cur = this.prediction.state;

        // Sub-tick render smoothing across arbitrary 60/120/240Hz refresh rates:
        // Keeps discrete 30Hz prediction 100% deterministic while eliminating 0-delta freeze frames!
        const remSec = Math.max(0, Math.min(FIXED_MOVE_DT, this._predAccumSec));
        if (cur.moveMode === MoveMode.Stunned || remSec <= 1e-6) {
            this._subTickOffsetX = 0;
            this._subTickOffsetZ = 0;
        } else if (cur.moveMode === MoveMode.Dashing || cur.moveMode === MoveMode.ForcedKnockback) {
            const sub = resolveCircleMove(
                cur.posX,
                cur.posZ,
                cur.velX * remSec,
                cur.velZ * remSec,
                this.radius,
                this.arena
            );
            this._subTickOffsetX = sub.actualDeltaX;
            this._subTickOffsetZ = sub.actualDeltaZ;
        } else {
            const inLen = Math.hypot(this._localMoveDirX, this._localMoveDirZ);
            if (inLen > 1e-4) {
                const scale = inLen > 1 ? 1 / inLen : 1;
                const desVx = this._localMoveDirX * scale * this.moveSpeed;
                const desVz = this._localMoveDirZ * scale * this.moveSpeed;
                const sub = resolveCircleMove(
                    cur.posX,
                    cur.posZ,
                    desVx * remSec,
                    desVz * remSec,
                    this.radius,
                    this.arena
                );
                this._subTickOffsetX = sub.actualDeltaX;
                this._subTickOffsetZ = sub.actualDeltaZ;
            } else {
                this._subTickOffsetX = 0;
                this._subTickOffsetZ = 0;
            }
        }

        this.applyLocalReadout(cur);
        this.applyNodeTransform(cur.posX, cur.posY, cur.posZ, cur.yaw);
        this.syncVisualRootPosition();
        this.updateAnimationState(
            deriveMoveAnimState(
                cur.velX || this._subTickOffsetX,
                cur.velZ || this._subTickOffsetZ,
                cur.moveMode,
                Boolean(cur.isAiming)
            )
        );
    }

    private stepSimulatedProxy(_dtSec: number): void {
        if (this.interpolator.size === 0) return;
        const renderServerTimeMs = this.getClientSyncedServerTimeMs();
        const sample = this.interpolator.sample(
            renderServerTimeMs,
            this.arena,
            this.interpDelayMs,
            this.maxExtrapolateMs,
            this.radius
        );

        this._logicalX = sample.posX;
        this._logicalY = sample.posY;
        this._logicalZ = sample.posZ;
        this._velX = sample.velX;
        this._velZ = sample.velZ;
        this._yaw = sample.yaw;
        this._moveMode = sample.moveMode;
        this._isAiming = sample.animState === 'idleAim' || sample.animState === 'walkAim';

        this.applyNodeTransform(sample.posX, sample.posY, sample.posZ, sample.yaw);
        this.updateAnimationState(sample.animState);
    }

    // ── Unreliable redundant uplink RPC (AutonomousProxy -> Authority) ───────

    @serverRpc({ reliable: false, policy: RpcPolicy.OwnerOnly })
    public submitMoveInputsRpc(cmds: MoveInputCmd[]): void {
        if (!this.hasAuthority) return;
        if (!Array.isArray(cmds) || cmds.length === 0) return;
        const clamped = cmds.length > 8 ? cmds.slice(cmds.length - 8) : cmds;
        this.authQueue.enqueue(clamped);
    }

    // ── Batched OnRep handler (Client side) ──────────────────────────────────

    public onAuthStateRep(_newVal: any, _oldVal: any, meta: OnRepMeta): void {
        if (this.hasAuthority) return;

        // Deduplicate multiple field OnRep callbacks from the same replication frame
        const sig = `${this.authControlEpoch}|${this.authAckSeq}|${this.authServerTimeMs}|${this.authPosX}|${this.authPosY}|${this.authPosZ}|${this.authVelX}|${this.authVelZ}|${this.authYaw}|${this.authMoveMode}|${this.authForcedTimerMs}|${this.authIsAiming ? 1 : 0}`;
        if (sig === this._lastRepSig && !meta.isInitial && !meta.isResetFull) {
            return;
        }
        this._lastRepSig = sig;

        const snap = this.readAuthSnapshot();

        if (this.isLocalPlayer) {
            if (!this._hasInitialSync || meta.isInitial || meta.isResetFull) {
                this._hasInitialSync = true;
                this.prediction.reset(snap);
                this.visualErrorOffsetX = 0;
                this.visualErrorOffsetZ = 0;
                this._subTickOffsetX = 0;
                this._subTickOffsetZ = 0;
                this.applyLocalReadout(snap);
                this.applyNodeTransform(snap.posX, snap.posY, snap.posZ, snap.yaw);
                this.syncVisualRootPosition();
                return;
            }

            const res = this.prediction.reconcile(
                snap,
                this.getMoveParams(),
                this.arena,
                this.reconcileTolerance
            );
            if (res.reconciled) {
                this.reconcileCount++;
                const deltaMag = Math.hypot(res.visualDeltaX, res.visualDeltaZ);
                this.lastReconcileDelta = deltaMag;
                this._subTickOffsetX = 0;
                this._subTickOffsetZ = 0;

                const isTeleport =
                    res.epochReset &&
                    snap.moveMode === MoveMode.Idle &&
                    deltaMag > this.teleportSnapThreshold;

                if (isTeleport) {
                    this.visualErrorOffsetX = 0;
                    this.visualErrorOffsetZ = 0;
                } else {
                    this.visualErrorOffsetX = clampOffset(
                        this.visualErrorOffsetX + res.visualDeltaX,
                        MAX_VISUAL_OFFSET
                    );
                    this.visualErrorOffsetZ = clampOffset(
                        this.visualErrorOffsetZ + res.visualDeltaZ,
                        MAX_VISUAL_OFFSET
                    );
                }

                this.applyLocalReadout(res.state);
                this.applyNodeTransform(
                    res.state.posX,
                    res.state.posY,
                    res.state.posZ,
                    res.state.yaw
                );
                this.syncVisualRootPosition();
            }
            return;
        }

        // SimulatedProxy: feed SnapshotInterpolator
        this.interpolator.push(snap);
        if (!this._hasInitialSync || meta.isInitial || meta.isResetFull) {
            this._hasInitialSync = true;
            this.applyLocalReadout(snap);
            this.applyNodeTransform(snap.posX, snap.posY, snap.posZ, snap.yaw);
            this.updateAnimationState(
                deriveMoveAnimState(snap.velX, snap.velZ, snap.moveMode, Boolean(snap.isAiming))
            );
        }
    }

    // ── Internal helpers ─────────────────────────────────────────────────────

    private resolveVisualAndAnimRefs(): void {
        if (!this.visualRoot && this.node) {
            this.visualRoot = this.node.getChildByName('VisualRoot');
        }
        if (this.node) {
            this._animComp =
                this.visualRoot?.getComponent(Animation) ??
                this.node.getComponent(Animation) ??
                null;
        }
    }

    private syncVisualRootPosition(): void {
        if (this.visualRoot && this.visualRoot.isValid) {
            this.visualRoot.setPosition(
                this._subTickOffsetX + this.visualErrorOffsetX,
                0,
                this._subTickOffsetZ + this.visualErrorOffsetZ
            );
        }
    }

    private applyNodeTransform(x: number, y: number, z: number, yaw: number): void {
        if (this.netIdentity) {
            this.netIdentity.setWorldTransform([x, y, z], yaw);
        } else if (this.node && this.node.isValid) {
            this.node.setWorldPosition(x, y, z);
            const e = this.node.eulerAngles;
            this.node.setRotationFromEuler(e.x, yaw, e.z);
        }
    }

    private applyLocalReadout(state: MoveStateSnapshot): void {
        this._logicalX = state.posX;
        this._logicalY = state.posY;
        this._logicalZ = state.posZ;
        this._velX = state.velX;
        this._velZ = state.velZ;
        this._yaw = state.yaw;
        this._moveMode = state.moveMode;
        this._isAiming = Boolean(state.isAiming);
    }

    private updateAnimationState(nextState: MoveAnimState): void {
        this.currentAnimState = nextState;
        if (this._lastAppliedAnimState === nextState) return;
        this._lastAppliedAnimState = nextState;
        if (!this._animComp && this.node) {
            this.resolveVisualAndAnimRefs();
        }
        if (this._animComp && this._animComp.isValid) {
            if (typeof this._animComp.crossFade === 'function') {
                this._animComp.crossFade(nextState, 0.12);
            } else if (typeof this._animComp.play === 'function') {
                this._animComp.play(nextState);
            }
        }
    }

    private readAuthSnapshot(): MoveStateSnapshot {
        return {
            controlEpoch: this.authControlEpoch,
            ackSeq: this.authAckSeq,
            serverTimeMs: this.authServerTimeMs,
            posX: this.authPosX,
            posY: this.authPosY,
            posZ: this.authPosZ,
            velX: this.authVelX,
            velZ: this.authVelZ,
            yaw: this.authYaw,
            moveMode: this.authMoveMode as MoveMode,
            forcedTimerMs: this.authForcedTimerMs,
            isAiming: this.authIsAiming,
        };
    }

    private writeAuthFieldsFromState(state: MoveStateSnapshot, force: boolean): void {
        const changed =
            force ||
            this.authControlEpoch !== state.controlEpoch ||
            this.authAckSeq !== state.ackSeq ||
            Math.abs(this.authPosX - state.posX) > 0.004 ||
            Math.abs(this.authPosY - state.posY) > 0.004 ||
            Math.abs(this.authPosZ - state.posZ) > 0.004 ||
            Math.abs(this.authVelX - state.velX) > 0.01 ||
            Math.abs(this.authVelZ - state.velZ) > 0.01 ||
            Math.abs(this.authYaw - state.yaw) > 0.1 ||
            this.authMoveMode !== state.moveMode ||
            Math.abs(this.authForcedTimerMs - (state.forcedTimerMs ?? 0)) > 1 ||
            this.authIsAiming !== Boolean(state.isAiming);

        if (!changed) return;

        this.authControlEpoch = state.controlEpoch;
        this.authAckSeq = state.ackSeq;
        this.authServerTimeMs = Math.round(state.serverTimeMs);
        this.authPosX = state.posX;
        this.authPosY = state.posY;
        this.authPosZ = state.posZ;
        this.authVelX = state.velX;
        this.authVelZ = state.velZ;
        this.authYaw = state.yaw;
        this.authMoveMode = state.moveMode;
        this.authForcedTimerMs = Math.round(state.forcedTimerMs ?? 0);
        this.authIsAiming = Boolean(state.isAiming);
    }

    private getWorldServerTimeMs(): number {
        return this.netIdentity?.world?.serverTimeMs ?? 0;
    }

    private getClientSyncedServerTimeMs(): number {
        const driver = this.netIdentity?.world?.driver as ClientNetDriver | undefined;
        if (driver && typeof driver.syncedServerTimeMs === 'number') {
            return driver.syncedServerTimeMs;
        }
        return this.netIdentity?.world?.serverTimeMs ?? 0;
    }
}

function clampOffset(value: number, limit: number): number {
    if (value > limit) return limit;
    if (value < -limit) return -limit;
    return value;
}

export { FIXED_MOVE_DT, FIXED_MOVE_DT_MS };
