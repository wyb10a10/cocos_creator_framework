/**
 * 网络同步基础工具与 v2 门面导出
 *
 * - 新代码推荐直接从本模块或 `./core`、`./driver`、`./cocos` 导入：
 *   `replicated`, `netClass`, `serverRpc`, `clientRpc`, `multicastRpc`, `RepCond`, `ContainerKind`
 * - 保留存量 `getReplicator` / `replicatedClass` / `isEqual` / `customRandom` 兼容壳，
 *   确保旧示例（如 SyncExmaple.ts）继续编译与运行。
 */

import ReplicateMark, { getReplicateMark, ObjectReplicatedOption, ReplicatedOption } from './ReplicateMark';
import { createReplicator } from './ReplicatorFactory';
import {
    clientRpc,
    multicastRpc,
    netClass,
    replicated as coreReplicated,
    serverRpc,
} from './core/Decorators';
import { ClassRepLayout, NetClassRegistry } from './core/ClassRepLayout';
import { globalTypeRegistry, TypeRegistry } from './core/TypeRegistry';
import {
    ContainerKind,
    RepCond,
    ReplicatedPropOption,
    RpcPolicy,
    RpcType,
    SendReliability,
} from './core/Types';

export {
    netClass,
    serverRpc,
    clientRpc,
    multicastRpc,
    RepCond,
    ContainerKind,
    RpcPolicy,
    RpcType,
    SendReliability,
    ClassRepLayout,
    NetClassRegistry,
    TypeRegistry,
    globalTypeRegistry,
};

/** 属性变化回调（存量兼容类型） */
export type ReplicateNotify = (target: any, key: string, value: any) => boolean;
export type Consturctor<T> = {
    [x: string]: any;
    new (...args: any[]): T;
};

export const REPLICATE_OBJECT_INDEX = '__repObj__';
export const REPLICATOR_INDEX = '__RI__';

/** 是否支持装饰器的Setter设置 */
export const IsSupportGetSet = true;

export type SimpleType = number | string | boolean | bigint;

export function isSimpleType(obj: any): boolean {
    return (
        typeof obj === 'number' ||
        typeof obj === 'string' ||
        typeof obj === 'boolean' ||
        typeof obj === 'bigint'
    );
}

export function getConsturctor<T>(obj: T): Consturctor<T> {
    return Object.getPrototypeOf(obj).constructor as Consturctor<T>;
}

/**
 * 查询对象的 Replicator，检查对象的 target.__RI__ 字段（存量兼容入口）。
 */
export function getReplicator(
    target: any,
    autoCreator: boolean = false,
    mark?: ReplicateMark
): IReplicator | null {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) {
        return null;
    }
    let ret: IReplicator | null = target[REPLICATOR_INDEX] ?? null;
    if (!ret && autoCreator) {
        if (!mark) {
            mark = getReplicateMark(target.constructor, false);
            if (mark && !mark.init) {
                mark.initMark(target);
            }
        }
        ret = createReplicator(target, mark);
        if (ret) {
            Object.defineProperty(target, REPLICATOR_INDEX, {
                value: ret,
                enumerable: false,
                writable: false,
                configurable: true,
            });
        }
    }
    return ret;
}

function isLegacyReplicatedOption(opt: any): opt is ReplicatedOption {
    return Boolean(opt && typeof opt === 'object' && typeof opt.Name === 'string');
}

/**
 * 属性同步装饰器（v2 优先，同时兼容旧 ReplicatedOption 签名）。
 * 严禁在装饰期调用 Babel descriptor.initializer()。
 */
export function replicated(option?: ReplicatedPropOption | ReplicatedOption) {
    if (isLegacyReplicatedOption(option)) {
        const coreOpt: ReplicatedPropOption = {
            setter: option.Setter,
            cond: option.Condiction as RepCond | undefined,
        };
        const coreDec = coreReplicated(coreOpt);
        return (target: any, propertyKey: string | symbol, descriptor?: PropertyDescriptor) => {
            coreDec(target, propertyKey, descriptor as any);
            const cls = target?.constructor ?? target;
            const markObj = getReplicateMark(cls, true);
            markObj?.addMark(String(propertyKey), undefined, option);
        };
    }
    return coreReplicated(option);
}

/**
 * 存量类同步装饰器（保留兼容）。
 */
export function replicatedClass<T extends Consturctor<T>>(option?: ObjectReplicatedOption) {
    return (target: T) => {
        getReplicateMark(target, true, option);
    };
}

export interface ReplicateProperty {
    changed?: boolean;
    version: number;
    data: any;
    setter?: string;
}

/**
 * 存量属性同步器接口，保留给旧示例与遗留代码兼容。
 */
export interface IReplicator {
    genDiff(fromVersion: number, toVersion: number): any;
    applyDiff(diff: any): void;
    getVersion(): number;
    getTarget(): any;
    setTarget(target: any): void;
}

export function isEqual(obj1: any, obj2: any): boolean {
    if (Object.is(obj1, obj2)) {
        return true;
    }

    if (typeof obj1 !== typeof obj2) {
        return false;
    }

    if (obj1 == null && obj2 == null) {
        return true;
    }

    if (obj1 == null || obj2 == null) {
        return false;
    }

    if (obj1 instanceof Set && obj2 instanceof Set) {
        if (obj1.size !== obj2.size) {
            return false;
        }
        for (const item of obj1) {
            if (!obj2.has(item)) {
                return false;
            }
        }
        return true;
    }

    if (obj1 instanceof Map && obj2 instanceof Map) {
        if (obj1.size !== obj2.size) {
            return false;
        }
        for (const [key, value] of obj1) {
            if (!obj2.has(key) || !isEqual(value, obj2.get(key))) {
                return false;
            }
        }
        return true;
    }

    if (typeof obj1 !== 'object' && typeof obj2 !== 'object') {
        return obj1 === obj2;
    }

    if (Array.isArray(obj1) && Array.isArray(obj2)) {
        if (obj1.length !== obj2.length) {
            return false;
        }
        for (let i = 0; i < obj1.length; i++) {
            if (!isEqual(obj1[i], obj2[i])) {
                return false;
            }
        }
        return true;
    }

    const keys1 = Object.keys(obj1);
    const keys2 = Object.keys(obj2);

    if (keys1.length !== keys2.length) {
        return false;
    }

    for (const key of keys1) {
        if (keys2.indexOf(key) === -1 || !isEqual(obj1[key], obj2[key])) {
            return false;
        }
    }

    return true;
}

let currentSeed = Date.now();

export function customRandom(): number {
    const a = 1664525;
    const c = 1013904223;
    const m = 2 ** 32;
    currentSeed = (a * currentSeed + c) % m;
    return currentSeed / m;
}
