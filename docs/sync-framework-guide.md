# Cocos Creator 类 UE 状态同步网络框架开发者指南（State-Sync v2）

> 面向 Cocos Creator 3.7.x / 3.8.x（TypeScript）的服务端权威状态同步框架。对标 Unreal Engine `UNetDriver / UActorChannel / ENetRole / UCharacterMovementComponent`，实现 **“一套 `cc.Component` 业务脚本、前后端共跑、编辑器单窗口弱网联调、Linux Node.js 无渲染独立开服”**。

---

## 1. 四层单向解耦架构概览

整个同步框架严格按四层单向依赖拆分，底层绝不反向引用上层：

```text
Layer 4: 玩法同步组件层 (assets/Script/sync/components/ & movement/)
  ├── CharacterMovementSync  —— 0ms 主控预测 + controlEpoch 强制位移仲裁 + 120ms 远端插值 + 动画自动驱动
  ├── ProjectileSyncManager  —— 零 per-bullet NetIdentity 的事件流高频弹幕（支持多段反弹 / 穿透 / 固定步长滞后追赶）
  └── NavAgentSync           —— 服务端权威 A* 寻路 + 航点平滑 + 急拐点精准同步
           │
           ▼
Layer 3: Cocos 引擎桥接层 (assets/Script/sync/cocos/)
  ├── NetIdentity            —— 挂载在 Prefab 根节点的网络身份锚点（NetGUID / NetRole / Owner / PIE 坐标偏移）
  ├── NetBehavior            —— 业务组件基类（提供 hasAuthority / isLocalPlayer / isSimulated 等权限语义）
  ├── CocosTypeAdapters      —— Vec2 / Vec3 / Quat / Color 多消费者只读安全复制器
  └── CocosPrefabSpawner     —— 异步 Prefab 加载、对象池复用与父子挂载管理
           │
           ▼
Layer 2: 网络驱动与通道层 (assets/Script/sync/driver/)          [零 cc 依赖，可独立单测]
  ├── NetWorld               —— 多实例隔离世界容器（内置 worldOriginOffset 物理象限隔离）
  ├── ServerNetDriver        —— 5 步权威 Tick 管线 + 双流分发 + 包级 SentPacketRecord 丢包自愈 + 硬窗口 GC
  ├── ClientNetDriver        —— schemaHash 握手 + spawnEpoch 防异步串代 + Bound->Active 引用屏障 + PLL 时钟平滑
  └── ITransport             —— LoopbackHub（虚拟时钟弱网模拟） / WebSocketTransport（双端背压合帧）
           │
           ▼
Layer 1: 复制与编解码微内核 (assets/Script/sync/core/)           [零 cc 依赖，可独立单测]
  ├── IReplicator 体系        —— 读写分离（每 Tick captureChanges 1 次，每连接只读 buildDiff / buildFullSnapshot）
  ├── ClassRepLayout         —— 确定性属性/RPC 静态索引（防混淆）+ 全局 schemaHash
  ├── Decorators             —— 兼容 Cocos Babel 与标准 tsc/esbuild 的 @netClass / @replicated / @*Rpc
  └── Codec                  —— JsonCodec（调试抓包） / BinaryCodec（VarInt + Bitmask + 定点量化，省 90% 带宽）

独立服务端宿主层 (server/)
  ├── server/headless/       —— dom-shim + fs-asset-loader（贴图/音频零解码空桩）+ HeadlessEngineHost
  ├── server/ArcheroDedicatedRoom.ts —— 单房间权威战斗世界 + 动态玩家槽位生命周期
  └── server/DedicatedServer.ts      —— 30Hz 多房间独立 WebSocket 权威服 + /health 监控
```

---

## 2. 5 分钟快速上手：创建你的第一个同步 Prefab

### 步骤 1：编写 `NetBehavior` 组件脚本

在任意业务脚本中继承 `NetBehavior`，并加上 `@ccclass` 与 `@netClass`（**`@netClass` 标签名用于跨端混淆安全映射，全项目必须唯一**）：

```ts
import { _decorator, CCInteger } from 'cc';
import { NetBehavior } from '../sync/cocos/NetBehavior';
import { NetIdentity } from '../sync/cocos/NetIdentity';
import { netClass, replicated, serverRpc, clientRpc, multicastRpc } from '../sync/core/Decorators';
import { ContainerKind, OnRepMeta, RepCond, RpcPolicy } from '../sync/core/Types';

const { ccclass, property } = _decorator;

@ccclass('HeroCombat')
@netClass('HeroCombat')
export class HeroCombat extends NetBehavior {
    // 1. 基础属性复制 + OnRep 回调（同时兼容 Cocos 编辑器面板 @property）
    @property(CCInteger)
    @replicated({ onRep: 'onHpRep' })
    public hp: number = 100;

    // 2. 仅同步给本实体 Owner（私有技能冷却 / 金币，不泄露给其他玩家）
    @replicated({
        cond: RepCond.OwnerOnly,
        container: ContainerKind.Array,
        elementType: Number,
    })
    public skillCooldowns: number[] = [0, 0, 0];

    // 3. 跨实体引用（自动按 NetGUID 同步并在目标 Bound 时无抖动绑定）
    @replicated({ isEntityRef: true })
    public lockedTarget: NetIdentity | null = null;

    // 4. 客户端主控 -> 服务端权威请求（框架自动校验 OwnerOnly 权限 + 限流 + 参数消毒）
    @serverRpc({ reliable: true, policy: RpcPolicy.OwnerOnly })
    public requestCastSkill(skillId: number, aimX: number, aimZ: number): void {
        if (!this.hasAuthority) return; // 权威逻辑只在服务端执行
        if (this.hp <= 0) return;
        this.hp = Math.max(0, this.hp - 5);
        this.playCastFx(skillId, aimX, aimZ);
    }

    // 5. 服务端 -> 所有可见客户端多播表现（无头服务端自动跳过纯特效）
    @multicastRpc({ reliable: false })
    public playCastFx(skillId: number, aimX: number, aimZ: number): void {
        if (this.isDedicatedServer) return;
        // 播放粒子 / 音效 / 骨骼动画...
    }

    // 6. 服务端 -> 仅发给该实体的 Owner 客户端
    @clientRpc({ reliable: true })
    public notifyTip(code: number): void {
        // 弹窗或本地提示
    }

    // 同一网络帧内所有属性写入完毕后统一批量触发，绝不会出现“字段半更新”
    protected onHpRep(newHp: number, oldHp: number, meta: OnRepMeta): void {
        if (!meta.isInitial && newHp < oldHp) {
            // 触发受击闪红表现
        }
    }
}
```

### 步骤 2：在 Prefab 上挂载 `NetIdentity`

1. 在 Prefab 根节点挂载 `NetIdentity`，填写唯一 `prefabKey`（例如 `'archero/Hero'`）。
2. 将 `HeroCombat` 等 `NetBehavior` 挂载到根节点或任意子节点上（**注意**：若子节点也挂载了独立的 `NetIdentity`，扫描会自动在该子节点截断，各自作为独立实体通过 `parentNetId` 关联）。
3. 服务端生成与授权：

```ts
const heroNode = buildHeroNode();
serverRootNode.addChild(heroNode);
const identity = heroNode.getComponent(NetIdentity)!;

const netId = serverWorld.spawnServerEntity(identity, { prefabKey: 'archero/Hero' });
serverWorld.setOwner(netId, clientConnId); // 授予主控权，客户端自动切换为 AutonomousProxy
```

### 装饰器与权限速查表

| API / 属性 | 作用与注意事项 |
| :--- | :--- |
| `@netClass('Tag')` | 必填，确定性组件标识，防止生产混淆后 `constructor.name` 变化 |
| `@replicated(opts?)` | 支持 `cond`（`Always` / `InitialOnly` / `OwnerOnly` / `SkipOwner`）、`onRep`、`precision`（定点量化精度）、`isEntityRef`、`container` + `elementType` |
| `@serverRpc(opts?)` | 客户端主控调用 -> 服务端执行；默认 `policy: RpcPolicy.OwnerOnly`，服务端自动过滤 `NaN/Infinity`、超长数组及超频洪泛 |
| `@clientRpc(opts?)` | 服务端调用 -> 定向发送给该实体的 Owner 客户端 |
| `@multicastRpc(opts?)` | 服务端调用 -> 广播给 AOI 内所有客户端 |
| `this.hasAuthority` | 当前处于服务端权威端（`NetRole.Authority`） |
| `this.isLocalPlayer` | 当前处于本机主控客户端（`NetRole.AutonomousProxy`） |
| `this.isSimulated` | 当前处于远端观察客户端（`NetRole.SimulatedProxy`）—— 队友与怪物 |

> **容器属性铁律**：凡是数组 / `Set` / `Map` 属性，必须在 `@replicated` 中显式指定 `container` 与 `elementType`（如 `container: ContainerKind.Array, elementType: Number`），以确保空容器初始化也能被正常追踪。

---

## 3. 类《弓箭传奇》动作射击三大套件指南

### 3.1 `CharacterMovementSync`（三端合一移动同步）

只需在角色 Prefab 上挂载 `CharacterMovementSync`，并将模型展示节点拖到 `visualRoot`：

- **主控端（`AutonomousProxy`）**：
  - 调用 `move.setLocalInput(dirX, dirZ, aimYaw, flags)` 与 `move.requestDash()`。
  - 本地 0ms 响应（固定 30Hz 确定性步进 + 60/120Hz 子帧防抖平滑），上行携带最近 3 条冗余指令抗丢包；和解纠偏时仅偏移 `visualRoot` 并按 `Math.exp(-15 * dt)` 指数衰减，绝不瞬移闪现。
- **服务端（`Authority`）**：
  - 内置 `AuthorityInputQueue`（防加速外挂时间令牌桶 + 跨频批量消化）。
  - 击退、眩晕、传送务必调用权威 API：
    - `move.applyForcedKnockback(velX, velZ, durationMs)`
    - `move.applyStun(durationMs)`
    - `move.teleportTo(x, y, z, yaw)`
  - 以上接口会自动递增 **`controlEpoch`**，客户端收到后立刻清空旧纪元预测历史，根治“被击退后连环拉回”。
- **远端观察端（`SimulatedProxy`）**：
  - 自动按 `syncedServerTimeMs - interpDelayMs`（默认 `120ms`）做快照插值与最短弧度转向，并驱动 `Animation` 的 `idle / running / idleAim / walkAim` 状态切换。

### 3.2 `ProjectileSyncManager`（零实体高频弹幕）

同屏 100+ 飞行箭矢 **绝不创建独立 `NetIdentity`**，整个房间只需挂载 1 个 `ProjectileSyncManager`：

1. 服务端调用 `mgr.setArena(arena)`、`mgr.setTargetProvider(...)` 和 `mgr.onAuthoritativeHits = (hits) => ...`。
2. 发射扇形箭时调用 `buildArcheroFanVolley(...)` + `mgr.fireVolley(spawns)`，可靠广播极简事件包。
3. 客户端收到后自动根据 PLL 对齐时钟计算滞后 `lagMs`，逻辑弹头按固定量子 `16.6ms` 一次性确定性追赶（墙体反弹轨迹与服务端 100% 一致），视觉箭体则在枪口处做 100ms 平滑吸附。

### 3.3 `NavAgentSync`（服务端寻路）

在怪物节点上同时挂载 `CharacterMovementSync` + `NavAgentSync`：
- 仅服务端调用 `nav.setPathfinder(gridPathfinder)`、`nav.setTargetPosition(heroX, heroZ)` 与 `nav.stepNavigation(dtSec)`。
- 寻路输出直接驱动服务端 `CharacterMovementSync`，所有客户端以 `SimulatedProxy` 丝滑插值跟随，无需在客户端重跑 A*。

---

## 4. 调试与部署：PIE 弱网实验室 vs 独立无头 Node.js 战斗服

### 4.1 本地双世界弱网实验室（Loopback 3-Pane Sandbox）

无需开两个编辑器或部署外网服务器，直接运行浏览器实时沙盒观察 **Client 1（主控预测） / Dedicated Server（权威寻路） / Client 2（远端插值）** 三联屏对比，并可实时拖动 **RTT / Jitter / 丢包率** 滑块压测：

```bash
npm run demo:archero
# 打开 http://localhost:8787/
```

在 Cocos 编辑器单窗口 PIE 联调中，可参考 `assets/Script/example/sync/SyncUI.ts` 与 `assets/Script/example/archero/ArcheroRoomController.ts`，通过 `LoopbackHub` 在同一场景挂载 `ServerNetWorld(worldIndex=0)` 与 `ClientNetWorld(worldIndex=1, 2)`，利用 `worldOriginOffset = [worldIndex * 5000, 0, 0]` 实现多世界物理碰撞完全隔离。

### 4.2 独立无头 Node.js 权威战斗服（Dedicated Server）

框架提供 `server/headless/` 无渲染宿主与 `server/DedicatedServer.ts` 多房间权威服：

1. **双模式无头引擎宿主（`HeadlessEngineHost`）**：
   - **Source Direct Mode（默认）**：无需打开 GUI 编辑器导出，直接运行源码 TS 逻辑（30Hz `hrtime` 固定时钟、CPU 骨骼挂点世界矩阵传播）。
   - **Build Bundle Mode（生产推荐）**：传入 Cocos Creator 导出的 Web 构建目录（如 `BUILD_DIR=./build/web-desktop`）：
     - `dom-shim.ts` 注入最小化 Node DOM/Canvas/XHR 垫片；
     - `fs-asset-loader.ts` 对 `.json / .prefab / .scene / .cconb` 走 `fs` 直读，对 `.png / .jpg / .webp / .astc / .mp3 / .ogg` **零解码直接返回 1x1 空桩**（节省大量 CPU 与内存）；
     - 启用 Empty GFX 后端、强制 `SkeletalAnimation.useBakedAnimation = false`（CPU 实时计算武器挂点坐标），并旁路 `director.root.frameMove` 渲染提交。
2. **启动独立权威服与多标签页真 WebSocket 联机开黑**：

```bash
# 方式 A：单独启动 30Hz 独立 Node.js 权威战斗服（端口 8788，含 /health 监控接口）
npm run server:archero

# 方式 B：一键同时启动 8788 独立权威服 + 8787 Web 沙盒客户端
npm run demo:live
```

打开浏览器访问 `http://localhost:8787/`，点击顶部切换到 **`Live Dedicated Server (WebSocket Co-op)`** 模式，再打开第 2、第 3 个浏览器标签页（或局域网同事电脑访问同一地址），即可各自操控不同配色的弓箭手（P1 青蓝 / P2 翡翠 / P3 紫罗兰 / P4 琥珀）同房并肩打怪！

3. **房间路由与健康检查**：
   - 自动匹配房间：`ws://<host>:8788/`（每房默认最多 4 人，满员自动开新房，房间间按 `worldIndex * 5000` 空间隔离）。
   - 指定房间号组队：`ws://<host>:8788/?room=squad-1`。
   - 健康监控接口：`GET http://<host>:8788/health`（已开启 CORS，返回当前无头模式、在线连接数、各房间玩家数/怪物数/击杀数与 `worldTick`）。

---

## 5. 常用开发与验证命令

```bash
# 1. 严格检查 Layer 1/2 零引擎依赖纯核心代码
npm run check:core

# 2. 运行全量自动化回归测试（core + driver + cocos + movement + headless server + 真实 WebSocket 双人联机）
npm test

# 3. 构建浏览器沙盒 IIFE 包
npm run build:demo

# 4. 启动本地 3-Pane Loopback 弱网实验室 (http://localhost:8787)
npm run demo:archero

# 5. 启动独立无头 Node.js 30Hz 权威战斗服 (ws://localhost:8788 & /health)
npm run server:archero

# 6. 一键同时拉起独立战斗服 + 浏览器联机客户端
npm run demo:live
```
