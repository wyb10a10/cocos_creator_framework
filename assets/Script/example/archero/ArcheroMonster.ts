/**
 * Archero-style networked monster component.
 *
 * Uses server-side `NavAgentSync` + `CharacterMovementSync` to chase the nearest
 * living hero around `ArenaCollision` walls via A* pathfinding, and applies melee
 * damage + authoritative `ForcedKnockback` (incrementing `controlEpoch`) on contact.
 */

import { _decorator } from 'cc';
import { netClass, replicated } from '../../sync/core/Decorators';
import { NetBehavior } from '../../sync/cocos/NetBehavior';
import { CharacterMovementSync } from '../../sync/components/CharacterMovementSync';
import { NavAgentSync } from '../../sync/components/NavAgentSync';
import { ArcheroHero } from './ArcheroHero';

const { ccclass, property } = _decorator;

export interface MeleeKnockbackEvent {
    monsterNetId: number;
    heroNetId: number;
    posX: number;
    posZ: number;
    dirX: number;
    dirZ: number;
    controlEpoch: number;
}

@ccclass('ArcheroMonster')
@netClass('ArcheroMonster')
export class ArcheroMonster extends NetBehavior {
    @property
    public team: number = 2;

    @property
    public meleeDamage: number = 12;

    @property
    public meleeReach: number = 0.25;

    @property
    public meleeCooldownMs: number = 950;

    @property
    public knockbackSpeed: number = 11.5;

    @property
    public knockbackDurationMs: number = 320;

    @replicated()
    public hp: number = 100;

    @replicated()
    public maxHp: number = 100;

    @replicated()
    public monsterType: number = 0;

    @replicated()
    public isAlive: boolean = true;

    private meleeCooldownRemainingMs: number = 0;

    /**
     * [Authority] Runs A* chase navigation and melee knockback attack against heroes.
     */
    public stepMonsterAI(
        dtSec: number,
        heroes: ReadonlyArray<ArcheroHero>,
        onMeleeKnockback?: (evt: MeleeKnockbackEvent) => void
    ): void {
        if (!this.hasAuthority) return;

        const dtMs = Math.max(0, dtSec) * 1000;
        if (this.meleeCooldownRemainingMs > 0) {
            this.meleeCooldownRemainingMs = Math.max(0, this.meleeCooldownRemainingMs - dtMs);
        }

        const nav = this.getComponent(NavAgentSync);
        const move = this.getComponent(CharacterMovementSync);
        if (!move) return;

        if (!this.isAlive || this.hp <= 0) {
            nav?.clearTarget();
            return;
        }

        const myPos = move.getLogicalPosition();
        let nearestHero: ArcheroHero | null = null;
        let nearestMove: CharacterMovementSync | null = null;
        let nearestDistSq = Infinity;

        for (let i = 0; i < heroes.length; i++) {
            const hero = heroes[i];
            if (!hero || hero.hp <= 0) continue;
            const heroMove = hero.getComponent(CharacterMovementSync);
            if (!heroMove) continue;
            const hpPos = heroMove.getLogicalPosition();
            const dx = hpPos.x - myPos.x;
            const dz = hpPos.z - myPos.z;
            const dSq = dx * dx + dz * dz;
            if (dSq < nearestDistSq) {
                nearestDistSq = dSq;
                nearestHero = hero;
                nearestMove = heroMove;
            }
        }

        if (!nearestHero || !nearestMove) {
            nav?.clearTarget();
            return;
        }

        const heroPos = nearestMove.getLogicalPosition();
        if (nav) {
            nav.setTargetPosition(heroPos.x, heroPos.z);
            nav.stepNavigation(dtSec);
        }

        const dist = Math.sqrt(nearestDistSq);
        const contactDist = move.radius + nearestMove.radius + this.meleeReach;
        if (dist <= contactDist && this.meleeCooldownRemainingMs <= 0) {
            const dx = heroPos.x - myPos.x;
            const dz = heroPos.z - myPos.z;
            const len = Math.hypot(dx, dz);
            const kx = len > 1e-4 ? dx / len : 0;
            const kz = len > 1e-4 ? dz / len : 1;

            nearestHero.applyDamage(this.meleeDamage);
            const snap = nearestMove.applyForcedKnockback(
                kx * this.knockbackSpeed,
                kz * this.knockbackSpeed,
                this.knockbackDurationMs
            );
            this.meleeCooldownRemainingMs = this.meleeCooldownMs;

            onMeleeKnockback?.({
                monsterNetId: this.netIdentity?.netId ?? 0,
                heroNetId: nearestHero.netIdentity?.netId ?? 0,
                posX: heroPos.x,
                posZ: heroPos.z,
                dirX: kx,
                dirZ: kz,
                controlEpoch: snap?.controlEpoch ?? nearestMove.getControlEpoch(),
            });
        }
    }

    /**
     * [Authority] Applies projectile damage and returns true if this hit killed the monster.
     */
    public applyDamage(amount: number): boolean {
        if (!this.hasAuthority || !this.isAlive || amount <= 0) return false;
        this.hp = Math.max(0, this.hp - Math.round(amount));
        if (this.hp <= 0) {
            this.isAlive = false;
            const nav = this.getComponent(NavAgentSync);
            nav?.clearTarget();
            return true;
        }
        return false;
    }
}
