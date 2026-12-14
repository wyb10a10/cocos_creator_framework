# 类 UE 状态同步网络框架详细架构设计文档

- **日期**：2026-12-13
- **目标引擎**：Cocos Creator 3.7.x / 3.8.x（TypeScript）
- **对标架构**：Unreal Engine Replication System（`UNetDriver` / `UActorChannel` / `ENetRole` / `UCharacterMovementComponent`）
- **核心标杆场景**：类《弓箭传奇》（Archero）移动射击、俯视角 ARPG、乱斗、幸存者联机等依赖动画状态/寻路/高频移动的状态同步网络游戏

---

## 1. 设计初衷与三阶段演进路线（Intent, Why & Roadmap）

### 1.1 核心痛点与初衷（The Why）
使用 Cocos Creator 开发实时网络游戏长期面临极高的工程门槛：
1. **传统前后端割裂成本高**：若服务端脱离 Cocos 引擎纯手写逻辑，像骨骼动画攻击前摇/帧事件、骨骼武器挂点（Socket）坐标、Root Motion 位移、NavMesh 寻路与空间碰撞查询等高度依赖引擎的能力，必须全部拆成离线数据并在服务端重写一套解析器，导致一套玩法写两遍代码、调参极其痛苦。
2. **现有 `sync/` 模块尚缺中间骨架**：当前仓库 `master` 分支已完成基础容器增量同步（`Scanner` / `Array` / `ArrayLink` / `Set` / `Hash`），但缺少类似 UE `NetDriver -> NetConnection -> ActorChannel` 的多连接分发中枢、缺少 `NetRole` 权限与客户端预测体系、缺少 RPC 与 `OnRep` 时序保障，且存在节点绝对路径硬编码、`ReplicatorFactory` 反向依赖 `cc`、历史操作序列内存无限增长等架构隐患。

**本架构的终极目标**：对标 Unreal Engine Dedicated Server 的开发体验，实现 **“前后端共跑同一套 Cocos 引擎（服务端无渲染高性能运行）+ 同一套 `.scene/.prefab` + 同一套 `cc.Component` 装饰器脚本”**，让熟悉单机 Cocos 开发的工程师只需添加 `@replicated`、`@serverRpc` 和挂载内置移动同步组件，即可低成本做出丝滑的实时状态同步网络游戏。

### 1.2 三阶段推进路线图（Phased Delivery）
整个体系在**本设计文档中一次性拉通全部三个阶段的接口契约**（确保底层设计能无缝支撑上层移动预测与无头服务端，避免后期返工），但在**代码实施阶段严格按 `阶段 1 -> 阶段 2 -> 阶段 3` 分独立实施计划（Implementation Plan）逐阶段交付验收**。首个实施计划（Plan 1）仅聚焦交付**阶段 1**。

| 阶段 | 名称 | 核心交付物 | 运行与验证方式 |
| :--- | :--- | :--- | :--- |
| **阶段 1（当前首个实施目标）** | **四层网络同步微内核重构** | `sync/core`（读写分离 Diff 内核 + GC + Codec）、`sync/driver`（`NetWorld` / `NetDriver` / `ActorChannel` / `PackageMap` / `ITransport`）、`sync/cocos`（`NetIdentity` / `NetBehavior` / `NetRole` / `OnRep` / `RPC`） | CLI 自动化测试（零编辑器依赖）+ Cocos 编辑器单窗口运行 `1 ServerWorld + N ClientWorld`（`LoopbackTransport` 模拟延迟与丢包）及 `WebSocketTransport` 跨窗口联机 |
| **阶段 2（标杆玩法套件）** | **类 UE 移动射击同步套件** | `CharacterMovementSync`（主控预测+服务端重演和解+远端插值+动画自动驱动）、`ProjectileSync`（零帧同步高频弹幕）、`NavAgentSync`（服务端寻路+客户端平滑），按需提取 `origin/joystick` 脚本跑通《弓箭传奇》联机 Demo | 在模拟 80ms~150ms 延迟 + 5% 丢包下，主控走 A 零延迟不回弹，远端怪物/玩家丝滑移动不卡顿 |
| **阶段 3（独立服务端宿主）** | **Cocos 无渲染 Node.js 高性能服务端** | 基于编辑器 Web 构建产物与 `cc.gfx.EmptyDevice` 的 Node.js 启动引导器、本地 `fs` Bundle 直读器（贴图/音频零解码空桩）、`Director.tick` 渲染管线旁路裁剪、Docker 部署脚本 | 同一份战斗构建产物无需修改业务代码，直接在 Linux Node.js 进程无 GPU 高性能裸跑权威服 |

---

## 2. 目标、非目标与反目标（Goals, Non-Goals & Anti-Goals）

### 2.1 目标（Goals）
1. **严格单向分层解耦**：拆分为 `core` → `driver` → `cocos` → `components` 四层，底层绝不反向引用上层，每一层可独立单元测试。
2. **多客户端独立版本追踪与条件同步**：服务端每帧仅扫描一次对象变更，即可为任意进度、不同权限（Owner vs 非 Owner）的多个客户端只读生成专属增量包。
3. **严格时序一致性**：保证客户端接收同一网络帧内的数据时，严格按 `Spawn -> 父子挂载 -> 属性 Apply -> OnRep 批量回调 -> RPC 按序执行 -> Destroy` 的顺序落地，彻底消灭“收到死亡/开火 RPC 时对象尚未加载完或属性未就绪”的竞态 Bug。
4. **混淆安全与层级无关**：彻底废弃场景绝对路径 `${nodePath}:${constructor.name}`，支持任意父节点挂载与生产环境代码压缩混淆。
5. **开箱即用的 PIE（Play In Editor）双世界联调**：严禁使用阻塞多实例的全局静态状态，允许在同一个 Cocos 场景下同时跑服务端世界与多个客户端世界并注入模拟弱网。
6. **丝滑的移动射击同步体验**：提供轻量裁剪版类 UE `CharacterMovementComponent`，解决移动预测、碰撞回滚平滑纠偏与高频弹幕带宽问题。

### 2.2 非目标（Non-Goals —— 明确不纳入当前范围）
1. **不做帧同步（Deterministic Lockstep）**：本框架定位于**服务端权威状态同步（Server-Authoritative State Synchronization）**，不追求跨平台浮点指令级确定性锁步。
2. **不做分布式无缝大世界跨服迁移（Server Meshing）**：单局战斗以单 `NetWorld`（房间/副本/关卡实例，支持数十至上百实体同屏）为单位；大厅匹配、账号登录、背包持久化继续由传统业务服或现有 `NetNode.ts` 承担。
3. **阶段 1 不强制绑定特定二进制 IDL 编译器（如 Protobuf 预编译）**：内置基于装饰器运行时 Schema 的紧凑二进制编码器与 JSON 调试编码器，做到零外部预编译工具即可开发。

### 2.3 反目标（Anti-Goals —— 哪怕技术上能跑也严禁出现的设计）
1. **严禁让开发者把同一套角色逻辑拆成“纯数据类 + 服务端类 + 客户端类”多份胶水代码**：必须保持在一个 `NetBehavior` 组件内通过装饰器与 `hasAuthority() / isLocalPlayer()` 完成开发的体验。
2. **严禁对高频移动状态使用断线积压重发队列**：不能复用 `NetNode.ts` 的 `_requests` 阻塞重发机制传状态帧，过期的不可靠移动快照必须直接丢弃或被新帧覆盖。
3. **严禁无上限驻留历史版本日志**：容器的 `actionSequence` 必须随客户端 Ack 推进动态裁剪，长时间战斗内存占用必须保持水平稳定。

---

## 3. 技术约束与架构方案选型（Constraints & Approaches）

### 3.1 核心约束
1. **编译器差异约束**：Cocos Creator 内部使用 Babel 编译 TypeScript（属性装饰器含 `descriptor.initializer`），而 Node.js / `tsc` / `esbuild` 标准编译下属性装饰器只有 `(target, propertyKey)` 两个参数，`descriptor` 为 `undefined`。所有装饰器必须**双端兼容**。
2. **异步资源约束**：Cocos 客户端动态生成 `Prefab`（`resources.load` / ` bundle.load`）是异步过程，耗时通常跨越 2~5 个网络 Tick，架构必须在通道层原生吸收异步加载窗口期的并发消息。
3. **已有代码兼容与资产最大化利用**：保留并升级 `ArrayReplicator`、`ArrayLinkReplicator`、`SetReplicator`、`HashReplicator` 已验证的核心增量算法与 Fuzz 测试体系。

### 3.2 备选方案对比与决策（Approaches）

在架构探讨阶段，我们对比了三种构建路径：

| 方案 | 核心形态 | 优势 | 劣势 / 淘汰原因 |
| :--- | :--- | :--- | :--- |
| **方案 1：纯组件演进模式**（类 Unity Mirror 基础版） | 在现有 `NodeSync` 上直接修补，节点挂 `NodeSync` 即同步，无显式连接所有权与角色状态机 | 改动最小，贴近 Cocos 直觉 | 缺少显式的 `Owner` 与 `NetRole` 三态权限模型，后续做 `@serverRpc` 权限校验、`COND_SkipOwner` 与客户端移动预测时权限边界混乱 |
| **方案 2：全套复刻 UE Gameplay 五大基类** | 强制引入 `GameMode`、`GameState`、`PlayerController`、`PlayerState`、`Pawn` 完整继承树 | 权限与职责极度严密 | 对中小型 Cocos 团队太重，写一个《弓箭传奇》原型也要先继承创建 5 个框架类，违背“低门槛”初衷 |
| **方案 3（选定方案）：四层微内核 + 轻量 Ownership/NetRole 模型** | 底层按 `core -> driver -> cocos -> components` 严格解耦；上层保留极简 `NetIdentity + NetBehavior` 组件手感，但内建 `ownerConnId` 与 `Authority / AutonomousProxy / SimulatedProxy` 三态角色 | 兼具 Cocos 原生组件的零门槛手感与 UE 的严谨权限/通道内核；传输、编码、引擎完全解耦 | 需要对现有 `IReplicator` 做一次“状态采样”与“连接级只读生成 Diff”的读写分离重构（一次性改造成本可控且收益极高） |

---

## 4. 总体分层架构与现有代码改造映射

### 4.1 四层单向依赖架构图

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ Layer 4: Gameplay Sync Components (assets/Script/sync/components/)          │
│  ┌─────────────────────────┐ ┌────────────────────┐ ┌────────────────────┐  │
│  │ CharacterMovementSync   │ │ ProjectileSyncMgr  │ │ NavAgentSync       │  │
│  │ (预测/重演/平滑插值/动画) │ │ (事件弹幕+时间快进) │ │ (权威寻路+路径平滑) │  │
│  └─────────────────────────┘ └────────────────────┘ └────────────────────┘  │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ 仅依赖 Layer 3 & 1
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Layer 3: Cocos Net Gameplay Layer (assets/Script/sync/cocos/)               │
│  ┌─────────────────────────┐ ┌────────────────────┐ ┌────────────────────┐  │
│  │ NetIdentity (原NodeSync) │ │ NetBehavior        │ │ CocosTypeAdapters  │  │
│  │ (NetGUID/NetRole/Owner) │ │ (@replicated/@rpc) │ │ (Vec3/Quat/Color)  │  │
│  └─────────────────────────┘ └────────────────────┘ └────────────────────┘  │
│  ┌───────────────────────────────────────────────────────────────────────┐  │
│  │ CocosPrefabSpawner (异步加载 Prefab 管理、对象池对接 ResLoader/NodePool) │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ 实现 INetEntityHost / INetEntitySpawner
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Layer 2: NetDriver & Channel Layer (assets/Script/sync/driver/) [零 cc 依赖] │
│  ┌─────────────────────────┐ ┌────────────────────┐ ┌────────────────────┐  │
│  │ NetWorld & NetDriver    │ │ NetConnection      │ │ ActorChannel       │  │
│  │ (Server/Client Tick管线) │ │ (单客户端视图/RTT) │ │ (Ack追踪/加载缓冲)  │  │
│  └─────────────────────────┘ └────────────────────┘ └────────────────────┘  │
│  ┌─────────────────────────┐ ┌────────────────────┐ ┌────────────────────┐  │
│  │ PackageMap              │ │ IAoiPolicy         │ │ ITransport         │  │
│  │ (NetGUID & 延迟引用绑定) │ │ (全局广播/网格裁剪) │ │ (Loopback / WS)    │  │
│  └─────────────────────────┘ └────────────────────┘ └────────────────────┘  │
└──────────────────────────────────────┬──────────────────────────────────────┘
                                       │ 仅依赖 Layer 1
                                       ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Layer 1: Sync & Codec Core Layer (assets/Script/sync/core/)     [零 cc 依赖] │
│  ┌─────────────────────────┐ ┌────────────────────┐ ┌────────────────────┐  │
│  │ IReplicator 体系         │ │ ClassRepLayout     │ │ ICodec             │  │
│  │ (Scanner/Array/Set/Map) │ │ (属性/RPC 静态索引) │ │ (Json / Binary)    │  │
│  └─────────────────────────┘ └────────────────────┘ └────────────────────┘  │
│  ┌───────────────────────────────────────────────────────────────────────┐  │
│  │ TypeRegistry (可插拔值类型/结构体/NetEntityRef 复制器工厂)              │  │
│  └───────────────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 4.2 现有文件迁移与改造映射表（含交叉 CR 核实的 7 处存量源码 Bug 修复清单）

| 现有文件路径 | 目标路径 | 改造动作与必修存量 Bug |
| :--- | :--- | :--- |
| `sync/SyncUtil.ts` | `sync/core/Types.ts` & `Decorators.ts` | 拆分接口与装饰器；彻底弃用 `descriptor.initializer`（兼容标准 `tsc/esbuild`）；移除模块顶层 `Date.now()` 随机种子日志副作用（`:270-271`） |
| `sync/ReplicateMark.ts` | `sync/core/ClassRepLayout.ts` | 升级为确定性排序的 `ClassRepLayout`（分配固定 `propIndex` 与 `rpcIndex`）；强制要求容器属性声明 `container` 与 `elementType` |
| `sync/ReplicatorFactory.ts` | `sync/core/TypeRegistry.ts` | 移除 `import { Vec3, Node } from 'cc'`；**修复 `:27-34, :54-62` 空数组/空 Map 返回 `null` 导致后续原地 `push/set` 永久失明的严重 Bug** |
| `sync/CocosReplicator.ts` | `sync/cocos/CocosTypeAdapters.ts` | **修复 `CCVec3Replicator` (`:29-38`) 忽略 `fromVersion` 直接覆盖快照导致第 2 个客户端永久丢更新的单消费者 Bug**；扩充 `Vec2/Vec3/Quat/Color` |
| `sync/DiffScaner.ts` | `sync/core/ObjectScannerReplicator.ts` | 拆分为 `captureChanges(ver)` + `buildFullSnapshot(ctx)` + `buildDiff(fromVer, toVer, ctx)`；改用 `!Object.is(prev, next)` 修复 `:102` `NaN != NaN` 恒脏问题；补齐批量 `OnRep` |
| `sync/DiffTrigger.ts` | `sync/core/ObjectTriggerReplicator.ts` | **修复 `:123-125, :160` 对基础类型执行 `"genDiff" in property.data` 抛 `TypeError` 崩溃及假定普通对象有 `setOutter` 的 Bug** |
| `sync/ArrayReplicator.ts` `SetReplicator.ts` `HashReplicator.ts` | `sync/core/containers/*.ts` | 修复存量四大容器 Bug：<br>1. **`HashReplicator.ts:373,552`**：`item[0] !== value` 误将 `IReplicator` 与业务对象比较导致每帧全量误判替换（改为 `item[0].getTarget() !== value`）；<br>2. **`ArrayReplicator.ts:318-320`**：数组缩短时只 `splice` 了 `target` 未 `splice` `this.data` 导致再次增长时写错僵尸对象；<br>3. **`ArrayLinkReplicator.ts:652,709,728,794`**：插入元素误传旧 `lastVersion`、循环内篡改局部变量 `fromVersion = 0`、`NoSwap` 递增删除下标越界及重复引用死循环（强制校验引用唯一）；<br>4. **`SetReplicator.ts:40` / `HashReplicator.ts:45`**：空集合未检查 `clone.size > 0` 导致每帧重复发 `Clear`。新增硬窗口 `pruneHistory` GC |
| `sync/NodeReplicator.ts` | `sync/cocos/EntityReplicator.ts` | 废弃场景绝对路径与 `constructor.name`；改用子节点序号路径 `childIndexPath + netClassTag + explicitSlot` 生成稳定 `compIndex`，握手校验 `schemaHash` |
| `sync/components/NodeSync.ts` | `sync/cocos/NetIdentity.ts` | 增加 `netId`、`spawnEpoch`、`prefabKey`、`ownerConnId`、`conditionEpoch`、`netRole`、`parentNetId` 管理 |
| `sync/components/ServerReplicator.ts` `ClientReplicator.ts` | 退役，迁入 `sync/driver/ServerNetDriver.ts` 与 `ClientNetDriver.ts` | 根除全局单 `serverVersion` 乱增与异步加载 Prefab 并发重复实例化 Bug |

---

## 5. 阶段 1 详细设计（一）：Layer 1 `sync/core` 纯数据复制与序列化内核

### 5.1 为什么必须把 `genDiff` 拆成“单次采样”与“多连接只读构建”？（关键重构）

在现有代码中，`genDiff(fromVersion, toVersion)` **一边扫描目标对象更新内部缓存，一边返回 Diff**。这在多客户端场景下有两个致命问题：
1. 若属性配置了 `RepCond.OwnerOnly`（如金币/技能CD）或 `RepCond.SkipOwner`（如主控预测坐标），不同客户端看到的字段子集不同，揉在一起会导致状态被提前消费或漏发；
2. 房间内有 10 个客户端时，同一帧对 10 个客户端构建包无需把业务对象重复扫描 10 次。

因此，重构后的 `IReplicator` 接口严格遵循 **“每 Tick 写一次（Capture），每连接读一次（Build）”**：

```ts
export enum RepCond {
    Always = 0,       // 所有客户端始终同步
    InitialOnly = 1,  // 仅在该对象首次进入某客户端视野 (fromVersion === 0) 时同步
    OwnerOnly = 2,    // 仅同步给该实体的 Owner 客户端
    SkipOwner = 3,    // 同步给除 Owner 以外的所有其他客户端（常用于主控预测属性）
}

export interface DiffFilterContext {
    isInitial: boolean; //等价于 fromVersion === 0
    isOwner: boolean;   // 当前目标连接是否为该实体的 Owner
    /** 对象引用解析器：将运行时实体引用转为 NetGUID 整数 */
    resolveEntityToNetId?: (target: any) => number;
}

export interface ApplyContext {
    isInitial: boolean;
    /** 收集所有变更属性的 OnRep 回调，待整个实体所有属性全部写入完毕后统一按序触发 */
    pendingNotifies: Array<() => void>;
    /** NetGUID 转实体引用（若目标实体尚未 Spawn，支持注册异步回填回调） */
    bindNetIdToProperty?: (netId: number, assign: (resolvedObj: any) => void) => void;
}

export interface IReplicator {
    /** [服务端每 Tick 调 1 次] 扫描当前目标内存，若有变更则记录变更版本号为 currentVersion（容器新元素记录 bornVersion = currentVersion），返回本帧是否有任何脏变化 */
    captureChanges(currentVersion: number): boolean;

    /** [服务端按连接调用，纯只读] 绕过版本比较，直接按当前内存真值与 RepCond 过滤生成完整快照（用于首次进入视野、GC 超期重置或 setOwner 条件补齐）；无可见字段返回 null */
    buildFullSnapshot(ctx: DiffFilterContext): any | null;

    /** [服务端按连接调用，纯函数只读] 严格按左开右闭区间 (fromVersion, toVersion] 过滤增量（ver > fromVersion && ver <= toVersion）；对 bornVersion > fromVersion 的新子元素自动调用其 buildFullSnapshot；严禁修改任何内部状态；无变更返回 null */
    buildDiff(fromVersion: number, toVersion: number, ctx: DiffFilterContext): any | null;

    /** [客户端调用] 应用全量快照或增量数据，并将需要触发的 OnRep(newVal, oldVal, meta) 压入 ctx.pendingNotifies */
    applyDiff(diff: any, ctx: ApplyContext): void;

    /** [服务端定期调用] 裁剪所有 <= minAckVersion 的历史操作日志，释放内存 */
    pruneHistory(minAckVersion: number): void;

    /** 获取最后一次实际发生数据变更的版本号 */
    getLastChangeVersion(): number;
    getTarget(): any;
    setTarget(target: any): void;
}
```

### 5.2 修复装饰器兼容性、空容器失明与默认值引用污染

1. **双端装饰器兼容（Babel + 标准 TS）与显式容器 Schema**：
   - `@replicated(options?)` 不再依赖第 3 个参数 `descriptor.initializer`（在纯 Node.js `tsc/esbuild` 下 `descriptor` 为 `undefined`）。
   - 装饰器执行阶段**只向类的 `ClassRepLayout` 注册元数据（属性名、`RepCond`、`onRep` 方法名、`Setter`、容器类别 `container: 'Array' | 'LinkArray' | 'Set' | 'Map'`、元素类型 `elementType`、量化精度 `precision`）**，**绝不在类原型上实例化或保存默认对象引用**。
   - **修复空容器失明 Bug**：所有容器属性必须在 `@replicated` 中显式声明 `container` 与 `elementType`（禁止依赖运行时 `target[0]` 首元素推断）；即使实例初始为空数组 `[]` 或空 `Map`，`TypeRegistry` 也必须立即创建对应的空容器 Replicator 实例，绝不返回 `null` 退化为标量引用比较。
   - 当组件实例首次创建 `ObjectScannerReplicator(instance, layout)` 时，直接读取 `instance[propName]` 当前真实值建立基线；容器新插入的子对象元素必须记录 `bornVersion = currentVersion`，在 `buildDiff(fromVer, toVer)` 中凡 `bornVersion > fromVer` 的子元素一律走 `subReplicator.buildFullSnapshot(ctx)`（严禁修改循环共享的 `fromVer` 变量）。
2. **确定性整数 `propIndex` 映射与握手校验**：
   - `ClassRepLayout` 在首次锁定时（`finalize()`，断言属性总数 `<= 255`），将该类及父类继承链上的所有 `@replicated` 属性按 **`继承深度优先 + 属性名字典序`** 排序，分配 `0 .. N-1` 的 `propIndex: uint8`，并计算全表 `schemaHash: uint32` 供连接握手强校验（两端版本不一致直接拒绝连接，防止索引平移错位）。

### 5.3 硬窗口历史裁剪 GC 与独立全量快照（解决弱网拖死内存）

针对容器 `actionSequence` 无限膨胀及慢客户端钉死 `minAck` 问题，执行硬窗口裁剪契约：
1. **独立全量直出通道 `buildFullSnapshot(ctx)`**：
   - 当新玩家中途加入、实体首次进入 AOI 视野、动态 `setOwner` 切换条件可见性、或极端弱网客户端历史超时重置时，统一调用 `entity.buildFullSnapshot(ctx)`（容器输出 `[ActionType.ResetFull, ...elements]`，对象直接读取当前所有可见字段真值），**彻底绕过版本区间比较，不依赖任何历史日志**。
2. **带硬上限窗口的滑动历史裁剪 `pruneHistory(effectivePruneVer)`**：
   - `ServerNetDriver` 每隔固定周期（默认 60 Ticks）检查该实体的所有已打开 `ActorChannel`：
     - 凡落后超过硬窗口 `currentVer - ch.ackVersion > maxHistoryTicks`（默认 `200 Ticks ≈ 10s`）的慢通道，先将其标记为 `ch.needsFullReset = true`；
     - 计算 `effectivePruneVer = Math.max(minActiveAck, currentVer - maxHistoryTicks)`，调用 `replicator.pruneHistory(effectivePruneVer)` 二分裁剪 `<= effectivePruneVer` 的历史记录，从数学上保证单个假死连接也绝不可能拖爆服务端内存。
   - 下一次向 `ch.needsFullReset === true` 的通道发包时，走可靠控制流下发一次 `ResetFull` 全量快照并递增 `resetEpoch`。

### 5.4 `OnRep` 批量后置回调与上下文契约

- 在 `applyDiff` 阶段：
  - 标量/结构体字段先保存 `oldVal`，容器字段原地更新前生成浅快照或变更摘要（避免 `oldVal === newVal` 指向同一可变数组引用）；
  - `ResetFull` 全量覆盖时先与客户端现值比对（`!Object.is(prev, next)`），**仅对值实际发生改变的字段入队通知**，避免未变字段被重复误触发；
  - 将 `() => target[onRepMethod](newVal, oldVal, { isInitial, isResetFull })` 压入 `ctx.pendingNotifies`。
- **触发时机屏障**：等该实体完成父节点挂载、本帧所有组件属性全部写入且同批就绪引用绑定完毕后，统一按序执行 `pendingNotifies`。

### 5.5 `ICodec` 序列化抽象（JSON 调试与紧凑二进制双模）

```ts
export interface ICodec {
    readonly isBinary: boolean;
    encodePacket(packet: NetPacket): string | Uint8Array;
    decodePacket(raw: string | ArrayBuffer | Uint8Array): NetPacket;
}
```
- **`JsonCodec`**：默认用于编辑器开发期和 `DynamicPropertyPanel` 抓包面板调试，可读性极佳。
- **`BinaryCodec`**：用于生产环境与压力测试。内置基于 `DataView` 的 `BitWriter / BitReader`：
  - 整数采用 VarInt（LEB128）变长编码；
  - 对象属性变更使用 Bitmask（8 个以内属性仅占 1 字节掩码，无字符串开销）；
  - 浮点数支持按 `@replicated({ precision: 0.01 })` 定点量化为 `int16 / int32`（例如《弓箭传奇》关卡范围 `[-100m, +100m]`，精度 `0.01m`，一个 `(x, z)` 二维坐标只需 `2 + 2 = 4 Bytes`，相比 JSON `"position":{"x":12.34567,"y":0,"z":-8.91234}` 节省 **90% 带宽**）。

---

## 6. 阶段 1 详细设计（二）：Layer 2 `sync/driver` 网络驱动与通道中枢

### 6.1 `NetWorld` 多实例隔离（零全局静态状态）

`NetWorld` 是单局网络同步的顶层容器（客户端有一个 `ClientNetWorld`，服务端每个战斗房间有一个 `ServerNetWorld`；在编辑器 PIE 联调模式下，同一个 Cocos 场景树下可以创建 `ServerRootNode -> NetWorld(Server)` 和 `ClientRootNode1 -> NetWorld(Client)`、`ClientRootNode2 -> NetWorld(Client)`）。

每个 `NetWorld` 独立持有：
- `mode: NetMode`（`DedicatedServer` | `ListenServer` | `Client`）
- `worldTick: number`（单调递增的权威帧号 / 版本号，从 `1` 开始）
- `serverTimeMs: number`（权威逻辑时钟，客户端通过类 NTP Ping-Pong 持续平滑对齐）
- `packageMap: PackageMap`（维护本世界内 `netId <-> INetEntity` 双向映射及未就绪引用回填池）
- `driver: ServerNetDriver | ClientNetDriver`

### 6.2 `ServerNetDriver` 双通道帧流水线与包级 `SentPacketRecord` ACK 协议

为彻底避免“把可靠控制事件与不可靠高频状态混装在同一包内”以及“用全局 `ackServerTick` 误推进丢包实体 `ackVersion` 导致永久丢状态”，网络协议严格拆分为**两条逻辑流**并采用 **UE 式包级发送账本（`SentPacketRecord`）**：

1. **双逻辑流划分**：
   - **可靠有序控制流（`ReliableControlPacket`，走 `ReliableOrdered`）**：承载握手 `schemaHash` 校验、`SpawnOp(netId, spawnEpoch, initialSnapshot)`、`DeactivateOp(netId, spawnEpoch)`（离开 AOI 休眠）、`DestroyOp(netId, spawnEpoch)`（彻底销毁）、`OwnerChangeOp(netId, ownerConnId, conditionEpoch, condSnapshot)`、`FullResetOp` 以及所有可靠 `@clientRpc / @multicastRpc / @serverRpc`。
   - **不可靠状态流（`UnreliableStatePacket`，走 `UnreliableSequenced`，绝不参与重传，允许拥塞覆盖）**：带单调递增的 `packetSeq: uint32`，仅承载已打开通道的增量属性 `diffs`、不可靠特效/移动 RPC。
2. **包级 `SentPacketRecord` 状态 ACK 推进不变量（根治中间帧丢包永久丢数）**：
   - **严禁用单一 `ackServerTick` 推进所有通道的 `ackVersion`！**
   - 服务端每个 `NetConnection` 维护最近 64 个已发状态包的环形账本：`SentPacketRecord { packetSeq, serverTick, dirtyEntities: Array<{ netId, spawnEpoch, conditionEpoch, toVersion }> }`（**仅记录该包内实际写入了非空状态 `diff` 的实体**；纯 RPC 或空 Diff 实体不记入）。
   - 客户端在收到 `UnreliableStatePacket` 时更新接收位图，并在上行包回传 **`ackPacketSeq: uint32` + `ackPacketBitfield: uint32`**（一次性确认最近 33 个不可靠状态包中哪些真正到达了客户端）。
   - 服务端收到 `ackPacketSeq + ackPacketBitfield` 后，仅对**被明确位图确认到达的 `packetSeq`** 查表：若对应 `ActorChannel` 的 `spawnEpoch` 与 `conditionEpoch` 仍匹配，则将 `channel.ackVersion = Math.max(channel.ackVersion, record.toVersion)`！
   - **自愈证明**：若 `packetSeq=10`（含实体 X 的变更）在网络上丢失或被 WS 水位控制覆盖丢弃，而 `packetSeq=11`（不含实体 X）到达客户端，客户端位图仅确认 `11` 未确认 `10` -> 服务端查 `11` 的账本无 X -> X 的 `channel.ackVersion` 保持 `9` 不动 -> 下一帧 `buildDiff(9, 12)` 自动把第 10 帧丢失的变更一并带上，**100% 最终一致自愈**！

```text
[Server Tick 流水线 (如 20Hz / 50ms)]
  Step 1 (处理上行): 按 ackPacketSeq + ackBitfield 精确查 SentPacketRecord 推进各通道 ackVersion；
                    执行限流/Schema 校验通过的客户端 @serverRpc (移动输入队列批量按序消化)
  Step 2 (版本递增): world.worldTick += 1 (currentVer)
  Step 3 (单次采样): 遍历活跃实体执行 entity.captureChanges(currentVer)
  Step 4 (按连接发包):
    ├── 控制流存在 Spawn / Deactivate / Destroy / OwnerChange(带条件补齐快照) / 可靠 RPC / FullReset
    │   └── 编码 ReliableControlPacket -> transport.send(ReliableOrdered)
    └── 状态流收集各活跃通道 buildDiff(ch.ackVersion, currentVer, ctx) + 不可靠 RPC
        └── 分配 packetSeq，登记 SentPacketRecord，编码 UnreliableStatePacket -> transport.send(UnreliableSequenced)
  Step 5 (硬窗口 GC): 每 60 Ticks 标记超期慢通道 needsFullReset 并执行 pruneHistory(effectivePruneVer)
```

### 6.3 `ClientNetDriver` 代际保护（`spawnEpoch`）与 `Bound -> Active` 两阶段引用屏障

为彻底根除①异步 `await loadPrefab()` 并发重复实例化、②实体快速进出 AOI（`Spawn -> Deactivate/Destroy -> Spawn`）旧异步回调晚归误杀新一代实例、③子实体（如武器）比父实体（如角色）先加载完成、④交叉循环引用产生伪 `null` 二次 `OnRep` 四大难题，客户端通道采用 **`spawnEpoch` 代际令牌 + 四态屏障状态机**：

```text
  收到 SpawnOp(netId, spawnEpoch)
  [ 不存在/Dormant ] ────────────────────────► [ Spawning (绑定当前 spawnEpoch) ]
                                                  │  - 异步 loadPrefab 闭包捕获 spawnEpoch；回调首行校验
                                                  │    epoch === channel.spawnEpoch，不匹配直接丢弃回收！
                                                  │  - 加载期间到达的同 epoch 状态包/RPC 按序入 pendingFrames[]
                                                  ▼ (Prefab 实例化完成，暂存于未激活节点池)
                                               [ Bound (已绑定身份，等待父节点与同帧引用) ]
                                                  │  - 立即注入 netId/ownerConnId 并注册进 PackageMap
                                                  │    (此时其他对象对本 netId 的交叉引用即可直接解析拿到实例，破除循环等待！)
                                                  │  - 若 parentNetId != 0 且父实体尚在 Spawning：挂入父通道
                                                  │    waitingChildren[] 等待；父一旦 Bound 立即 setParent 并刷新世界矩阵
                                                  ▼ (父节点就绪 + 首帧同批 Bound 引用解析完毕)
  [ Destroyed/Dormant ] ◄──(Destroy/Deactivate) [ Active (正式激活并提交回放) ]
                                                     - 激活节点，写入 initialSnapshot，一次性触发首帧 OnRep(isInitial=true)
                                                     - 按序回放 pendingFrames (applyDiff -> OnRep -> RPC)
```

### 6.4 `PackageMap` 与两类 `NetGUID` 规范

1. **ID 空间划分**：
   - **静态场景预置对象（`netId: 1 ~ 9999`）**：摆在 `.scene` 关卡里的同步节点，由编辑器持久化分配唯一静态 `netId`（启动时做冲突断言，不依赖易碰撞的路径哈希），前后端加载同一场景即自动绑定。
   - **动态生成对象（`netId: 10000+` 单调自增 + `spawnEpoch: uint32`）**：由服务端 `netWorld.spawn(prefabKey)` 创建；AOI 离开视野发送 `DeactivateOp`（可回收到客户端休眠对象池），再次进入视野递增 `spawnEpoch`。
2. **跨实体引用无抖动绑定**：
   - 因为同一 `ReliableControlPacket` 内的所有 `SpawnOp` 均先进入 `Bound` 阶段登记入 `PackageMap` 后再统一提交 `Active` 与 `OnRep`，同帧生成的互相引用实体（A 指向 B、B 指向 A）在首次触发 `OnRep` 时均已拿到真实引用，**不会先触发一次伪 `null` 再触发真实值**；若引用指向 AOI 视野外的未知 `netId`，则稳定保持为 `null` 直至目标进入视野 `Bound` 时触发一次变更通知。

### 6.5 `ITransport` 传输层抽象与网络帧结构

```ts
export enum SendReliability {
    ReliableOrdered = 0,   // 用于握手、Spawn/Destroy、可靠 RPC
    UnreliableSequenced = 1 // 用于高频状态帧、不可靠移动输入与特效 RPC（旧包直接丢弃）
}

export interface ITransportServer {
    start(options?: any): Promise<void>;
    stop(): void;
    send(connId: number, data: string | Uint8Array, reliability: SendReliability): void;
    disconnect(connId: number, reason?: string): void;
    onConnect: (connId: number) => void;
    onDisconnect: (connId: number, reason: string) => void;
    onMessage: (connId: number, data: string | Uint8Array) => void;
}

export interface ITransportClient {
    connect(options?: any): Promise<void>;
    disconnect(): void;
    send(data: string | Uint8Array, reliability: SendReliability): void;
    onConnected: () => void;
    onDisconnected: (reason: string) => void;
    onMessage: (data: string | Uint8Array) => void;
}
```

内置两种开箱即用的实现：
1. **`LoopbackTransport`（编辑器单进程 PIE 神器）**：
   - 内存队列直连，无需启动任何端口。
   - 内置**弱网模拟器配置** `{ latencyMs: 80, jitterMs: 20, packetLossRate: 0.05 }`：对 `UnreliableSequenced` 包按概率模拟随机丢包与抖动延迟，对 `ReliableOrdered` 包模拟重传队头阻塞延迟，在编辑器里一键检验同步鲁棒性！
2. **`WebSocketTransport`（跨端通用生产传输）**：
   - 与旧 `assets/Script/network/NetNode.ts` 完全独立（旧 `NetNode` 留给 HTTP/大厅长连接业务）。
   - 针对 WebSocket 底层为 TCP 的特性，对 `UnreliableSequenced` 包实现 **应用层发送水位控制（Backpressure Coalescing）**：检测 `ws.bufferedAmount > highWaterMark` 时，暂存区的旧不可靠 Tick 帧直接覆盖丢弃，只发最新一帧，防止弱网 TCP 缓冲区积压导致数秒延迟雪崩。

### 6.6 核心网络协议双流帧结构（Wire Packet Schema）

```ts
/** [可靠有序流] 服务端 -> 客户端 控制帧 (ReliableOrdered) */
export interface ReliableControlPacket {
    type: PacketType.ReliableControl;
    serverTick: number;
    serverTimeMs: number;
    spawns?: Array<{
        netId: number;
        spawnEpoch: number;     // 代际号，防异步加载晚归串代
        prefabKey: string;
        parentNetId: number;
        ownerConnId: number;
        conditionEpoch: number;
        pos?: [number, number, number];
        rotY?: number;
        initialSnapshot?: Record<number, any>; // compIndex -> buildFullSnapshot 结果
    }>;
    ownerChanges?: Array<{
        netId: number;
        spawnEpoch: number;
        ownerConnId: number;
        conditionEpoch: number; // 递增条件纪元
        condSnapshot?: Record<number, any>; // 补发新可见的 OwnerOnly / 旧 Owner 的 SkipOwner 当前真值
    }>;
    fullResets?: Array<{        // 超出 maxHistoryTicks 慢客户端的全量重置包
        netId: number;
        spawnEpoch: number;
        resetEpoch: number;
        snapshot: Record<number, any>;
    }>;
    deactivates?: Array<{ netId: number; spawnEpoch: number }>; // 离开 AOI 休眠
    destroys?: Array<{ netId: number; spawnEpoch: number }>;    // 彻底销毁
    reliableRpcs?: Array<{
        netId: number;
        spawnEpoch: number;
        compIndex: number;
        rpcIndex: number;
        args: any[];
    }>;
}

/** [不可靠最新状态流] 服务端 -> 客户端 状态帧 (UnreliableSequenced) */
export interface UnreliableStatePacket {
    type: PacketType.UnreliableState;
    packetSeq: number;          // 单调递增状态包序号，对应服务端 SentPacketRecord 账本
    serverTick: number;
    serverTimeMs: number;
    ackClientInputSeq: number;  // 确认已处理的客户端移动输入序号
    ackedControlEpoch?: number; // 移动控制纪元回执
    channels?: Array<{
        netId: number;
        spawnEpoch: number;
        conditionEpoch: number;
        diffs?: Record<number, any>;
        unreliableRpcs?: Array<{
            compIndex: number;
            rpcIndex: number;
            args: any[];
        }>;
    }>;
}

/** 客户端 -> 服务端 上行帧 */
export interface ClientUpstreamPacket {
    type: PacketType.ClientUpstream;
    ackPacketSeq: number;       // 客户端收到的最高 UnreliableStatePacket.packetSeq
    ackPacketBitfield: number;  // 前 32 个状态包接收位图 (bit i = packetSeq - 1 - i 是否收到)
    clientTimeMs: number;
    rpcs?: Array<{
        netId: number;
        compIndex: number;
        rpcIndex: number;
        reliable: boolean;
        args: any[];
    }>;
}
```

---

## 7. 阶段 1 详细设计（三）：Layer 3 `sync/cocos` 引擎桥接、权限模型与 RPC

### 7.1 `NetIdentity`（升级版 `NodeSync`）与防混淆静态索引

1. **嵌套边界截断与冻结扫描时机**：
   - `NetIdentity` 在节点实例化后、`onEnable` 激活业务脚本前的绑定阶段（`Bound`）深度优先遍历子树收集 `NetBehavior` 组件；一旦进入 `Active` 即冻结组件布局表（运行期动态挂载的网络对象必须作为带独立 `NetIdentity` 的子实体通过 `parentNetId` 挂载）。
   - **一旦某个子节点 `child` 自身挂载了另一个 `NetIdentity`，立即停止深入该 `child` 子树**！
2. **子节点序号路径 + `@netClass` 确定性 `compIndex`（无惧重名兄弟与混淆）**：
   - 每个 `NetBehavior` 子类必须用 `@netClass('UniqueClassTag')` 装饰。
   - 为避免同名兄弟节点（如两个子节点都叫 `"Weapon"`）碰撞以及动态插入纯客户端特效节点干扰，只有含 `NetBehavior` 的节点参与布局：组件锚点使用 **Prefab 序列化子节点序号路径（或显式 `@property netSlot: number`）+ `netClassTag` + 同节点声明序号**，在 `finalize()` 时断言唯一且总数 `<= 255`，生成 `1 Byte` `compIndex` 并汇入握手 `schemaHash`。

### 7.2 `NetRole` 三态权限模型与动态 `setOwner` 条件补齐

每个 `NetIdentity` 根据当前所在的 `NetWorld.mode` 和 `ownerConnId === localConnId` 自动派生出唯一确定的 `NetRole`：

| 运行端 | 条件 | 派生的 `NetRole` | 典型代表与行为准则 |
| :--- | :--- | :--- | :--- |
| **服务端 (`ServerNetWorld`)** | 所有实体 | **`Authority`（权威端）** | 执行 AI 寻路、伤害裁决、物理校验、刷怪，拥有修改 `@replicated` 属性的唯一权力 |
| **客户端 (`ClientNetWorld`)** | `ownerConnId === myConnId` | **`AutonomousProxy`（自主主控端）** | **本机玩家控制的英雄**：采集摇杆/按键输入、允许发起 `@serverRpc`、本地 0 延迟移动预测、接收 `OwnerOnly` 属性、跳过 `SkipOwner` 常规覆盖 |
| **客户端 (`ClientNetWorld`)** | `ownerConnId !== myConnId` | **`SimulatedProxy`（模拟表现端）** | **其他队友或所有怪物/Boss**：禁止发 `@serverRpc`、不做输入预测，只根据服务端下发的状态做平滑插值、播放 `OnRep` 与 `@multicastRpc` 表现 |

**动态所有权转移一致性（`conditionEpoch`）**：
- 服务端调用 `netWorld.setOwner(identity, newConnId)` 时，框架自动递增 `identity.conditionEpoch`：
  1. 对**新 Owner 连接**，立即通过可靠控制流 `OwnerChangeOp.condSnapshot` 补发所有 `RepCond.OwnerOnly` 字段的当前内存真值（解决此前未变过的私有属性如初始金币因 `version < ackVersion` 永远发不给新 Owner 的问题）；
  2. 对**旧 Owner 连接**，立即补发所有 `RepCond.SkipOwner` 字段的当前权威真值（清除旧主控端的本地预测残留），随后在两端触发 `onRoleChanged(newRole, oldRole)`。

### 7.3 `NetBehavior` 开发体验与装饰器 API 契约

`NetBehavior` 继承自 Cocos 原生 `cc.Component`，开发者在 Cocos Creator 编辑器里挂载、拖拽引用与普通组件**完全无异**：

```ts
@ccclass('HeroCombat')
@netClass('HeroCombat')
export class HeroCombat extends NetBehavior {
    // 同时兼容 Cocos 编辑器面板调参与网络自动复制！
    @property(CCInteger)
    @replicated({ onRep: 'onHpRep' })
    public hp: number = 500;

    @replicated({ cond: RepCond.OwnerOnly })
    public skillCooldowns: number[] = [0, 0, 0];

    @replicated()
    public currentTarget: NetIdentity | null = null; // 自动按 NetGUID 同步引用！

    // 便捷权限判断属性（全部代理自所属 NetIdentity）
    // this.hasAuthority   -> role === NetRole.Authority
    // this.isLocalPlayer  -> role === NetRole.AutonomousProxy
    // this.isSimulated    -> role === NetRole.SimulatedProxy
    // this.isServer / this.isClient

    /** 客户端主控调用 -> 自动打包发往服务端，经 Owner 校验后在服务端执行方法体 */
    @serverRpc({ reliable: true })
    public requestCastSkill(skillId: number, aimDirX: number, aimDirZ: number): void {
        if (!this.validateSkill(skillId)) return;
        this.hp -= 10;
        // 服务端调用多播 RPC -> 服务端本地执行(可选) + 广播给 AOI 内所有客户端执行
        this.playCastSkillFx(skillId, aimDirX, aimDirZ);
    }

    /** 服务端调用 -> 广播给所有可见客户端执行表现 */
    @multicastRpc({ reliable: false })
    public playCastSkillFx(skillId: number, aimDirX: number, aimDirZ: number): void {
        if (this.isDedicatedServer) return; // 无头服务端自动跳过纯特效逻辑
        // 客户端直接驱动 Cocos 粒子或骨骼动画！
    }

    /** 服务端调用 -> 仅定向发送给该实体的 Owner 客户端（如弹窗提示“法力不足”） */
    @clientRpc({ reliable: true })
    public notifyCastFailed(reasonCode: number): void {
        // 仅主控客户端收到
    }

    protected onHpRep(newHp: number, oldHp: number): void {
        // 属性变更回调，在所有同帧属性就绪后安全触发
    }
}
```

#### RPC 装饰器底层拦截与安全防护契约：
- **`@serverRpc({ reliable, policy: 'OwnerOnly' | 'AnyClient', maxRateHz, argValidators })`**：
  - 客户端拦截：若 `hasAuthority` 直接本地执行；若满足策略（默认 `OwnerOnly` 即 `isLocalPlayer`）则打包进相应可靠/不可靠上行队列；越权调用直接拦截。
  - **服务端防 DoS 与输入消毒**：服务端网络入口内置每连接令牌桶限流（`maxRpcsPerSec` & `maxPayloadBytes`，超限直接踢下线）；核验 `netId / compIndex / rpcIndex` 合法性与 `policy` 所有权（未知 `netId` 静默丢弃防刷日志）；强制校验参数个数、基础类型与有限数值（拒绝 `NaN / Infinity` 与超长数组/字符串）。
- **`@clientRpc` / `@multicastRpc`**：服务端按 `reliable` 属性分流至 `ReliableControlPacket` 或 `UnreliableStatePacket`，客户端在同帧 `applyDiff` 与 `OnRep` 完成后按序反射调用。

---

## 8. 阶段 2 详细架构设计：类 UE 移动射击同步套件（面向《弓箭传奇》品类）

在阶段 1 地基之上，针对《弓箭传奇》这类**“摇杆高频走位闪避 + 停步自动索敌射击 + 大量飞行弹幕 + 怪物寻路追击”**的核心体验，对标并轻量化裁剪 UE `UCharacterMovementComponent`（CMC），设计三大开箱即用组件。

### 8.1 `CharacterMovementSync`：三端合一角色移动同步组件

抛弃 `origin/joystick` 分支直接用 `RigidBody.setLinearVelocity` 让物理引擎非确定性滑行的做法，改为 **“可插拔确定性运动学步进器（`IMoveSimulator`） + 控制纪元（`controlEpoch`）三态分流管线”**。

#### 1. 核心共享步进函数（前后端运行完全一致的固定量子步进）
```ts
export const FIXED_MOVE_DT = 1 / 30; // 固定运动学量子 33.33ms，客户端不传任意 dt 防篡改

export interface MoveInputCmd {
    seq: number;          // 客户端递增指令号
    controlEpoch: number; // 当前客户端所处的控制纪元（传送/被强制击退时递增）
    moveDirX: number;     // 归一化摇杆输入 [-1, 1]（量化为 int8 省带宽）
    moveDirZ: number;
    aimYaw: number;       // 朝向角
    flags: number;        // 位标志：如 Dash 翻滚冲刺、StopAndShoot 停步瞄准
}

export interface MoveStateSnapshot {
    controlEpoch: number; // 权威控制纪元
    ackSeq: number;       // 当前纪元下已确认的最高输入 seq
    posX: number;
    posY: number;
    posZ: number;
    velX: number;
    velZ: number;
    yaw: number;
    moveMode: number;     // Idle | Moving | Dashing | ForcedKnockback | Stunned
}
```
步进器 `stepMove(prevState, cmd, moveSpeed, FIXED_MOVE_DT)` 支持接入场景碰撞查询（Circle-vs-AABB 滑动碰撞 Slide Collision）。

#### 2. 三端运行流水线（含强制位移 `controlEpoch` 仲裁与跨频消化）

- **A. 本机主控端（`AutonomousProxy`）—— 零延迟预测 + 控制纪元仲裁 + 视觉平滑**：
  1. **30Hz 固定量子采样预测**：在 `update(dt)` 中累加时间，每满 `FIXED_MOVE_DT (33.3ms)` 生成一条携带当前 `controlEpoch` 的 `MoveInputCmd`（若处于 `ForcedKnockback / Stunned` 服务端强制接管态，则暂停本地摇杆位移预测，仅随权威速度插值），存入容量 128 的环形缓冲 `savedMoves`，并通过不可靠上行发送最近 3 条冗余输入包。
  2. **服务端权威对账、控制纪元切换与回滚重演（Reconciliation）**：
     - 收到服务端 `authMoveState`：
       - **若 `authMoveState.controlEpoch > localControlEpoch`（服务端发生了传送、击退开始/结束或眩晕打断）**：立即同步 `localControlEpoch = authMoveState.controlEpoch`，**清空旧纪元的所有 `savedMoves`**（防止把传送前或被击退期间的无效摇杆输入重演到新位置上造成连环拉扯！），直接对齐到 `authMoveState`。
       - **同纪元常规对账**：在 `savedMoves` 中查找 `seq === authMoveState.ackSeq`（若 `ackSeq` 已超出 128 窗口则直接硬重置）：误差 `< 0.08m` 且 `moveMode` 一致则静默丢弃旧历史；误差超限则从 `authMoveState` 按序重演所有 `seq > ackSeq` 的同纪元输入得到 `correctedPos`。
  3. **视觉与逻辑节点分离平滑**：模型子节点 `visualRoot` 在回滚瞬间叠加 `visualErrorOffset += (oldLogicalPos - correctedPos)`（传送事件除外，传送直接清零偏移瞬移），每渲染帧按 `Math.exp(-15 * renderDt)` 指数衰减平滑消解误差。

- **B. 服务端（`Authority`）—— 20Hz 批量消化 30Hz 输入队列 + 时间预算桶**：
  - **跨频无积压调度**：服务端 20Hz（每 50ms 一次）网络 Tick 中，先按 `seq` 去重并过滤掉 `cmd.controlEpoch !== entity.controlEpoch` 的过期纪元输入，随后在一个循环内**按序消费该连接缓冲区中所有尚未处理的合法输入指令**（平均每 20Hz Tick 消费 1.5 条 `33.3ms` 固定量子步进，单 Tick 最多允许追赶 6 条防恶意洪泛），绝不产生队列积压。
  - **防加速外挂（SpeedHack Protection）**：在 `seq` 去重之后，每消费 1 条指令扣除 `33.33ms` 的 `timeCreditMs` 令牌桶（随服务端真实流逝时间补充，上限容忍 `200ms` 网络抖动突发），透支指令直接丢弃并在下帧拉回。

- **C. 远端观察端（`SimulatedProxy`）—— 延迟插值缓冲 + 自动动画状态绑定**：
  - 维护最近 5 个快照的 `snapshotBuffer`，按 `renderTime = syncedServerTime - 100ms` 做 Hermite/线性插值与最短弧度角插值，自动驱动 `idle / running / idleAim / walkAim` 动画切换。

### 8.2 `ProjectileSyncManager`：零每帧开销的高频弹幕同步（《弓箭传奇》专项优化）

《弓箭传奇》后期同屏常有 **100+ 飞行投射物**，**投射物绝不创建独立的 `NetIdentity` 走每帧属性扫描**：
1. 场景中仅挂载唯一管理器 `ProjectileSyncManager extends NetBehavior`。
2. **发射瞬间**：服务端通过可靠控制流批量下发 `ProjectileSpawnEvent`：
   `{ bulletId: uint32 (含代际防回绕), configId: uint16, casterNetId: uint32, targetNetId: uint32, fireServerTimeMs: uint32 (相对房间启动毫秒，带模回绕保护), origin: Vec3, dir: Vec3, seed: uint16 }`。
3. **确定性固定子步长追赶 + 视觉出膛平滑（不篡改物理 `dt`）**：
   - 客户端收到发射事件时，计算滞后时间 `lagMs = clamp(syncedServerTimeMs - fireServerTimeMs, 0, 250)`。
   - **逻辑弹头**：直接使用与服务端完全相同的固定碰撞量子（如 `16.6ms` Swept Ray/Circle 碰撞）一次性步进 `floor(lagMs / 16.6)` 步到达当前权威逻辑位置（**严禁把未来渲染帧的物理 `dt` 乘以 `1.2x` 放大**，彻底避免放大步长导致薄墙穿透或墙壁反弹法线/反射点与服务端分叉！）。
   - **视觉箭体**：渲染子节点初始施加 `visualOffset = gunMuzzlePos - logicalBulletPos`，在前 `100ms` 内指数衰减吸附到逻辑弹头——既保证了枪口出膛视觉连贯不截断，又保证了墙壁反弹轨迹与服务端 100% 严丝合缝！
4. **命中与销毁权威裁决**：真正扣血、反弹销毁或分裂一律以服务端可靠下发的 `ProjectileImpactEvent` 及权威 TTL 超时兜底为准。

### 8.3 动画帧判定与服务端寻路（`NavAgentSync`）协同
- **骨骼动画攻击判定**：服务端对需要读取武器骨骼挂点（Socket）判定的角色强制设置 `SkeletalAnimation.useBakedAnimation = false`（走 CPU Realtime 骨骼采样路径并刷新骨骼世界矩阵，不依赖 GPU 预烘焙蒙皮纹理），保证无头模式下攻击帧挂点坐标精确可靠。
- **寻路怪物移动**：服务端寻路产出的航点速度驱动怪物的 `CharacterMovementSync`（客户端为 `SimulatedProxy` 平滑插值），急折角拐点主动标记快照消除切角。

---

## 9. 阶段 3 详细架构设计：Cocos 无渲染高性能独立服务端宿主

为了让阶段 1、2 开发好的战斗场景脱离浏览器以纯 Node.js 高性能部署到 Linux 云服务器，阶段 3 提供 `server/headless/` 无头运行时套件（**开工前先执行最小引擎验证 Spike：在 Node.js 中加载当前项目 3.7.3 构建出的 `cocos-js/cc.js`，实测验证 `EmptyDevice` 初始化与 CPU Realtime `SkeletalAnimation` Socket 坐标与浏览器端在容差内完全一致**）。

### 9.1 核心架构原理（基于编辑器构建产物 + Cocos `EmptyDevice` + 渲染旁路）

> **构建输入契约（Builder Call）**：由于源码态的 `.fbx` 模型/骨骼与 `.meta` UUID 依赖 Cocos Creator 资产编译器转换为运行时 `.cconb` 与 `config.json` Bundle 清单，无头服务端**不直接解析源码态 `assets/` 目录**，而是以 **Cocos Creator 导出的 Web 构建产物目录（如 `build/web-desktop` 或 `build/web-mobile` 无混淆包，内含编译好的 `cocos-js/cc.js` 与序列化好的 Asset Bundles）** 作为标准输入源。这与 `assets/docs/plan.png` 中的 `Building pipeline generate server code` 完全契合。

```text
┌─────────────────────────────────────────────────────────────────────┐
│ Linux Node.js Process (V8 Runtime, 无 GPU / 无 X11 / 无 Chromium)    │
│                                                                     │
│  1. Host Polyfill Layer (server/headless/dom-shim.ts, ~250 行)      │
│     - 注入最小化 globalThis.window / document / navigator / Canvas  │
│     - XMLHttpRequest / fetch 重定向至本地文件系统路由               │
│                                                                     │
│  2. Headless Asset Pipeline (server/headless/fs-asset-loader.ts)    │
│     - 接管 cc.assetManager.downloader & parser：                    │
│     - .json / .prefab / .scene / .cconb (骨骼动画剪辑) -> fs 直读    │
│     - .png / .jpg / .webp / .astc / .mp3 / .ogg -> 直接返回 1x1 空桩│
│       (零图像解码 CPU 开销，零纹理像素内存占用！)                    │
│                                                                     │
│  3. Cocos Engine Core (Empty GFX Backend)                           │
│     - 引导绑定空 GFX 渲染设备（所有纹理/Buffer/DrawCall 空操作返回） │
│     - 强制全局 SkeletalAnimation.useBakedAnimation = false (CPU采样)│
│     - 裁剪渲染提交：保留 Scheduler / AnimationManager / Physics      │
│       / Component 生命周期 / ServerNetDriver，跳过渲染管线与 UI 排版 │
└─────────────────────────────────────────────────────────────────────┘
```

### 9.2 多房间与 PIE 多世界物理空间隔离策略（防全局 `PhysicsSystem` 串扰）
- **核心引擎约束**：Cocos 3.x 的 `cc.PhysicsSystem.instance` 是**全局单物理世界**，仅靠不同的 `RoomRootNode` 父节点并不能隔离同处世界坐标 `(0, 0, 0)` 的碰撞体与全局 `raycast`！
- **标准隔离方案**：
  1. **生产环境首选（`worker_threads` / 多进程隔离）**：1 个 Worker 线程（或进程）独立承载 1 个重度 3D 物理权威世界，彻底拥有独立的 V8 上下文与独立的 `PhysicsSystem` 实例，零串扰、吃满多核。
  2. **单进程多世界模式（包括编辑器单窗口 PIE `ServerWorld + N ClientWorld` 以及轻量 2.5D 多房间共享进程）**：
     - `NetWorld` 内置**世界空间格点偏移（`worldOriginOffset = Vec3(worldIndex * 5000, 0, 0)`）**！每个 `NetWorld` 根节点自动平移到互不重叠的物理象限，网络传输与 `NetBehavior` 内部读写统一使用相对于所属 `NetWorld` 根节点的**局部世界坐标**，射线/碰撞查询封装自动加上 `worldOriginOffset`（且 PIE 模式下客户端表现世界的纯视觉克隆体默认禁用权威物理碰撞组），彻底杜绝同场景多世界碰撞串扰！

---

## 10. 关键工程决策汇总与实现留白边界

### 10.1 已明确拍板的架构与工程决策
1. **服务端运行引擎路线（用户决策）**：采用前后端共跑同一套 Cocos 引擎与 `cc.Component` 脚本的 Dedicated Server 路线（满足动画、骨骼挂点、寻路等引擎原生能力的强需求），拒绝前后端逻辑重写两套。
2. **四层微内核解耦（用户确认）**：严格按 `sync/core`（零 `cc` 依赖） → `sync/driver`（零 `cc` 依赖） → `sync/cocos` → `sync/components` 划分，通过 `TypeRegistry` 插件式注册引擎数据类型。
3. **[Builder Call] 实施分期边界**：文档拉通三阶段完整契约，实施按 `阶段 1 -> 阶段 2 -> 阶段 3` 分独立计划逐阶段落地，首个实施计划仅执行**阶段 1**。
4. **[Builder Call] 读写分离与内存 GC**：将 `IReplicator.genDiff` 拆分为每帧单次写的 `captureChanges(ver)` 与按连接只读过滤的 `buildDiff(fromVer, toVer, ctx)`；新进视野统一走 `ResetFull` 全量快照，并基于 `minAckVersion` 定期裁剪容器历史序列。
5. **[Builder Call] 权限与防混淆身份机制**：采用 `@netClass('Tag')` + 相对路径确定性整数 `compIndex/propIndex` 替代场景绝对路径字符串；内置 `Authority / AutonomousProxy / SimulatedProxy` 三态 `NetRole` 与 `ClientActorChannel` 异步加载防重入缓冲队列。
6. **[Builder Call] 无 GUI 编辑器环境的 CLI 自动化测试保障**：针对 Linux 服务器/CI 环境未安装 Cocos Creator GUI 编辑器的情况，Layer 1 (`core`) 与 Layer 2 (`driver`) 保持纯 TS 零 `cc` 依赖直接由 Node 测试运行器执行；Layer 3 (`cocos`) 与 Layer 4 (`components`) 在测试目录提供轻量 `test/mocks/cc-stub.ts`（模拟 `Node` 层级树、`Component` 生命周期与 `Vec3/Quat` 数学库），确保全部四层核心逻辑在纯命令行下均可 100% 自动化回归验证。
7. **[Builder Call] 阶段 2 整合 `origin/joystick` 分支策略**：鉴于 `origin/joystick` 分叉自旧版 Cocos 3.5.1（含 2,170 个模型/配置变更，与 `master` 升级后的 Cocos 3.7.3 `.meta` 及 `CityPack` 资源冲突），阶段 2 **严禁全量 `git merge origin/joystick`**，改为**仅按需提取摇杆与角色控制核心 TS 脚本（`Joystick.ts`、`InputKeyboard.ts` 等）适配至 3.7.3，并直接复用 `master` 现有的 `SyncPlayerPrefab` 与 `CityPack` 资源**。
8. **[Builder Call] 阶段 3 无头服务端资产供给方式**：`server/headless/` 以 Cocos Creator 导出的 Web 构建产物目录（`cocos-js/cc.js` + Asset Bundles）作为标准输入，无需重新编译 Cocos C++ 源码或重写 `.fbx` 导入编译器。

### 10.2 留给实现阶段的合理自由度（Left to the Builder）
1. `BinaryCodec` 中具体的类型 Tag 字节枚举值与浮点半精度/定点压缩的位宽编码细节（需保证单测往返无损或在声明精度误差内）。
2. `LoopbackTransport` 内部使用 `setTimeout` 还是基于引擎帧驱动的虚拟时钟优先队列来实现延迟模拟器（推荐基于虚拟时钟队列，方便在单测中无需真实等待即可瞬间跑完 1000 帧弱网测试）。
3. `IAoiPolicy` 在阶段 1 默认提供 `GlobalBroadcastAoiPolicy`（房间内全员可见，已满足《弓箭传奇》单房间小队规模），同时预留 `Grid2DAoiPolicy`（九宫格视野裁剪）接口供大地图模式按需启用。
4. 现有示例场景（`SyncExmaple.ts` / `SyncUI.ts`）迁移至新 `NetWorld + LoopbackTransport` 时的 UI 按钮布局与调试面板展示样式。

---

## 11. 验收与测试策略（Verification Plan）

### 11.1 纯 Node.js / CLI 自动化单元测试（覆盖 Layer 1 & Layer 2，零引擎依赖毫秒级运行）
1. **`core` 容器与对象 Fuzz 测试（继承并升级现有 500 轮随机测试）**：
   - 验证 `ObjectScanner`、`SimpleArray`、`Array`、`ArrayLink`、`SimpleSet`、`SimpleHash`、`Hash` 在 **3 个不同 Ack 频率的模拟客户端 + `RepCond` 条件过滤 + 每 20 帧执行 `pruneHistory` 裁剪 + 中途新客户端 `fromVersion=0` 加入** 混合场景下，最终状态 100% `isEqual` 且 `actionSequence.length` 始终有界不泄漏。
2. **`driver` 弱网与异步竞态测试**：
   - 使用虚拟时钟驱动 `ServerNetDriver` + `LoopbackTransport(丢包率 15%, 抖动 0~100ms)` + 模拟耗时 120ms 的异步 `MockEntitySpawner`：
   - 验证**绝不重复触发同一个 `netId` 的 Spawn**；
   - 验证异步加载期间到达的多个属性变更、`OnRep`、RPC 和交叉的 `NetEntityRef` 引用，在加载完成瞬间严格按帧序无损回放；
   - 验证非 Owner 客户端伪造 `@serverRpc` 被服务端安全拦截拒绝。

### 11.2 Cocos Creator 编辑器联调验收场景
1. **阶段 1 验收 Demo（双世界同屏 PIE 场景）**：
   - 同一场景左侧为 `ServerWorld`，右侧分屏为 `ClientWorld_Player1` 与 `ClientWorld_Player2`；
   - 动态生成带子武器 `NetIdentity` 的角色节点，验证属性同步、`OwnerOnly` 私有属性隔离、`OnRep` 变色表现、`@serverRpc` 与 `@multicastRpc` 保序调用，以及弱网开关打开后的自动状态自愈。
2. **阶段 2 验收 Demo（类《弓箭传奇》移动射击场景）**：
   - 接入 `origin/joystick` 摇杆与角色模型，开启 `100ms` 模拟延迟：验证主控摇杆走位零延迟、撞墙与服务端击退平滑和解不闪现、另一客户端观察走位与转向动画 60FPS 丝滑插值、连射扇形箭矢命中怪物结算一致。
