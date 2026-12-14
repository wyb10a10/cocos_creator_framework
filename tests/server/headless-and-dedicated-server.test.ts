import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { Node, SkeletalAnimation } from 'cc';
import {
    createArcheroClientPrefab,
    createDefaultArcheroArena,
} from '../../assets/Script/example/archero/ArcheroRoomController';
import { ArcheroHero } from '../../assets/Script/example/archero/ArcheroHero';
import { ArcheroMonster } from '../../assets/Script/example/archero/ArcheroMonster';
import { CocosPrefabSpawner } from '../../assets/Script/sync/cocos/CocosPrefabSpawner';
import { NetIdentity } from '../../assets/Script/sync/cocos/NetIdentity';
import { CharacterMovementSync } from '../../assets/Script/sync/components/CharacterMovementSync';
import { ProjectileSyncManager } from '../../assets/Script/sync/components/ProjectileSyncManager';
import { BinaryCodec } from '../../assets/Script/sync/core/codecs/BinaryCodec';
import { ClientNetDriver } from '../../assets/Script/sync/driver/ClientNetDriver';
import { NetMode, NetRole } from '../../assets/Script/sync/driver/INetEntity';
import { NetWorld } from '../../assets/Script/sync/driver/NetWorld';
import { WebSocketTransportClient } from '../../assets/Script/sync/driver/WebSocketTransport';
import { DedicatedServer } from '../../server/DedicatedServer';
import { installHeadlessDomShim } from '../../server/headless/dom-shim';
import { HeadlessAssetLoader } from '../../server/headless/fs-asset-loader';
import { HeadlessEngineHost } from '../../server/headless/HeadlessEngineHost';

function httpGetJson(url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }> {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({
                    status: res.statusCode ?? 0,
                    headers: res.headers,
                    json: JSON.parse(text),
                });
            });
        }).on('error', reject);
    });
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(
    predicate: () => boolean,
    stepFn?: () => void,
    timeoutMs: number = 4000,
    intervalMs: number = 15
): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        stepFn?.();
        if (predicate()) return;
        await sleep(intervalMs);
    }
    stepFn?.();
    assert.ok(predicate(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

interface RealWsClientRig {
    world: NetWorld;
    rootNode: Node;
    transport: WebSocketTransportClient;
    driver: ClientNetDriver;
    step: (dtSec: number) => void;
    getHeroes: () => ArcheroHero[];
    getMonsters: () => ArcheroMonster[];
    getProjMgr: () => ProjectileSyncManager | null;
}

function createRealWsClientRig(name: string, arena = createDefaultArcheroArena()): RealWsClientRig {
    const world = new NetWorld({ mode: NetMode.Client });
    const rootNode = new Node(name);
    const spawner = new CocosPrefabSpawner(rootNode, (key) =>
        Promise.resolve(createArcheroClientPrefab(key, arena))
    );
    const transport = new WebSocketTransportClient();
    const driver = new ClientNetDriver(world, transport, spawner, {
        codec: new BinaryCodec(),
    });

    const step = (dtSec: number): void => {
        const candidates: Array<{ netId: number; x: number; z: number; alive: boolean }> = [];
        const localHeroes: ArcheroHero[] = [];
        for (const ent of world.getAllEntities()) {
            const id = ent as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;
            const m = node.getComponent(ArcheroMonster);
            if (m && m.isAlive && m.hp > 0) {
                const mv = node.getComponent(CharacterMovementSync);
                if (mv) {
                    const p = mv.getLogicalPosition();
                    candidates.push({ netId: id.netId, x: p.x, z: p.z, alive: true });
                }
            }
            const h = node.getComponent(ArcheroHero);
            if (h && h.isLocalPlayer) localHeroes.push(h);
        }
        for (const h of localHeroes) {
            h.updateLocalInputAndAim(candidates, arena);
        }
        for (const ent of world.getAllEntities()) {
            const id = ent as NetIdentity;
            const node = id.node;
            if (!node || !node.isValid) continue;
            node.getComponent(CharacterMovementSync)?.stepSimulation(dtSec);
            node.getComponent(ProjectileSyncManager)?.stepSimulation(dtSec);
        }
        driver.tick(dtSec * 1000);
    };

    const getHeroes = (): ArcheroHero[] => {
        const out: ArcheroHero[] = [];
        for (const ent of world.getAllEntities()) {
            const h = (ent as NetIdentity).node?.getComponent(ArcheroHero);
            if (h) out.push(h);
        }
        return out;
    };

    const getMonsters = (): ArcheroMonster[] => {
        const out: ArcheroMonster[] = [];
        for (const ent of world.getAllEntities()) {
            const m = (ent as NetIdentity).node?.getComponent(ArcheroMonster);
            if (m) out.push(m);
        }
        return out;
    };

    const getProjMgr = (): ProjectileSyncManager | null => {
        for (const ent of world.getAllEntities()) {
            const pm = (ent as NetIdentity).node?.getComponent(ProjectileSyncManager);
            if (pm) return pm;
        }
        return null;
    };

    return { world, rootNode, transport, driver, step, getHeroes, getMonsters, getProjMgr };
}

test('Phase 3.1: dom-shim + HeadlessAssetLoader stubs textures/audio with zero decode, reads .json/.cconb from disk, enforces CPU skeletal animation & hierarchical bone socket world coordinates', async () => {
    const tmpDir = path.join('/tmp/opencode', `hetu-headless-test-${Date.now()}`);
    fs.mkdirSync(path.join(tmpDir, 'assets', 'main'), { recursive: true });

    try {
        // Write fake Cocos bundle config.json and binary .cconb skeletal clip
        const bundleConfig = { name: 'main', uuids: ['hero-prefab-uuid'], importBase: 'import' };
        fs.writeFileSync(
            path.join(tmpDir, 'assets', 'main', 'config.json'),
            JSON.stringify(bundleConfig),
            'utf8'
        );
        const cconbBytes = new Uint8Array([0x43, 0x43, 0x4f, 0x4e, 0x02, 0x00, 0x10, 0x2a]);
        fs.writeFileSync(path.join(tmpDir, 'assets', 'main', 'hero-anim.cconb'), cconbBytes);

        // 1. Verify idempotent dom-shim globals & canvas stub
        const shim1 = installHeadlessDomShim();
        const shim2 = installHeadlessDomShim();
        assert.equal(shim1.installed, true);
        assert.equal(shim2.installed, true);
        assert.ok((globalThis as any).window);
        assert.ok((globalThis as any).document);
        const canvas = (globalThis as any).document.createElement('canvas');
        assert.ok(canvas.getContext('2d'));
        assert.ok(canvas.getContext('webgl2'));

        // 2. Verify HeadlessAssetLoader intercepts textures & audio without decoding while reading .json & .cconb
        const loader = new HeadlessAssetLoader(tmpDir);
        const texPng = await loader.loadAsset('assets/main/hero_albedo.png');
        const texAstc = await loader.loadAsset('assets/main/hero_normal.astc');
        const audioMp3 = await loader.loadAsset('assets/main/bow_shoot.mp3');
        const jsonCfg = await loader.loadAsset('assets/main/config.json');
        const binCconb = await loader.loadAsset('assets/main/hero-anim.cconb');

        assert.equal(texPng.stubbed, true);
        if (texPng.stubbed && texPng.kind === 'texture') {
            assert.equal(texPng.width, 1);
            assert.equal(texPng.height, 1);
        }
        assert.equal(texAstc.stubbed, true);
        assert.equal(audioMp3.stubbed, true);
        assert.equal(loader.stats.stubbedTextures, 2);
        assert.equal(loader.stats.stubbedAudio, 1);

        assert.equal(jsonCfg.stubbed, false);
        if (!jsonCfg.stubbed) {
            assert.equal(jsonCfg.data.name, 'main');
        }
        assert.equal(binCconb.stubbed, false);
        if (!binCconb.stubbed) {
            assert.deepEqual(Array.from(binCconb.data as Uint8Array), Array.from(cconbBytes));
        }
        assert.equal(loader.stats.loadedJsonFiles, 1);
        assert.equal(loader.stats.loadedBinaryFiles, 1);

        // 3. Verify HeadlessEngineHost in Build Bundle Mode enforces CPU skeletal animation,
        // bypasses render submission, and propagates hierarchical bone socket world coordinates
        const host = new HeadlessEngineHost({ buildDir: tmpDir, tickHz: 30 });
        const diag = await host.bootstrap();
        assert.equal(diag.mode, 'build-bundle');
        assert.equal(diag.gfxBackend, 'EMPTY');
        assert.equal(diag.cpuSkeletalEnforced, true);
        assert.equal(host.bundleConfig?.name, 'main');

        // Create hero -> shoulder bone -> weapon socket hierarchy
        const heroRoot = new Node('HeroRoot');
        heroRoot.setWorldPosition(10, 0, 5);
        heroRoot.setRotationFromEuler(0, 90, 0); // +90 deg YAW

        const skel = heroRoot.addComponent(SkeletalAnimation);
        assert.equal(
            skel.useBakedAnimation,
            false,
            'HeadlessEngineHost must enforce SkeletalAnimation.useBakedAnimation = false'
        );

        const rightHandBone = new Node('RightHandBone');
        rightHandBone.setPosition(1, 1.2, 0);
        heroRoot.addChild(rightHandBone);

        const bowSocket = new Node('BowMuzzleSocket');
        bowSocket.setPosition(0.5, 0, 0);
        rightHandBone.addChild(bowSocket);
        skel.sockets.push({ path: 'RightHandBone/BowMuzzleSocket', target: bowSocket });

        // Local offset along +X is 1.5; rotated +90 deg around Y gives (0, 1.2, -1.5) relative to (10, 0, 5)
        const socketWorld = skel.getSocketWorldPosition(0)!;
        assert.ok(socketWorld, 'Socket world position must resolve');
        assert.ok(Math.abs(socketWorld.x - 10) < 1e-4, `Expected socketWorld.x ≈ 10, got ${socketWorld.x}`);
        assert.ok(Math.abs(socketWorld.y - 1.2) < 1e-4, `Expected socketWorld.y ≈ 1.2, got ${socketWorld.y}`);
        assert.ok(Math.abs(socketWorld.z - 3.5) < 1e-4, `Expected socketWorld.z ≈ 3.5, got ${socketWorld.z}`);

        // Step once and confirm Director render submission (root.frameMove) was bypassed
        host.stepOnce(1 / 30);
        const postDiag = host.getDiagnostics();
        assert.equal(postDiag.ticksExecuted, 1);
        assert.ok(postDiag.renderFramesBypassed >= 1, 'Director render frameMove must be bypassed');

        host.shutdown();
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('Phase 3.2: Real DedicatedServer + 2 real WebSocketTransportClient + ClientNetDriver co-op heroes move, shoot monsters together, verify /health, and cleanly despawn on disconnect', async () => {
    const server = new DedicatedServer({
        host: '127.0.0.1',
        port: 0,
        tickHz: 30,
        maxPlayersPerRoom: 4,
        initialMonsterCount: 3,
    });

    const started = await server.start();
    const client1 = createRealWsClientRig('Client1');
    const client2 = createRealWsClientRig('Client2');

    try {
        await client1.driver.connect({ url: started.wsUrl });
        await client2.driver.connect({ url: started.wsUrl });

        // Wait for both clients to handshake and receive BOTH co-op heroes + monsters + ProjectileSyncManager
        await waitForCondition(
            () =>
                client1.driver.isHandshaked &&
                client2.driver.isHandshaked &&
                client1.getHeroes().length === 2 &&
                client2.getHeroes().length === 2 &&
                client1.getMonsters().length >= 1 &&
                client2.getMonsters().length >= 1 &&
                client1.getProjMgr() !== null &&
                client2.getProjMgr() !== null,
            () => {
                client1.step(1 / 60);
                client2.step(1 / 60);
            },
            5000
        );

        // 1. Verify /health HTTP JSON & CORS header
        const healthRes = await httpGetJson(started.healthUrl);
        assert.equal(healthRes.status, 200);
        assert.equal(healthRes.headers['access-control-allow-origin'], '*');
        assert.equal(healthRes.json.ok, true);
        assert.equal(healthRes.json.activeConnections, 2);
        assert.equal(healthRes.json.rooms.length, 1);
        assert.equal(healthRes.json.rooms[0].handshakedPlayers, 2);

        // 2. Verify NetRole ownership symmetry on both clients
        const c1Heroes = client1.getHeroes();
        const c2Heroes = client2.getHeroes();

        const c1Local = c1Heroes.find((h) => h.netIdentity?.netRole === NetRole.AutonomousProxy);
        const c1Remote = c1Heroes.find((h) => h.netIdentity?.netRole === NetRole.SimulatedProxy);
        const c2Local = c2Heroes.find((h) => h.netIdentity?.netRole === NetRole.AutonomousProxy);
        const c2Remote = c2Heroes.find((h) => h.netIdentity?.netRole === NetRole.SimulatedProxy);

        assert.ok(c1Local && c1Remote, 'Client 1 must have 1 AutonomousProxy hero and 1 SimulatedProxy teammate');
        assert.ok(c2Local && c2Remote, 'Client 2 must have 1 AutonomousProxy hero and 1 SimulatedProxy teammate');
        assert.equal(
            c1Local.netIdentity!.netId,
            c2Remote.netIdentity!.netId,
            'Client 1 AutonomousProxy must match Client 2 SimulatedProxy netId'
        );
        assert.equal(
            c2Local.netIdentity!.netId,
            c1Remote.netIdentity!.netId,
            'Client 2 AutonomousProxy must match Client 1 SimulatedProxy netId'
        );
        assert.notEqual(c1Local.playerSlot, c2Local.playerSlot, 'Co-op heroes must receive distinct playerSlot values');

        const hero2NetId = c2Local.netIdentity!.netId;
        const hero1StartPos = c1Local.getComponent(CharacterMovementSync)!.getLogicalPosition();
        const hero2StartPos = c2Local.getComponent(CharacterMovementSync)!.getLogicalPosition();

        // 3. Move Hero 1 right (+X) and Hero 2 up (+Z) simultaneously over real WebSocket
        c1Local.setMoveInput(1, 0);
        c2Local.setMoveInput(0, 1);
        for (let i = 0; i < 24; i++) {
            client1.step(1 / 30);
            client2.step(1 / 30);
            await sleep(16);
        }

        // Stop both heroes so they automatically Stop-and-Shoot monsters together!
        c1Local.setMoveInput(0, 0);
        c2Local.setMoveInput(0, 0);

        const room = server.getAllRooms()[0];
        const serverHero1 = room.getHeroForConnection(client1.driver.localConnId)!;
        const serverHero2 = room.getHeroForConnection(client2.driver.localConnId)!;

        await waitForCondition(
            () => serverHero1.shotsFired > 0 && serverHero2.shotsFired > 0,
            () => {
                client1.step(1 / 30);
                client2.step(1 / 30);
            },
            5000,
            20
        );

        const serverPos1 = serverHero1.getComponent(CharacterMovementSync)!.getLogicalPosition();
        const serverPos2 = serverHero2.getComponent(CharacterMovementSync)!.getLogicalPosition();
        assert.ok(
            serverPos1.x > hero1StartPos.x + 0.5,
            `Hero 1 should have moved +X on authoritative server (${hero1StartPos.x} -> ${serverPos1.x})`
        );
        assert.ok(
            serverPos2.z > hero2StartPos.z + 0.5,
            `Hero 2 should have moved +Z on authoritative server (${hero2StartPos.z} -> ${serverPos2.z})`
        );
        assert.ok(serverHero1.shotsFired > 0, 'Hero 1 must fire arrows on server when stopped');
        assert.ok(serverHero2.shotsFired > 0, 'Hero 2 must fire arrows on server when stopped');

        // 4. Disconnect Client 2 and verify Client 1 sees Hero 2 cleanly despawned
        client2.driver.disconnect();
        await waitForCondition(
            () =>
                client1.getHeroes().length === 1 &&
                client1.world.getEntity(hero2NetId) === null &&
                server.getHealth().activeConnections === 1,
            () => {
                client1.step(1 / 30);
            },
            4000,
            20
        );

        assert.equal(client1.getHeroes().length, 1);
        assert.equal(client1.getHeroes()[0].netIdentity!.netId, c1Local.netIdentity!.netId);
    } finally {
        client1.driver.disconnect();
        client2.driver.disconnect();
        await server.stop();
    }
});

test('Phase 3.3: DedicatedServer isolates explicit ?room=alpha vs ?room=beta with distinct worldOriginOffset', async () => {
    const server = new DedicatedServer({
        host: '127.0.0.1',
        port: 0,
        tickHz: 30,
        maxPlayersPerRoom: 4,
    });
    const started = await server.start();
    const clientA = createRealWsClientRig('ClientAlpha');
    const clientB = createRealWsClientRig('ClientBeta');

    try {
        await clientA.driver.connect({ url: `${started.wsUrl}/?room=alpha` });
        await clientB.driver.connect({ url: `${started.wsUrl}/?room=beta` });

        await waitForCondition(
            () =>
                clientA.driver.isHandshaked &&
                clientB.driver.isHandshaked &&
                clientA.getHeroes().length === 1 &&
                clientB.getHeroes().length === 1,
            () => {
                clientA.step(1 / 60);
                clientB.step(1 / 60);
            },
            4000
        );

        const health = server.getHealth();
        assert.equal(health.rooms.length, 2);
        const alpha = health.rooms.find((r) => r.roomId === 'alpha')!;
        const beta = health.rooms.find((r) => r.roomId === 'beta')!;
        assert.ok(alpha && beta);
        assert.notEqual(alpha.worldIndex, beta.worldIndex);
        assert.notEqual(alpha.worldOriginOffset[0], beta.worldOriginOffset[0]);
        assert.equal(clientA.getHeroes().length, 1, 'Alpha room must not leak Beta hero');
        assert.equal(clientB.getHeroes().length, 1, 'Beta room must not leak Alpha hero');
    } finally {
        clientA.driver.disconnect();
        clientB.driver.disconnect();
        await server.stop();
    }
});
