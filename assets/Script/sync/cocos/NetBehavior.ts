/**
 * Layer 3 (sync/cocos) 网络同步玩法行为基类，
 * 提供角色状态查询与 @serverRpc / @clientRpc / @multicastRpc 自动路由能力（Spec §7.3）。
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

/** 用于识别 NetIdentity（及 NodeSync 等子类）的共享 Symbol，避免运行时循环依赖 */
export const NET_IDENTITY_MARKER = Symbol.for('sync.cocos.NetIdentity');

export function isNetIdentityComponent(comp: unknown): comp is NetIdentity {
    return Boolean(comp && typeof comp === 'object' && (comp as any)[NET_IDENTITY_MARKER] === true);
}

export abstract class NetBehavior extends Component {
    /**
     * 可选的显式确定性槽位编号，用于消歧同一节点上的多个组件。
     * 负值（-1）表示使用自动确定性排序。
     */
    @property
    public netSlot: number = -1;

    private _netIdentity: NetIdentity | null = null;
    private _compIndex: number = -1;

    /** @internal 由 EntityReplicator / NetIdentity 在 Bound 阶段调用绑定 */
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

    /** 当实体从 Bound 进入 Active 且初始绑定就绪后回调 */
    public onNetStart(): void {}

    /** 当实体在客户端上的 NetRole 发生变化时回调（例如动态 setOwner） */
    public onRoleChanged(_newRole: NetRole, _oldRole: NetRole): void {}
}

let rpcInterceptorInstalled = false;

/**
 * 挂载 sync/core 的 RpcInterceptor 钩子，使 NetBehavior 上调用
 * @serverRpc / @clientRpc / @multicastRpc 时透明路由至 ClientNetDriver / ServerNetDriver。
 * 非 NetBehavior 或未绑定网络的独立实例则直接回退为本地方法调用。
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

        // 服务端 / ListenServer 权威端直接执行原方法
        if (identity.netRole === NetRole.Authority) {
            return originalMethod.apply(instance, args);
        }

        // 客户端侧：上行发送前先校验 RPC 权限策略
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

        // 仅权威服务端允许下发 @clientRpc
        if (!world.isServer || identity.netRole !== NetRole.Authority) {
            return undefined;
        }

        // ListenServer 房主本地归属（ownerConnId === 0）：直接在本地执行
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

        // 仅权威服务端允许下发 @multicastRpc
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

        // 同时在服务端本地执行（DedicatedServer 下的表现逻辑可通过 `if (this.isDedicatedServer) return` 跳过）
        return originalMethod.apply(instance, args);
    };
}

// 加载 Layer 3 时自动挂载 RPC 路由拦截器
installCocosRpcInterceptor();
