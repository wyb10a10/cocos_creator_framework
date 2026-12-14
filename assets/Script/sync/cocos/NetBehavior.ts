/**
 * Layer 3 (sync/cocos) base behavior component for replicated gameplay logic
 * and automatic @serverRpc / @clientRpc / @multicastRpc routing (Spec §7.3).
 */

import { _decorator, Component } from 'cc';
import { RpcMeta } from '../core/ClassRepLayout';
import { RpcInterceptor } from '../core/Decorators';
import { RpcPolicy } from '../core/Types';
import { ClientNetDriver } from '../driver/ClientNetDriver';
import { NetMode, NetRole } from '../driver/INetEntity';
import { ServerNetDriver } from '../driver/ServerNetDriver';
import type { NetIdentity } from './NetIdentity';

const { property } = _decorator;

/** Shared symbol used to identify NetIdentity (and subclasses such as NodeSync) without circular runtime imports. */
export const NET_IDENTITY_MARKER = Symbol.for('sync.cocos.NetIdentity');

export function isNetIdentityComponent(comp: unknown): comp is NetIdentity {
    return Boolean(comp && typeof comp === 'object' && (comp as any)[NET_IDENTITY_MARKER] === true);
}

export abstract class NetBehavior extends Component {
    /**
     * Optional explicit deterministic slot index for disambiguating same-node components.
     * Negative value (-1) means use automatic deterministic ordering.
     */
    @property
    public netSlot: number = -1;

    private _netIdentity: NetIdentity | null = null;
    private _compIndex: number = -1;

    /** @internal Bound by EntityReplicator / NetIdentity during the Bound phase. */
    public _bindNetIdentity(identity: NetIdentity | null, compIndex: number): void {
        this._netIdentity = identity;
        this._compIndex = compIndex;
    }

    public get netIdentity(): NetIdentity | null {
        return this._netIdentity;
    }

    public get compIndex(): number {
        return this._compIndex;
    }

    public get netRole(): NetRole {
        return this._netIdentity?.netRole ?? NetRole.None;
    }

    public get hasAuthority(): boolean {
        return this.netRole === NetRole.Authority;
    }

    public get isLocalPlayer(): boolean {
        return this.netRole === NetRole.AutonomousProxy;
    }

    public get isSimulated(): boolean {
        return this.netRole === NetRole.SimulatedProxy;
    }

    public get isServer(): boolean {
        return this._netIdentity?.world?.isServer ?? false;
    }

    public get isClient(): boolean {
        return this._netIdentity?.world?.isClient ?? false;
    }

    public get isDedicatedServer(): boolean {
        return this._netIdentity?.world?.isDedicatedServer ?? false;
    }

    /** Called after entity transitions to Active (Bound -> Active) and initial bindings are ready. */
    public onNetStart(): void {}

    /** Called whenever this entity's NetRole changes on the client (e.g. dynamic setOwner). */
    public onRoleChanged(_newRole: NetRole, _oldRole: NetRole): void {}
}

let rpcInterceptorInstalled = false;

/**
 * Wires sync/core's RpcInterceptor hooks so invoking @serverRpc / @clientRpc / @multicastRpc
 * on a NetBehavior transparently routes through ClientNetDriver / ServerNetDriver.
 * Non-NetBehavior or unbound standalone instances fall through to direct local execution.
 */
export function installCocosRpcInterceptor(): void {
    if (rpcInterceptorInstalled) return;
    rpcInterceptorInstalled = true;

    RpcInterceptor.dispatchServerRpc = (
        instance: any,
        rpcMeta: RpcMeta,
        args: any[],
        originalMethod: (...a: any[]) => any
    ) => {
        if (!(instance instanceof NetBehavior)) {
            return originalMethod.apply(instance, args);
        }
        const identity = instance.netIdentity;
        const world = identity?.world;
        const driver = world?.driver;
        if (!identity || !world || !driver) {
            return originalMethod.apply(instance, args);
        }

        // Server / ListenServer with Authority executes directly
        if (identity.netRole === NetRole.Authority) {
            return originalMethod.apply(instance, args);
        }

        // Client side: enforce policy before sending upstream
        if (rpcMeta.policy === RpcPolicy.OwnerOnly && identity.netRole !== NetRole.AutonomousProxy) {
            return undefined;
        }

        if (instance.compIndex < 0 || rpcMeta.rpcIndex < 0 || identity.netId <= 0) {
            return undefined;
        }

        (driver as ClientNetDriver).sendServerRpc(
            identity.netId,
            instance.compIndex,
            rpcMeta.rpcIndex,
            rpcMeta.reliable,
            args
        );
        return undefined;
    };

    RpcInterceptor.dispatchClientRpc = (
        instance: any,
        rpcMeta: RpcMeta,
        args: any[],
        originalMethod: (...a: any[]) => any
    ) => {
        if (!(instance instanceof NetBehavior)) {
            return originalMethod.apply(instance, args);
        }
        const identity = instance.netIdentity;
        const world = identity?.world;
        const driver = world?.driver;
        if (!identity || !world || !driver) {
            return originalMethod.apply(instance, args);
        }

        // Only authoritative server can dispatch @clientRpc
        if (!world.isServer || identity.netRole !== NetRole.Authority) {
            return undefined;
        }

        // ListenServer local host ownership (ownerConnId === 0): execute locally
        if (world.mode === NetMode.ListenServer && identity.ownerConnId === 0) {
            return originalMethod.apply(instance, args);
        }

        if (
            identity.ownerConnId <= 0 ||
            instance.compIndex < 0 ||
            rpcMeta.rpcIndex < 0 ||
            identity.netId <= 0
        ) {
            return undefined;
        }

        const serverDriver = driver as ServerNetDriver;
        if (rpcMeta.reliable) {
            serverDriver.queueReliableRpc(
                identity.netId,
                identity.ownerConnId,
                instance.compIndex,
                rpcMeta.rpcIndex,
                args
            );
        } else {
            serverDriver.queueUnreliableRpc(
                identity.netId,
                identity.ownerConnId,
                instance.compIndex,
                rpcMeta.rpcIndex,
                args
            );
        }
        return undefined;
    };

    RpcInterceptor.dispatchMulticastRpc = (
        instance: any,
        rpcMeta: RpcMeta,
        args: any[],
        originalMethod: (...a: any[]) => any
    ) => {
        if (!(instance instanceof NetBehavior)) {
            return originalMethod.apply(instance, args);
        }
        const identity = instance.netIdentity;
        const world = identity?.world;
        const driver = world?.driver;
        if (!identity || !world || !driver) {
            return originalMethod.apply(instance, args);
        }

        // Only authoritative server can dispatch @multicastRpc
        if (!world.isServer || identity.netRole !== NetRole.Authority) {
            return undefined;
        }

        if (instance.compIndex >= 0 && rpcMeta.rpcIndex >= 0 && identity.netId > 0) {
            const serverDriver = driver as ServerNetDriver;
            if (rpcMeta.reliable) {
                serverDriver.queueReliableRpc(
                    identity.netId,
                    'multicast',
                    instance.compIndex,
                    rpcMeta.rpcIndex,
                    args
                );
            } else {
                serverDriver.queueUnreliableRpc(
                    identity.netId,
                    'multicast',
                    instance.compIndex,
                    rpcMeta.rpcIndex,
                    args
                );
            }
        }

        // Execute locally on server as well (DedicatedServer methods guard VFX via `if (this.isDedicatedServer) return`)
        return originalMethod.apply(instance, args);
    };
}

// Automatically wire RPC routing when Layer 3 is loaded.
installCocosRpcInterceptor();
