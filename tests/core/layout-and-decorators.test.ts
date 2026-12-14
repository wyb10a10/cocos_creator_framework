import test from 'node:test';
import assert from 'node:assert/strict';
import {
    netClass,
    replicated,
    serverRpc,
    clientRpc,
    multicastRpc,
    RpcInterceptor,
} from '../../assets/Script/sync/core/Decorators';
import {
    ContainerKind,
    RepCond,
    RpcPolicy,
    RpcType,
    isSimpleType,
} from '../../assets/Script/sync/core/Types';
import { ClassRepLayout, NetClassRegistry } from '../../assets/Script/sync/core/ClassRepLayout';
import { TypeRegistry } from '../../assets/Script/sync/core/TypeRegistry';

test('Babel initializer is NOT invoked at decoration time and inheritance propIndex is deterministic', () => {
    let initCalls = 0;

    class BaseActor {
        @replicated()
        public zProp: number = 1;

        @replicated({ cond: RepCond.OwnerOnly })
        public aProp: number = 2;
    }

    @netClass('TestSubActor')
    class SubActor extends BaseActor {
        @replicated({ container: ContainerKind.Array, elementType: Number })
        public items: number[] = [];

        @serverRpc({ reliable: true })
        public fire(_x: number): number {
            return _x * 2;
        }
    }

    const fakeDesc: any = {
        enumerable: true,
        configurable: true,
        writable: true,
        initializer: () => {
            initCalls++;
            return [];
        },
    };
    replicated({ container: ContainerKind.Array, elementType: Number })(
        SubActor.prototype,
        'babelField',
        fakeDesc
    );

    const layout = NetClassRegistry.getLayout(SubActor)!.finalize();
    assert.equal(initCalls, 0);
    assert.deepEqual(
        layout.getProps().map((p) => p.name),
        ['aProp', 'zProp', 'babelField', 'items']
    );
    assert.deepEqual(
        layout.getProps().map((p) => p.propIndex),
        [0, 1, 2, 3]
    );
    assert.equal(layout.getRpcs().length, 1);
    assert.equal(layout.getRpcs()[0].methodName, 'fire');
    assert.equal(layout.getRpcs()[0].rpcIndex, 0);
    assert.equal(layout.getRpcs()[0].rpcType, RpcType.Server);
    assert.equal(layout.getRpcs()[0].reliable, true);
    assert.equal(layout.getRpcs()[0].policy, RpcPolicy.OwnerOnly);

    // schemaHash is a deterministic unsigned 32-bit integer
    assert.equal(Number.isInteger(layout.schemaHash), true);
    assert.equal(layout.schemaHash >= 0 && layout.schemaHash <= 0xffffffff, true);
});

test('tsc 2-arg and Babel 3-arg decorators produce identical PropMeta and schemaHash', () => {
    @netClass('DualCompilerA')
    class ModelA {
        public hp: number = 100;
        public tags: string[] = [];
    }
    replicated({ onRep: 'onHp' })(ModelA.prototype, 'hp');
    replicated({ container: ContainerKind.Array, elementType: String })(ModelA.prototype, 'tags');

    @netClass('DualCompilerB')
    class ModelB {
        public hp: number = 100;
        public tags: string[] = [];
    }
    let babelInitCalled = false;
    replicated({ onRep: 'onHp' })(ModelB.prototype, 'hp', {
        initializer: () => {
            babelInitCalled = true;
            return 100;
        },
    } as any);
    replicated({ container: ContainerKind.Array, elementType: String })(ModelB.prototype, 'tags', {
        initializer: () => {
            babelInitCalled = true;
            return [];
        },
    } as any);

    const layoutA = NetClassRegistry.getLayout(ModelA)!.finalize();
    const layoutB = NetClassRegistry.getLayout(ModelB)!.finalize();
    assert.equal(babelInitCalled, false);
    assert.deepEqual(layoutA.getProps(), layoutB.getProps());

    // Standalone layouts with identical tag produce identical schemaHash
    const manualA = new ClassRepLayout('SameTag', ModelA).finalize();
    const manualB = new ClassRepLayout('SameTag', ModelB).finalize();
    assert.equal(manualA.schemaHash, manualB.schemaHash);
});

test('finalize throws when container omits elementType, exceeds 255 props/rpcs, or duplicate netClass tag', () => {
    @netClass('MissingElementType')
    class BadContainer {
        @replicated({ container: ContainerKind.Array })
        public arr: number[] = [];
    }
    try {
        assert.throws(() => {
            NetClassRegistry.getLayout(BadContainer)!.finalize();
        }, /elementType/);

        // Duplicate tag on different class must throw
        assert.throws(() => {
            @netClass('MissingElementType')
            class AnotherClass {}
            void AnotherClass;
        }, /Duplicate/);
    } finally {
        NetClassRegistry.unregisterClass('MissingElementType');
    }

    // > 255 props must throw
    class HugeProps {}
    const hugePropLayout = new ClassRepLayout('HugeProps', HugeProps);
    for (let i = 0; i < 256; i++) {
        hugePropLayout.registerProp(`p${i}`, {});
    }
    assert.throws(() => hugePropLayout.finalize(), /255/);

    // > 255 rpcs must throw
    class HugeRpcs {}
    const hugeRpcLayout = new ClassRepLayout('HugeRpcs', HugeRpcs);
    for (let i = 0; i < 256; i++) {
        hugeRpcLayout.registerRpc(`r${i}`, RpcType.Server, {});
    }
    assert.throws(() => hugeRpcLayout.finalize(), /255/);

    // Global schema hash works deterministically on valid registered classes
    const h1 = NetClassRegistry.computeGlobalSchemaHash();
    const h2 = NetClassRegistry.computeGlobalSchemaHash();
    assert.equal(h1, h2);
    assert.equal(h1 >= 0 && h1 <= 0xffffffff, true);
});

test('RPC decorators forward to RpcInterceptor and fallback cleanly when unbound', () => {
    const log: string[] = [];

    @netClass('RpcDemo')
    class RpcDemo {
        @serverRpc({ reliable: true, policy: RpcPolicy.AnyClient, maxRateHz: 10 })
        public onShoot(dmg: number): number {
            log.push(`body:server:${dmg}`);
            return dmg + 1;
        }

        @clientRpc({ reliable: false })
        public onNotify(msg: string): void {
            log.push(`body:client:${msg}`);
        }

        @multicastRpc({ reliable: true })
        public onFx(id: number): void {
            log.push(`body:multicast:${id}`);
        }
    }

    const demo = new RpcDemo();
    assert.equal(demo.onShoot(5), 6);
    demo.onNotify('hi');
    demo.onFx(9);
    assert.deepEqual(log, ['body:server:5', 'body:client:hi', 'body:multicast:9']);

    const origServer = RpcInterceptor.dispatchServerRpc;
    const intercepted: string[] = [];
    try {
        RpcInterceptor.dispatchServerRpc = (_inst, meta, args, orig) => {
            intercepted.push(`${meta.methodName}:${meta.rpcIndex}:${meta.policy}:${args[0]}`);
            return orig.apply(_inst, args);
        };
        assert.equal(demo.onShoot(10), 11);
        assert.deepEqual(intercepted, ['onShoot:2:AnyClient:10']);
    } finally {
        RpcInterceptor.dispatchServerRpc = origServer;
    }
});

test('TypeRegistry registers and resolves custom factories and isSimpleType classifies primitives', () => {
    assert.equal(isSimpleType(0), true);
    assert.equal(isSimpleType(false), true);
    assert.equal(isSimpleType(''), true);
    assert.equal(isSimpleType(null), true);
    assert.equal(isSimpleType(undefined), true);
    assert.equal(isSimpleType(10n), true);
    assert.equal(isSimpleType({}), false);
    assert.equal(isSimpleType([]), false);

    class CustomVec {
        constructor(public x: number) {}
    }
    const registry = new TypeRegistry();
    const fakeRep: any = { tag: 'vec' };
    registry.register(CustomVec, () => fakeRep);
    assert.equal(registry.has(CustomVec), true);
    assert.equal(registry.createCustom(new CustomVec(1)), fakeRep);
    assert.equal(registry.createCustom({}), null);
    assert.equal(registry.createCustom(42), null);
});
