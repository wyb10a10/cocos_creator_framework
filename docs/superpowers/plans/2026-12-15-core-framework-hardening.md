# Core Framework Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task using strict Red-Green-Refactor TDD.

**Goal:** Clean up unused legacy server/pool files, bring `common`, `res`, `network`, and `ui` under `tsconfig.test.json` strict checking, and fix all multi-model verified bugs with comprehensive unit tests.

**Architecture:** Extend `tests/mocks/cc-stub.ts` with Creator 3.7 asset ref-counting, bundle/remote loading, `BlockInputEvents`, sibling ordering, and scene lifecycle hooks so all four core modules run under Node's built-in test runner alongside existing sync/server tests. Fix each module strictly via failing regression tests first, preserving backward-compatible method aliases where public API typos existed (`destory`, `setResponeHandler`, `getHearbeat`).

**Tech Stack:** TypeScript 5.4 (`strict: true`), Cocos Creator 3.7.3 API semantics, Node.js `node:test` + `node:assert/strict`.

---

### Task 1: Remove Unused Legacy Files & Wire Core Modules into Test Harness

**Files:**
- Delete: `server/WebServer.ts`, `server/Connection.ts`, `server/models/ConnManager.ts`, `server/models/Counter.ts`, `server/models/HttpUtil.ts`, `assets/Script/res/ResPool.ts`
- Modify: `tests/mocks/cc-stub.ts`, `tsconfig.test.json`, `assets/Script/res/ResLoader.ts`, `assets/Script/network/WebSock.ts`

- [x] **Step 1: Delete unreferenced legacy files** (`server/WebServer.ts`, `server/Connection.ts`, `server/models/*`, `assets/Script/res/ResPool.ts`).
- [x] **Step 2: Extend `tests/mocks/cc-stub.ts`** with `Asset` (`refCount`, `addRef`, `decRef`), `Prefab extends Asset`, `isValid`, `log`/`warn`/`error`, `js.isChildClassOf`, `Constructor`, `AssetManager.Bundle`, `assetManager` (`bundles`, `assets`, `loadBundle`, `loadRemote`, `releaseAsset`), `view.getVisibleSize`, `BlockInputEvents`, `Widget`, `Layers`, `Node.EventType`, `Node` sibling/event helpers (`insertChild`, `setSiblingIndex`, `getSiblingIndex`, `targetOff`, `destroyAllChildren`), and `Director.EVENT_BEFORE_SCENE_LAUNCH`.
- [x] **Step 3: Add `common`, `res`, `network`, `ui` to `tsconfig.test.json`** (fixing only compile-blocking type annotations so runtime bugs remain reproducible in RED phase) and run `npm test` to confirm existing 78 tests still pass.

### Task 2: `common` Module (`EventManager` & `TaskQueue`) TDD Fixes

**Files:**
- Test: `tests/core/common.test.ts`
- Modify: `assets/Script/common/EventManager.ts`, `assets/Script/common/TaskQueue.ts`

- [x] **Step 1: Write failing tests in `tests/core/common.test.ts`** covering circular `eventData` in `raiseEvent`, exact `target` matching, `targetOff(target)`, listener error isolation, prototype-key safety, singleton `destroy()` consistency, `TaskQueue` 5000-sync-task stack safety, task exception recovery, `clearTask()` epoch isolation, and `TaskManager.destroy()` (`destory` alias).
- [x] **Step 2: Run `npm test` and verify RED failures.**
- [x] **Step 3: Implement fixes in `EventManager.ts` and `TaskQueue.ts`.**
- [x] **Step 4: Run `npm test` and verify GREEN.**

### Task 3: `res` Module (`ResLoader`, `ResKeeper`, `ResUtil`, `NodePool`, `ResLeakChecker`) TDD Fixes

**Files:**
- Test: `tests/core/res.test.ts`
- Modify: `assets/Script/res/ResLoader.ts`, `assets/Script/res/ResKeeper.ts`, `assets/Script/res/ResUtil.ts`, `assets/Script/res/NodePool.ts`, `assets/Script/res/ResLeakChecker.ts`

- [x] **Step 1: Write failing tests in `tests/core/res.test.ts`** covering `loadRemote` spread args + HTTP auto-routing, `loadBundle` error callback propagation, `ResKeeper.load` auto-`cacheAsset` + post-destroy safety, `ResUtil.load` auto-creation of `ResKeeper`, `NodePool` sync/async readiness + `addRef`/`decRef` symmetry + duplicate `freeNode` guard + watermark + `destroy()` reset, and `ResLeakChecker` non-leaking net ref tracking & `dump()` key/value order.
- [x] **Step 2: Run `npm test` and verify RED failures.**
- [x] **Step 3: Implement fixes across `assets/Script/res/*.ts`.**
- [x] **Step 4: Run `npm test` and verify GREEN.**

### Task 4: `network` Module (`NetInterface`, `WebSock`, `NetNode`, `NetManager`) TDD Fixes

**Files:**
- Test: `tests/core/network.test.ts`
- Modify: `assets/Script/network/NetInterface.ts`, `assets/Script/network/WebSock.ts`, `assets/Script/network/NetNode.ts`, `assets/Script/network/NetManager.ts`

- [x] **Step 1: Write failing tests in `tests/core/network.test.ts`** covering real `rspCmd` delivery in `_callbackExecuter`, `onChecked` `_requests.length` tips & `rspCmd = 0` callback preservation, `connect()` failure/throw state rollback, `WebSock` `host/port/protocol` URL building + old socket teardown/generation isolation + null callback safety, immediate periodic heartbeat & sane default timeouts, `close()`/`NetManager.close()` stopping auto-reconnect + reconnect wait state buffering + `_autoReconnect` quota restoration, request timeout cleanup, pre-callback splice for chained `requestUnique`, listener snapshot + `targetOff`, and `NetManager` channel replacement cleanup.
- [x] **Step 2: Run `npm test` and verify RED failures.**
- [x] **Step 3: Implement fixes across `assets/Script/network/*.ts`.**
- [x] **Step 4: Run `npm test` and verify GREEN.**

### Task 5: `ui` Module (`UIView` & `UIManager`) TDD Fixes

**Files:**
- Test: `tests/core/ui.test.ts`
- Modify: `assets/Script/ui/UIView.ts`, `assets/Script/ui/UIManager.ts`

- [x] **Step 1: Write failing tests in `tests/core/ui.test.ts`** covering failed open cleanup + queue continuation, mid-load `isClose` / `onOpen` self-close orphan node & prefab leak prevention, `isClosing` lock, parameterless `close()` & `replace()` during `isOpening` / empty stack, duplicate close queue continuation, non-top `close(middleUI)` not firing `onTop`, `UIView.UIid` assignment & `UIConf.bundle` forwarding, `UICache` pop-on-hit + `clearCache()`/`closeAll()` safety, Creator 3.7 `BlockInputEvents` + sibling ordering + `quickClose` bottom background & listener dedup, and scene-switch cleanup.
- [x] **Step 2: Run `npm test` and verify RED failures.**
- [x] **Step 3: Implement fixes in `UIView.ts` and `UIManager.ts`.**
- [x] **Step 4: Run `npm test` and verify GREEN, plus `npm run check:core` and `npm run build:demo`.**
