# Phase 2: UE-Style Archero Movement & Projectile Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans (or batched `gemini-4-neon` subagents as requested by user) to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建阶段 2 类 UE 移动射击同步套件（`CharacterMovementSync`、`ProjectileSyncManager`、`NavAgentSync`、移植自 `origin/joystick` 的输入套件与《弓箭传奇》走 A 反弹弹幕玩法），并提供既能在 Cocos Creator 3.7.3 中挂载运行、又能在当前 Linux 环境通过浏览器实时交互试玩的三分屏弱网联机沙盒。

**Architecture:** 将确定性运动学步进（固定 30Hz 量子 `FIXED_MOVE_DT`、Circle-vs-AABB 贴墙滑行碰撞、`controlEpoch` 强制击退/传送仲裁、100ms 快照插值缓冲）、固定子步长墙壁反弹弹幕模拟与 2D 网格 A* 寻路沉淀在零 `'cc'` 依赖的 `assets/Script/sync/movement/` 层；在 `assets/Script/sync/components/` 层提供继承自 `NetBehavior` 的开箱即用 Cocos 组件（含视觉子节点 `visualErrorOffset` 指数衰减平滑与自动动画状态机绑定）；并基于同一套生产 TS 代码构建浏览器可交互的 `1 Server + 2 Clients` 实时联机试玩沙盒。

**Tech Stack:** TypeScript 5.x, Cocos Creator 3.7.3+ (`NetIdentity` / `NetBehavior`), Phase 1 `sync/core` & `sync/driver`, Node.js `http` + `ws` + Canvas 2D live interactive sandbox.

**Spec:** `docs/superpowers/specs/2026-12-13-ue-style-state-sync-architecture-design.md` (§8)

## Global Constraints

- **运动学与弹道核心零 `cc` 依赖**：`assets/Script/sync/movement/**` 必须纳入 `tsconfig.core.json` 并通过 `npm run check:core`（零 `'cc'` import），使客户端预测、服务端权威校验、无头 Node 服与 Web 可视化沙盒 100% 运行同一份代码。
- **固定物理步长防加速与防分叉**：移动预测与服务端权威步进统一使用 `FIXED_MOVE_DT = 1 / 30`（客户端不上传任意 `dt`）；弹道追赶统一使用固定碰撞量子 `FIXED_PROJ_DT = 1 / 60` Swept Circle-AABB 反射，严禁通过 `1.2x` 放大 `dt` 改变墙壁反弹法线与落点。
- **`origin/joystick` 按需提取零污染**：仅提取适配摇杆/键盘输入逻辑至 `assets/Script/sync/input/`，严禁全量 `git merge origin/joystick` 污染 3.7.3 `.meta` 与资产。
- **高频弹幕零 `NetIdentity` 开销**：所有箭矢/弹幕统一由单一 `ProjectileSyncManager` 通过批量可靠事件同步与对象池驱动，严禁为单发子弹创建独立 `NetIdentity`。

## Review Focus

1. **贴墙斜推摇杆（45° 撞角与墙角内凹拐角）**：Circle-vs-AABB 碰撞分离后必须保留平行墙面的速度分量顺滑贴墙滑行，且在两面垂直墙交界内角处迭代收敛不穿墙、不产生 `NaN` 归一化零向量（在 Batch 1 测试锁定）。
2. **服务端强制击退/传送（`controlEpoch` 递增）与在途旧纪元输入冲突**：客户端收到更高的 `controlEpoch` 时必须立即清空旧纪元 `savedMoves`，服务端必须丢弃 `cmd.controlEpoch !== currentControlEpoch` 的在途滞后包，杜绝被击退期间反向重演拉扯（在 Batch 1 & Batch 2 测试锁定）。
3. **20Hz 服务端批量消化 30Hz 冗余输入包的去重与令牌桶扣费顺序**：客户端每包冗余携带最近 3 条 `MoveInputCmd`，服务端必须**先按 `seq <= lastAckSeq` 去重、再扣除 `timeCreditMs` 预算**，否则正常冗余抗丢包会被误判为 3 倍加速外挂（在 Batch 1 & Batch 2 测试锁定）。
4. **箭矢发射瞬间贴近墙面（`dist < frameStep`）或连续两面夹角反弹**：单步 `FIXED_PROJ_DT` 内可能发生二次反射，Swept 射线步进需支持单量子内最多 2 次剩余时间片段细分反射，保证前后端在 `120ms` 延迟快进追赶下反射点误差 `< 1e-5`（在 Batch 1 测试锁定）。
5. **最短弧度角插值跨越 `-180° / +180°`（或 `0° / 360°`）边界**：远端 `SimulatedProxy` 从 `175°` 转向 `-175°` 时必须走 `10°` 短弧而非反向转圈 `350°`（在 Batch 1 测试锁定）。

---

### Batch 1: 零 `cc` 依赖的确定性移动、反弹弹幕与 A* 寻路核心（`assets/Script/sync/movement/`）

**Files:**
- Modify: `tsconfig.core.json`, `tsconfig.test.json`
- Create: `assets/Script/sync/movement/ArenaCollision.ts` — 2.5D AABB 障碍物地图、Circle-vs-AABB 贴墙滑行解析与 Swept Segment-vs-AABB 精确射线反射求交
- Create: `assets/Script/sync/movement/KinematicMover.ts` — `FIXED_MOVE_DT`, `MoveMode` (`Idle | Moving | Dashing | ForcedKnockback | Stunned`), `MoveInputCmd`, `MoveStateSnapshot`, `stepMove()`, `PredictionBuffer` (128 槽环形 `savedMoves` + 回滚重演), `AuthorityInputQueue` (去重 + `timeCreditMs` 防加速桶 + 单 Tick 最大追赶上限 6), `SnapshotInterpolator` (100ms 延迟插值 + 150ms 撞墙安全外推 + 跨 `±180°` 短弧角插值 + 自动动画态 `idle | running | idleAim | walkAim`)
- Create: `assets/Script/sync/movement/ProjectileSimulator.ts` — `FIXED_PROJ_DT`, 支持直线、扇形多发、墙壁反弹（`maxBounces`）、穿透与固定曲率微追踪的确定性弹道池模拟器 + 固定子步长 `catchUpTicks` + 视觉出膛偏移指数衰减计算
- Create: `assets/Script/sync/movement/GridPathfinder.ts` — 基于 `ArenaCollision` 阻挡图的轻量 2D 网格 A* 寻路与视线（Line-of-Sight）检测
- Create: `assets/Script/sync/movement/index.ts`
- Test: `tests/movement/movement-and-projectile.test.ts`

- [ ] **Step 1: 编写测试并实现 `sync/movement/*`，验证贴墙滑行、冗余输入去重不误扣预算、`controlEpoch` 击退清空预测、墙壁多次反弹零分叉与 `±180°` 短弧插值**
- [ ] **Step 2: 运行 `npm run check:core && npm test` 确认零 `cc` 依赖与全部单测绿灯并提交**

---

### Batch 2: Layer 4 Cocos 移动射击同步组件、摇杆提取与《弓箭传奇》联机战斗模块

**Files:**
- Create: `assets/Script/sync/components/CharacterMovementSync.ts` — `@ccclass` + `@netClass('CharacterMovementSync') extends NetBehavior`：三端自动分流（`AutonomousProxy` 30Hz 采样预测 + 不可靠冗余输入 RPC + `visualRoot` `Math.exp(-15 * dt)` 视觉误差平滑；`Authority` 20Hz 批量消化输入 + `applyKnockback / teleport` 递增 `controlEpoch`；`SimulatedProxy` 100ms 插值缓冲 + 自动驱动 `cc.Animation`）
- Create: `assets/Script/sync/components/ProjectileSyncManager.ts` — `@ccclass` + `@netClass('ProjectileSyncManager') extends NetBehavior`：批量可靠 `spawnProjectilesRpc` 与权威 `impactProjectilesRpc`，对接节点对象池驱动百发反弹箭矢
- Create: `assets/Script/sync/components/NavAgentSync.ts` — `@ccclass` + `@netClass('NavAgentSync') extends NetBehavior`：服务端 A* 寻路驱动 `CharacterMovementSync` + 急拐角即时快照标记
- Create: `assets/Script/sync/input/VirtualJoystick.ts` & `KeyboardMoveInput.ts` — 从 `origin/joystick` 按需提取并清理全局耦合的 Cocos 3.7.3 摇杆与 WASD 输入组件
- Create: `assets/Script/example/archero/ArcheroHero.ts`, `ArcheroMonster.ts`, `ArcheroRoomController.ts` — 完整实现《弓箭传奇》标志性机制：**移动时收弓走位、停步自动锁定最近视线内怪物连射正向+斜向反弹箭、怪物 A* 绕墙追击与近身碰撞击退**
- Test: `tests/movement/archero-multiplayer-e2e.test.ts` — `1 ServerWorld + 2 ClientWorlds` 在 `100ms 延迟 + 20ms 抖动 + 8% 丢包` 下运行完整《弓箭传奇》战斗回合自动化测试

- [ ] **Step 1: 实现上述组件与《弓箭传奇》玩法脚本并编写端到端弱网战斗测试**
- [ ] **Step 2: 运行 `npm run check:core && npm test` 确认全量测试绿灯并提交**

---

### Batch 3: 本地可直接启动试玩的浏览器三分屏实时联机沙盒（`preview/`）

**Files:**
- Modify: `package.json`（新增 `"demo:archero"` 启动脚本与轻量打包命令）
- Create: `preview/archero-sandbox-entry.ts` — 直接在浏览器端加载并运行仓库真实的 `ServerNetDriver`、`ClientNetDriver`、`LoopbackHub`、`CharacterMovementSync`、`ProjectileSyncManager`、`NavAgentSync`、`ArcheroHero` 与 `ArcheroMonster`
- Create: `preview/index.html` & `preview/serve-preview.js` — 零配置 HTTP 服务，提供 **三分屏 Canvas 60FPS 实时渲染（左：Client 1 本机主控 WASD / 鼠标拖拽虚拟摇杆；中：Server 权威世界 + A* 寻路网格；右：Client 2 远端平滑插值视角）**，内置实时滑块调节 **RTT 延迟 (0~300ms)、抖动、丢包率 (0~25%)、一键开关“正向双箭 / 斜向扇形箭 / 墙壁二次反弹”、一键刷怪与强制击退测试**
- Test: `tests/movement/sandbox-bundle-smoke.test.ts` — 验证沙盒入口编译打包与无报错启动初始化

- [ ] **Step 1: 构建浏览器端同构沙盒入口、三分屏交互 UI 与本地预览服务器脚本**
- [ ] **Step 2: 实机启动本地服务验证 HTTP 响应与打包产物可执行，运行全套 `npm test` 通过并提交**
