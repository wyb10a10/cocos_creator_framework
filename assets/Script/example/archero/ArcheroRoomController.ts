/**
 * Multi-world Archero Arena Orchestrator (`1 ServerNetWorld + N ClientNetWorlds`).
 *
 * Runs the real production sync stack end-to-end:
 * `ServerNetDriver` + `ClientNetDriver` + `BinaryCodec` + `LoopbackHub` +
 * `CocosPrefabSpawner` + `CharacterMovementSync` + `ProjectileSyncManager` +
 * `NavAgentSync` + `ArcheroHero` + `ArcheroMonster`.
 *
 * Used identically by automated E2E weak-network tests AND the live 3-pane browser sandbox.
 */

import { Animation, Node, Prefab } from 'cc';
import { BinaryCodec } from '../../sync/core/codecs/BinaryCodec';
import { ICodec, NetPacket } from '../../sync/core/PacketTypes';
import { CocosPrefabSpawner } from '../../sync/cocos/CocosPrefabSpawner';
import { NetIdentity } from '../../sync/cocos/NetIdentity';
import { CharacterMovementSync } from '../../sync/components/CharacterMovementSync';
import { NavAgentSync } from '../../sync/components/NavAgentSync';
import { ProjectileSyncManager } from '../../sync/components/ProjectileSyncManager';
import { ClientNetDriver } from '../../sync/driver/ClientNetDriver';
import { NetMode } from '../../sync/driver/INetEntity';
import { NetworkSimConfig } from '../../sync/driver/ITransport';
import { LoopbackHub, LoopbackTransportClient } from '../../sync/driver/LoopbackTransport';
import { NetWorld } from '../../sync/driver/NetWorld';
import { ServerNetDriver } from '../../sync/driver/ServerNetDriver';
import { AabbObstacle, ArenaCollision } from '../../sync/movement/ArenaCollision';
import { GridPathfinder, WorldPoint2D } from '../../sync/movement/GridPathfinder';
import { MoveAnimState, MoveMode } from '../../sync/movement/KinematicMover';
import { ProjectileHitEvent, TargetBody } from '../../sync/movement/ProjectileSimulator';
import { AimTargetCandidate, ArcheroHero, ArcheroUpgradeConfig } from './ArcheroHero';
import { ArcheroMonster, MeleeKnockbackEvent } from './ArcheroMonster';

export const PREFAB_PROJECTILE_MANAGER = 'archero/ProjectileManager';
export const PREFAB_HERO = 'archero/Hero';
export const PREFAB_MONSTER = 'archero/Monster';

export interface ArcheroRoomOptions {
    clientCount?: number;
    serverTickHz?: number;
    networkSim?: Partial<NetworkSimConfig>;
    arena?: ArenaCollision;
    initialMonsterCount?: number;
    autoRespawnWave?: boolean;
}

export interface VisualBurstEffect {
    kind: 'hit' | 'knockback';
    x: number;
    z: number;
    ageSec: number;
    durationSec: number;
    damage?: number;
}

export interface RenderHeroSnapshot {
    netId: number;
    ownerConnId: number;
    playerSlot: number;
    isLocal: boolean;
    logicalX: number;
    logicalZ: number;
    visualX: number;
    visualZ: number;
    authX: number;
    authZ: number;
    yaw: number;
    radius: number;
    hp: number;
    maxHp: number;
    animState: MoveAnimState;
    moveMode: MoveMode;
    controlEpoch: number;
    lockedTargetNetId: number;
    reconcileCount: number;
    visualOffsetMag: number;
    frontArrows: number;
    diagonalArrows: number;
    wallBounces: number;
    pierceCount: number;
}

export interface RenderMonsterSnapshot {
    netId: number;
    x: number;
    z: number;
    yaw: number;
    radius: number;
    hp: number;
    maxHp: number;
    isAlive: boolean;
    animState: MoveAnimState;
    waypoints: ReadonlyArray<WorldPoint2D>;
}

export interface RenderProjectileSnapshot {
    bulletId: number;
    logicalX: number;
    logicalZ: number;
    visualX: number;
    visualZ: number;
    velX: number;
    velZ: number;
    radius: number;
    bouncesRemaining: number;
    pierceRemaining: number;
}

export interface WorldRenderSnapshot {
    pane: 'client1' | 'server' | 'client2';
    serverTick: number;
    timeMs: number;
    heroes: RenderHeroSnapshot[];
    monsters: RenderMonsterSnapshot[];
    projectiles: RenderProjectileSnapshot[];
    effects: ReadonlyArray<VisualBurstEffect>;
}

export interface ArcheroTelemetry {
    serverTick: number;
    serverTimeMs: number;
    bytesPerSec: number;
    totalBytes: number;
    packetsEncoded: number;
    activeServerProjectiles: number;
    activeClient1Projectiles: number;
    activeClient2Projectiles: number;
    hero1ReconcileCount: number;
    hero1VisualOffset: number;
    hero1ControlEpoch: number;
    hero1ShotsFired: number;
    livingMonsters: number;
    totalKills: number;
    totalHits: number;
    meleeKnockbackCount: number;
}

/**
 * Default tactical Archero arena (24m x 18m) with symmetric pillars and central cover wall
 * designed to showcase both wall-bouncing diagonal arrows and A* obstacle navigation.
 */
export function createDefaultArcheroArena(): ArenaCollision {
    const obstacles: AabbObstacle[] = [
        // Central horizontal tactical wall
        { id: 'center-wall', minX: -3.2, maxX: 3.2, minZ: -0.7, maxZ: 0.7 },
        // Four symmetric corner pillars
        { id: 'pillar-nw', minX: -7.8, maxX: -5.6, minZ: 3.2, maxZ: 5.2 },
        { id: 'pillar-ne', minX: 5.6, maxX: 7.8, minZ: 3.2, maxZ: 5.2 },
        { id: 'pillar-sw', minX: -7.8, maxX: -5.6, minZ: -5.2, maxZ: -3.2 },
        { id: 'pillar-se', minX: 5.6, maxX: 7.8, minZ: -5.2, maxZ: -3.2 },
    ];
    return new ArenaCollision({ minX: -12, maxX: 12, minZ: -9, maxZ: 9 }, obstacles);
}

/**
 * Lightweight byte-metering wrapper around BinaryCodec for real-time bandwidth telemetry.
 */
class MeteredBinaryCodec implements ICodec {
    public readonly isBinary = true;
    private readonly inner = new BinaryCodec();
    public readonly maxPacketBytes: number = this.inner.maxPacketBytes;
    private readonly samples: Array<{ timeMs: number; bytes: number }> = [];
    public totalBytes: number = 0;
    public packetsEncoded: number = 0;
    public currentTimeMs: number = 0;

    public encodePacket(pkt: NetPacket): Uint8Array {
        const bytes = this.inner.encodePacket(pkt);
        this.totalBytes += bytes.byteLength;
        this.packetsEncoded += 1;
        this.samples.push({ timeMs: this.currentTimeMs, bytes: bytes.byteLength });
        this.pruneSamples();
        return bytes;
    }

    public decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket {
        return this.inner.decodePacket(raw);
    }

    public getBytesPerSec(): number {
        this.pruneSamples();
        let sum = 0;
        for (let i = 0; i < this.samples.length; i++) {
            sum += this.samples[i].bytes;
        }
        return sum;
    }

    public resetStats(): void {
        this.samples.length = 0;
        this.totalBytes = 0;
        this.packetsEncoded = 0;
    }

    private pruneSamples(): void {
        const cutoff = this.currentTimeMs - 1000;
        while (this.samples.length > 0 && this.samples[0].timeMs < cutoff) {
            this.samples.shift();
        }
    }
}

interface ClientSession {
    index: number;
    world: NetWorld;
    rootNode: Node;
    transport: LoopbackTransportClient;
    spawner: CocosPrefabSpawner;
    driver: ClientNetDriver;
    effects: VisualBurstEffect[];
}

const MONSTER_SPAWN_POINTS: ReadonlyArray<{ x: number; z: number }> = [
    { x: -9.5, z: 6.5 },
    { x: 0, z: 6.8 },
    { x: 9.5, z: 6.5 },
    { x: -9.5, z: 0 },
    { x: 9.5, z: 0 },
    { x: 0, z: 4.5 },
];

export class ArcheroRoomController {
    public readonly arena: ArenaCollision;
    public readonly pathfinder: GridPathfinder;
    public readonly hub: LoopbackHub;
    public readonly serverWorld: NetWorld;
    public readonly serverDriver: ServerNetDriver;
    public readonly serverRootNode: Node;

    private readonly codec: MeteredBinaryCodec;
    private readonly clientCount: number;
    private readonly serverStepSec: number;
    private readonly initialMonsterCount: number;
    private readonly autoRespawnWave: boolean;

    private readonly clients: ClientSession[] = [];
    private readonly serverEffects: VisualBurstEffect[] = [];

    private serverProjMgr: ProjectileSyncManager | null = null;
    private serverHeroNetIds: number[] = [];
    private serverMonsterNetIds: number[] = [];

    private serverAccumSec: number = 0;
    private waveSpawnCooldownSec: number = 0;
    private waveCounter: number = 0;
    private totalKills: number = 0;
    private meleeKnockbackCount: number = 0;
    private initialized: boolean = false;

    constructor(opts: ArcheroRoomOptions = {}) {
        this.arena = opts.arena ?? createDefaultArcheroArena();
        this.pathfinder = new GridPathfinder(this.arena, { cellSize: 0.5, agentRadius: 0.45 });
        this.clientCount = Math.max(1, Math.floor(opts.clientCount ?? 2));
        this.serverStepSec = 1 / Math.max(5, opts.serverTickHz ?? 20);
        this.initialMonsterCount = Math.max(0, Math.floor(opts.initialMonsterCount ?? 3));
        this.autoRespawnWave = opts.autoRespawnWave ?? true;

        this.codec = new MeteredBinaryCodec();
        this.hub = new LoopbackHub({
            latencyMs: opts.networkSim?.latencyMs ?? 80,
            jitterMs: opts.networkSim?.jitterMs ?? 15,
            packetLossRate: opts.networkSim?.packetLossRate ?? 0.05,
            seed: opts.networkSim?.seed ?? 20261214,
        });

        this.serverRootNode = new Node('ServerWorldRoot');
        this.serverWorld = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 0 });
        this.serverDriver = new ServerNetDriver(this.serverWorld, this.hub.server, {
            codec: this.codec,
            maxRpcsPerSec: 160,
            maxInboundBytesPerSec: 256 * 1024,
        });

        for (let i = 0; i < this.clientCount; i++) {
            const world = new NetWorld({ mode: NetMode.Client, worldIndex: i + 1 });
            const rootNode = new Node(`Client${i + 1}Root`);
            const effects: VisualBurstEffect[] = [];
            const spawner = new CocosPrefabSpawner(rootNode, (key) =>
                Promise.resolve(this.createPrefabForClient(key, effects))
            );
            const transport = this.hub.createClient();
            const driver = new ClientNetDriver(world, transport, spawner, {
                codec: this.codec,
            });
            this.clients.push({
                index: i,
                world,
                rootNode,
                transport,
                spawner,
                driver,
                effects,
            });
        }
    }

    public getClientWorld(index: number): NetWorld | undefined {
        return this.clients[index]?.world;
    }

    public getClientDriver(index: number): ClientNetDriver | undefined {
        return this.clients[index]?.driver;
    }

    public getServerHero(index = 0): ArcheroHero | null {
        const netId = this.serverHeroNetIds[index];
        if (!netId) return null;
        const id = this.serverWorld.getEntity(netId) as NetIdentity | null;
        return id?.node?.getComponent(ArcheroHero) ?? null;
    }

    public getClientHero(clientIndex: number, heroIndex = 0): ArcheroHero | null {
        const netId = this.serverHeroNetIds[heroIndex];
        const world = this.clients[clientIndex]?.world;
        if (!netId || !world) return null;
        const id = world.getEntity(netId) as NetIdentity | null;
        return id?.node?.getComponent(ArcheroHero) ?? null;
    }

    public getServerMonsters(): ArcheroMonster[] {
        const out: ArcheroMonster[] = [];
        for (let i = 0; i < this.serverMonsterNetIds.length; i++) {
            const id = this.serverWorld.getEntity(this.serverMonsterNetIds[i]) as NetIdentity | null;
            const m = id?.node?.getComponent(ArcheroMonster);
            if (m) out.push(m);
        }
        return out;
    }

    public getServerProjectileManager(): ProjectileSyncManager | null {
        return this.serverProjMgr;
    }

    public getClientProjectileManager(clientIndex: number): ProjectileSyncManager | null {
        const world = this.clients[clientIndex]?.world;
        if (!world) return null;
        for (const entity of world.getAllEntities()) {
            const id = entity as NetIdentity;
            const mgr = id.node?.getComponent(ProjectileSyncManager);
            if (mgr) return mgr;
        }
        return null;
    }

    /**
     * Starts server, connects all clients, completes handshake, spawns ProjectileSyncManager,
     * Hero 1, and the initial monster wave, and pumps ticks until initial spawns settle.
     */
    public async init(): Promise<void> {
        if (this.initialized) return;
        this.initialized = true;

        await this.hub.server.start();
        for (const client of this.clients) {
            await client.driver.connect();
        }

        // Pump until all clients finish HandshakeAck under current network latency
        for (let i = 0; i < 60; i++) {
            const allHandshaked = this.clients.every((c) => c.driver.isHandshaked);
            if (allHandshaked) break;
            this.hub.advanceTime(25);
            this.serverDriver.tick(25);
            for (const c of this.clients) {
                c.driver.tick(25);
            }
            await flushMicrotasks();
        }

        // Spawn single ProjectileSyncManager entity (ZERO per-bullet NetIdentity!)
        this.spawnServerProjectileManager();

        // Spawn Hero 1 owned by Client 1
        const ownerConnId = this.clients[0]?.driver.localConnId || 1;
        this.spawnServerHero(0, -6.2, ownerConnId);

        // Spawn initial monsters
        if (this.initialMonsterCount > 0) {
            this.spawnMonsterWave(this.initialMonsterCount);
        }

        // Pump until initial entities activate across all clients
        for (let i = 0; i < 40; i++) {
            this.serverDriver.tick(25);
            this.hub.advanceTime(25);
            for (const c of this.clients) {
                c.driver.tick(25);
            }
            await flushMicrotasks();
            if (this.allClientsHaveHeroAndManager()) {
                break;
            }
        }
    }

    public setNetworkProfile(cfg: Partial<NetworkSimConfig>): void {
        this.hub.setSimConfig(cfg);
    }

    public setLocalInput(
        clientIndex: number,
        moveDirX: number,
        moveDirZ: number,
        dash: boolean = false
    ): void {
        const hero = this.getClientHero(clientIndex, clientIndex);
        if (!hero) return;
        hero.setMoveInput(moveDirX, moveDirZ);
        if (dash) {
            hero.triggerDash();
        }
    }

    public setHeroUpgrades(clientIndex: number, upgrades: ArcheroUpgradeConfig): void {
        const hero = this.getClientHero(clientIndex, clientIndex);
        if (!hero) return;
        const front = upgrades.frontArrows ?? (hero.frontArrows >= 2 ? 2 : 1);
        const diag = upgrades.diagonalArrows ?? (hero.diagonalArrows >= 2 ? 2 : hero.diagonalArrows >= 1 ? 1 : 0);
        const bounce = upgrades.wallBounces ?? (hero.wallBounces >= 2 ? 2 : hero.wallBounces >= 1 ? 1 : 0);
        const pierce = upgrades.pierceCount ?? Math.max(0, Math.min(2, hero.pierceCount));
        hero.setUpgradeRpc(front, diag, bounce, pierce);
    }

    public triggerServerKnockback(
        heroIndex = 0,
        velX?: number,
        velZ?: number,
        durationMs = 340
    ): number {
        const hero = this.getServerHero(heroIndex);
        const move = hero?.getComponent(CharacterMovementSync);
        if (!move) return 0;

        const pos = move.getLogicalPosition();
        let kx = velX;
        let kz = velZ;
        if (kx === undefined || kz === undefined) {
            // Knock away from center or along -Z if near center
            const len = Math.hypot(pos.x, pos.z);
            const dx = len > 0.5 ? pos.x / len : 0.7;
            const dz = len > 0.5 ? pos.z / len : -0.7;
            kx = dx * 12;
            kz = dz * 12;
        }

        const snap = move.applyForcedKnockback(kx, kz, durationMs);
        this.meleeKnockbackCount += 1;
        this.pushEffect(this.serverEffects, {
            kind: 'knockback',
            x: pos.x,
            z: pos.z,
            ageSec: 0,
            durationSec: 0.45,
        });
        for (const c of this.clients) {
            this.pushEffect(c.effects, {
                kind: 'knockback',
                x: pos.x,
                z: pos.z,
                ageSec: 0,
                durationSec: 0.45,
            });
        }
        return snap?.controlEpoch ?? move.getControlEpoch();
    }

    public spawnMonsterWave(count = 3): number[] {
        const spawned: number[] = [];
        const base = this.waveCounter++;
        const n = Math.max(1, Math.min(8, Math.floor(count)));

        for (let i = 0; i < n; i++) {
            const pt = MONSTER_SPAWN_POINTS[(base * 3 + i) % MONSTER_SPAWN_POINTS.length];
            const jitterX = ((i % 2 === 0 ? 1 : -1) * 0.45);
            const x = Math.max(-10.5, Math.min(10.5, pt.x + jitterX));
            const z = pt.z;
            const netId = this.spawnServerMonster(x, z, i % 2);
            spawned.push(netId);
        }
        return spawned;
    }

    public async resetArena(): Promise<void> {
        // Destroy existing monsters
        for (const netId of [...this.serverMonsterNetIds]) {
            this.serverWorld.destroyServerEntity(netId);
        }
        this.serverMonsterNetIds = [];
        this.serverProjMgr?.clearAll();
        for (const c of this.clients) {
            this.getClientProjectileManager(c.index)?.clearAll();
            c.effects.length = 0;
        }
        this.serverEffects.length = 0;
        this.totalKills = 0;
        this.meleeKnockbackCount = 0;
        this.waveCounter = 0;
        this.codec.resetStats();

        // Reset Hero 1 position & HP
        const hero = this.getServerHero(0);
        if (hero) {
            hero.hp = hero.maxHp;
            hero.shotsFired = 0;
            const move = hero.getComponent(CharacterMovementSync);
            move?.teleportTo(0, 0, -6.2, 0);
        }

        if (this.initialMonsterCount > 0) {
            this.spawnMonsterWave(this.initialMonsterCount);
        }

        // Pump briefly so destroys & respawns propagate cleanly
        for (let i = 0; i < 6; i++) {
            this.step(1 / 30);
            await flushMicrotasks();
        }
    }

    /**
     * Advances the entire multiplayer simulation (clients + fixed-rate server + loopback network)
     * by `dtSec` seconds. Safe to call from both requestAnimationFrame (60Hz) and Node tests.
     */
    public step(dtSec: number): void {
        if (!Number.isFinite(dtSec) || dtSec <= 0) return;
        const clampedDt = Math.min(0.1, dtSec);
        const dtMs = clampedDt * 1000;
        this.codec.currentTimeMs = this.hub.currentTimeMs;

        // 1. Update client local simulations (AutonomousProxy prediction + SimulatedProxy interpolation + client bullets)
        for (const client of this.clients) {
            this.stepClientWorld(client, clampedDt);
            client.driver.tick(dtMs);
            this.ageEffects(client.effects, clampedDt);
        }

        // 2. Advance virtual network clock (delivers in-flight packets & triggers RPCs/OnReps)
        this.hub.advanceTime(dtMs);
        this.codec.currentTimeMs = this.hub.currentTimeMs;

        // 3. Step authoritative server at fixed serverTickHz (default 20Hz)
        this.serverAccumSec += clampedDt;
        let serverSteps = 0;
        while (this.serverAccumSec + 1e-9 >= this.serverStepSec && serverSteps < 4) {
            this.serverAccumSec -= this.serverStepSec;
            this.stepServerTick(this.serverStepSec);
            serverSteps++;
        }

        this.ageEffects(this.serverEffects, clampedDt);
    }

    public getTelemetry(): ArcheroTelemetry {
        const c1Hero = this.getClientHero(0, 0);
        const c1Move = c1Hero?.getComponent(CharacterMovementSync);
        const sHero = this.getServerHero(0);
        const c1Proj = this.getClientProjectileManager(0);
        const c2Proj = this.getClientProjectileManager(1);

        let livingMonsters = 0;
        for (const m of this.getServerMonsters()) {
            if (m.isAlive && m.hp > 0) livingMonsters++;
        }

        return {
            serverTick: this.serverWorld.worldTick,
            serverTimeMs: this.serverWorld.serverTimeMs,
            bytesPerSec: this.codec.getBytesPerSec(),
            totalBytes: this.codec.totalBytes,
            packetsEncoded: this.codec.packetsEncoded,
            activeServerProjectiles: this.serverProjMgr?.activeCount ?? 0,
            activeClient1Projectiles: c1Proj?.activeCount ?? 0,
            activeClient2Projectiles: c2Proj?.activeCount ?? 0,
            hero1ReconcileCount: c1Move?.reconcileCount ?? 0,
            hero1VisualOffset: c1Move
                ? Math.hypot(c1Move.visualErrorOffsetX, c1Move.visualErrorOffsetZ)
                : 0,
            hero1ControlEpoch: c1Move?.getControlEpoch() ?? 1,
            hero1ShotsFired: sHero?.shotsFired ?? 0,
            livingMonsters,
            totalKills: this.totalKills,
            totalHits: this.serverProjMgr?.totalHitsRecorded ?? 0,
            meleeKnockbackCount: this.meleeKnockbackCount,
        };
    }

    public getWorldRenderSnapshot(pane: 'client1' | 'server' | 'client2'): WorldRenderSnapshot {
        let world: NetWorld;
        let effects: VisualBurstEffect[];
        if (pane === 'server') {
            world = this.serverWorld;
            effects = this.serverEffects;
        } else if (pane === 'client1') {
            world = this.clients[0].world;
            effects = this.clients[0].effects;
        } else {
            const c = this.clients[1] ?? this.clients[0];
            world = c.world;
            effects = c.effects;
        }

        const heroes: RenderHeroSnapshot[] = [];
        const monsters: RenderMonsterSnapshot[] = [];
        const projectiles: RenderProjectileSnapshot[] = [];

        for (const entity of world.getAllEntities()) {
            const id = entity as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;

            const hero = node.getComponent(ArcheroHero);
            if (hero) {
                const move = node.getComponent(CharacterMovementSync);
                const logical = move?.getLogicalPosition() ?? { x: 0, y: 0, z: 0 };
                const visual =
                    pane === 'server'
                        ? (move?.getServerSubTickVisualPosition(this.serverAccumSec) ?? logical)
                        : (move?.getVisualPosition() ?? logical);
                const auth = move?.getAuthoritativePosition() ?? logical;
                heroes.push({
                    netId: id.netId,
                    ownerConnId: id.ownerConnId,
                    playerSlot: hero.playerSlot || 1,
                    isLocal: move?.isLocalPlayer ?? false,
                    logicalX: logical.x,
                    logicalZ: logical.z,
                    visualX: visual.x,
                    visualZ: visual.z,
                    authX: auth.x,
                    authZ: auth.z,
                    yaw: move?.getYaw() ?? 0,
                    radius: move?.radius ?? 0.45,
                    hp: hero.hp,
                    maxHp: hero.maxHp,
                    animState: move?.currentAnimState ?? 'idle',
                    moveMode: move?.getMoveMode() ?? MoveMode.Idle,
                    controlEpoch: move?.getControlEpoch() ?? 1,
                    lockedTargetNetId: hero.lockedTargetNetId,
                    reconcileCount: move?.reconcileCount ?? 0,
                    visualOffsetMag: move
                        ? Math.hypot(move.visualErrorOffsetX, move.visualErrorOffsetZ)
                        : 0,
                    frontArrows: hero.frontArrows,
                    diagonalArrows: hero.diagonalArrows,
                    wallBounces: hero.wallBounces,
                    pierceCount: hero.pierceCount,
                });
                continue;
            }

            const monster = node.getComponent(ArcheroMonster);
            if (monster) {
                const move = node.getComponent(CharacterMovementSync);
                const nav = node.getComponent(NavAgentSync);
                const pos =
                    pane === 'server'
                        ? (move?.getServerSubTickVisualPosition(this.serverAccumSec) ?? { x: 0, y: 0, z: 0 })
                        : (move?.getLogicalPosition() ?? { x: 0, y: 0, z: 0 });
                monsters.push({
                    netId: id.netId,
                    x: pos.x,
                    z: pos.z,
                    yaw: move?.getYaw() ?? 0,
                    radius: move?.radius ?? 0.48,
                    hp: monster.hp,
                    maxHp: monster.maxHp,
                    isAlive: monster.isAlive,
                    animState: move?.currentAnimState ?? 'idle',
                    waypoints: nav ? nav.getCurrentWaypoints() : [],
                });
                continue;
            }

            const projMgr = node.getComponent(ProjectileSyncManager);
            if (projMgr) {
                const active = projMgr.getActiveProjectiles();
                const projRemSec =
                    pane === 'server'
                        ? this.serverAccumSec + projMgr.getSimulator().remainingAccumSec
                        : projMgr.getSimulator().remainingAccumSec;
                for (let i = 0; i < active.length; i++) {
                    const p = active[i];
                    projectiles.push({
                        bulletId: p.bulletId,
                        logicalX: p.posX,
                        logicalZ: p.posZ,
                        visualX: p.posX + p.visualOffsetX + p.velX * projRemSec,
                        visualZ: p.posZ + p.visualOffsetZ + p.velZ * projRemSec,
                        velX: p.velX,
                        velZ: p.velZ,
                        radius: p.radius,
                        bouncesRemaining: p.bouncesRemaining,
                        pierceRemaining: p.pierceRemaining,
                    });
                }
            }
        }

        return {
            pane,
            serverTick: world.worldTick,
            timeMs: world.serverTimeMs,
            heroes,
            monsters,
            projectiles,
            effects,
        };
    }

    // ── Internal server & client world stepping ──────────────────────────────

    private stepClientWorld(client: ClientSession, dtSec: number): void {
        const monsterCandidates: AimTargetCandidate[] = [];
        const localHeroes: ArcheroHero[] = [];

        for (const entity of client.world.getAllEntities()) {
            const id = entity as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;

            const m = node.getComponent(ArcheroMonster);
            if (m && m.isAlive && m.hp > 0) {
                const mv = node.getComponent(CharacterMovementSync);
                if (mv) {
                    const p = mv.getLogicalPosition();
                    monsterCandidates.push({ netId: id.netId, x: p.x, z: p.z, alive: true });
                }
            }

            const h = node.getComponent(ArcheroHero);
            if (h && h.isLocalPlayer) {
                localHeroes.push(h);
            }
        }

        // Update local hero Stop-and-Shoot aim before stepping prediction
        for (let i = 0; i < localHeroes.length; i++) {
            localHeroes[i].updateLocalInputAndAim(monsterCandidates, this.arena);
        }

        for (const entity of client.world.getAllEntities()) {
            const id = entity as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;

            const mv = node.getComponent(CharacterMovementSync);
            mv?.stepSimulation(dtSec);

            const proj = node.getComponent(ProjectileSyncManager);
            proj?.stepSimulation(dtSec);
        }
    }

    private stepServerTick(dtSec: number): void {
        const heroes: ArcheroHero[] = [];
        for (let i = 0; i < this.serverHeroNetIds.length; i++) {
            const h = this.getServerHero(i);
            if (h) heroes.push(h);
        }

        const monsters = this.getServerMonsters();

        // 1. Run monster A* AI & melee knockbacks
        for (let i = 0; i < monsters.length; i++) {
            monsters[i].stepMonsterAI(dtSec, heroes, (evt: MeleeKnockbackEvent) => {
                this.meleeKnockbackCount += 1;
                this.pushEffect(this.serverEffects, {
                    kind: 'knockback',
                    x: evt.posX,
                    z: evt.posZ,
                    ageSec: 0,
                    durationSec: 0.45,
                });
                for (const c of this.clients) {
                    this.pushEffect(c.effects, {
                        kind: 'knockback',
                        x: evt.posX,
                        z: evt.posZ,
                        ageSec: 0,
                        durationSec: 0.45,
                    });
                }
            });
        }

        // 2. Step authoritative CharacterMovementSync for all server entities
        for (const entity of this.serverWorld.getAllEntities()) {
            const id = entity as NetIdentity;
            const mv = id.node?.getComponent(CharacterMovementSync);
            mv?.stepSimulation(dtSec);
        }

        // 3. Gather living monster candidates & step Hero Stop-and-Shoot combat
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
            heroes[i].stepServerCombat(dtSec, monsterCandidates, this.arena, this.serverProjMgr);
        }

        // 4. Step authoritative projectiles & resolve hits
        this.serverProjMgr?.stepSimulation(dtSec);

        // 5. Clean up dead monsters & optionally auto-respawn next wave
        const deadIds: number[] = [];
        let livingCount = 0;
        for (let i = 0; i < this.serverMonsterNetIds.length; i++) {
            const netId = this.serverMonsterNetIds[i];
            const id = this.serverWorld.getEntity(netId) as NetIdentity | null;
            const m = id?.node?.getComponent(ArcheroMonster);
            if (!m || !m.isAlive || m.hp <= 0) {
                deadIds.push(netId);
            } else {
                livingCount++;
            }
        }
        for (let i = 0; i < deadIds.length; i++) {
            const netId = deadIds[i];
            this.serverWorld.destroyServerEntity(netId);
            const idx = this.serverMonsterNetIds.indexOf(netId);
            if (idx >= 0) this.serverMonsterNetIds.splice(idx, 1);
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

        // 6. Run authoritative ServerNetDriver 5-step tick
        this.serverDriver.tick(dtSec * 1000);
    }

    // ── Server entity spawning & Prefab builders ─────────────────────────────

    private spawnServerProjectileManager(): void {
        const node = this.buildProjectileManagerNode(this.serverEffects);
        this.serverRootNode.addChild(node);
        const identity = node.getComponent(NetIdentity)!;
        this.serverWorld.spawnServerEntity(identity, {
            prefabKey: PREFAB_PROJECTILE_MANAGER,
        });

        const mgr = node.getComponent(ProjectileSyncManager)!;
        mgr.setTargetProvider(() => this.gatherServerTargetBodies());
        mgr.onAuthoritativeHits = (hits: ProjectileHitEvent[]) => {
            this.handleServerProjectileHits(hits);
        };
        this.serverProjMgr = mgr;
    }

    private spawnServerHero(x: number, z: number, ownerConnId: number): number {
        const node = this.buildHeroNode();
        node.setWorldPosition(x, 0, z);
        this.serverRootNode.addChild(node);
        const identity = node.getComponent(NetIdentity)!;
        const netId = this.serverWorld.spawnServerEntity(identity, {
            prefabKey: PREFAB_HERO,
            ownerConnId,
        });
        this.serverHeroNetIds.push(netId);
        return netId;
    }

    private spawnServerMonster(x: number, z: number, monsterType: number): number {
        const node = this.buildMonsterNode(true);
        node.setWorldPosition(x, 0, z);
        this.serverRootNode.addChild(node);
        const monster = node.getComponent(ArcheroMonster)!;
        monster.monsterType = monsterType;
        monster.maxHp = monsterType === 1 ? 140 : 90;
        monster.hp = monster.maxHp;

        const identity = node.getComponent(NetIdentity)!;
        const netId = this.serverWorld.spawnServerEntity(identity, {
            prefabKey: PREFAB_MONSTER,
        });
        this.serverMonsterNetIds.push(netId);
        return netId;
    }

    private gatherServerTargetBodies(): TargetBody[] {
        const bodies: TargetBody[] = [];
        for (let i = 0; i < this.serverMonsterNetIds.length; i++) {
            const netId = this.serverMonsterNetIds[i];
            const id = this.serverWorld.getEntity(netId) as NetIdentity | null;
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

    private handleServerProjectileHits(hits: ProjectileHitEvent[]): void {
        for (let i = 0; i < hits.length; i++) {
            const hit = hits[i];
            const entity = this.serverWorld.getEntity(hit.hitNetId) as NetIdentity | null;
            const monster = entity?.node?.getComponent(ArcheroMonster);
            if (monster) {
                const killed = monster.applyDamage(hit.damage);
                if (killed) {
                    this.totalKills += 1;
                }
            }
        }
    }

    private createPrefabForClient(prefabKey: string, effects: VisualBurstEffect[]): Prefab {
        return new Prefab(prefabKey, () => {
            if (prefabKey === PREFAB_PROJECTILE_MANAGER) {
                return this.buildProjectileManagerNode(effects);
            }
            if (prefabKey === PREFAB_HERO) {
                return this.buildHeroNode();
            }
            if (prefabKey === PREFAB_MONSTER) {
                return this.buildMonsterNode(false);
            }
            throw new Error(`Unknown Archero prefabKey: "${prefabKey}"`);
        });
    }

    private buildProjectileManagerNode(effects: VisualBurstEffect[]): Node {
        const node = new Node('ProjectileSyncManager');
        const id = node.addComponent(NetIdentity);
        id.prefabKey = PREFAB_PROJECTILE_MANAGER;

        const mgr = node.addComponent(ProjectileSyncManager);
        mgr.autoStepInUpdate = false;
        mgr.setArena(this.arena);
        mgr.onHitVfx = (hit: ProjectileHitEvent) => {
            this.pushEffect(effects, {
                kind: 'hit',
                x: hit.hitX,
                z: hit.hitZ,
                ageSec: 0,
                durationSec: 0.28,
                damage: hit.damage,
            });
        };
        return node;
    }

    private buildHeroNode(): Node {
        const node = new Node('ArcheroHero');
        const id = node.addComponent(NetIdentity);
        id.prefabKey = PREFAB_HERO;

        const visualRoot = new Node('VisualRoot');
        visualRoot.addComponent(Animation);
        node.addChild(visualRoot);

        const move = node.addComponent(CharacterMovementSync);
        move.autoStepInUpdate = false;
        move.moveSpeed = 6.2;
        move.radius = 0.45;
        move.visualRoot = visualRoot;
        move.setArena(this.arena);

        node.addComponent(ArcheroHero);
        return node;
    }

    private buildMonsterNode(isServer: boolean): Node {
        const node = new Node('ArcheroMonster');
        const id = node.addComponent(NetIdentity);
        id.prefabKey = PREFAB_MONSTER;

        const visualRoot = new Node('VisualRoot');
        visualRoot.addComponent(Animation);
        node.addChild(visualRoot);

        const move = node.addComponent(CharacterMovementSync);
        move.autoStepInUpdate = false;
        move.moveSpeed = 3.1;
        move.radius = 0.48;
        move.visualRoot = visualRoot;
        move.setArena(this.arena);

        const nav = node.addComponent(NavAgentSync);
        if (isServer) {
            nav.setPathfinder(this.pathfinder);
        }

        node.addComponent(ArcheroMonster);
        return node;
    }

    private pushEffect(list: VisualBurstEffect[], effect: VisualBurstEffect): void {
        list.push(effect);
        if (list.length > 48) {
            list.shift();
        }
    }

    private ageEffects(list: VisualBurstEffect[], dtSec: number): void {
        for (let i = list.length - 1; i >= 0; i--) {
            list[i].ageSec += dtSec;
            if (list[i].ageSec >= list[i].durationSec) {
                list.splice(i, 1);
            }
        }
    }

    private allClientsHaveHeroAndManager(): boolean {
        for (const c of this.clients) {
            if (!this.getClientHero(c.index, 0)) return false;
            if (!this.getClientProjectileManager(c.index)) return false;
        }
        return true;
    }
}

export function buildArcheroProjectileManagerNode(
    arena: ArenaCollision,
    onHitVfx?: (hit: ProjectileHitEvent) => void
): Node {
    const node = new Node('ProjectileSyncManager');
    const id = node.addComponent(NetIdentity);
    id.prefabKey = PREFAB_PROJECTILE_MANAGER;

    const mgr = node.addComponent(ProjectileSyncManager);
    mgr.autoStepInUpdate = false;
    mgr.setArena(arena);
    if (onHitVfx) {
        mgr.onHitVfx = onHitVfx;
    }
    return node;
}

export function buildArcheroHeroNode(arena: ArenaCollision): Node {
    const node = new Node('ArcheroHero');
    const id = node.addComponent(NetIdentity);
    id.prefabKey = PREFAB_HERO;

    const visualRoot = new Node('VisualRoot');
    visualRoot.addComponent(Animation);
    node.addChild(visualRoot);

    const move = node.addComponent(CharacterMovementSync);
    move.autoStepInUpdate = false;
    move.moveSpeed = 6.2;
    move.radius = 0.45;
    move.visualRoot = visualRoot;
    move.setArena(arena);

    node.addComponent(ArcheroHero);
    return node;
}

export function buildArcheroMonsterNode(
    arena: ArenaCollision,
    pathfinder?: GridPathfinder
): Node {
    const node = new Node('ArcheroMonster');
    const id = node.addComponent(NetIdentity);
    id.prefabKey = PREFAB_MONSTER;

    const visualRoot = new Node('VisualRoot');
    visualRoot.addComponent(Animation);
    node.addChild(visualRoot);

    const move = node.addComponent(CharacterMovementSync);
    move.autoStepInUpdate = false;
    move.moveSpeed = 3.1;
    move.radius = 0.48;
    move.visualRoot = visualRoot;
    move.setArena(arena);

    const nav = node.addComponent(NavAgentSync);
    if (pathfinder) {
        nav.setPathfinder(pathfinder);
    }

    node.addComponent(ArcheroMonster);
    return node;
}

export function createArcheroClientPrefab(
    prefabKey: string,
    arena: ArenaCollision,
    onHitVfx?: (hit: ProjectileHitEvent) => void
): Prefab {
    return new Prefab(prefabKey, () => {
        if (prefabKey === PREFAB_PROJECTILE_MANAGER) {
            return buildArcheroProjectileManagerNode(arena, onHitVfx);
        }
        if (prefabKey === PREFAB_HERO) {
            return buildArcheroHeroNode(arena);
        }
        if (prefabKey === PREFAB_MONSTER) {
            return buildArcheroMonsterNode(arena);
        }
        throw new Error(`Unknown Archero prefabKey: "${prefabKey}"`);
    });
}

function flushMicrotasks(): Promise<void> {
    return new Promise((resolve) => {
        queueMicrotask(() => queueMicrotask(resolve));
    });
}
