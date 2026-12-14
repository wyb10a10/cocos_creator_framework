# Phase 3: Headless Node.js Dedicated Server, Live WebSocket Co-op & Developer Guide Plan

> **For agentic workers:** Implement cleanly on branch `feat/state-sync-v2` with strict TypeScript checks and automated integration tests.

**Goal:** 完成全景架构最后一块拼图——阶段 3 Node.js 无渲染独立权威服务端宿主（`server/headless/` + 多房间 `DedicatedServer`）、浏览器沙盒直连真实 Node.js WebSocket 多人组队（Co-op）模式，以及完整的中文开发者接入指南。

**Architecture:** 构建 `server/headless/` 无头宿主层（包含 `dom-shim`、`fs-asset-loader` 贴图/音频零解码空桩、Cocos Web 构建产物 `cocos-js/cc.js` `EmptyDevice` 引导器 + 无构建目录时的轻量源码直跑运行时回退，以及 `Director` 渲染提交旁路与 CPU Realtime 骨骼挂点矩阵更新）；在此之上构建基于 `WebSocketTransportServer` + `BinaryCodec` 的 30Hz 多房间独立权威战斗服 `server/DedicatedServer.ts`，支持多个真实客户端通过 WebSocket 跨进程组队联机，并为 `preview/` 沙盒增加一键切换 `[Local Loopback Lab]` / `[Live WebSocket Dedicated Server (Multi-Tab Co-op)]` 双模式。

**Tech Stack:** TypeScript 5.x, Node.js v22+, `ws` 8.17+, `esbuild`, Cocos Creator 3.7.3+ Headless Build Adapter.

**Spec:** `docs/superpowers/specs/2026-12-13-ue-style-state-sync-architecture-design.md` (§9)

---

### Batch 1: `server/headless/` 无头宿主层 + 多房间 WebSocket 独立权威战斗服 (`server/`)

**Files:**
- Create: `server/headless/dom-shim.ts` — Node.js 最小化 `window / document / navigator / HTMLCanvasElement / Image / AudioContext / performance / requestAnimationFrame` 宿主垫片
- Create: `server/headless/fs-asset-loader.ts` — 本地文件系统 Bundle 资源拦截器（`.json / .cconb / .prefab / .scene` 走 `fs` 直读；`.png / .jpg / .webp / .astc / .mp3 / .ogg` 零图像解码直接返回 1x1 空桩描述，统计节省的贴图解码次数）
- Create: `server/headless/HeadlessEngineHost.ts` — 双模式无头引擎宿主：
  1. **Build Bundle Mode**：指定 Cocos Creator 导出的 `build/web-desktop` 或 `build/web-mobile` 目录时，加载构建产物配置、强制启用空 GFX 设备、强制 `useBakedAnimation = false`（CPU 实时骨骼挂点采样）并旁路 `Root.frameMove` 渲染管线；
  2. **Source Direct Mode（默认开发/CI 回退）**：无需预先打开 GUI 编辑器导出构建包，直接基于 Node 场景树与骨骼挂点变换驱动仓库 TS `@ccclass` 组件运行 30Hz 权威世界循环。
- Create: `server/ArcheroDedicatedRoom.ts` & `server/DedicatedServer.ts` — 多房间 30Hz 权威战斗服（支持房间自动分配/按 `?room=xxx` 加入，每个真实 WebSocket 客户端连入时动态 Spawn 专属英雄并 `setOwner`、断线自动清理回收英雄、无玩家时休眠/重置房间，暴露 `/health` 状态 JSON 与 WebSocket 端口默认 `8788`）
- Create: `server/start-archero-server.ts` — CLI 启动入口（`npm run server:archero`）
- Test: `tests/server/headless-and-dedicated-server.test.ts` — 自动化集成测试：验证 `dom-shim` + `fs-asset-loader` 贴图/音频零解码空桩拦截，并在真实本地端口拉起 `DedicatedServer`，用 **2 个独立的真实 `WebSocketTransportClient` + `ClientNetDriver`** 连入同一房间组队移动、停步射击杀怪、断线离开回收英雄全流程！

### Batch 2: 沙盒“真跨进程 WebSocket 双人开黑模式”升级 + 开发者接入文档

**Files:**
- Modify: `preview/index.html`, `preview/archero-sandbox-entry.ts`, `preview/serve-preview.js` — 在沙盒顶部新增模式切换开关 **`[Local 3-Pane Loopback]` / `[Live Node.js Server (Real WebSocket Co-op)]`**（连上 `ws://<host>:8788` 独立 Node.js 权威服后，打开第 2、第 3 个浏览器标签页或同事电脑访问同一页面即可同房组队操控各自不同配色的弓箭手并肩打怪！）
- Modify: `package.json`（新增 `"server:archero"`, `"demo:live"` 一键同时启动 8788 独立权威服与 8787 Web 客户端）
- Create: `docs/sync-framework-guide.md` & Modify `README.md` — 完整的中文开发者 5 分钟上手文档（架构分层、装饰器速查表、移动与弹幕组件挂载指南、PIE 弱网调试与独立无头服务端部署说明）
