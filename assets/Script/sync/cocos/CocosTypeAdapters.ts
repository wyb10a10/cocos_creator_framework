/**
 * Layer 3 (sync/cocos) multi-consumer read-only safe value-type replicators
 * for Cocos Creator Vec2, Vec3, Quat, and Color.
 *
 * Fixes legacy CocosReplicator.ts:29 where calling genDiff mutated internal
 * snapshot state and dropped updates for subsequent client connections.
 */

import { Color, Quat, Vec2, Vec3 } from 'cc';
import { globalTypeRegistry, TypeRegistry } from '../core/TypeRegistry';
import {
    ApplyContext,
    DiffFilterContext,
    IReplicator,
    quantizeNumber,
} from '../core/Types';

export class CCVec2Replicator implements IReplicator {
    private target: Vec2;
    private captured: [number, number];
    private lastChangeVersion: number = 0;
    private readonly precision?: number;

    constructor(target: Vec2, precision?: number) {
        this.target = target;
        this.precision = precision;
        this.captured = [
            quantizeNumber(target.x, precision),
            quantizeNumber(target.y, precision),
        ];
    }

    public captureChanges(currentVersion: number): boolean {
        const qx = quantizeNumber(this.target.x, this.precision);
        const qy = quantizeNumber(this.target.y, this.precision);
        if (!Object.is(this.captured[0], qx) || !Object.is(this.captured[1], qy)) {
            this.captured[0] = qx;
            this.captured[1] = qy;
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): [number, number] {
        return [
            quantizeNumber(this.target.x, this.precision),
            quantizeNumber(this.target.y, this.precision),
        ];
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        _ctx: DiffFilterContext
    ): [number, number] | null {
        if (this.lastChangeVersion > fromVersion && this.lastChangeVersion <= toVersion) {
            return [this.captured[0], this.captured[1]];
        }
        return null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (Array.isArray(diff) && diff.length >= 2) {
            this.target.set(diff[0], diff[1]);
            this.captured[0] = diff[0];
            this.captured[1] = diff[1];
        }
    }

    public pruneHistory(_minAckVersion: number): void {
        // Value replicators hold O(1) latest snapshot; nothing to prune.
    }

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Vec2 {
        return this.target;
    }

    public setTarget(target: any): void {
        if (target instanceof Vec2) {
            this.target = target;
            this.captured = [
                quantizeNumber(target.x, this.precision),
                quantizeNumber(target.y, this.precision),
            ];
        }
    }
}

export class CCVec3Replicator implements IReplicator {
    private target: Vec3;
    private captured: [number, number, number];
    private lastChangeVersion: number = 0;
    private readonly precision?: number;

    constructor(target: Vec3, precision?: number) {
        this.target = target;
        this.precision = precision;
        this.captured = [
            quantizeNumber(target.x, precision),
            quantizeNumber(target.y, precision),
            quantizeNumber(target.z, precision),
        ];
    }

    public captureChanges(currentVersion: number): boolean {
        const qx = quantizeNumber(this.target.x, this.precision);
        const qy = quantizeNumber(this.target.y, this.precision);
        const qz = quantizeNumber(this.target.z, this.precision);
        if (
            !Object.is(this.captured[0], qx) ||
            !Object.is(this.captured[1], qy) ||
            !Object.is(this.captured[2], qz)
        ) {
            this.captured[0] = qx;
            this.captured[1] = qy;
            this.captured[2] = qz;
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): [number, number, number] {
        return [
            quantizeNumber(this.target.x, this.precision),
            quantizeNumber(this.target.y, this.precision),
            quantizeNumber(this.target.z, this.precision),
        ];
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        _ctx: DiffFilterContext
    ): [number, number, number] | null {
        if (this.lastChangeVersion > fromVersion && this.lastChangeVersion <= toVersion) {
            return [this.captured[0], this.captured[1], this.captured[2]];
        }
        return null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (Array.isArray(diff) && diff.length >= 3) {
            this.target.set(diff[0], diff[1], diff[2]);
            this.captured[0] = diff[0];
            this.captured[1] = diff[1];
            this.captured[2] = diff[2];
        }
    }

    public pruneHistory(_minAckVersion: number): void {}

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Vec3 {
        return this.target;
    }

    public setTarget(target: any): void {
        if (target instanceof Vec3) {
            this.target = target;
            this.captured = [
                quantizeNumber(target.x, this.precision),
                quantizeNumber(target.y, this.precision),
                quantizeNumber(target.z, this.precision),
            ];
        }
    }
}

export class CCQuatReplicator implements IReplicator {
    private target: Quat;
    private captured: [number, number, number, number];
    private lastChangeVersion: number = 0;
    private readonly precision?: number;

    constructor(target: Quat, precision?: number) {
        this.target = target;
        this.precision = precision;
        this.captured = [
            quantizeNumber(target.x, precision),
            quantizeNumber(target.y, precision),
            quantizeNumber(target.z, precision),
            quantizeNumber(target.w, precision),
        ];
    }

    public captureChanges(currentVersion: number): boolean {
        const qx = quantizeNumber(this.target.x, this.precision);
        const qy = quantizeNumber(this.target.y, this.precision);
        const qz = quantizeNumber(this.target.z, this.precision);
        const qw = quantizeNumber(this.target.w, this.precision);
        if (
            !Object.is(this.captured[0], qx) ||
            !Object.is(this.captured[1], qy) ||
            !Object.is(this.captured[2], qz) ||
            !Object.is(this.captured[3], qw)
        ) {
            this.captured[0] = qx;
            this.captured[1] = qy;
            this.captured[2] = qz;
            this.captured[3] = qw;
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): [number, number, number, number] {
        return [
            quantizeNumber(this.target.x, this.precision),
            quantizeNumber(this.target.y, this.precision),
            quantizeNumber(this.target.z, this.precision),
            quantizeNumber(this.target.w, this.precision),
        ];
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        _ctx: DiffFilterContext
    ): [number, number, number, number] | null {
        if (this.lastChangeVersion > fromVersion && this.lastChangeVersion <= toVersion) {
            return [this.captured[0], this.captured[1], this.captured[2], this.captured[3]];
        }
        return null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (Array.isArray(diff) && diff.length >= 4) {
            this.target.set(diff[0], diff[1], diff[2], diff[3]);
            this.captured[0] = diff[0];
            this.captured[1] = diff[1];
            this.captured[2] = diff[2];
            this.captured[3] = diff[3];
        }
    }

    public pruneHistory(_minAckVersion: number): void {}

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Quat {
        return this.target;
    }

    public setTarget(target: any): void {
        if (target instanceof Quat) {
            this.target = target;
            this.captured = [
                quantizeNumber(target.x, this.precision),
                quantizeNumber(target.y, this.precision),
                quantizeNumber(target.z, this.precision),
                quantizeNumber(target.w, this.precision),
            ];
        }
    }
}

export class CCColorReplicator implements IReplicator {
    private target: Color;
    private captured: [number, number, number, number];
    private lastChangeVersion: number = 0;

    constructor(target: Color) {
        this.target = target;
        this.captured = [target.r, target.g, target.b, target.a];
    }

    public captureChanges(currentVersion: number): boolean {
        const r = this.target.r;
        const g = this.target.g;
        const b = this.target.b;
        const a = this.target.a;
        if (
            !Object.is(this.captured[0], r) ||
            !Object.is(this.captured[1], g) ||
            !Object.is(this.captured[2], b) ||
            !Object.is(this.captured[3], a)
        ) {
            this.captured[0] = r;
            this.captured[1] = g;
            this.captured[2] = b;
            this.captured[3] = a;
            this.lastChangeVersion = currentVersion;
            return true;
        }
        return false;
    }

    public buildFullSnapshot(_ctx: DiffFilterContext): [number, number, number, number] {
        return [this.target.r, this.target.g, this.target.b, this.target.a];
    }

    public buildDiff(
        fromVersion: number,
        toVersion: number,
        _ctx: DiffFilterContext
    ): [number, number, number, number] | null {
        if (this.lastChangeVersion > fromVersion && this.lastChangeVersion <= toVersion) {
            return [this.captured[0], this.captured[1], this.captured[2], this.captured[3]];
        }
        return null;
    }

    public applyDiff(diff: any, _ctx: ApplyContext): void {
        if (Array.isArray(diff) && diff.length >= 4) {
            this.target.set(diff[0], diff[1], diff[2], diff[3]);
            this.captured[0] = diff[0];
            this.captured[1] = diff[1];
            this.captured[2] = diff[2];
            this.captured[3] = diff[3];
        }
    }

    public pruneHistory(_minAckVersion: number): void {}

    public getLastChangeVersion(): number {
        return this.lastChangeVersion;
    }

    public getTarget(): Color {
        return this.target;
    }

    public setTarget(target: any): void {
        if (target instanceof Color) {
            this.target = target;
            this.captured = [target.r, target.g, target.b, target.a];
        }
    }
}

/**
 * Idempotently registers Cocos Creator value-type adapters into a TypeRegistry.
 */
export function registerCocosTypes(registry: TypeRegistry = globalTypeRegistry): void {
    if (!registry.has(Vec2)) {
        registry.register(Vec2, (target, opt) => new CCVec2Replicator(target, opt?.precision));
    }
    if (!registry.has(Vec3)) {
        registry.register(Vec3, (target, opt) => new CCVec3Replicator(target, opt?.precision));
    }
    if (!registry.has(Quat)) {
        registry.register(Quat, (target, opt) => new CCQuatReplicator(target, opt?.precision));
    }
    if (!registry.has(Color)) {
        registry.register(Color, (target) => new CCColorReplicator(target));
    }
}

// Auto-register into globalTypeRegistry when Layer 3 is loaded.
registerCocosTypes(globalTypeRegistry);
