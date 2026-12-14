/**
 * Single isolated authoritative Archero co-op room running on the headless Node.js Dedicated Server.
 *
 * Each room owns:
 * - An isolated `NetWorld` (`worldIndex` -> automatic `worldOriginOffset = [worldIndex * 5000, 0, 0]`)
 * - Its own `ServerNetDriver` + `BinaryCodec` over a `RoomTransportAdapter`
 * - Shared `ArenaCollision`, `GridPathfinder`, `ProjectileSyncManager`, monster wave spawner,
 *   and dynamic per-player `ArcheroHero` lifecycle (`playerSlot 1..maxPlayers`, `setOwner`, clean despawn).
 */

import { Node } from 'cc';
import {
    buildArcheroHeroNode,
    buildArcheroMonsterNode,
    buildArcheroProjectileManagerNode,
    createDefaultArcheroArena,
    PREFAB_HERO,
    PREFAB_MONSTER,
    PREFAB_PROJECTILE_MANAGER,
} from '../assets/Script/example/archero/ArcheroRoomController';
import { AimTargetCandidate, ArcheroHero } from '../assets/Script/example/archero/ArcheroHero';
import { ArcheroMonster } from '../assets/Script/example/archero/ArcheroMonster';
import { NetIdentity } from '../assets/Script/sync/cocos/NetIdentity';
import { CharacterMovementSync } from '../assets/Script/sync/components/CharacterMovementSync';
import { ProjectileSyncManager } from '../assets/Script/sync/components/ProjectileSyncManager';
import { BinaryCodec } from '../assets/Script/sync/core/codecs/BinaryCodec';
import { ICodec } from '../assets/Script/sync/core/PacketTypes';
import { SendReliability } from '../assets/Script/sync/core/Types';
import { NetMode } from '../assets/Script/sync/driver/INetEntity';
import { ITransportServer } from '../assets/Script/sync/driver/ITransport';
import { NetWorld } from '../assets/Script/sync/driver/NetWorld';
import { ServerNetDriver } from '../assets/Script/sync/driver/ServerNetDriver';
import { ArenaCollision } from '../assets/Script/sync/movement/ArenaCollision';
import { GridPathfinder } from '../assets/Script/sync/movement/GridPathfinder';
import { ProjectileHitEvent, TargetBody } from '../assets/Script/sync/movement/ProjectileSimulator';

const HERO_COOP_SPAWN_POINTS: ReadonlyArray<{ x: number; z: number }> = [
    { x: -2.4, z: -6.2 },
    { x: 2.4, z: -6.2 },
    { x: -5.0, z: -6.2 },
    { x: 5.0, z: -6.2 },
];

const MONSTER_SPAWN_POINTS: ReadonlyArray<{ x: number; z: number }> = [
    { x: -9.5, z: 6.5 },
    { x: 0, z: 6.8 },
    { x: 9.5, z: 6.5 },
    { x: -9.5, z: 0 },
    { x: 9.5, z: 0 },
    { x: 0, z: 4.5 },
];

/**
 * Virtual room-scoped `ITransportServer` bridging a shared `WebSocketTransportServer`
 * to an individual `ArcheroDedicatedRoom`'s `ServerNetDriver`.
 */
export class RoomTransportAdapter implements ITransportServer {
    public onConnect: (connId: number) => void = () => {};
    public onDisconnect: (connId: number, reason: string) => void = () => {};
    public onMessage: (connId: number, data: string | Uint8Array) => void = () => {};

    private readonly sendFn: (connId: number, data: string | Uint8Array, reliability: SendReliability) => void;
    private readonly disconnectFn: (connId: number, reason?: string) => void;

    constructor(
        sendFn: (connId: number, data: string | Uint8Array, reliability: SendReliability) => void,
        disconnectFn: (connId: number, reason?: string) => void
    ) {
        this.sendFn = sendFn;
        this.disconnectFn = disconnectFn;
    }

    public start(): Promise<void> {
        return Promise.resolve();
    }

    public stop(): void {
        // Managed by parent DedicatedServer
    }

    public send(connId: number, data: string | Uint8Array, reliability: SendReliability): void {
        this.sendFn(connId, data, reliability);
    }

    public disconnect(connId: number, reason?: string): void {
        this.disconnectFn(connId, reason);
    }

    public dispatchConnect(connId: number): void {
        this.onConnect(connId);
    }

    public dispatchMessage(connId: number, data: string | Uint8Array): void {
        this.onMessage(connId, data);
    }

    public dispatchDisconnect(connId: number, reason: string): void {
        this.onDisconnect(connId, reason);
    }
}

export interface ArcheroDedicatedRoomOptions {
    roomId: string;
    worldIndex: number;
    maxPlayers?: number;
    initialMonsterCount?: number;
    autoRespawnWave?: boolean;
    arena?: ArenaCollision;
    codec?: ICodec;
    transport: RoomTransportAdapter;
}

export interface RoomHealthStats {
    roomId: string;
    worldIndex: number;
    worldOriginOffset: [number, number, number];
    activeConnections: number;
    handshakedPlayers: number;
    maxPlayers: number;
    livingMonsters: number;
    activeProjectiles: number;
    totalKills: number;
    worldTick: number;
    paused: boolean;
}

interface PlayerRecord {
    connId: number;
    heroNetId: number;
    playerSlot: number;
}

export class ArcheroDedicatedRoom {
    public readonly roomId: string;
    public readonly worldIndex: number;
    public readonly maxPlayers: number;
    public readonly arena: ArenaCollision;
    public readonly pathfinder: GridPathfinder;
    public readonly transport: RoomTransportAdapter;
    public readonly rootNode: Node;
    public readonly world: NetWorld;
    public readonly driver: ServerNetDriver;

    private readonly initialMonsterCount: number;
    private readonly autoRespawnWave: boolean;

    private readonly connectedConns = new Set<number>();
    private readonly playersByConn = new Map<number, PlayerRecord>();
    private readonly monsterNetIds: number[] = [];
    private projMgr: ProjectileSyncManager | null = null;

    private waveCounter: number = 0;
    private waveSpawnCooldownSec: number = 0;
    private totalKills: number = 0;
    private _paused: boolean = true;

    constructor(opts: ArcheroDedicatedRoomOptions) {
        this.roomId = opts.roomId;
        this.worldIndex = opts.worldIndex;
        this.maxPlayers = Math.max(1, Math.min(8, Math.floor(opts.maxPlayers ?? 4)));
        this.initialMonsterCount = Math.max(0, Math.floor(opts.initialMonsterCount ?? 3));
        this.autoRespawnWave = opts.autoRespawnWave ?? true;
        this.arena = opts.arena ?? createDefaultArcheroArena();
        this.pathfinder = new GridPathfinder(this.arena, { cellSize: 0.5, agentRadius: 0.45 });
        this.transport = opts.transport;

        this.rootNode = new Node(`DedicatedRoom_${this.roomId}`);
        this.world = new NetWorld({
            mode: NetMode.DedicatedServer,
            worldIndex: this.worldIndex,
        });

        this.driver = new ServerNetDriver(this.world, this.transport, {
            codec: opts.codec ?? new BinaryCodec(),
            maxRpcsPerSec: 180,
            maxInboundBytesPerSec: 256 * 1024,
            onClientHandshaked: (connId) => this.handleClientHandshaked(connId),
            onClientDisconnected: (connId) => this.handleClientDisconnected(connId),
        });

        // Pre-spawn the single authoritative ProjectileSyncManager for this room
        this.ensureProjectileManager();
    }

    public get connectionCount(): number {
        return this.connectedConns.size;
    }

    public get playerCount(): number {
        return this.playersByConn.size;
    }

    public get isFull(): boolean {
        return this.connectedConns.size >= this.maxPlayers;
    }

    public get isPaused(): boolean {
        return this._paused;
    }

    public addConnection(connId: number): void {
        this.connectedConns.add(connId);
        this.transport.dispatchConnect(connId);
    }

    public handleMessage(connId: number, data: string | Uint8Array): void {
        if (!this.connectedConns.has(connId)) return;
        this.transport.dispatchMessage(connId, data);
    }

    public removeConnection(connId: number, reason: string): void {
        if (!this.connectedConns.delete(connId)) return;
        this.transport.dispatchDisconnect(connId, reason);
    }

    public getHeroForConnection(connId: number): ArcheroHero | null {
        const rec = this.playersByConn.get(connId);
        if (!rec) return null;
        const id = this.world.getEntity(rec.heroNetId) as NetIdentity | null;
        return id?.node?.getComponent(ArcheroHero) ?? null;
    }

    public getAllHeroes(): ArcheroHero[] {
        const out: ArcheroHero[] = [];
        for (const rec of this.playersByConn.values()) {
            const id = this.world.getEntity(rec.heroNetId) as NetIdentity | null;
            const h = id?.node?.getComponent(ArcheroHero);
            if (h) out.push(h);
        }
        return out;
    }

    public getMonsters(): ArcheroMonster[] {
        const out: ArcheroMonster[] = [];
        for (let i = 0; i < this.monsterNetIds.length; i++) {
            const id = this.world.getEntity(this.monsterNetIds[i]) as NetIdentity | null;
            const m = id?.node?.getComponent(ArcheroMonster);
            if (m) out.push(m);
        }
        return out;
    }

    public spawnMonsterWave(count: number = this.initialMonsterCount): number[] {
        const spawned: number[] = [];
        const base = this.waveCounter++;
        const n = Math.max(1, Math.min(8, Math.floor(count)));

        for (let i = 0; i < n; i++) {
            const pt = MONSTER_SPAWN_POINTS[(base * 3 + i) % MONSTER_SPAWN_POINTS.length];
            const jitterX = (i % 2 === 0 ? 1 : -1) * 0.45;
            const x = Math.max(-10.5, Math.min(10.5, pt.x + jitterX));
            const z = pt.z;
            const netId = this.spawnServerMonster(x, z, i % 2);
            spawned.push(netId);
        }
        return spawned;
    }

    /**
     * Advances room simulation and runs `ServerNetDriver.tick` at fixed server step (default 30Hz).
     */
    public stepTick(dtSec: number): void {
        if (!Number.isFinite(dtSec) || dtSec <= 0) return;

        // If no connections remain and no handshaked players exist, keep room paused at zero CPU cost
        if (this.connectedConns.size === 0 && this.playersByConn.size === 0) {
            this._paused = true;
            return;
        }

        const heroes = this.getAllHeroes();
        if (heroes.length > 0) {
            this._paused = false;
            const monsters = this.getMonsters();

            // 1. Run monster A* AI & melee knockbacks against all co-op heroes
            for (let i = 0; i < monsters.length; i++) {
                monsters[i].stepMonsterAI(dtSec, heroes);
            }

            // 2. Step authoritative CharacterMovementSync for all room entities
            for (const entity of this.world.getAllEntities()) {
                const id = entity as NetIdentity;
                const mv = id.node?.getComponent(CharacterMovementSync);
                mv?.stepSimulation(dtSec);
            }

            // 3. Gather living monsters & step Stop-and-Shoot combat for every co-op hero
            const monsterCandidates: AimTargetCandidate[] = [];
            for (let i = 0; i < monsters.length; i++) {
                const m = monsters[i];
                if (!m.isAlive || m.hp <= 0) continue;
                const mv = m.getComponent(CharacterMovementSync);
                if (!mv || !m.netIdentity) continue;
                const p = mv.getLogicalPosition();
                monsterCandidates.push({ netId: m.netIdentity.netId, x: p.x, z: p.z, alive: true });
            }

            for (let i = 0; i < heroes.length; i++) {
                heroes[i].stepServerCombat(dtSec, monsterCandidates, this.arena, this.projMgr);
            }

            // 4. Step authoritative projectiles & resolve hits
            this.projMgr?.stepSimulation(dtSec);

            // 5. Destroy dead monsters & respawn waves
            const deadIds: number[] = [];
            let livingCount = 0;
            for (let i = 0; i < this.monsterNetIds.length; i++) {
                const netId = this.monsterNetIds[i];
                const id = this.world.getEntity(netId) as NetIdentity | null;
                const m = id?.node?.getComponent(ArcheroMonster);
                if (!m || !m.isAlive || m.hp <= 0) {
                    deadIds.push(netId);
                } else {
                    livingCount++;
                }
            }
            for (let i = 0; i < deadIds.length; i++) {
                const netId = deadIds[i];
                this.world.destroyServerEntity(netId);
                const idx = this.monsterNetIds.indexOf(netId);
                if (idx >= 0) this.monsterNetIds.splice(idx, 1);
            }

            if (this.autoRespawnWave && livingCount === 0 && this.initialMonsterCount > 0) {
                this.waveSpawnCooldownSec += dtSec;
                if (this.waveSpawnCooldownSec >= 1.5) {
                    this.waveSpawnCooldownSec = 0;
                    this.spawnMonsterWave(this.initialMonsterCount);
                }
            } else {
                this.waveSpawnCooldownSec = 0;
            }
        }

        // 6. Run authoritative ServerNetDriver 5-step tick
        this.driver.tick(dtSec * 1000);
    }

    public getStats(): RoomHealthStats {
        let livingMonsters = 0;
        for (const m of this.getMonsters()) {
            if (m.isAlive && m.hp > 0) livingMonsters++;
        }
        return {
            roomId: this.roomId,
            worldIndex: this.worldIndex,
            worldOriginOffset: [...this.world.worldOriginOffset] as [number, number, number],
            activeConnections: this.connectedConns.size,
            handshakedPlayers: this.playersByConn.size,
            maxPlayers: this.maxPlayers,
            livingMonsters,
            activeProjectiles: this.projMgr?.activeCount ?? 0,
            totalKills: this.totalKills,
            worldTick: this.world.worldTick,
            paused: this._paused,
        };
    }

    // ── Dynamic Co-op Player Lifecycle ───────────────────────────────────────

    private handleClientHandshaked(connId: number): void {
        if (this.playersByConn.has(connId)) return;

        this.ensureProjectileManager();

        const playerSlot = this.allocatePlayerSlot();
        const spawnPt = HERO_COOP_SPAWN_POINTS[(playerSlot - 1) % HERO_COOP_SPAWN_POINTS.length];

        const node = buildArcheroHeroNode(this.arena);
        const offset = this.world.worldOriginOffset;
        node.setWorldPosition(spawnPt.x + offset[0], offset[1], spawnPt.z + offset[2]);
        this.rootNode.addChild(node);

        const hero = node.getComponent(ArcheroHero)!;
        hero.playerSlot = playerSlot;
        // Enable wall-bounce x2 by default so players immediately experience Archero ricochets
        hero.wallBounces = 2;

        const identity = node.getComponent(NetIdentity)!;
        const heroNetId = this.world.spawnServerEntity(identity, {
            prefabKey: PREFAB_HERO,
        });
        // Explicitly assign connection ownership through NetWorld.setOwner
        this.world.setOwner(heroNetId, connId);

        this.playersByConn.set(connId, { connId, heroNetId, playerSlot });
        this._paused = false;

        // Ensure an active monster wave exists when players are present
        const livingMonsters = this.getMonsters().filter((m) => m.isAlive && m.hp > 0).length;
        if (livingMonsters === 0 && this.initialMonsterCount > 0) {
            this.waveSpawnCooldownSec = 0;
            this.spawnMonsterWave(this.initialMonsterCount);
        }
    }

    private handleClientDisconnected(connId: number): void {
        this.connectedConns.delete(connId);
        const rec = this.playersByConn.get(connId);
        if (rec) {
            this.playersByConn.delete(connId);
            const entity = this.world.getEntity(rec.heroNetId) as NetIdentity | null;
            this.world.destroyServerEntity(rec.heroNetId);
            entity?.node?.destroy();
        }

        if (this.playersByConn.size === 0) {
            this.resetWhenEmpty();
        }
    }

    private resetWhenEmpty(): void {
        this._paused = true;
        this.projMgr?.clearAll();
        for (const netId of [...this.monsterNetIds]) {
            const entity = this.world.getEntity(netId) as NetIdentity | null;
            this.world.destroyServerEntity(netId);
            entity?.node?.destroy();
        }
        this.monsterNetIds.length = 0;
        this.waveSpawnCooldownSec = 0;
        this.waveCounter = 0;
    }

    private allocatePlayerSlot(): number {
        const used = new Set<number>();
        for (const rec of this.playersByConn.values()) {
            used.add(rec.playerSlot);
        }
        for (let slot = 1; slot <= this.maxPlayers; slot++) {
            if (!used.has(slot)) return slot;
        }
        return this.playersByConn.size + 1;
    }

    private ensureProjectileManager(): void {
        if (this.projMgr) return;
        const node = buildArcheroProjectileManagerNode(this.arena);
        this.rootNode.addChild(node);
        const identity = node.getComponent(NetIdentity)!;
        this.world.spawnServerEntity(identity, {
            prefabKey: PREFAB_PROJECTILE_MANAGER,
        });

        const mgr = node.getComponent(ProjectileSyncManager)!;
        mgr.setTargetProvider(() => this.gatherTargetBodies());
        mgr.onAuthoritativeHits = (hits: ProjectileHitEvent[]) => {
            this.handleProjectileHits(hits);
        };
        this.projMgr = mgr;
    }

    private spawnServerMonster(x: number, z: number, monsterType: number): number {
        const node = buildArcheroMonsterNode(this.arena, this.pathfinder);
        const offset = this.world.worldOriginOffset;
        node.setWorldPosition(x + offset[0], offset[1], z + offset[2]);
        this.rootNode.addChild(node);

        const monster = node.getComponent(ArcheroMonster)!;
        monster.monsterType = monsterType;
        monster.maxHp = monsterType === 1 ? 140 : 90;
        monster.hp = monster.maxHp;

        const identity = node.getComponent(NetIdentity)!;
        const netId = this.world.spawnServerEntity(identity, {
            prefabKey: PREFAB_MONSTER,
        });
        this.monsterNetIds.push(netId);
        return netId;
    }

    private gatherTargetBodies(): TargetBody[] {
        const bodies: TargetBody[] = [];
        for (let i = 0; i < this.monsterNetIds.length; i++) {
            const netId = this.monsterNetIds[i];
            const id = this.world.getEntity(netId) as NetIdentity | null;
            const m = id?.node?.getComponent(ArcheroMonster);
            const mv = id?.node?.getComponent(CharacterMovementSync);
            if (!m || !mv || !m.isAlive || m.hp <= 0) continue;
            const p = mv.getLogicalPosition();
            bodies.push({
                netId,
                x: p.x,
                z: p.z,
                radius: mv.radius,
                team: m.team,
            });
        }
        return bodies;
    }

    private handleProjectileHits(hits: ProjectileHitEvent[]): void {
        for (let i = 0; i < hits.length; i++) {
            const hit = hits[i];
            const entity = this.world.getEntity(hit.hitNetId) as NetIdentity | null;
            const monster = entity?.node?.getComponent(ArcheroMonster);
            if (monster) {
                const killed = monster.applyDamage(hit.damage);
                if (killed) {
                    this.totalKills += 1;
                }
            }
        }
    }
}
