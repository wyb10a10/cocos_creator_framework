/**
 * Layer 4（sync/components）单实体池化投射物同步管理器（服务于整个 NetWorld）。
 *
 * 保证单颗子弹零 NetIdentity 开销：
 * - 服务端调用 `fireVolley(spawns)` 推进权威 `ProjectileWorldSimulator`，
 *   并通过 `@multicastRpc({ reliable: true })` 广播紧凑元组批次。
 * - 客户端收到 `onSpawnProjectilesRpc` 后，按固定步长 `FIXED_PROJ_DT` 精确追帧，
 *   并对枪口 `visualOffset` 执行指数衰减平滑。
 * - 服务端结算权威命中后广播 `onProjectileHitsRpc`，
 *   用于销毁/穿透子弹并触发客户端受击特效钩子。
 */

import { _decorator, instantiate, Node, Prefab } from 'cc';
import { multicastRpc, netClass, replicated } from '../core/Decorators';
import { NetBehavior } from '../cocos/NetBehavior';
import { ClientNetDriver } from '../driver/ClientNetDriver';
import { ArenaCollision, ArenaMapLike } from '../movement/ArenaCollision';
import {
    ActiveProjectile,
    ProjectileHitEvent,
    ProjectileSpawnDesc,
    ProjectileWorldSimulator,
    TargetBody,
} from '../movement/ProjectileSimulator';

const { ccclass, property } = _decorator;

const DEFAULT_FALLBACK_ARENA = new ArenaCollision(
    { minX: -100, maxX: 100, minZ: -100, maxZ: 100 },
    []
);

/** 紧凑传输元组，避免 BinaryCodec 编码对象键名带来的开销。 */
export type PackedSpawnTuple = [
    number, // 0: bulletId
    number, // 1: configId
    number, // 2: casterNetId
    number, // 3: targetNetId
    number, // 4: fireServerTimeMs
    number, // 5: originX
    number, // 6: originY
    number, // 7: originZ
    number, // 8: dirX
    number, // 9: dirZ
    number, // 10: speed
    number, // 11: radius
    number, // 12: maxBounces
    number, // 13: pierceCount
    number, // 14: ttlMs
    number, // 15: damage
    number, // 16: casterTeam（无阵营时为 -1）
    number  // 17: homingTurnRateDeg
];

export type PackedHitTuple = [
    number, // 0: bulletId
    number, // 1: casterNetId
    number, // 2: hitNetId
    number, // 3: hitX
    number, // 4: hitZ
    number, // 5: damage
    number  // 6: destroyBullet（1 或 0）
];

export function packSpawnDesc(d: ProjectileSpawnDesc): PackedSpawnTuple {
    return [
        Math.floor(d.bulletId),
        Math.floor(d.configId),
        Math.floor(d.casterNetId),
        Math.floor(d.targetNetId),
        Math.round(d.fireServerTimeMs),
        d.originX,
        d.originY,
        d.originZ,
        d.dirX,
        d.dirZ,
        d.speed,
        d.radius,
        Math.floor(d.maxBounces),
        Math.floor(d.pierceCount),
        Math.round(d.ttlMs),
        Math.round(d.damage),
        d.casterTeam !== undefined ? Math.floor(d.casterTeam) : -1,
        d.homingTurnRateDeg ?? 0,
    ];
}

export function unpackSpawnDesc(t: PackedSpawnTuple): ProjectileSpawnDesc {
    return {
        bulletId: t[0],
        configId: t[1],
        casterNetId: t[2],
        targetNetId: t[3],
        fireServerTimeMs: t[4],
        originX: t[5],
        originY: t[6],
        originZ: t[7],
        dirX: t[8],
        dirZ: t[9],
        speed: t[10],
        radius: t[11],
        maxBounces: t[12],
        pierceCount: t[13],
        ttlMs: t[14],
        damage: t[15],
        casterTeam: t[16] >= 0 ? t[16] : undefined,
        homingTurnRateDeg: t[17],
    };
}

export function packHitEvent(h: ProjectileHitEvent): PackedHitTuple {
    return [
        Math.floor(h.bulletId),
        Math.floor(h.casterNetId),
        Math.floor(h.hitNetId),
        h.hitX,
        h.hitZ,
        Math.round(h.damage),
        h.destroyBullet ? 1 : 0,
    ];
}

export function unpackHitEvent(t: PackedHitTuple): ProjectileHitEvent {
    return {
        bulletId: t[0],
        casterNetId: t[1],
        hitNetId: t[2],
        hitX: t[3],
        hitZ: t[4],
        damage: t[5],
        destroyBullet: t[6] !== 0,
    };
}

@ccclass('ProjectileSyncManager')
@netClass('ProjectileSyncManager')
export class ProjectileSyncManager extends NetBehavior {
    @property
    public autoStepInUpdate: boolean = true;

    @property(Prefab)
    public bulletPrefab: Prefab | null = null;

    @property(Node)
    public bulletContainer: Node | null = null;

    /** 诊断计数器：仅在服务端开火时同步（便于观测）。 */
    @replicated()
    public totalVolleysFired: number = 0;

    /** 服务端回调：权威投射物命中目标时立即触发。 */
    public onAuthoritativeHits?: (hits: ProjectileHitEvent[]) => void;

    /** 客户端（或服务端可视化）回调：收到命中通知时触发，用于播放受击特效。 */
    public onHitVfx?: (hit: ProjectileHitEvent) => void;

    /** 客户端回调：本地生成齐射投射物时触发。 */
    public onProjectileSpawned?: (proj: ActiveProjectile, catchUpSteps: number) => void;

    private readonly simulator: ProjectileWorldSimulator = new ProjectileWorldSimulator(
        DEFAULT_FALLBACK_ARENA
    );
    private readonly registeredTargets = new Map<number, TargetBody>();
    private targetProvider?: () => TargetBody[];

    private nextBulletId: number = 1;
    private readonly pooledNodes: Node[] = [];
    private readonly activeVisualNodes = new Map<number, Node>();
    private _totalHitsRecorded: number = 0;

    public setArena(arena: ArenaMapLike): void {
        this.simulator.setArena(arena);
    }

    public getSimulator(): ProjectileWorldSimulator {
        return this.simulator;
    }

    public get activeCount(): number {
        return this.simulator.count;
    }

    public get totalHitsRecorded(): number {
        return this._totalHitsRecorded;
    }

    public getActiveProjectiles(): ActiveProjectile[] {
        return this.simulator.getActiveProjectiles();
    }

    public allocateBulletIds(count: number): number {
        const start = this.nextBulletId;
        this.nextBulletId += Math.max(1, Math.floor(count));
        return start;
    }

    public setTargetProvider(provider: (() => TargetBody[]) | undefined): void {
        this.targetProvider = provider;
    }

    public registerTarget(body: TargetBody): void {
        this.registeredTargets.set(body.netId, body);
    }

    public unregisterTarget(netId: number): void {
        this.registeredTargets.delete(netId);
    }

    public clearAll(): void {
        this.simulator.clear();
        for (const node of this.activeVisualNodes.values()) {
            this.recycleVisualNode(node);
        }
        this.activeVisualNodes.clear();
    }

    /**
     * [Authority] 在服务端批量生成投射物，并通过单次多播 RPC 可靠广播给所有客户端。
     */
    public fireVolley(spawns: ProjectileSpawnDesc[]): ActiveProjectile[] {
        if (!this.hasAuthority || spawns.length === 0) {
            return [];
        }

        const serverTimeMs = this.netIdentity?.world?.serverTimeMs ?? 0;
        const normalized: ProjectileSpawnDesc[] = [];
        const created: ActiveProjectile[] = [];

        for (let i = 0; i < spawns.length; i++) {
            const raw = spawns[i];
            const bulletId = raw.bulletId > 0 ? Math.floor(raw.bulletId) : this.allocateBulletIds(1);
            if (bulletId >= this.nextBulletId) {
                this.nextBulletId = bulletId + 1;
            }
            const desc: ProjectileSpawnDesc = {
                ...raw,
                bulletId,
                fireServerTimeMs:
                    raw.fireServerTimeMs > 0 ? raw.fireServerTimeMs : serverTimeMs,
            };
            normalized.push(desc);
            const res = this.simulator.spawn(desc);
            created.push(res.projectile);
            this.syncSingleVisualNode(res.projectile);
        }

        this.totalVolleysFired += 1;
        this.onSpawnProjectilesRpc(normalized.map(packSpawnDesc));
        return created;
    }

    /**
     * 可靠多播齐射生成 RPC。
     * 因 NetBehavior 在 Authority 端也会本地触发多播，此处通过 hasAuthority 防止重复执行。
     */
    @multicastRpc({ reliable: true })
    public onSpawnProjectilesRpc(packedSpawns: PackedSpawnTuple[]): void {
        if (this.hasAuthority) {
            return;
        }
        if (!Array.isArray(packedSpawns) || packedSpawns.length === 0) {
            return;
        }

        const syncedTimeMs = this.getClientSyncedServerTimeMs();
        const targets = this.collectTargets();
        for (let i = 0; i < packedSpawns.length; i++) {
            const tuple = packedSpawns[i];
            if (!Array.isArray(tuple) || tuple.length < 16) continue;
            const desc = unpackSpawnDesc(tuple);
            const res = this.simulator.spawn(desc, syncedTimeMs, targets);
            if (res.projectile.alive) {
                this.syncSingleVisualNode(res.projectile);
                this.onProjectileSpawned?.(res.projectile, res.catchUpSteps);
            }
        }
    }

    /**
     * 可靠多播权威命中通知 RPC。
     */
    @multicastRpc({ reliable: true })
    public onProjectileHitsRpc(packedHits: PackedHitTuple[]): void {
        if (this.hasAuthority) {
            return;
        }
        if (!Array.isArray(packedHits) || packedHits.length === 0) {
            return;
        }

        for (let i = 0; i < packedHits.length; i++) {
            const tuple = packedHits[i];
            if (!Array.isArray(tuple) || tuple.length < 7) continue;
            const hit = unpackHitEvent(tuple);
            this._totalHitsRecorded += 1;
            if (hit.destroyBullet) {
                this.simulator.destroyBullet(hit.bulletId);
                this.releaseVisualNodeById(hit.bulletId);
            }
            this.onHitVfx?.(hit);
        }
    }

    public override update(dt: number): void {
        if (this.autoStepInUpdate) {
            this.stepSimulation(dt);
        }
    }

    public stepSimulation(dtSec: number): ProjectileHitEvent[] {
        if (!Number.isFinite(dtSec) || dtSec <= 0) {
            return [];
        }

        if (this.hasAuthority) {
            const targets = this.collectTargets();
            const hits = this.simulator.advance(dtSec, targets);
            if (hits.length > 0) {
                this._totalHitsRecorded += hits.length;
                this.onAuthoritativeHits?.(hits);
                for (let i = 0; i < hits.length; i++) {
                    this.onHitVfx?.(hits[i]);
                }
                this.onProjectileHitsRpc(hits.map(packHitEvent));
            }
            this.syncAllVisualNodes();
            return hits;
        }

        // 客户端确定性反弹、可选追踪及枪口 visualOffset 衰减
        this.simulator.advance(dtSec, this.collectTargets());
        this.syncAllVisualNodes();
        return [];
    }

    private collectTargets(): TargetBody[] {
        if (this.targetProvider) {
            return this.targetProvider();
        }
        return Array.from(this.registeredTargets.values());
    }

    private getClientSyncedServerTimeMs(): number {
        const driver = this.netIdentity?.world?.driver as ClientNetDriver | undefined;
        if (driver && typeof driver.syncedServerTimeMs === 'number') {
            return driver.syncedServerTimeMs;
        }
        return this.netIdentity?.world?.serverTimeMs ?? 0;
    }

    private syncAllVisualNodes(): void {
        if (!this.bulletPrefab) return;
        const active = this.simulator.getActiveProjectiles();
        const activeIds = new Set<number>();

        for (let i = 0; i < active.length; i++) {
            const p = active[i];
            activeIds.add(p.bulletId);
            this.syncSingleVisualNode(p);
        }

        for (const [bulletId, node] of Array.from(this.activeVisualNodes.entries())) {
            if (!activeIds.has(bulletId)) {
                this.activeVisualNodes.delete(bulletId);
                this.recycleVisualNode(node);
            }
        }
    }

    private syncSingleVisualNode(proj: ActiveProjectile): void {
        if (!this.bulletPrefab) return;
        let node: Node | null = this.activeVisualNodes.get(proj.bulletId) ?? null;
        if (!node) {
            node = this.acquireVisualNode();
            if (!node) return;
            this.activeVisualNodes.set(proj.bulletId, node);
        }
        const offset = this.netIdentity?.world?.worldOriginOffset ?? [0, 0, 0];
        const vx = proj.posX + proj.visualOffsetX + offset[0];
        const vy = proj.posY + offset[1];
        const vz = proj.posZ + proj.visualOffsetZ + offset[2];
        node.setWorldPosition(vx, vy, vz);
        const yaw = (Math.atan2(proj.velX, proj.velZ) * 180) / Math.PI;
        node.setRotationFromEuler(0, yaw, 0);
    }

    private acquireVisualNode(): Node | null {
        if (!this.bulletPrefab) return null;
        let node: Node;
        if (this.pooledNodes.length > 0) {
            node = this.pooledNodes.pop()!;
        } else {
            node = instantiate(this.bulletPrefab);
        }
        const parent = this.bulletContainer ?? this.node;
        if (parent && parent.isValid && node.parent !== parent) {
            parent.addChild(node);
        }
        node.active = true;
        return node;
    }

    private releaseVisualNodeById(bulletId: number): void {
        const node = this.activeVisualNodes.get(bulletId);
        if (!node) return;
        this.activeVisualNodes.delete(bulletId);
        this.recycleVisualNode(node);
    }

    private recycleVisualNode(node: Node): void {
        if (!node.isValid) return;
        node.active = false;
        node.removeFromParent();
        if (this.pooledNodes.length < 128) {
            this.pooledNodes.push(node);
        } else {
            node.destroy();
        }
    }
}
