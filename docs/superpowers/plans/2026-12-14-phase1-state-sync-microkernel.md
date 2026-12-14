# Phase 1: UE-Style State Sync Microkernel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建阶段 1 四层解耦状态同步微内核（`sync/core`、`sync/driver`、`sync/cocos` 及双世界 PIE 联调示例），修复存量 7 处复制器缺陷并跑通全套 CLI 自动化测试。

**Architecture:** 按单向依赖划分为零引擎依赖的数据内核层（`sync/core`，实现 `captureChanges` 单次写与 `buildFullSnapshot / buildDiff` 多连接只读分离、硬窗口历史裁剪 GC 与 JSON/Binary 双 Codec）、零引擎依赖的网络驱动与通道层（`sync/driver`，实现可靠控制流与不可靠状态流分离、`SentPacketRecord` 32 位位图 ACK、`spawnEpoch` 代际锁及 `Spawning -> Bound -> Active` 两阶段引用屏障），以及 Cocos 引擎桥接层（`sync/cocos`，实现 `NetIdentity`、`NetBehavior`、`NetRole` 三态权限与保序 RPC）。

**Tech Stack:** TypeScript 4.x/5.x (`experimentalDecorators: true`), Cocos Creator 3.7.3+, Node.js v22+ built-in test runner (`node --test` & `node:assert/strict`), `ws` 8.17+.

**Spec:** `docs/superpowers/specs/2026-12-13-ue-style-state-sync-architecture-design.md`

## Global Constraints

- **单向分层零引擎反向依赖**：`assets/Script/sync/core/**` 与 `assets/Script/sync/driver/**` 严禁出现任何 `import ... from 'cc'`，`npx tsc -p tsconfig.core.json --noEmit`（不配置 `cc` 路径映射）必须零报错通过。
- **双端装饰器兼容**：`@netClass`、`@replicated`、`@serverRpc`、`@clientRpc`、`@multicastRpc` 必须同时兼容 Cocos Babel 三参数装饰器（含 `descriptor.initializer`）与标准 `tsc` 两参数装饰器（`descriptor === undefined`），严禁在类原型上缓存共享可变默认引用。
- **显式容器 Schema 与非空保证**：容器属性必须显式声明 `container` 与 `elementType`，即使初始值为空数组 `[]`、空 `Set` 或空 `Map`，也必须立即创建对应容器 Replicator，严禁返回 `null`。
- **读写分离与左开右闭区间不变量**：`captureChanges(currentVersion)` 是唯一更新复制器快照与版本号的入口；`buildDiff(fromVersion, toVersion, ctx)` 必须是零状态副作用的纯函数，且统一采用 `changeVersion > fromVersion && changeVersion <= toVersion`。
- **多实例零全局阻塞状态**：`NetWorld`、`ServerNetDriver`、`ClientNetDriver`、`PackageMap` 严禁使用阻塞同进程多世界运行的全局静态可变状态；单进程多世界自动支持 `worldOriginOffset = [worldIndex * 5000, 0, 0]` 空间隔离偏移。
- **确定性布局上限与握手强校验**：单个类的 `@replicated` 属性数 `<= 255`、RPC 数 `<= 255`，单个 `NetIdentity` 子树内同步组件数 `<= 255`；超限在 `finalize()` 时直接抛错失败，连接握手强制核对 `schemaHash`。
- **测试文件隔离于 `assets/` 之外**：所有 CLI 测试与 `cc` 桩文件统一放在仓库根目录 `tests/` 下，编译产物输出至已被 `.gitignore` 忽略的 `temp/test-dist/`，不污染 Cocos Creator 资源数据库与 `.meta` 文件。

## Review Focus

1. **合法假值标量（`0`, `false`, `""`, `-0`）与 `NaN` 变更检测**：数值从 `100 -> 0`、布尔从 `true -> false`、字符串从 `"a" -> ""` 时，增量返回值不得被 `if (diff)` 当作无变更吞没；属性值连续为 `NaN` 时 `!Object.is(NaN, NaN)` 必须判定为未变更，不得每帧刷脏包（已在 Task 3 锁定测试）。
2. **32 位 `ackPacketBitfield` 跨窗口跳变（`seqDelta >= 33`）与乱序旧包迟到**：JavaScript 位移 `1 << 32` 会模 32 回绕为 `1`；当连续丢包超过 32 个或收到滞后乱序包时，位图更新不得误置低位 bit、不得倒退最高 `ackPacketSeq`（已在 Task 7 锁定测试）。
3. **短命实体在客户端异步加载完成前同帧或紧邻帧销毁（`Spawn` 后立即 `Destroy`）及父实体缺失**：客户端不得残留孤儿实例、不得在已销毁通道上触发 `OnRep` 或 RPC，等待该父实体的子通道需安全中止或解绑而不抛空指针异常（已在 Task 9 锁定测试）。
4. **客户端上行畸形 RPC 载荷（`NaN`/`Infinity` 参数、超长字符串、越界 `compIndex`、业务方法内抛异常）**：服务端必须拦截非法参数并捕获隔离单个 RPC 的运行时异常，不得中断当前 `worldTick` 影响同房间其他连接（已在 Task 8 & Task 10 锁定测试）。
5. **同帧多属性关联读取与双向循环引用 `OnRep` 原子可见性**：当 `hp` 与 `maxHp` 同帧变更，或实体 A、B 互相持有 `NetEntityRef` 同包 `Spawn` 时，任一 `OnRep` 回调执行瞬间读到的关联属性与交叉实体引用必须全部就绪，不出现半旧值或“先 `null` 后真值”的双次通知（已在 Task 3 & Task 9 锁定测试）。

---

## File Structure Map

- **测试与构建门禁**
  - Modify: `.gitignore`, `package.json`
  - Create: `tsconfig.core.json`, `tsconfig.test.json`, `tests/mocks/cc-stub.ts`
- **Layer 1: `assets/Script/sync/core/`（零 `cc` 依赖）**
  - Create: `Types.ts` — `RepCond`, `RpcType`, `SendReliability`, `DiffFilterContext`, `ApplyContext`, `OnRepMeta`, `IReplicator`, `NetEntityRef` 接口与常量
  - Create: `TypeRegistry.ts` — 插件式自定义值/结构体复制器注册表（取代硬编码 `ReplicatorFactory`）
  - Create: `ClassRepLayout.ts` — 类级属性/RPC 确定性排序、`propIndex/rpcIndex` 分配（上限 255）与 FNV-1a `schemaHash` 计算
  - Create: `Decorators.ts` — 双端兼容 `@netClass`, `@replicated`, `@serverRpc`, `@clientRpc`, `@multicastRpc`
  - Create: `ObjectScannerReplicator.ts` — 扫描式对象复制器（读写分离、`!Object.is`、批量后置 `OnRep`、`NetEntityRef` 转换）
  - Create: `ObjectTriggerReplicator.ts` — Setter 触发式对象复制器（修复基础类型 `in` 崩溃，对齐读写分离接口）
  - Create: `containers/ArrayReplicators.ts` — `SimpleArrayReplicator`, `StructArrayReplicator`, `LinkArrayReplicator`（含 `bornVersion`、`ResetFull`、`pruneHistory`）
  - Create: `containers/SetMapReplicators.ts` — `SimpleSetReplicator`, `SimpleMapReplicator`, `ObjectMapReplicator`（修复 `getTarget()` 比较与空集合连发 `Clear`）
  - Create: `PacketTypes.ts` — `ReliableControlPacket`, `UnreliableStatePacket`, `ClientUpstreamPacket`, `HandshakePacket` 帧结构
  - Create: `codecs/JsonCodec.ts` & `codecs/BinaryCodec.ts` — 双模序列化器（含定点量化与解码字节上限保护）
  - Create: `index.ts` — Layer 1 统一导出
- **Layer 2: `assets/Script/sync/driver/`（零 `cc` 依赖）**
  - Create: `INetEntity.ts` — 引擎无关的 `INetEntity`, `INetEntitySpawner`, `NetMode`, `NetRole`, `SpawnEntityDesc`
  - Create: `SentPacketTracker.ts` — 64 槽环形包账本与 32 位移位安全的接收位图编解码器
  - Create: `PackageMap.ts` — 静态（`1..9999`）与动态（`10000+`）`NetGUID` 注册表及 `Bound` 阶段引用解析器
  - Create: `AoiPolicy.ts` — `IAoiPolicy`, `GlobalBroadcastAoiPolicy`, `Grid2DAoiPolicy`
  - Create: `ITransport.ts`, `LoopbackTransport.ts`, `WebSocketTransport.ts` — 虚拟时钟弱网模拟传输与 WS 高水位最新帧合并传输
  - Create: `NetWorld.ts` — 世界状态容器（`worldTick`, `serverTimeMs`, `worldOriginOffset`, 实体生命周期与 `setOwner`）
  - Create: `ServerNetDriver.ts` — 权威 Tick 流水线、连接通道表、硬窗口 GC、RPC 令牌桶限流与异常隔离
  - Create: `ClientActorChannel.ts` & `ClientNetDriver.ts` — `spawnEpoch` 代际保护与 `Spawning -> Bound -> Active` 屏障回放状态机
  - Create: `index.ts` — Layer 2 统一导出
- **Layer 3: `assets/Script/sync/cocos/` & 存量兼容/示例**
  - Create: `CocosTypeAdapters.ts` — `CCVec2Replicator`, `CCVec3Replicator`, `CCQuatReplicator`, `CCColorReplicator`（多连接安全）
  - Create: `EntityReplicator.ts` — 基于子节点序号路径 + `netClassTag` 的组件聚合复制器（遇子 `NetIdentity` 自动截断）
  - Create: `NetIdentity.ts`, `NetBehavior.ts`, `CocosPrefabSpawner.ts`, `index.ts`
  - Modify: `assets/Script/sync/SyncUtil.ts`, `assets/Script/sync/ReplicatorFactory.ts`, `assets/Script/sync/components/NodeSync.ts`, `assets/Script/example/sync/SyncCube.ts`, `assets/Script/example/sync/SyncUI.ts`

---

### Task 1: CLI 测试工程脚手架、零 `cc` 编译门禁与 `cc-stub` 桩

**Files:**
- Modify: `.gitignore`
- Modify: `package.json`
- Create: `tsconfig.core.json`
- Create: `tsconfig.test.json`
- Create: `tests/mocks/cc-stub.ts`
- Create: `tests/smoke.test.ts`

**Interfaces:**
- Produces:
  - npm scripts: `npm run check:core` (`tsc -p tsconfig.core.json --noEmit`), `npm test` (`rm -rf temp/test-dist && tsc -p tsconfig.test.json && node --test "temp/test-dist/tests/**/*.test.js"`)
  - `tests/mocks/cc-stub.ts` (mapped as `"cc"` in `tsconfig.test.json`): `Vec2`, `Vec3`, `Quat`, `Color`, `Component`, `Node`, `_decorator` (`ccclass`, `property`), `CCString`, `CCInteger`, `CCFloat`, `CCBoolean`, `Prefab`, `instantiate`

- [ ] **Step 1: 更新 `.gitignore` 与 `package.json` 并安装 `typescript`、`@types/node`**

在 `.gitignore` 末尾追加 `node_modules/`；在 `package.json` 中添加 `devDependencies: { "typescript": "^5.4.5", "@types/node": "^20.14.0" }` 及 `scripts`：
```json
"scripts": {
  "check:core": "tsc -p tsconfig.core.json --noEmit",
  "build:test": "tsc -p tsconfig.test.json",
  "test": "rm -rf temp/test-dist && tsc -p tsconfig.test.json && node --test temp/test-dist/tests"
}
```
执行 `npm install` 安装依赖。

- [ ] **Step 2: 创建 `tsconfig.core.json` 与 `tsconfig.test.json`**

`tsconfig.core.json` 启用 `strict: true`, `experimentalDecorators: true`, `useDefineForClassFields: false`, `target: "ES2020"`, `module: "CommonJS"`，`include: ["assets/Script/sync/core/**/*.ts", "assets/Script/sync/driver/**/*.ts"]`，**不配置任何 `cc` 路径映射**。
`tsconfig.test.json` 继承相同编译选项，`outDir: "temp/test-dist"`, `rootDir: "."`, `baseUrl: "."`, `paths: { "cc": ["tests/mocks/cc-stub.ts"] }`, `include: ["assets/Script/sync/core/**/*.ts", "assets/Script/sync/driver/**/*.ts", "assets/Script/sync/cocos/**/*.ts", "tests/**/*.ts"]`。

- [ ] **Step 3: 编写 `tests/mocks/cc-stub.ts` 与失败验证测试 `tests/smoke.test.ts`**

在 `tests/smoke.test.ts` 中测试 `Node` 父子挂载、`getComponents`、`Vec3.equals/clone/set` 以及 `@ccclass` / `@property` 装饰器：
```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, Component, Vec3, _decorator } from 'cc';

test('cc-stub supports Node hierarchy, Component attachment, and Vec3 ops', () => {
    const root = new Node('Root');
    const child = new Node('Child');
    root.addChild(child);
    assert.equal(child.parent, root);
    assert.equal(root.children.indexOf(child), 0);
    const v = new Vec3(1, 2, 3);
    assert.equal(v.equals(v.clone()), true);
});
```

- [ ] **Step 4: 运行测试验证脚手架通过**

Run: `npm test`
Expected: PASS (`1..1`, `pass 1`, `fail 0`)

- [ ] **Step 5: Commit**

```bash
git add .gitignore package.json package-lock.json tsconfig.core.json tsconfig.test.json tests/mocks/cc-stub.ts tests/smoke.test.ts
git commit -m "chore(sync): add CLI test harness, core no-cc gate, and cc-stub"
```

---

### Task 2: Layer 1 — 核心契约、`TypeRegistry`、`ClassRepLayout` 与双端兼容装饰器

**Files:**
- Create: `assets/Script/sync/core/Types.ts`
- Create: `assets/Script/sync/core/TypeRegistry.ts`
- Create: `assets/Script/sync/core/ClassRepLayout.ts`
- Create: `assets/Script/sync/core/Decorators.ts`
- Test: `tests/core/layout-and-decorators.test.ts`

**Interfaces:**
- Produces:
  - `Types.ts`: `RepCond`, `ContainerKind` (`Array | LinkArray | Set | Map`), `RpcType` (`Server | Client | Multicast`), `RpcPolicy` (`OwnerOnly | AnyClient`), `SendReliability`, `OnRepMeta` (`{ isInitial: boolean; isResetFull: boolean }`), `DiffFilterContext` (`{ isInitial: boolean; isOwner: boolean; resolveEntityToNetId?: (target: any) => number }`), `ApplyContext` (`{ isInitial: boolean; isResetFull?: boolean; pendingNotifies: Array<() => void>; bindNetIdToProperty?: (netId: number, assign: (obj: any) => void) => void }`), `ReplicatedPropOption`, `RpcOption`, `IReplicator`, `isSimpleType(v: unknown): boolean`, `NET_ENTITY_REF_MARKER`
  - `TypeRegistry.ts`: `TypeReplicatorFactory = (target: any, opt?: ReplicatedPropOption) => IReplicator`, `TypeRegistry` class (`register<T>(ctor: Constructor<T>, factory: TypeReplicatorFactory): void`, `createCustom(target: any, opt?: ReplicatedPropOption): IReplicator | null`, `has(ctor: Function): boolean`) + default `globalTypeRegistry`
  - `ClassRepLayout.ts`: `PropMeta` (`propIndex: number`, `name: string`, `cond: RepCond`, `onRep?: string`, `setter?: string`, `container?: ContainerKind`, `elementType?: Constructor<any>`, `precision?: number`, `isEntityRef?: boolean`), `RpcMeta` (`rpcIndex: number`, `methodName: string`, `rpcType: RpcType`, `reliable: boolean`, `policy: RpcPolicy`, `maxRateHz?: number`), `ClassRepLayout` (`registerProp(...)`, `registerRpc(...)`, `finalize(): this`, `getProps(): readonly PropMeta[]`, `getRpcs(): readonly RpcMeta[]`, `readonly schemaHash: number`, `readonly netClassTag: string`), `NetClassRegistry` (`registerClass(tag: string, ctor: Function): ClassRepLayout`, `getLayout(ctorOrTag: Function | string): ClassRepLayout | undefined`, `computeGlobalSchemaHash(): number`)
  - `Decorators.ts`: `netClass(tag: string)`, `replicated(opt?: ReplicatedPropOption)`, `serverRpc(opt?: RpcOption)`, `clientRpc(opt?: RpcOption)`, `multicastRpc(opt?: RpcOption)`

- [ ] **Step 1: 编写失败测试 `tests/core/layout-and-decorators.test.ts`**

覆盖以下精确断言：
1. 标准 `tsc` 两参数属性装饰器与模拟 Babel 三参数（带 `descriptor.initializer`）调用 `replicated()` 产出的 `PropMeta` 与 `schemaHash` 完全一致，且装饰期**不调用** `descriptor.initializer()`（避免原型共享实例污染）。
2. 子类继承父类时，`finalize()` 按 `父类深度优先 + 属性名字典序` 生成确定的 `propIndex: 0..N-1`，`schemaHash` 为确定性 FNV-1a 32 位无符号整数。
3. 声明 `container: ContainerKind.Array` 但未传 `elementType` 时，`finalize()` 抛出明确错误；属性数 `> 255` 或重复注册相同 `@netClass('Tag')` 到不同类时抛出错误。

```ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { netClass, replicated, serverRpc } from '../../assets/Script/sync/core/Decorators';
import { ContainerKind, RepCond } from '../../assets/Script/sync/core/Types';
import { NetClassRegistry } from '../../assets/Script/sync/core/ClassRepLayout';

test('Babel initializer is NOT invoked at decoration time and inheritance propIndex is deterministic', () => {
    let initCalls = 0;
    class BaseActor {
        @replicated() zProp: number = 1;
        @replicated({ cond: RepCond.OwnerOnly }) aProp: number = 2;
    }
    @netClass('TestSubActor')
    class SubActor extends BaseActor {
        @replicated({ container: ContainerKind.Array, elementType: Number }) items: number[] = [];
        @serverRpc({ reliable: true }) fire(_x: number) {}
    }
    const fakeDesc: any = { initializer: () => { initCalls++; return []; } };
    replicated({ container: ContainerKind.Array, elementType: Number })(SubActor.prototype, 'babelField', fakeDesc);

    const layout = NetClassRegistry.getLayout(SubActor)!.finalize();
    assert.equal(initCalls, 0);
    assert.deepEqual(layout.getProps().map(p => p.name), ['aProp', 'zProp', 'babelField', 'items']);
    assert.equal(layout.getRpcs()[0].methodName, 'fire');
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/core/Decorators'`)

- [ ] **Step 3: 实现 `Types.ts`、`TypeRegistry.ts`、`ClassRepLayout.ts` 与 `Decorators.ts`**

- `ClassRepLayout.finalize()` 沿原型链向上收集所有基类草稿属性（基类在前、子类在后，同层内部按 `name.localeCompare` 升序），校验 `container != null && !elementType` 报错，断言 `props.length <= 255` 与 `rpcs.length <= 255`，并用 FNV-1a 对 `netClassTag + propIndex:name:cond:container + rpcIndex:methodName:rpcType:reliable` 计算 32 位无符号 `schemaHash`。
- `Decorators.ts` 中 RPC 装饰器先只记录 `RpcMeta` 并通过可注入的静态钩子 `RpcInterceptor.dispatchServerRpc / dispatchClientRpc` 转发（若实例未绑定网络上下文则直接执行原方法，方便纯单机测试）。

- [ ] **Step 4: 运行单测与零 `cc` 门禁确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/core/Types.ts assets/Script/sync/core/TypeRegistry.ts assets/Script/sync/core/ClassRepLayout.ts assets/Script/sync/core/Decorators.ts tests/core/layout-and-decorators.test.ts
git commit -m "feat(sync-core): add core contracts, TypeRegistry, ClassRepLayout, and dual-compiler decorators"
```

---

### Task 3: Layer 1 — `ObjectScannerReplicator` 与 `ObjectTriggerReplicator`（读写分离、假值安全、批量 `OnRep`）

**Files:**
- Create: `assets/Script/sync/core/ObjectScannerReplicator.ts`
- Create: `assets/Script/sync/core/ObjectTriggerReplicator.ts`
- Test: `tests/core/object-replicators.test.ts`

**Interfaces:**
- Consumes: `IReplicator`, `ClassRepLayout`, `TypeRegistry`, `DiffFilterContext`, `ApplyContext`, `RepCond` from Task 2
- Produces:
  - `createPropertyReplicator(value: any, propMeta?: PropMeta, registry?: TypeRegistry): IReplicator | null`
  - `class ObjectScannerReplicator implements IReplicator` (`constructor(target: any, layout?: ClassRepLayout, registry?: TypeRegistry)`)
  - `class ObjectTriggerReplicator implements IReplicator` (`constructor(target: any, layout?: ClassRepLayout, registry?: TypeRegistry)`)

- [ ] **Step 1: 编写失败测试 `tests/core/object-replicators.test.ts`**

必须包含以下 5 组测试：
1. **多消费者只读幂等**：1 次 `captureChanges(1)` 后，连接 A (`from=0, isOwner=true`) 与连接 B (`from=0, isOwner=false`) 连续调用 `buildDiff` / `buildFullSnapshot`，`OwnerOnly` 字段仅出现在 A，`SkipOwner` 字段仅出现在 B，重复调用结果深度相等。
2. **Review Focus #1（假值与 `NaN`）**：字段从 `100 -> 0`、`true -> false`、`"hi" -> ""` 时 `buildDiff` 精确产出 `{ [propIndex]: 0 / false / "" }` 且客户端成功应用；字段初始为 `NaN`、下一帧仍为 `NaN` 时 `captureChanges` 返回 `false` 不刷脏包。
3. **Review Focus #5（批量 `OnRep` 原子可见性）**：`hp` 与 `maxHp` 同帧从 `(100, 100)` 变为 `(50, 200)`，`onRepHp(newVal, oldVal, meta)` 触发时读取 `this.maxHp` 必须已经是 `200`（而非 `100`），且 `oldVal === 100`, `meta.isInitial === false`。
4. **`ResetFull` 去重通知**：调用 `buildFullSnapshot` 应用于客户端时，仅值实际发生变化的字段触发 `OnRep`，值相同的字段不重复触发。
5. **存量 Bug 回归（`ObjectTriggerReplicator` 标量与普通子对象）**：对基础类型 `number/string` 触发变更并 `captureChanges + buildDiff` 不抛 `TypeError`。

```ts
test('falsy transitions (0, false, empty string) sync accurately and NaN does not stay permanently dirty', () => {
    @netClass('FalsyModel')
    class FalsyModel {
        @replicated() count: number = 10;
        @replicated() flag: boolean = true;
        @replicated() title: string = 'init';
        @replicated() weird: number = Number.NaN;
    }
    const src = new FalsyModel();
    const dst = new FalsyModel();
    const srcRep = new ObjectScannerReplicator(src);
    const dstRep = new ObjectScannerReplicator(dst);

    src.count = 0;
    src.flag = false;
    src.title = '';
    assert.equal(srcRep.captureChanges(1), true);
    const diff = srcRep.buildDiff(0, 1, { isInitial: false, isOwner: true });
    assert.notEqual(diff, null);
    const ctx = { isInitial: false, isResetFull: false, pendingNotifies: [] as Array<() => void> };
    dstRep.applyDiff(diff, ctx);
    assert.equal(dst.count, 0);
    assert.equal(dst.flag, false);
    assert.equal(dst.title, '');

    // Next tick with unchanged NaN must NOT be dirty
    assert.equal(srcRep.captureChanges(2), false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/core/ObjectScannerReplicator'`)

- [ ] **Step 3: 实现 `ObjectScannerReplicator.ts` 与 `ObjectTriggerReplicator.ts`**

- Diff payload 统一采用 `{ [propIndex: number]: encodedValue }` 对象（空则返回 `null`，绝不用 `false` 表示无变更，避免与布尔值 `false` 混淆）。
- 标量脏比较统一使用 `!Object.is(slot.snapshotValue, currentVal)`（若声明了 `precision`，先按 `Math.round(v / precision) * precision` 量化后再比较）。
- 若 `propMeta.isEntityRef` 为真：服务端通过 `ctx.resolveEntityToNetId(val)` 编码为整数 `netId`（`null -> 0`）；客户端通过 `ctx.bindNetIdToProperty(netId, resolved => ...)` 绑定引用。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/core/ObjectScannerReplicator.ts assets/Script/sync/core/ObjectTriggerReplicator.ts tests/core/object-replicators.test.ts
git commit -m "feat(sync-core): implement read/write-split ObjectScanner and ObjectTrigger with batched OnRep"
```

---

### Task 4: Layer 1 — 数组增量复制器家族（修复 `shrink->grow`、`bornVersion`、空数组与重复引用）

**Files:**
- Create: `assets/Script/sync/core/containers/ArrayReplicators.ts`
- Test: `tests/core/array-replicators.test.ts`

**Interfaces:**
- Consumes: `IReplicator`, `ClassRepLayout`, `ObjectScannerReplicator`, `TypeRegistry`, `DiffFilterContext`, `ApplyContext`
- Produces:
  - `enum ArrayOp { ResetFull = 0, SpliceLength = 1, SetElements = 2, BatchDelete = 3, BatchInsert = 4, BatchMove = 5, UpdateElements = 6 }`
  - `class SimpleArrayReplicator implements IReplicator`
  - `class StructArrayReplicator<T extends object> implements IReplicator` (`constructor(target: T[], elementCtor: Constructor<T>, registry?: TypeRegistry)`)
  - `class LinkArrayReplicator<T extends object> implements IReplicator` (`constructor(target: T[], elementCtor: Constructor<T>, registry?: TypeRegistry)`)

- [ ] **Step 1: 编写失败测试 `tests/core/array-replicators.test.ts`**

精确覆盖交叉 CR 查出的全部 4 个存量数组 Bug 及新 GC 要求：
1. **初始空数组 `[]` 追踪**：`items: Point[] = []` 构造复制器后执行 `items.push(new Point(3, 4))`，成功同步到客户端。
2. **`StructArrayReplicator` `shrink -> grow` 回归测试**：`[P0, P1]` -> Tick 1 `splice(1, 1)` -> Tick 2 `push(new Point(9, 9))`，客户端 `target[1]` 必须精确为 `(9, 9)` 且内部 `slots.length === target.length`。
3. **`LinkArrayReplicator` `bornVersion` 与不污染 `fromVersion` 回归测试**：Tick 1~5 无变化，Tick 6 在下标 `0` 插入 `new Point(7, 8)`（后方原有 `Point(1, 2)` 未变）；对 `ackVersion = 4` 的客户端调用 `buildDiff(4, 6)`，新元素 `(7, 8)` 完整同步，且未变化的后方老元素**不出现在 `UpdateElements` 中**；若推入重复对象引用 `[p, p]`，`captureChanges` 明确抛出 `Error('LinkArrayReplicator requires unique object references')`。
4. **3 客户端不同 Ack 频率 + 每 15 帧 `pruneHistory` + 中途 `buildFullSnapshot` 300 轮确定性种子 Fuzz 测试**：最终 3 个客户端数组与服务端 100% 深度相等，且历史队列长度 `<= maxWindow`。

```ts
test('StructArrayReplicator shrink then grow updates new element instead of stale zombie slot', () => {
    @netClass('ArrPoint')
    class ArrPoint {
        @replicated() x: number = 0;
        constructor(x = 0) { this.x = x; }
    }
    const src = [new ArrPoint(1), new ArrPoint(2)];
    const dst = [new ArrPoint(1), new ArrPoint(2)];
    const sRep = new StructArrayReplicator(src, ArrPoint);
    const dRep = new StructArrayReplicator(dst, ArrPoint);
    const filter = { isInitial: false, isOwner: true };
    const applyCtx = () => ({ isInitial: false, isResetFull: false, pendingNotifies: [] });

    src.splice(1, 1);
    sRep.captureChanges(1);
    dRep.applyDiff(sRep.buildDiff(0, 1, filter), applyCtx());
    assert.equal(dst.length, 1);

    src.push(new ArrPoint(99));
    sRep.captureChanges(2);
    dRep.applyDiff(sRep.buildDiff(1, 2, filter), applyCtx());
    assert.equal(dst.length, 2);
    assert.equal(dst[1].x, 99);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '.../containers/ArrayReplicators'`)

- [ ] **Step 3: 实现 `ArrayReplicators.ts` 并接入 `ObjectScannerReplicator` 的容器工厂分发**

关键算法约束：
- 每个子元素槽位记录 `{ bornVersion: number; rep: IReplicator }`。
- `LinkArrayReplicator.captureChanges(currentVer)` 检测重复引用（`seenSet.has(item)` 抛错），生成的删除下标统一按**降序**排列在 `BatchDelete` 中；新插入槽位 `bornVersion = currentVer`。
- `buildDiff(fromVer, toVer, ctx)` 为纯函数：若 `fromVer < earliestRetainedVersion`（因滞后超出历史裁剪点）则直接返回 `this.buildFullSnapshot(ctx)`；对每个元素单独计算 `if (slot.bornVersion > fromVer) fullSnap = slot.rep.buildFullSnapshot(ctx); else elemDiff = slot.rep.buildDiff(fromVer, toVer, ctx)`，严禁覆盖入参 `fromVer`。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/core/containers/ArrayReplicators.ts assets/Script/sync/core/ObjectScannerReplicator.ts tests/core/array-replicators.test.ts
git commit -m "feat(sync-core): add read/write-split array replicators with pruneHistory and bugfixes"
```

---

### Task 5: Layer 1 — Set 与 Map 复制器家族（修复 `getTarget()` 误判替换与空集合连发 `Clear`）

**Files:**
- Create: `assets/Script/sync/core/containers/SetMapReplicators.ts`
- Create: `assets/Script/sync/core/index.ts`
- Test: `tests/core/set-map-replicators.test.ts`

**Interfaces:**
- Consumes: `IReplicator`, `TypeRegistry`, `DiffFilterContext`, `ApplyContext`
- Produces:
  - `enum SetMapOp { ResetFull = 0, Clear = 1, Add = 2, Delete = 3, Update = 4 }`
  - `class SimpleSetReplicator implements IReplicator`
  - `class SimpleMapReplicator implements IReplicator`
  - `class ObjectMapReplicator<V extends object> implements IReplicator` (`constructor(target: Map<SimpleType, V>, valueCtor: Constructor<V>, registry?: TypeRegistry)`)

- [ ] **Step 1: 编写失败测试 `tests/core/set-map-replicators.test.ts`**

包含以下精确断言：
1. **`ObjectMapReplicator` 对象身份保持测试（修复 `HashReplicator.ts:373`）**：`map.set('hero', p1)` 同步后，客户端记录 `const refBefore = clientMap.get('hero')`；下一帧服务端只改 `p1.x = 42`（未替换 `p1` 实例），同步后 `assert.equal(clientMap.get('hero'), refBefore)`（必须是**同一个对象实例被增量更新**，绝不能被重新 `new` 替换！）且下一帧完全无变化时 `captureChanges` 返回 `false`。
2. **空集合静默测试（修复 `SetReplicator.ts:40`）**：初始为空 `new Set()` / `new Map()`，或清空一次后的后续连续 5 个 Tick，`captureChanges` 均返回 `false`，不重复产出 `Clear`。
3. **3 客户端异步 Ack + `pruneHistory` + `buildFullSnapshot` 300 轮随机种子 Fuzz 测试**。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '.../containers/SetMapReplicators'`)

- [ ] **Step 3: 实现 `SetMapReplicators.ts` 与 `sync/core/index.ts`**

- `ObjectMapReplicator` 内部维护 `entries: Map<SimpleType, { bornVersion: number; rep: IReplicator }>`，比较目标引用时严格使用 `entry.rep.getTarget() !== value`。
- 仅当 `this.target.size === 0 && this.entries.size > 0` 时才记录一条 `SetMapOp.Clear` 并清空内部镜像。
- 在 `ObjectScannerReplicator` 中连通 `ContainerKind.Set` 与 `ContainerKind.Map`（根据 `isSimpleType` 或 `elementType` 选择 `SimpleMapReplicator` / `ObjectMapReplicator`），并在 `sync/core/index.ts` 汇总导出。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/core/containers/SetMapReplicators.ts assets/Script/sync/core/ObjectScannerReplicator.ts assets/Script/sync/core/index.ts tests/core/set-map-replicators.test.ts
git commit -m "feat(sync-core): add Set and Map replicators with identity preservation and GC"
```

---

### Task 6: Layer 1 — 网络帧协议结构与双模序列化器（`JsonCodec` + `BinaryCodec`）

**Files:**
- Create: `assets/Script/sync/core/PacketTypes.ts`
- Create: `assets/Script/sync/core/codecs/JsonCodec.ts`
- Create: `assets/Script/sync/core/codecs/BinaryCodec.ts`
- Modify: `assets/Script/sync/core/index.ts`
- Test: `tests/core/codecs.test.ts`

**Interfaces:**
- Produces:
  - `PacketTypes.ts`: `enum PacketType { Handshake = 1, HandshakeAck = 2, ReliableControl = 3, UnreliableState = 4, ClientUpstream = 5 }`, `HandshakePacket`, `HandshakeAckPacket`, `ReliableControlPacket`, `UnreliableStatePacket`, `ClientUpstreamPacket`, `NetPacket` union (exact fields matching Spec §6.6)
  - `ICodec`: `readonly isBinary: boolean`, `readonly maxPacketBytes: number`, `encodePacket(pkt: NetPacket): string | Uint8Array`, `decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket`
  - `class JsonCodec implements ICodec` (`constructor(maxPacketBytes = 256 * 1024)`)
  - `class BinaryCodec implements ICodec` (`constructor(maxPacketBytes = 256 * 1024)`)

- [ ] **Step 1: 编写失败测试 `tests/core/codecs.test.ts`**

测试 `HandshakePacket`、`ReliableControlPacket`（含 `spawns`, `ownerChanges`, `fullResets`, `deactivates`, `destroys`, `reliableRpcs`）、`UnreliableStatePacket`（含 `packetSeq`, `channels`, 嵌套数组/负数/布尔 `false`/数字 `0`/`bigint`）以及 `ClientUpstreamPacket` 在 `JsonCodec` 与 `BinaryCodec` 下的往返无损解码，并断言超过 `maxPacketBytes` 的恶意包在 `decodePacket` 时直接抛错拒绝。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '.../PacketTypes'`)

- [ ] **Step 3: 实现 `PacketTypes.ts`、`JsonCodec.ts` 与 `BinaryCodec.ts`**

- `JsonCodec`: 支持 `bigint` 自定义 replacer/reviver 标记，入口先检查字节长度 `<= maxPacketBytes`。
- `BinaryCodec`: 基于可扩展 `Uint8Array` + `DataView`，头部 1 Byte `PacketType`，无符号整数采用 LEB128 VarInt，有符号整数采用 ZigZag VarInt，动态值采用 1 Byte Tag（`Null`, `False`, `True`, `VarInt`, `Float64`, `BigInt64`, `StringUTF8`, `Array`, `Uint8KeyObject`）紧凑二进制编码，解码时严格检查剩余边界与最大递归深度（`<= 16`）防畸形包爆栈。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/core/PacketTypes.ts assets/Script/sync/core/codecs/JsonCodec.ts assets/Script/sync/core/codecs/BinaryCodec.ts assets/Script/sync/core/index.ts tests/core/codecs.test.ts
git commit -m "feat(sync-core): add dual-stream wire packet types, JsonCodec, and compact BinaryCodec"
```

---

### Task 7: Layer 2 — 包级发送账本 `SentPacketTracker`、`PackageMap` 与 `ITransport`（`Loopback` & `WebSocket`）

**Files:**
- Create: `assets/Script/sync/driver/INetEntity.ts`
- Create: `assets/Script/sync/driver/SentPacketTracker.ts`
- Create: `assets/Script/sync/driver/PackageMap.ts`
- Create: `assets/Script/sync/driver/ITransport.ts`
- Create: `assets/Script/sync/driver/LoopbackTransport.ts`
- Create: `assets/Script/sync/driver/WebSocketTransport.ts`
- Test: `tests/driver/transport-and-ack.test.ts`

**Interfaces:**
- Consumes: `SendReliability`, `DiffFilterContext`, `ApplyContext`, `RpcMeta` from `sync/core`
- Produces:
  - `INetEntity.ts`: `NetMode`, `NetRole`, `INetEntity`, `SpawnEntityDesc`, `INetEntitySpawner`
  - `SentPacketTracker.ts`:
    - `DirtyEntityRecord = { netId: number; spawnEpoch: number; conditionEpoch: number; toVersion: number }`
    - `class OutgoingPacketLedger` (`recordSent(serverTick: number, dirtyEntities: DirtyEntityRecord[]): number /* packetSeq */`, `processAck(ackPacketSeq: number, ackBitfield: number): DirtyEntityRecord[] /* newly confirmed records */`)
    - `class IncomingSequenceWindow` (`observe(packetSeq: number): { isDuplicateOrTooOld: boolean; ackPacketSeq: number; ackPacketBitfield: number }`)
  - `PackageMap.ts`: `STATIC_NET_ID_MAX = 9999`, `DYNAMIC_NET_ID_START = 10000`, `class PackageMap` (`registerStatic(netId: number, entity: INetEntity): void`, `allocateDynamicId(): number`, `bindEntity(netId: number, entity: INetEntity): void`, `unbindEntity(netId: number): void`, `getEntity(netId: number): INetEntity | null`, `getNetId(entity: any): number`)
  - `ITransport.ts`: `ITransportServer`, `ITransportClient`, `NetworkSimConfig` (`{ latencyMs: number; jitterMs: number; packetLossRate: number; seed?: number }`)
  - `LoopbackTransport.ts`: `class LoopbackHub` (`constructor(simConfig?: Partial<NetworkSimConfig>)`, `createClient(): LoopbackTransportClient`, `readonly server: LoopbackTransportServer`, `advanceTime(deltaMs: number): void`, `setSimConfig(cfg: Partial<NetworkSimConfig>): void`)
  - `WebSocketTransport.ts`: `class WebSocketTransportServer`, `class WebSocketTransportClient` (with `highWaterMarkBytes = 64 * 1024` coalescing pending `UnreliableSequenced` payload when socket `bufferedAmount > highWaterMarkBytes`)

- [ ] **Step 1: 编写失败测试 `tests/driver/transport-and-ack.test.ts`**

包含以下关键断言：
1. **Spec P0-1 自愈账本验证**：发出 `seq=1`（含 Entity X `toVer=10`）丢包、发出 `seq=2`（不含 X）到达客户端；客户端 `IncomingSequenceWindow.observe(2)` 产出 `ackPacketSeq=2, ackPacketBitfield=0`；服务端 `processAck` 返回确认列表中**绝不包含 X**。
2. **Review Focus #2（32 位位移溢出与乱序迟到）**：`observe(1)` 后跳到 `observe(40)`（`delta = 39 >= 33`），`ackPacketBitfield` 必须为 `0`（绝不能因 JS `1 << 38` 回绕污染低位 bit！）；随后依次收到 `observe(42)` 和乱序迟到的 `observe(41)`，`ackPacketSeq` 保持 `42` 不倒退且 `bit 0`（代表 `42 - 1 = 41`）被精确置 `1`。
3. **`LoopbackHub` 虚拟时钟弱网模拟**：配置 `latencyMs: 50, packetLossRate: 0.5`，`ReliableOrdered` 消息 100% 保序送达，`UnreliableSequenced` 消息按确定性伪随机种子丢包且乱序旧包被滤除。

```ts
test('IncomingSequenceWindow handles seq jumps >= 33 without 32-bit shift wrap and sets bit for out-of-order arrival', () => {
    const win = new IncomingSequenceWindow();
    win.observe(1);
    const jump = win.observe(40);
    assert.equal(jump.ackPacketSeq, 40);
    assert.equal(jump.ackPacketBitfield, 0);

    win.observe(42); // gap at 41 -> bit 1 (for 40) is 1, bit 0 (for 41) is 0
    const late = win.observe(41);
    assert.equal(late.ackPacketSeq, 42);
    assert.equal((late.ackPacketBitfield & 0b11), 0b11); // both 41 (bit 0) and 40 (bit 1) confirmed
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/driver/SentPacketTracker'`)

- [ ] **Step 3: 实现 `INetEntity.ts`、`SentPacketTracker.ts`、`PackageMap.ts`、`ITransport.ts`、`LoopbackTransport.ts` 与 `WebSocketTransport.ts`**

在 `SentPacketTracker.ts` 中处理位移时必须显式判断：`if (delta >= 33) { this.bitfield = 0; } else if (delta === 32) { this.bitfield = (1 << 31) >>> 0; } else { this.bitfield = (((this.bitfield << delta) | (1 << (delta - 1))) >>> 0); }`，彻底消灭 JS 32 位移位模回绕陷阱；所有位运算结果加 `>>> 0` 保持无符号 `uint32`。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/driver/INetEntity.ts assets/Script/sync/driver/SentPacketTracker.ts assets/Script/sync/driver/PackageMap.ts assets/Script/sync/driver/ITransport.ts assets/Script/sync/driver/LoopbackTransport.ts assets/Script/sync/driver/WebSocketTransport.ts tests/driver/transport-and-ack.test.ts
git commit -m "feat(sync-driver): add wrap-safe SentPacketTracker, PackageMap, LoopbackHub, and WebSocketTransport"
```

---

### Task 8: Layer 2 — `NetWorld`、`AoiPolicy` 与 `ServerNetDriver`（双流分发、动态 `setOwner`、硬窗口 GC 与 RPC 限流隔离）

**Files:**
- Create: `assets/Script/sync/driver/AoiPolicy.ts`
- Create: `assets/Script/sync/driver/NetWorld.ts`
- Create: `assets/Script/sync/driver/ServerNetDriver.ts`
- Test: `tests/driver/server-driver.test.ts`

**Interfaces:**
- Consumes: `INetEntity`, `PackageMap`, `OutgoingPacketLedger`, `ITransportServer`, `ICodec`, `NetClassRegistry`
- Produces:
  - `AoiPolicy.ts`: `interface IAoiPolicy { gatherRelevantEntities(connId: number, allEntities: Iterable<INetEntity>): Set<INetEntity> }`, `class GlobalBroadcastAoiPolicy implements IAoiPolicy`, `class Grid2DAoiPolicy implements IAoiPolicy`
  - `NetWorld.ts`: `class NetWorld` (`constructor(opts: { mode: NetMode; worldIndex?: number; worldSpacing?: number })`, `readonly worldOriginOffset: [number, number, number]`, `worldTick: number`, `serverTimeMs: number`, `readonly packageMap: PackageMap`, `registerStaticEntity(netId: number, entity: INetEntity): void`, `spawnServerEntity(entity: INetEntity, opts?: { ownerConnId?: number; parentNetId?: number }): number`, `destroyServerEntity(netId: number): void`, `setOwner(netId: number, newOwnerConnId: number): void`)
  - `ServerNetDriver.ts`: `ServerDriverOptions` (`{ codec?: ICodec; aoiPolicy?: IAoiPolicy; maxHistoryTicks?: number; gcIntervalTicks?: number; maxRpcsPerSec?: number; maxInboundBytesPerSec?: number }`), `class ServerNetDriver` (`constructor(world: NetWorld, transport: ITransportServer, opts?: ServerDriverOptions)`, `tick(dtMs: number): void`, `queueReliableRpc(netId: number, targetConnId: number | 'multicast', compIndex: number, rpcIndex: number, args: any[]): void`, `queueUnreliableRpc(netId: number, targetConnId: number | 'multicast', compIndex: number, rpcIndex: number, args: any[]): void`)

- [ ] **Step 1: 编写失败测试 `tests/driver/server-driver.test.ts`**

精确验证以下 4 个服务端核心不变量：
1. **丢包自愈（Spec P0-1）**：模拟连接 1 在 Tick 1 收到 Spawn，Tick 2 Entity X 属性变化发出的 `UnreliableStatePacket(seq=1)` 丢失，Tick 3 Entity X 未变但 Entity Y 变化发出的 `seq=2` 被客户端确认（`ackPacketSeq=2, bitfield=0`）；Tick 4 服务端必须自动在 `seq=3` 中补发 Entity X 在 Tick 2 的增量！
2. **动态 `setOwner` 条件补齐（Spec P0-4）**：Entity X 有 `OwnerOnly` 属性 `gold = 500`（在 Tick 1 设置，此后未变）和 `SkipOwner` 属性 `authX = 10`；连接 B 在 Tick 1 非 Owner，到 Tick 5 调用 `world.setOwner(X.netId, connB)`，Tick 5 发给 B 的 `ReliableControlPacket.ownerChanges[0].condSnapshot` 必须包含 `gold: 500`，发给旧 Owner A 的 `condSnapshot` 必须包含 `authX: 10`。
3. **硬窗口 GC 强制重置（Spec §5.3）**：配置 `maxHistoryTicks: 5, gcIntervalTicks: 5`；连接 Slow 停留在 `ackVersion = 1` 不再回传状态 ACK，连接 Fast 正常每帧 ACK；跑到 Tick 10 时 `pruneHistory` 照常推进到 `>= 5` 不被 Slow 钉死，且下一帧向 Slow 发送 `ReliableControlPacket.fullResets` 全量快照。
4. **Review Focus #4（畸形上行与 RPC 异常隔离）**：连接 A 发来含 `NaN` 参数、越权调用他人 `OwnerOnly` `@serverRpc`、以及触发业务方法 `throw new Error('boom')` 的 RPC 时，服务端安全拦截/捕获异常，同帧连接 B 的状态同步毫发无损继续执行；连接 A 狂发超过 `maxRpcsPerSec` 时被自动 `disconnect`。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/driver/ServerNetDriver'`)

- [ ] **Step 3: 实现 `AoiPolicy.ts`、`NetWorld.ts` 与 `ServerNetDriver.ts`**

- 握手校验：客户端连接建立后须先收发 `HandshakePacket(schemaHash)`，不匹配直接 `transport.disconnect(connId, 'SCHEMA_MISMATCH')`。
- `ServerNetDriver.tick(dtMs)` 严格执行 Spec §6.2 的 Step 1~5 流水线。
- 消毒校验辅助函数 `sanitizeRpcArgs(args: unknown[])`：递归拒绝 `Number.isNaN`、`!Number.isFinite`（当为 number 时）、函数/Symbol 以及长度 `> 4096` 的字符串或长度 `> 256` 的数组。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/driver/AoiPolicy.ts assets/Script/sync/driver/NetWorld.ts assets/Script/sync/driver/ServerNetDriver.ts tests/driver/server-driver.test.ts
git commit -m "feat(sync-driver): implement NetWorld, ServerNetDriver dual-stream pipeline, hard-window GC, and RPC guard"
```

---

### Task 9: Layer 2 — `ClientNetDriver` 与 `ClientActorChannel`（`spawnEpoch` 代际锁与 `Bound -> Active` 引用屏障）

**Files:**
- Create: `assets/Script/sync/driver/ClientActorChannel.ts`
- Create: `assets/Script/sync/driver/ClientNetDriver.ts`
- Create: `assets/Script/sync/driver/index.ts`
- Test: `tests/driver/client-driver-async.test.ts`

**Interfaces:**
- Consumes: `INetEntity`, `INetEntitySpawner`, `NetWorld`, `ITransportClient`, `IncomingSequenceWindow`, `ICodec`
- Produces:
  - `enum ClientChannelState { Dormant = 0, Spawning = 1, Bound = 2, Active = 3, Destroyed = 4 }`
  - `class ClientActorChannel`
  - `class ClientNetDriver` (`constructor(world: NetWorld, transport: ITransportClient, spawner: INetEntitySpawner, opts?: { codec?: ICodec })`, `connect(): Promise<void>`, `tick(dtMs: number): void`, `sendServerRpc(netId: number, compIndex: number, rpcIndex: number, reliable: boolean, args: any[]): void`, `readonly localConnId: number`, `readonly syncedServerTimeMs: number`)

- [ ] **Step 1: 编写失败测试 `tests/driver/client-driver-async.test.ts`**

使用可控延迟的 `MockAsyncSpawner`（可控制每个 `prefabKey` 何时 `resolve` 实例化结果）+ `LoopbackHub` 验证全部 5 个极端异步时序：
1. **并发加载防重入与缓冲保序回放**：Prefab 加载耗时跨越 4 个服务端 Tick（期间服务端修改了属性并发了 2 条 RPC）；断言 `spawner.spawnEntity` 仅被调用 **1 次**，且在 `resolve` 瞬间严格按 `Spawn initialSnapshot -> initial OnRep -> Frame 2 Diff -> Frame 2 OnRep -> Frame 2 RPC -> ...` 顺序回放。
2. **`spawnEpoch` 防串代误杀（Spec P0-3）**：`Spawn(netId=10000, epoch=1)` 启动慢加载 P1 -> `Deactivate(10000, epoch=1)` -> 再次进入视野 `Spawn(10000, epoch=2)` 启动快加载 P2 并已进入 `Active` -> 此时旧的 P1 才 `resolve` 完成；断言 P1 结果被立即 `destroyEntity` 丢弃，当前 `epoch=2` 的活跃实体与 `PackageMap` 绑定毫发无损！
3. **父晚于子加载完成（Spec P1-1）**：同帧或先后 `Spawn(Hero=10000)` 与 `Spawn(Weapon=10001, parentNetId=10000)`，令 `Weapon` 先 `resolve`、`Hero` 后 `resolve`；断言 `Weapon` 停留在 `Bound` 等待，直到 `Hero` `Bound` 并完成 `attachToParent(Weapon, Hero)` 后，`Weapon` 才触发 `activateEntity` 和首帧 `OnRep`。
4. **Review Focus #5（A↔B 循环引用零伪 `null` 双次通知）**：A 和 B 同帧 `Spawn` 且 `A.target = B, B.target = A`，B 比 A 晚 50ms 加载完；断言 A 与 B 的 `onRepTarget` 各自只触发 **1 次**，且拿到的是对方真实实例（绝不先收到一次 `null` 再收到真值）。
5. **Review Focus #3（短命实体加载期即被 `Destroy` 及父实体被销毁）**：`Spawn(A)` 尚未加载完即收到 `Destroy(A)`；断言加载完成后直接销毁回收，**不调用** `activateEntity`、**不触发**任何缓冲的 `OnRep` 或 RPC。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/driver/ClientNetDriver'`)

- [ ] **Step 3: 实现 `ClientActorChannel.ts`、`ClientNetDriver.ts` 与 `sync/driver/index.ts`**

- 同批次 `ReliableControlPacket.spawns` 记录一个 `spawnBatchId`：只有当该批次内某实体引用的同批 `netId` 以及其 `parentNetId` 均已到达 `Bound`（或目标已被 `Destroy`/超时），才推进到 `Active` 并冲刷 `initialOnReps` 与 `pendingFrames`，从机制上优雅解决父子乱序与同批循环引用屏障。
- `ClientNetDriver.tick()` 自动通过 `ClientUpstreamPacket` 回传 `ackPacketSeq`、`ackPacketBitfield`、`clientTimeMs` 及排队的 `@serverRpc`。

- [ ] **Step 4: 运行单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/driver/ClientActorChannel.ts assets/Script/sync/driver/ClientNetDriver.ts assets/Script/sync/driver/index.ts tests/driver/client-driver-async.test.ts
git commit -m "feat(sync-driver): implement ClientNetDriver with spawnEpoch guard and Bound-to-Active barrier"
```

---

### Task 10: Layer 3 — Cocos 桥接层（`CocosTypeAdapters`、`EntityReplicator`、`NetIdentity`、`NetBehavior` 与 `CocosPrefabSpawner`）

**Files:**
- Create: `assets/Script/sync/cocos/CocosTypeAdapters.ts`
- Create: `assets/Script/sync/cocos/EntityReplicator.ts`
- Create: `assets/Script/sync/cocos/NetIdentity.ts`
- Create: `assets/Script/sync/cocos/NetBehavior.ts`
- Create: `assets/Script/sync/cocos/CocosPrefabSpawner.ts`
- Create: `assets/Script/sync/cocos/index.ts`
- Test: `tests/cocos/cocos-bridge-e2e.test.ts`

**Interfaces:**
- Consumes: `sync/core`, `sync/driver`, and `'cc'` (`Node`, `Component`, `Vec2`, `Vec3`, `Quat`, `Color`, `Prefab`, `instantiate`, `resources`)
- Produces:
  - `registerCocosTypes(registry?: TypeRegistry): void` (idempotently registers `Vec2`, `Vec3`, `Quat`, `Color` replicators)
  - `class EntityReplicator` (scans `NetIdentity` node subtree, stops at nested child `NetIdentity`, assigns deterministic `compIndex` via `childIndexPath + '#' + netClassTag + '#' + sameNodeOrder`)
  - `@ccclass('NetIdentity') class NetIdentity extends Component implements INetEntity`
  - `abstract class NetBehavior extends Component` (`readonly netIdentity: NetIdentity | null`, `readonly hasAuthority: boolean`, `readonly isLocalPlayer: boolean`, `readonly isSimulated: boolean`, `readonly isServer: boolean`, `readonly isClient: boolean`, `readonly isDedicatedServer: boolean`, `onNetStart(): void`, `onRoleChanged(newRole: NetRole, oldRole: NetRole): void`)
  - `class CocosPrefabSpawner implements INetEntitySpawner` (`constructor(rootNode: Node, customLoader?: (prefabKey: string) => Promise<Prefab>)`)

- [ ] **Step 1: 编写失败测试 `tests/cocos/cocos-bridge-e2e.test.ts`**

使用 `cc-stub` 构建 1 个 `ServerNetWorld` + 2 个 `ClientNetWorld`（Player 1 与 Player 2）通过 `LoopbackHub(latencyMs: 40, packetLossRate: 0.1)` 互联的完整端到端测试：
1. **`CCVec3Replicator` 多客户端安全回归（修复 `CocosReplicator.ts:29`）**：服务端角色 `aimOffset = new Vec3(1, 2, 3)` 更新后，Client 1 和 Client 2 均收到 `(1, 2, 3)`。
2. **嵌套子 `NetIdentity` 截断与重名兄弟节点 `compIndex` 稳定测试（Spec §7.1）**：Hero 节点下有两个同名子节点都叫 `'Mount'`（各挂一个 `@netClass('SubPart')`），且客户端额外在 Hero 下插入了纯表现子节点 `'ClientOnlyVFX'`，同时 Hero 下还挂了一个带独立 `NetIdentity` 的子武器节点 `'Sword'`；断言服务端与客户端的 Hero `compIndex` 映射 100% 对齐，且 Hero 的 `EntityReplicator` 不会越界扫描 `'Sword'` 上的组件。
3. **`NetRole` 三态权限与三大 RPC 保序执行**：服务端 `setOwner(hero1, conn1)` 后，Client 1 上 `hero1.isLocalPlayer === true`、Client 2 上 `hero1.isSimulated === true`；Client 1 调用 `hero1Combat.requestFire(10)`（`@serverRpc`）扣减 `ammo` 并调用 `playFireFx()`（`@multicastRpc`），Client 2 调用 `hero1Combat.requestFire(10)` 被客户端和服务端双重拒绝；Client 1/2 执行 `playFireFx()` 时读到的 `this.ammo` 已经是扣减后的新值（`ApplyDiff -> OnRep -> RPC` 严格保序）。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`Cannot find module '../../assets/Script/sync/cocos/NetIdentity'`)

- [ ] **Step 3: 实现 `CocosTypeAdapters.ts`、`EntityReplicator.ts`、`NetIdentity.ts`、`NetBehavior.ts`、`CocosPrefabSpawner.ts` 与 `index.ts`**

- `CocosTypeAdapters`: 每个适配器维护 `captured: [number..]` 与 `lastChangeVersion: number`；`captureChanges(ver)` 更新 `captured` 与 `lastChangeVersion = ver`；`buildDiff(from, to)` 只读判断 `lastChangeVersion > from && lastChangeVersion <= to`。
- `EntityReplicator`: 计算子节点路径时，仅对**包含至少一个 `NetBehavior` 的子孙链路**记录其在直接父节点同步子集中的静态序号（或显式 `netSlot`），因此客户端自行 `addChild` 的纯表现特效节点（不含 `NetBehavior`）完全不影响任何 `compIndex`！
- 连接 `Decorators.ts` 中的 `RpcInterceptor` 到 `NetBehavior` 的所属 `NetIdentity` 与 `NetWorld.driver`。

- [ ] **Step 4: 运行全量单测与 `check:core` 确认通过**

Run: `npm run check:core && npm test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/cocos/ tests/cocos/cocos-bridge-e2e.test.ts
git commit -m "feat(sync-cocos): add CocosTypeAdapters, NetIdentity, NetBehavior, EntityReplicator, and RPC routing"
```

---

### Task 11: 存量入口平滑兼容与双世界 PIE 联调示例升级（`SyncUI` / `SyncCube` / `NodeSync`）

**Files:**
- Modify: `assets/Script/sync/SyncUtil.ts`
- Modify: `assets/Script/sync/ReplicatorFactory.ts`
- Modify: `assets/Script/sync/components/NodeSync.ts`
- Modify: `assets/Script/example/sync/SyncCube.ts`
- Modify: `assets/Script/example/sync/SyncUI.ts`
- Test: `tests/cocos/pie-dual-world-demo.test.ts`

**Interfaces:**
- Consumes: `sync/core`, `sync/driver`, `sync/cocos`
- Produces:
  - `SyncUtil.ts`: re-exports `replicated`, `netClass`, `serverRpc`, `clientRpc`, `multicastRpc`, `RepCond`, `ContainerKind` from `sync/core` while preserving legacy `getReplicator` shim for `SyncExmaple.ts`
  - `NodeSync.ts`: extends/aliases `NetIdentity` so existing `SyncCapsule.prefab`, `SyncSphere.prefab`, `SyncPlayerPrefab.prefab` component UUID references continue working in Cocos Editor without prefab re-binding
  - `SyncCube.ts`: upgraded to `@ccclass` + `@netClass('SyncCube') extends NetBehavior` with explicit `ContainerKind.Array` on `cubePos`, `@replicated({ onRep: 'onCubeStateRep' })`, and `@serverRpc` / `@multicastRpc` demo action
  - `SyncUI.ts`: drives in-process PIE (`ServerNetWorld` + `ClientNetWorld` over `LoopbackHub` with configurable weak-network latency/packet-loss simulation)

- [ ] **Step 1: 编写失败测试 `tests/cocos/pie-dual-world-demo.test.ts`**

实例化升级后的 `SyncCube` Prefab 节点树（挂载兼容后的 `NodeSync` + `SyncCube`），通过 PIE 双世界控制器执行“随机创建 5 个实体 -> 注入 10% 丢包连续跑 30 个 Tick -> 客户端主控触发 `SyncCube` 的 `@serverRpc` 改名与坐标更新”，断言服务端与客户端所有 `SyncCube` 的 `cubeName`、`cubeX`、`cubePos` 完全一致，而未标记 `@replicated` 的 `dontSync` 字段保持各自独立不同步。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm test`
Expected: FAIL (`SyncCube does not extend NetBehavior / missing netClass layout`)

- [ ] **Step 3: 升级 `SyncUtil.ts`、`ReplicatorFactory.ts`、`NodeSync.ts`、`SyncCube.ts` 与 `SyncUI.ts`**

- 保留 `NodeSync.ts` 原文件位置与 `@ccclass('NodeSync')` 装饰器名（继承自 `NetIdentity`），确保 `assets/resources/Prefab/Sync*.prefab` 里的脚本 UUID 零破坏！
- 在 `SyncCube.ts` 中为 `cubePos` 补上 `@replicated({ container: ContainerKind.Array, elementType: Number })`，新增 `@serverRpc() requestRandomize()` 演示主控 RPC。
- 在 `SyncUI.ts` 中使用 `LoopbackHub` 连接 `ServerNetWorld` 与 `ClientNetWorld`（保留原 Inspector `@property` 槽位兼容场景引用，在 `update(dt)` 中自动推进双端网络 Tick 或支持按钮手动单步 Tick 调试）。

- [ ] **Step 4: 执行全套编译门禁与完整测试套件**

Run: `npm run check:core && npm test`
Expected: PASS (0 errors in `check:core`, all test suites green with 0 failures)

- [ ] **Step 5: Commit**

```bash
git add assets/Script/sync/SyncUtil.ts assets/Script/sync/ReplicatorFactory.ts assets/Script/sync/components/NodeSync.ts assets/Script/example/sync/SyncCube.ts assets/Script/example/sync/SyncUI.ts tests/cocos/pie-dual-world-demo.test.ts
git commit -m "feat(sync-pie): upgrade NodeSync/SyncCube/SyncUI to dual-world PIE Loopback driver with prefab compatibility"
```
