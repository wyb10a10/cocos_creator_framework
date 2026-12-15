import { Constructor, IReplicator, ReplicatedPropOption } from './Types';

export type TypeReplicatorFactory = (target: any, opt?: ReplicatedPropOption) => IReplicator;

/**
 * 可插拔的自定义值类型/结构体同步器注册表（如 Cocos 的 Vec3/Quat/Color 适配器）
 * 保持 sync/core 完全不依赖具体引擎
 */
export class TypeRegistry {
    private readonly factories = new Map<Function, TypeReplicatorFactory>();

    public register<T>(ctor: Constructor<T> | Function, factory: TypeReplicatorFactory): void {
        this.factories.set(ctor, factory);
    }

    public unregister(ctor: Function): void {
        this.factories.delete(ctor);
    }

    public has(ctor: Function): boolean {
        return this.factories.has(ctor);
    }

    public getFactory(ctor: Function): TypeReplicatorFactory | undefined {
        return this.factories.get(ctor);
    }

    public createCustom(target: any, opt?: ReplicatedPropOption): IReplicator | null {
        if (target === null || target === undefined || typeof target !== 'object') {
            return null;
        }
        let proto = Object.getPrototypeOf(target);
        while (proto && proto !== Object.prototype) {
            const ctor = proto.constructor;
            if (typeof ctor === 'function') {
                const factory = this.factories.get(ctor);
                if (factory) {
                    return factory(target, opt);
                }
            }
            proto = Object.getPrototypeOf(proto);
        }
        return null;
    }
}

export const globalTypeRegistry = new TypeRegistry();
