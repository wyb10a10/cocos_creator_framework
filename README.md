
# cocos creator 框架 -- kxCreator

## 类 UE 状态同步网络框架（State-Sync v2）

本仓库已完成对标 Unreal Engine Replication System 的四层状态同步网络框架（`core` → `driver` → `cocos` → `movement/components`）及独立无渲染 Node.js 多房间权威战斗服（`server/headless/` + `server/DedicatedServer.ts`），支持《弓箭传奇》式走 A 移动预测、高频反弹箭弹幕、A* 寻路追击与跨进程 WebSocket 多人组队开黑。

- **完整中文开发者接入指南**：[`docs/sync-framework-guide.md`](docs/sync-framework-guide.md)
- **详细架构设计文档**：[`docs/superpowers/specs/2026-12-13-ue-style-state-sync-architecture-design.md`](docs/superpowers/specs/2026-12-13-ue-style-state-sync-architecture-design.md)

### 常用命令

```bash
npm run check:core      # 检查 Layer 1/2 零引擎依赖核心类型
npm test                # 运行全量自动化单元测试与真实 WebSocket 联机集成测试
npm run demo:archero    # 启动本地 3-Pane 弱网模拟沙盒 (http://localhost:8787)
npm run server:archero  # 启动独立无头 Node.js 30Hz 多房间权威战斗服 (ws://localhost:8788 & /health)
npm run demo:live       # 一键同时启动 8788 权威战斗服 + 8787 浏览器 Co-op 联机客户端
```

---

## 3.0支持

已完成3.0版本的适配，3.0的改动巨大，但框架上层的逻辑代码需要调整的内容较少，主要是适配typescript严格的代码检查，目前所有的示例都已经通过测试，详细可查看`creator3.0`分支，该分支需要用creator3.0打开

## 资源管理重构

计划 2021-2-10 之前完成对资源管理底层的初步重构，重构有几大目标：
* 使接口兼容2.4之前和之后的cocos资源底层
* 为cc.Asset注入引用计数功能，使框架使用的体验与新资源底层保持一致
* 性能与内存占用的优化

## 写在前面

> 我对框架对一点理解，所谓框架，浅薄一点地说，只是将一些常用的代码进行封装，方便我们少写一点代码，更快地完成功能开发。但有的框架用起来舒坦，有的用起来令人令人感觉繁琐、压抑。希望这一堆代码，可以提高你的开发效率，并规避一些繁琐易错的问题。

有2个问题，是我们在平时编码的时候总是会困扰我们的问题，一个是生命周期的管理问题，一个是数据的读写问题。这两个问题决定了我们能否轻松地实现各种功能，对于生命周期管理问题，最好的方式是不用管理，让框架自动帮我们做这件事，同时也能支持让我们手动控制某些我们希望控制的地方。

## 核心框架

* 资源管理
  * ResLoader：资源的加载和卸载，支持资源依赖的识别
  * PrefabPool：Prefab的简单池子，用于优化大量重复创建的对象
* 网络框架
* UI框架
* 通用
  * EventManager: 事件机制的支持
  * TaskQueue: 任务队列的支持（确保有序地执行逻辑)
* todo: 热更新
* todo: 新手引导框架

## 示例项目

* 基础示例
  * 网络功能示例 参考 Scene/example_net 场景
  * 资源管理示例 参考 Scene/example_res 场景
  * UI示例 参考 Scene/example_ui 场景
  * ...
* 完整游戏示例

## 工具

...
