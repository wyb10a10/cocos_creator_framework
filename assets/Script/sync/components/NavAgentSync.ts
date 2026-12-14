/**
 * Layer 4 (sync/components) server-authoritative A* navigation component.
 *
 * Uses zero-`cc` `GridPathfinder` to navigate monsters around `ArenaCollision` walls
 * and drives the sibling `CharacterMovementSync` component, forcing an immediate
 * state sync on sharp waypoint turns to prevent remote interpolation corner-cutting.
 */

import { _decorator } from 'cc';
import { netClass } from '../core/Decorators';
import { NetBehavior } from '../cocos/NetBehavior';
import { ArenaMapLike } from '../movement/ArenaCollision';
import {
    GridPathfinder,
    PathSteeringResult,
    WorldPoint2D,
} from '../movement/GridPathfinder';
import { dirToYawDeg, MoveInputFlags } from '../movement/KinematicMover';
import { CharacterMovementSync } from './CharacterMovementSync';

const { ccclass, property } = _decorator;

@ccclass('NavAgentSync')
@netClass('NavAgentSync')
export class NavAgentSync extends NetBehavior {
    @property
    public repathIntervalSec: number = 0.25;

    @property
    public stopDistance: number = 0.85;

    @property
    public sharpTurnDeg: number = 35;

    @property
    public cellSize: number = 0.5;

    private pathfinder: GridPathfinder | null = null;
    private hasTarget: boolean = false;
    private targetX: number = 0;
    private targetZ: number = 0;
    private lastQueryTargetX: number = NaN;
    private lastQueryTargetZ: number = NaN;
    private repathTimerSec: number = 0;

    private currentWaypoints: WorldPoint2D[] = [];
    private currentDirX: number = 0;
    private currentDirZ: number = 0;
    private lastSharpTurn: boolean = false;

    public setPathfinder(pathfinder: GridPathfinder): void {
        this.pathfinder = pathfinder;
    }

    public setArena(arena: ArenaMapLike, agentRadius?: number): void {
        const move = this.getComponent(CharacterMovementSync);
        const radius = agentRadius ?? move?.radius ?? 0.45;
        this.pathfinder = new GridPathfinder(arena, {
            cellSize: this.cellSize,
            agentRadius: radius,
        });
    }

    public setTargetPosition(x: number, z: number): void {
        if (!Number.isFinite(x) || !Number.isFinite(z)) return;
        this.targetX = x;
        this.targetZ = z;
        this.hasTarget = true;
    }

    public clearTarget(): void {
        this.hasTarget = false;
        this.currentWaypoints = [];
        this.currentDirX = 0;
        this.currentDirZ = 0;
        const move = this.getComponent(CharacterMovementSync);
        if (move && this.hasAuthority) {
            move.setAutonomousDrive(0, 0, move.getYaw(), MoveInputFlags.None, false);
        }
    }

    public getCurrentWaypoints(): ReadonlyArray<WorldPoint2D> {
        return this.currentWaypoints;
    }

    public get didSharpTurn(): boolean {
        return this.lastSharpTurn;
    }

    public stepNavigation(dtSec: number): PathSteeringResult | null {
        if (!this.hasAuthority) return null;

        const move = this.getComponent(CharacterMovementSync);
        if (!move) return null;

        if (!this.hasTarget || !this.pathfinder) {
            move.setAutonomousDrive(0, 0, move.getYaw(), MoveInputFlags.None, false);
            return null;
        }

        const pos = move.getLogicalPosition();
        const distToGoal = Math.hypot(this.targetX - pos.x, this.targetZ - pos.z);
        if (distToGoal <= this.stopDistance) {
            const aimYaw = dirToYawDeg(this.targetX - pos.x, this.targetZ - pos.z);
            this.currentWaypoints = [{ x: pos.x, z: pos.z }, { x: this.targetX, z: this.targetZ }];
            this.currentDirX = 0;
            this.currentDirZ = 0;
            this.lastSharpTurn = false;
            move.setAutonomousDrive(0, 0, aimYaw, MoveInputFlags.None, false);
            return {
                reachable: true,
                dirX: 0,
                dirZ: 0,
                sharpTurn: false,
                nextWaypointX: this.targetX,
                nextWaypointZ: this.targetZ,
                waypoints: this.currentWaypoints,
            };
        }

        this.repathTimerSec -= dtSec;
        const targetMoved =
            !Number.isFinite(this.lastQueryTargetX) ||
            Math.hypot(this.targetX - this.lastQueryTargetX, this.targetZ - this.lastQueryTargetZ) > 0.35;

        let steering: PathSteeringResult;
        if (this.repathTimerSec <= 0 || targetMoved || this.currentWaypoints.length < 2) {
            this.repathTimerSec = this.repathIntervalSec;
            this.lastQueryTargetX = this.targetX;
            this.lastQueryTargetZ = this.targetZ;
            steering = this.pathfinder.computeSteering(
                pos.x,
                pos.z,
                this.targetX,
                this.targetZ,
                this.currentDirX,
                this.currentDirZ,
                this.sharpTurnDeg
            );
            this.currentWaypoints = steering.waypoints;
        } else {
            // Continue steering along cached waypoints until next repath
            let nextWp = this.currentWaypoints[this.currentWaypoints.length - 1];
            for (let i = 1; i < this.currentWaypoints.length; i++) {
                const wp = this.currentWaypoints[i];
                if (Math.hypot(wp.x - pos.x, wp.z - pos.z) > 0.25) {
                    nextWp = wp;
                    break;
                }
            }
            const dx = nextWp.x - pos.x;
            const dz = nextWp.z - pos.z;
            const len = Math.hypot(dx, dz);
            const dirX = len > 1e-6 ? dx / len : 0;
            const dirZ = len > 1e-6 ? dz / len : 0;

            let sharpTurn = false;
            const prevLen = Math.hypot(this.currentDirX, this.currentDirZ);
            if (prevLen > 1e-6 && len > 1e-6) {
                const dot = (this.currentDirX / prevLen) * dirX + (this.currentDirZ / prevLen) * dirZ;
                if (dot < Math.cos((this.sharpTurnDeg * Math.PI) / 180)) {
                    sharpTurn = true;
                }
            }

            steering = {
                reachable: true,
                dirX,
                dirZ,
                sharpTurn,
                nextWaypointX: nextWp.x,
                nextWaypointZ: nextWp.z,
                waypoints: this.currentWaypoints,
            };
        }

        this.currentDirX = steering.dirX;
        this.currentDirZ = steering.dirZ;
        this.lastSharpTurn = steering.sharpTurn;

        const yaw =
            steering.dirX !== 0 || steering.dirZ !== 0
                ? dirToYawDeg(steering.dirX, steering.dirZ)
                : move.getYaw();

        move.setAutonomousDrive(
            steering.dirX,
            steering.dirZ,
            yaw,
            MoveInputFlags.None,
            steering.sharpTurn
        );
        return steering;
    }
}
