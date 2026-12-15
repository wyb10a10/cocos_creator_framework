import { NetClassRegistry, RpcMeta } from './ClassRepLayout';
import { ReplicatedPropOption, RpcOption, RpcPolicy, RpcType } from './Types';

export type RpcDispatchFn = (
    instance: any,
    rpcMeta: RpcMeta,
    args: any[],
    originalMethod: (...args: any[]) => any
) => any;

/**
 * 可插拔的静态 RPC 拦截钩子
 * Layer 3 (sync/cocos) 会将其绑定到 NetIdentity/NetDriver；
 * 未绑定时（如独立单元测试环境）直接执行原始方法。
 */
export const RpcInterceptor: {
    dispatchServerRpc: RpcDispatchFn;
    dispatchClientRpc: RpcDispatchFn;
    dispatchMulticastRpc: RpcDispatchFn;
} = {
    dispatchServerRpc(instance, _rpcMeta, args, originalMethod) {
        return originalMethod.apply(instance, args);
    },
    dispatchClientRpc(instance, _rpcMeta, args, originalMethod) {
        return originalMethod.apply(instance, args);
    },
    dispatchMulticastRpc(instance, _rpcMeta, args, originalMethod) {
        return originalMethod.apply(instance, args);
    },
};

export const RAW_RPC_METHOD_SYMBOL = Symbol.for('sync.core.rawRpcMethod');

/**
 * 在实例上直接调用未被包装的原始 RPC 方法，
 * 避免再次触发出站 RpcInterceptor 路由。
 */
export function invokeRawRpcMethod(instance: any, methodName: string, args: any[]): any {
    const fn = instance?.[methodName];
    if (typeof fn !== 'function') {
        throw new Error(`RPC method "${methodName}" not found on instance`);
    }
    const raw: ((...a: any[]) => any) = fn[RAW_RPC_METHOD_SYMBOL] ?? fn;
    return raw.apply(instance, args);
}

/**
 * 为类注册稳定且抗代码混淆的网络类标签，用于属性同步与 RPC schema 哈希计算。
 */
export function netClass(tag: string) {
    return function <T extends Function>(target: T): T {
        NetClassRegistry.registerClass(tag, target);
        return target;
    };
}

/**
 * 兼容双编译器的属性装饰器（标准 tsc 2 参数与 Cocos Babel 3 参数）
 * 装饰期绝不调用 descriptor.initializer，也不在原型上缓存可变默认值。
 */
export function replicated(opt: ReplicatedPropOption = {}) {
    return function (
        target: any,
        propertyKey: string | symbol,
        _descriptor?: PropertyDescriptor & { initializer?: () => any }
    ): void {
        if (!target || typeof target.constructor !== 'function') {
            throw new Error(`@replicated must be applied to an instance property ("${String(propertyKey)}")`);
        }
        NetClassRegistry.recordDraftProp(target.constructor, String(propertyKey), opt);
    };
}

function createRpcDecorator(rpcType: RpcType, opt: RpcOption = {}) {
    return function (
        target: any,
        propertyKey: string | symbol,
        descriptor?: PropertyDescriptor
    ): PropertyDescriptor | void {
        if (!target || typeof target.constructor !== 'function') {
            throw new Error(`RPC decorator must be applied to an instance method ("${String(propertyKey)}")`);
        }
        const methodName = String(propertyKey);
        const ctor = target.constructor;
        NetClassRegistry.recordDraftRpc(ctor, methodName, rpcType, opt);

        const desc = descriptor ?? Object.getOwnPropertyDescriptor(target, propertyKey);
        if (!desc || typeof desc.value !== 'function') {
            return descriptor;
        }
        const originalMethod: (...args: any[]) => any = desc.value;

        const fallbackMeta: RpcMeta = {
            rpcIndex: -1,
            methodName,
            rpcType,
            reliable: opt.reliable ?? true,
            policy: opt.policy ?? RpcPolicy.OwnerOnly,
            maxRateHz: opt.maxRateHz,
        };

        const wrapped = function (this: any, ...args: any[]) {
            const layout = this?.constructor ? NetClassRegistry.resolveLayout(this.constructor) : undefined;
            const meta = layout?.getRpcByName(methodName) ?? fallbackMeta;
            switch (rpcType) {
                case RpcType.Server:
                    return RpcInterceptor.dispatchServerRpc(this, meta, args, originalMethod);
                case RpcType.Client:
                    return RpcInterceptor.dispatchClientRpc(this, meta, args, originalMethod);
                case RpcType.Multicast:
                    return RpcInterceptor.dispatchMulticastRpc(this, meta, args, originalMethod);
                default:
                    return originalMethod.apply(this, args);
            }
        };

        (wrapped as any)[RAW_RPC_METHOD_SYMBOL] = originalMethod;
        desc.value = wrapped;
        return desc;
    };
}

export function serverRpc(opt: RpcOption = {}) {
    return createRpcDecorator(RpcType.Server, opt);
}

export function clientRpc(opt: RpcOption = {}) {
    return createRpcDecorator(RpcType.Client, opt);
}

export function multicastRpc(opt: RpcOption = {}) {
    return createRpcDecorator(RpcType.Multicast, opt);
}
