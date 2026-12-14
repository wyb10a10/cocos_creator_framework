/**
 * Archero-style networked hero component featuring the signature Stop-and-Shoot mechanic:
 * - While moving (`|moveDir| > 0.05`) or dashing/knocked back: cancels bow wind-up,
 *   faces movement direction (`running`), and clears aim lock.
 * - The instant the hero stops (`|moveDir| <= 0.05` & Idle): automatically acquires the
 *   nearest living monster with unobstructed line of sight (falling back to nearest living
 *   monster if all are behind walls), rotates toward it (`idleAim`), and fires multi-arrow
 *   wall-bouncing volleys via `ProjectileSyncManager`.
 */

import { _decorator } from 'cc';
import { netClass, replicated, serverRpc } from '../../sync/core/Decorators';
import { RpcPolicy } from '../../sync/core/Types';
import { NetBehavior } from '../../sync/cocos/NetBehavior';
import { CharacterMovementSync } from '../../sync/components/CharacterMovementSync';
import { ProjectileSyncManager } from '../../sync/components/ProjectileSyncManager';
import { ArenaMapLike, hasLineOfSight } from '../../sync/movement/ArenaCollision';
import { dirToYawDeg, MoveInputFlags, MoveMode } from '../../sync/movement/KinematicMover';
import { buildArcheroFanVolley } from '../../sync/movement/ProjectileSimulator';

const { ccclass, property } = _decorator;

export interface AimTargetCandidate {
    netId: number;
    x: number;
    z: number;
    alive: boolean;
}

export interface ArcheroUpgradeConfig {
    frontArrows?: 1 | 2;
    diagonalArrows?: 0 | 1 | 2;
    wallBounces?: 0 | 1 | 2;
    pierceCount?: 0 | 1 | 2;
}

/**
 * Selects the nearest living candidate with unobstructed line of sight,
 * falling back to the nearest living candidate overall when all are behind cover.
 */
export function selectArcheroTarget(
    originX: number,
    originZ: number,
    candidates: ReadonlyArray<AimTargetCandidate>,
    arena: ArenaMapLike
): AimTargetCandidate | null {
    let bestLos: AimTargetCandidate | null = null;
    let bestLosDistSq = Infinity;
    let bestAny: AimTargetCandidate | null = null;
    let bestAnyDistSq = Infinity;

    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!c.alive) continue;
        const dx = c.x - originX;
        const dz = c.z - originZ;
        const distSq = dx * dx + dz * dz;

        if (distSq < bestAnyDistSq) {
            bestAnyDistSq = distSq;
            bestAny = c;
        }

        if (distSq < bestLosDistSq && hasLineOfSight(originX, originZ, c.x, c.z, arena, 0.12)) {
            bestLosDistSq = distSq;
            bestLos = c;
        }
    }

    return bestLos ?? bestAny;
}

@ccclass('ArcheroHero')
@netClass('ArcheroHero')
export class ArcheroHero extends NetBehavior {
    @property
    public team: number = 1;

    @property
    public fireCooldownMs: number = 400;

    @property
    public attackWindupMs: number = 90;

    @property
    public arrowSpeed: number = 16;

    @property
    public arrowRadius: number = 0.18;

    @property
    public arrowDamage: number = 25;

    @property
    public arrowTtlMs: number = 2800;

    @property
    public autoRespawnOnDeath: boolean = true;

    // ── Replicated hero stats & upgrades ─────────────────────────────────────

    @replicated()
    public hp: number = 100;

    @replicated()
    public maxHp: number = 100;

    @replicated()
    public frontArrows: number = 1;

    @replicated()
    public diagonalArrows: number = 0;

    @replicated()
    public wallBounces: number = 0;

    @replicated()
    public pierceCount: number = 0;

    @replicated()
    public lockedTargetNetId: number = 0;

    @replicated()
    public shotsFired: number = 0;

    @replicated()
    public playerSlot: number = 1;

    // ── Internal combat timers (Authority) ───────────────────────────────────

    private windupElapsedMs: number = 0;
    private fireCooldownRemainingMs: number = 0;
    private lastDamageFlashTimerMs: number = 0;

    // Local client input state (AutonomousProxy)
    private inputDirX: number = 0;
    private inputDirZ: number = 0;

    public get damageFlashActive(): boolean {
        return this.lastDamageFlashTimerMs > 0;
    }

    public setMoveInput(moveDirX: number, moveDirZ: number): void {
        this.inputDirX = Number.isFinite(moveDirX) ? moveDirX : 0;
        this.inputDirZ = Number.isFinite(moveDirZ) ? moveDirZ : 0;
    }

    public triggerDash(): void {
        const move = this.getComponent(CharacterMovementSync);
        move?.requestDash();
    }

    /**
     * [AutonomousProxy] Evaluates local Stop-and-Shoot aim state and feeds
     * `CharacterMovementSync.setLocalInput` before stepping local prediction.
     */
    public updateLocalInputAndAim(
        candidates: ReadonlyArray<AimTargetCandidate>,
        arena: ArenaMapLike
    ): void {
        if (!this.isLocalPlayer) return;
        const move = this.getComponent(CharacterMovementSync);
        if (!move) return;

        const mag = Math.hypot(this.inputDirX, this.inputDirZ);
        if (mag > 0.05) {
            // Moving: cancel stop-and-shoot wind-up & face movement direction
            const moveYaw = dirToYawDeg(this.inputDirX, this.inputDirZ);
            move.setLocalInput(this.inputDirX, this.inputDirZ, moveYaw, MoveInputFlags.None);
            return;
        }

        // Stopped: auto-acquire nearest living target and aim at it
        const pos = move.getLogicalPosition();
        const target = selectArcheroTarget(pos.x, pos.z, candidates, arena);
        if (target && move.getMoveMode() === MoveMode.Idle && this.hp > 0) {
            const aimYaw = dirToYawDeg(target.x - pos.x, target.z - pos.z);
            move.setLocalInput(0, 0, aimYaw, MoveInputFlags.StopAndShoot);
        } else {
            move.setLocalInput(0, 0, move.getYaw(), MoveInputFlags.None);
        }
    }

    /**
     * [Authority] Runs server-authoritative Stop-and-Shoot target acquisition,
     * wind-up cancellation while moving, and volley firing through `ProjectileSyncManager`.
     */
    public stepServerCombat(
        dtSec: number,
        candidates: ReadonlyArray<AimTargetCandidate>,
        arena: ArenaMapLike,
        projectileMgr: ProjectileSyncManager | null
    ): number {
        if (!this.hasAuthority) return 0;

        const dtMs = Math.max(0, dtSec) * 1000;
        if (this.lastDamageFlashTimerMs > 0) {
            this.lastDamageFlashTimerMs = Math.max(0, this.lastDamageFlashTimerMs - dtMs);
        }
        if (this.fireCooldownRemainingMs > 0) {
            this.fireCooldownRemainingMs = Math.max(0, this.fireCooldownRemainingMs - dtMs);
        }

        const move = this.getComponent(CharacterMovementSync);
        if (!move || this.hp <= 0) {
            this.windupElapsedMs = 0;
            this.lockedTargetNetId = 0;
            return 0;
        }

        const vel = move.getVelocity();
        const speed = Math.hypot(vel.x, vel.z);
        const mode = move.getMoveMode();
        const isMovingOrForced = mode !== MoveMode.Idle || speed > 0.25;

        if (isMovingOrForced) {
            // Signature Archero mechanic: movement immediately cancels bow wind-up
            this.windupElapsedMs = 0;
            this.lockedTargetNetId = 0;
            return 0;
        }

        const pos = move.getLogicalPosition();
        const target = selectArcheroTarget(pos.x, pos.z, candidates, arena);
        if (!target) {
            this.windupElapsedMs = 0;
            this.lockedTargetNetId = 0;
            return 0;
        }

        this.lockedTargetNetId = target.netId;
        const aimDx = target.x - pos.x;
        const aimDz = target.z - pos.z;
        const aimLen = Math.hypot(aimDx, aimDz);
        if (aimLen <= 1e-6) return 0;

        const dirX = aimDx / aimLen;
        const dirZ = aimDz / aimLen;
        const aimYaw = dirToYawDeg(dirX, dirZ);

        // Keep authoritative facing aligned with auto-locked target while stopped
        move.syncAuthorityAim(aimYaw, true);

        this.windupElapsedMs += dtMs;
        if (this.windupElapsedMs < this.attackWindupMs || this.fireCooldownRemainingMs > 0) {
            return 0;
        }

        if (!projectileMgr) return 0;

        const front = this.frontArrows >= 2 ? 2 : 1;
        const diag = this.diagonalArrows >= 2 ? 2 : this.diagonalArrows >= 1 ? 1 : 0;
        const bounces = this.wallBounces >= 2 ? 2 : this.wallBounces >= 1 ? 1 : 0;
        const pierce = Math.max(0, Math.min(2, Math.floor(this.pierceCount)));

        const arrowCount = front + diag * 2;
        const startBulletId = projectileMgr.allocateBulletIds(arrowCount);
        const serverTimeMs = this.netIdentity?.world?.serverTimeMs ?? 0;

        // Spawn slightly ahead of hero center along aim direction
        const muzzleOffset = Math.min(move.radius + 0.12, Math.max(0.2, aimLen * 0.4));
        const spawns = buildArcheroFanVolley({
            startBulletId,
            configId: 1,
            casterNetId: this.netIdentity?.netId ?? 0,
            casterTeam: this.team,
            targetNetId: target.netId,
            fireServerTimeMs: serverTimeMs,
            originX: pos.x + dirX * muzzleOffset,
            originY: pos.y + 0.8,
            originZ: pos.z + dirZ * muzzleOffset,
            aimDirX: dirX,
            aimDirZ: dirZ,
            speed: this.arrowSpeed,
            radius: this.arrowRadius,
            frontArrows: front,
            diagonalPairs: diag,
            maxBounces: bounces,
            pierceCount: pierce,
            ttlMs: this.arrowTtlMs,
            damage: this.arrowDamage,
        });

        projectileMgr.fireVolley(spawns);
        this.shotsFired += spawns.length;
        this.fireCooldownRemainingMs = this.fireCooldownMs;
        return spawns.length;
    }

    /**
     * [Authority] Applies damage to the hero. Optionally respawns at safe center if enabled.
     */
    public applyDamage(amount: number): boolean {
        if (!this.hasAuthority || amount <= 0) return false;
        this.hp = Math.max(0, this.hp - Math.round(amount));
        this.lastDamageFlashTimerMs = 220;

        if (this.hp <= 0 && this.autoRespawnOnDeath) {
            this.hp = this.maxHp;
            const move = this.getComponent(CharacterMovementSync);
            move?.teleportTo(0, 0, -6, 0);
            return true;
        }
        return this.hp <= 0;
    }

    /**
     * [Client -> Server] Updates Archero bow upgrade configuration on Authority.
     */
    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public setUpgradeRpc(
        frontArrows: number,
        diagonalArrows: number,
        wallBounces: number,
        pierceCount: number
    ): void {
        if (!this.hasAuthority) return;
        this.frontArrows = frontArrows >= 2 ? 2 : 1;
        this.diagonalArrows = diagonalArrows >= 2 ? 2 : diagonalArrows >= 1 ? 1 : 0;
        this.wallBounces = wallBounces >= 2 ? 2 : wallBounces >= 1 ? 1 : 0;
        this.pierceCount = pierceCount >= 2 ? 2 : pierceCount >= 1 ? 1 : 0;
    }
}
