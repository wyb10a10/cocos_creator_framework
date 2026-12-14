import { _decorator, Button, CCFloat, Component, instantiate, Node, Prefab } from 'cc';
import { ClientReplicator } from '../../sync/components/ClientReplicator';
import { NodeSync } from '../../sync/components/NodeSync';
import { ServerReplicator } from '../../sync/components/ServerReplicator';
import { CocosPrefabSpawner, PrefabLoader } from '../../sync/cocos/CocosPrefabSpawner';
import { NetIdentity } from '../../sync/cocos/NetIdentity';
import { registerCocosTypes } from '../../sync/cocos/CocosTypeAdapters';
import { ClientNetDriver } from '../../sync/driver/ClientNetDriver';
import { NetMode } from '../../sync/driver/INetEntity';
import { NetworkSimConfig } from '../../sync/driver/ITransport';
import { LoopbackHub } from '../../sync/driver/LoopbackTransport';
import { NetWorld, SpawnServerEntityOptions } from '../../sync/driver/NetWorld';
import { ServerNetDriver } from '../../sync/driver/ServerNetDriver';

const { ccclass, property } = _decorator;

export interface PieInitOptions {
    serverRoot?: Node;
    clientRoot?: Node;
    customLoader?: PrefabLoader;
    simConfig?: Partial<NetworkSimConfig>;
    prefabKeys?: string[];
    inFlightResendTicks?: number;
}

@ccclass('SyncUI')
export class SyncUI extends Component {
    // Legacy Inspector slots preserved for scene compatibility
    @property({ type: ServerReplicator })
    public serverReplicator: ServerReplicator | null = null;

    @property({ type: ClientReplicator })
    public clientReplicator: ClientReplicator | null = null;

    @property({ type: Button })
    public createButton: Button | null = null;

    @property({ type: Button })
    public syncButton: Button | null = null;

    // Dual-world PIE configuration properties
    @property({ type: Node })
    public serverRoot: Node | null = null;

    @property({ type: Node })
    public clientRoot: Node | null = null;

    @property({ type: CCFloat })
    public latencyMs: number = 40;

    @property({ type: CCFloat })
    public packetLossRate: number = 0.1;

    @property
    public autoTick: boolean = true;

    @property({ type: CCFloat })
    public tickIntervalMs: number = 50;

    public prefabKeys: string[] = [];

    public hub: LoopbackHub | null = null;
    public serverWorld: NetWorld | null = null;
    public clientWorld: NetWorld | null = null;
    public serverDriver: ServerNetDriver | null = null;
    public clientDriver: ClientNetDriver | null = null;
    public spawner: CocosPrefabSpawner | null = null;

    private accumulatorMs: number = 0;
    private pieInitialized: boolean = false;

    public override start(): void {
        this.createButton?.node.on(Button.EventType.CLICK, this.onCreateButtonClick, this);
        this.syncButton?.node.on(Button.EventType.CLICK, this.onSyncButtonClick, this);

        if (!this.pieInitialized && (this.serverRoot || this.serverReplicator)) {
            void this.initPie();
        }
    }

    /**
     * Initializes an in-process PIE dual-world session (ServerNetWorld + ClientNetWorld)
     * connected via LoopbackHub with configurable latency and packet-loss simulation.
     */
    public async initPie(opts?: PieInitOptions): Promise<void> {
        registerCocosTypes();

        const resolvedServerRoot =
            opts?.serverRoot ?? this.serverRoot ?? this.serverReplicator?.node ?? new Node('ServerWorldRoot');
        const resolvedClientRoot =
            opts?.clientRoot ?? this.clientRoot ?? this.clientReplicator?.node ?? new Node('ClientWorldRoot');

        this.serverRoot = resolvedServerRoot;
        this.clientRoot = resolvedClientRoot;

        if (opts?.prefabKeys) {
            this.prefabKeys = [...opts.prefabKeys];
        }

        const simConfig: Partial<NetworkSimConfig> = {
            latencyMs: opts?.simConfig?.latencyMs ?? this.latencyMs,
            jitterMs: opts?.simConfig?.jitterMs ?? 0,
            packetLossRate: opts?.simConfig?.packetLossRate ?? this.packetLossRate,
            seed: opts?.simConfig?.seed ?? 1337,
        };

        this.hub = new LoopbackHub(simConfig);
        this.serverWorld = new NetWorld({ mode: NetMode.DedicatedServer, worldIndex: 0 });
        this.clientWorld = new NetWorld({ mode: NetMode.Client, worldIndex: 1 });

        this.serverDriver = new ServerNetDriver(this.serverWorld, this.hub.server, {
            inFlightResendTicks: opts?.inFlightResendTicks ?? 2,
        });
        this.spawner = new CocosPrefabSpawner(resolvedClientRoot, opts?.customLoader);
        this.clientDriver = new ClientNetDriver(
            this.clientWorld,
            this.hub.createClient(),
            this.spawner
        );

        await this.hub.server.start();
        await this.clientDriver.connect();
        this.pieInitialized = true;
    }

    public setNetworkSim(cfg: Partial<NetworkSimConfig>): void {
        if (cfg.latencyMs !== undefined) this.latencyMs = cfg.latencyMs;
        if (cfg.packetLossRate !== undefined) this.packetLossRate = cfg.packetLossRate;
        this.hub?.setSimConfig(cfg);
    }

    /**
     * Attaches a node carrying NetIdentity / NodeSync into the PIE server world and registers it for replication.
     */
    public spawnServerNode(node: Node, opts?: SpawnServerEntityOptions): number {
        if (!this.serverWorld || !this.serverRoot) {
            throw new Error('SyncUI PIE session is not initialized. Call initPie() first.');
        }
        if (!node.parent) {
            this.serverRoot.addChild(node);
        }
        const identity = node.getComponent(NetIdentity);
        if (!identity) {
            throw new Error(`Node "${node.name}" is missing a NetIdentity / NodeSync component`);
        }
        const prefabKey =
            opts?.prefabKey ||
            identity.prefabKey ||
            (identity instanceof NodeSync ? identity.prefabPath : '') ||
            identity.node.name;
        return this.serverWorld.spawnServerEntity(identity, {
            ...opts,
            prefabKey,
        });
    }

    /**
     * Advances the LoopbackHub virtual clock and runs one authoritative server tick + client tick.
     */
    public stepPie(dtMs: number = this.tickIntervalMs): void {
        if (!this.hub || !this.serverDriver || !this.clientDriver) {
            return;
        }
        this.hub.advanceTime(dtMs);
        this.serverDriver.tick(dtMs);
        this.clientDriver.tick(dtMs);
        this.hub.advanceTime(0);
    }

    public override update(dt: number): void {
        if (!this.pieInitialized || !this.autoTick) {
            return;
        }
        this.accumulatorMs += dt * 1000;
        const stepMs = Math.max(1, this.tickIntervalMs);
        while (this.accumulatorMs >= stepMs) {
            this.accumulatorMs -= stepMs;
            this.stepPie(stepMs);
        }
    }

    public onCreateButtonClick(): void {
        if (this.pieInitialized && this.serverReplicator && this.serverReplicator.prefabs.length > 0) {
            const prefabs: Prefab[] = this.serverReplicator.prefabs;
            const prefab = prefabs[Math.floor(Math.random() * prefabs.length)];
            const instance = instantiate(prefab);
            instance.setPosition(Math.random() * 6 - 3, 0, Math.random() * 6 - 3);
            const ownerConnId = this.clientDriver?.localConnId ?? 0;
            this.spawnServerNode(instance, { ownerConnId });
            return;
        }
        this.serverReplicator?.createRandomPrefab();
    }

    public async onSyncButtonClick(): Promise<void> {
        if (this.pieInitialized) {
            this.stepPie(this.tickIntervalMs);
            return;
        }
        const syncData = this.serverReplicator?.generateSyncData();
        if (syncData) {
            await this.clientReplicator?.syncInstances(syncData);
        }
    }
}
