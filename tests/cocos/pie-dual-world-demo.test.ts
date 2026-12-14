import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, Prefab, Vec3 } from 'cc';
import { NetClassRegistry } from '../../assets/Script/sync/core/ClassRepLayout';
import { NetBehavior } from '../../assets/Script/sync/cocos/NetBehavior';
import { NetIdentity } from '../../assets/Script/sync/cocos/NetIdentity';
import { NodeSync } from '../../assets/Script/sync/components/NodeSync';
import {
    ContainerKind,
    getReplicator,
    netClass,
    RepCond,
    replicated,
    serverRpc,
    clientRpc,
    multicastRpc,
} from '../../assets/Script/sync/SyncUtil';
import { getReplicateMark, ReplicatedOption } from '../../assets/Script/sync/ReplicateMark';
import SyncCube from '../../assets/Script/example/sync/SyncCube';
import { SyncUI } from '../../assets/Script/example/sync/SyncUI';

async function flushMicrotasks(rounds = 6): Promise<void> {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve();
    }
}

function createSyncCubeNode(prefabPath = 'Prefab/SyncCube'): Node {
    const node = new Node('SyncCubeNode');
    const nodeSync = node.addComponent(NodeSync);
    nodeSync.setPrefabPath(prefabPath);
    node.addComponent(SyncCube);
    return node;
}

test('SyncUtil re-exports v2 decorators/enums and preserves legacy SyncExample getReplicator flow', () => {
    assert.equal(typeof replicated, 'function');
    assert.equal(typeof netClass, 'function');
    assert.equal(typeof serverRpc, 'function');
    assert.equal(typeof clientRpc, 'function');
    assert.equal(typeof multicastRpc, 'function');
    assert.equal(RepCond.OwnerOnly, 2);
    assert.equal(ContainerKind.Array, 'Array');

    // Legacy SyncExample.ts flow: custom ReplicateMark with SyncProperty & Setter on two nodes
    const leftNode: any = new Node('Left');
    const rightNode: any = new Node('Right');
    leftNode._lpos = new Vec3(0, 0, 0);
    rightNode._lpos = new Vec3(0, 0, 0);
    leftNode._lscale = new Vec3(1, 1, 1);
    rightNode._lscale = new Vec3(1, 1, 1);

    const syncProperty: ReplicatedOption[] = [
        { Name: '_lscale', Setter: 'setScale' },
        { Name: '_lpos', Setter: 'setPosition' },
    ];
    const mark = getReplicateMark(leftNode, true, { SyncProperty: syncProperty });
    const leftRep = getReplicator(leftNode, true, mark);
    const rightRep = getReplicator(rightNode, true, mark);
    assert.ok(leftRep && rightRep);

    leftNode._lpos.set(4, 5, 6);
    leftNode._lscale.set(2, 2, 2);

    const diff = leftRep.genDiff(0, 1);
    assert.ok(diff, 'genDiff should produce diff for mutated legacy node properties');
    rightRep.applyDiff(diff);

    assert.equal(rightNode._lpos.equals(new Vec3(4, 5, 6)), true);
    assert.equal(rightNode._lscale.equals(new Vec3(2, 2, 2)), true);
    assert.equal(rightNode.position.equals(new Vec3(4, 5, 6)), true);
    assert.equal(rightNode.scale.equals(new Vec3(2, 2, 2)), true);
});

test('NodeSync extends NetIdentity with legacy facade and SyncCube registers @netClass("SyncCube") layout', () => {
    const node = createSyncCubeNode('Prefab/SyncCapsule');
    const nodeSync = node.getComponent(NodeSync)!;
    const cube = node.getComponent(SyncCube)!;

    assert.ok(nodeSync instanceof NetIdentity);
    assert.equal((NodeSync as any).__ccclassName__, 'NodeSync');
    assert.equal(nodeSync.prefabPath, 'Prefab/SyncCapsule');
    assert.equal(nodeSync.prefabKey, 'Prefab/SyncCapsule');

    nodeSync.setInstanceId(42);
    assert.equal(nodeSync.instanceId, 42);

    assert.ok(cube instanceof NetBehavior);
    const layout = NetClassRegistry.getLayout('SyncCube');
    assert.ok(layout, 'SyncCube must be registered with @netClass("SyncCube")');
    const cubePosMeta = layout!.getPropByName('cubePos');
    assert.equal(cubePosMeta?.container, ContainerKind.Array);
    assert.equal(cubePosMeta?.elementType, Number);
    assert.ok(layout!.getRpcByName('requestRandomize'));

    // Legacy genDiff / applyDiff on NodeSync directly
    const clientNode = createSyncCubeNode('Prefab/SyncCapsule');
    const clientNodeSync = clientNode.getComponent(NodeSync)!;
    const clientCube = clientNode.getComponent(SyncCube)!;
    cube.cubeName = 'LegacyDirect';
    cube.cubeX = 123;
    cube.cubePos = [9, 8, 7];
    const diff = nodeSync.genDiff(0, 1);
    assert.ok(diff);
    clientNodeSync.applyDiff(diff);
    assert.equal(clientCube.cubeName, 'LegacyDirect');
    assert.equal(clientCube.cubeX, 123);
    assert.deepEqual(clientCube.cubePos, [9, 8, 7]);
    assert.equal(nodeSync.getVersion(), 1);
});

test('PIE dual-world SyncUI spawns 5 SyncCube entities, converges over 30 ticks with 10% packet loss, handles @serverRpc, and keeps dontSync independent', async () => {
    const sceneRoot = new Node('PieScene');
    const serverRoot = new Node('ServerWorldRoot');
    const clientRoot = new Node('ClientWorldRoot');
    sceneRoot.addChild(serverRoot);
    sceneRoot.addChild(clientRoot);

    const uiNode = new Node('SyncUINode');
    sceneRoot.addChild(uiNode);
    const syncUI = uiNode.addComponent(SyncUI);

    const cubePrefab = new Prefab('SyncCubePrefab', () => createSyncCubeNode('Prefab/SyncCube'));
    const customLoader = async (prefabKey: string) => {
        if (prefabKey === 'Prefab/SyncCube') return cubePrefab;
        throw new Error(`Unknown prefabKey: ${prefabKey}`);
    };

    await syncUI.initPie({
        serverRoot,
        clientRoot,
        customLoader,
        simConfig: {
            latencyMs: 30,
            jitterMs: 0,
            packetLossRate: 0.1,
            seed: 20261214,
        },
        prefabKeys: ['Prefab/SyncCube'],
    });

    const stepPie = async (ticks: number, dtMs = 50) => {
        for (let i = 0; i < ticks; i++) {
            syncUI.stepPie(dtMs);
            await flushMicrotasks();
        }
    };

    // Complete handshake
    await stepPie(5);
    assert.equal(syncUI.clientDriver?.isHandshaked, true);
    const clientConnId = syncUI.clientDriver!.localConnId;
    assert.ok(clientConnId > 0);

    // Spawn 5 SyncCube entities on server (owned by the PIE client so it can invoke @serverRpc)
    const spawnedNetIds: number[] = [];
    const serverCubes: SyncCube[] = [];
    for (let i = 0; i < 5; i++) {
        const node = createSyncCubeNode('Prefab/SyncCube');
        const cube = node.getComponent(SyncCube)!;
        cube.cubeName = `InitCube_${i}`;
        cube.cubeX = i * 10;
        cube.cubePos = [i, i + 1, i + 2];
        cube.dontSync = 1000 + i;

        const netId = syncUI.spawnServerNode(node, {
            prefabKey: 'Prefab/SyncCube',
            ownerConnId: clientConnId,
        });
        spawnedNetIds.push(netId);
        serverCubes.push(cube);
    }

    // Run 30 ticks under 10% packet loss with intermittent mutations on server entities
    for (let t = 0; t < 30; t++) {
        if (t < 20) {
            const idx = t % 5;
            serverCubes[idx].cubeX = 100 + t * 5 + idx;
            serverCubes[idx].cubeName = `Cube_${idx}_t${t}`;
            serverCubes[idx].cubePos[0] = t;
            serverCubes[idx].cubePos[1] = t + 10;
            serverCubes[idx].cubePos[2] = t + 20;
            serverCubes[idx].dontSync = 9000 + t;
        }
        syncUI.stepPie(50);
        await flushMicrotasks();
    }

    // Verify all 5 cubes spawned on client and converged after lossy ticks
    for (let i = 0; i < 5; i++) {
        const clientIdentity = syncUI.clientWorld!.getEntity(spawnedNetIds[i]) as NetIdentity | null;
        assert.ok(clientIdentity, `Client should have spawned entity ${spawnedNetIds[i]}`);
        const clientCube = clientIdentity.node.getComponent(SyncCube)!;
        const serverCube = serverCubes[i];

        assert.equal(clientCube.cubeName, serverCube.cubeName);
        assert.equal(clientCube.cubeX, serverCube.cubeX);
        assert.deepEqual(clientCube.cubePos, serverCube.cubePos);
        assert.ok(clientCube.onRepCount > 0, 'Client SyncCube should have received OnRep callbacks');

        // Mutate client-local dontSync to prove strict independence
        clientCube.dontSync = -500 - i;
        assert.notEqual(clientCube.dontSync, serverCube.dontSync);
    }

    // Client owner triggers @serverRpc requestRandomize on entity 0
    const targetNetId = spawnedNetIds[0];
    const clientTargetIdentity = syncUI.clientWorld!.getEntity(targetNetId) as NetIdentity;
    const clientTargetCube = clientTargetIdentity.node.getComponent(SyncCube)!;
    const serverTargetCube = serverCubes[0];

    assert.equal(clientTargetCube.isLocalPlayer, true);
    clientTargetCube.requestRandomize('RpcCubeHero', 888, [77, 88, 99]);

    // Step enough ticks under 10% packet loss for RPC round-trip + state self-healing
    await stepPie(15);

    assert.equal(serverTargetCube.cubeName, 'RpcCubeHero');
    assert.equal(serverTargetCube.cubeX, 888);
    assert.deepEqual(serverTargetCube.cubePos, [77, 88, 99]);

    assert.equal(clientTargetCube.cubeName, 'RpcCubeHero');
    assert.equal(clientTargetCube.cubeX, 888);
    assert.deepEqual(clientTargetCube.cubePos, [77, 88, 99]);
    // dontSync must still remain strictly local and untouched by network replication!
    assert.equal(clientTargetCube.dontSync, -500);
    assert.notEqual(clientTargetCube.dontSync, serverTargetCube.dontSync);
});
