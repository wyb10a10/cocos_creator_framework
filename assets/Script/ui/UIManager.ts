import {
    BlockInputEvents,
    Director,
    director,
    error,
    instantiate,
    isValid,
    Layers,
    log,
    Node,
    Prefab,
    UITransform,
    view,
    Widget,
} from "cc";
import { ProgressCallback, resLoader } from "../res/ResLoader";
import { UIShowTypes, UIView } from "./UIView";

/**
 * UIManager界面管理类
 *
 * 1.打开界面，根据配置自动加载界面、调用初始化、播放打开动画、隐藏其他界面、屏蔽下方界面点击
 * 2.关闭界面，根据配置自动关闭界面、播放关闭动画、恢复其他界面
 * 3.切换界面，与打开界面类似，但是是将当前栈顶的界面切换成新的界面（先关闭再打开）
 * 4.提供界面缓存功能
 *
 * 2018-8-28 by 宝爷
 */

/** UI栈结构体 */
export interface UIInfo {
    uiId: number;
    uiView: UIView | null;
    uiArgs: any;
    progressCallback?: ProgressCallback | null;
    preventNode?: Node | null;
    zOrder?: number;
    openType?: "quiet" | "other";
    isClose?: boolean;
    resToClear?: string[];
    resCache?: string[];
    queueSeq?: number;
}

/** UI配置结构体 */
export interface UIConf {
    bundle?: string;
    prefab: string;
    preventTouch?: boolean;
}

interface QueuedCloseItem {
    target: UIView | "TOP";
    queueSeq: number;
}

export type UIOpenBeforeCallback = (uiId: number, preUIId: number) => void;
export type UIOpenCallback = (uiId: number, preUIId: number) => void;
export type UICloseCallback = (uiId: number) => void;

export class UIManager {
    /** 单调递增序号，用于维护层级与排队时序 */
    private useCount = 0;
    private _queueSeq = 0;
    private _sceneEpoch = 0;
    /** 自定义 UI 挂载根节点（未设置时默认查找当前场景下的 Canvas） */
    private _uiRoot: Node | null = null;
    /** 背景UI数量（栈底若干层UI作为背景UI，在 UISingle 模式下保留显示） */
    private BackGroundUI = 0;
    /** 是否正在关闭UI */
    private isClosing = false;
    /** 是否正在打开UI */
    private isOpening = false;

    /** UI界面缓存（key为UIId，value为当前不在栈中的闲置UIView） */
    private UICache: { [UIId: number]: UIView } = {};
    /** UI界面栈 */
    private UIStack: UIInfo[] = [];
    /** UI待打开列表 */
    private UIOpenQueue: UIInfo[] = [];
    /** UI待关闭列表 */
    private UICloseQueue: QueuedCloseItem[] = [];
    /** UI配置 */
    private UIConf: { [key: number]: UIConf } = {};

    /** UI打开前回调 */
    public uiOpenBeforeDelegate: UIOpenBeforeCallback | null = null;
    /** UI打开回调 */
    public uiOpenDelegate: UIOpenCallback | null = null;
    /** UI关闭回调 */
    public uiCloseDelegate: UICloseCallback | null = null;

    public constructor() {
        director.on(Director.EVENT_BEFORE_SCENE_LAUNCH, this.onBeforeSceneLaunch, this);
    }

    private onBeforeSceneLaunch(): void {
        this._sceneEpoch++;
        this.closeAll();
        this.clearCache();
        this._uiRoot = null;
    }

    /**
     * 设置自定义 UI 挂载根节点
     */
    public setUIRoot(root: Node | null): void {
        this._uiRoot = root;
    }

    /**
     * 设置背景 UI 层数（UISingle 模式下保留显示栈底前 count 个界面）
     */
    public setBackGroundUI(count: number): void {
        this.BackGroundUI = Math.max(0, Math.floor(count));
    }

    public getBackGroundUI(): number {
        return this.BackGroundUI;
    }

    /**
     * 初始化所有UI的配置对象
     * @param conf 配置对象
     */
    public initUIConf(conf: { [key: number]: UIConf }): void {
        this.UIConf = conf || {};
    }

    /**
     * 设置或覆盖某uiId的配置
     * @param uiId 要设置的界面id
     * @param conf 要设置的配置
     */
    public setUIConf(uiId: number, conf: UIConf): void {
        this.UIConf[uiId] = conf;
    }

    /****************** 私有方法，UIManager内部的功能和基础规则 *******************/

    private getUIRoot(): Node | null {
        if (this._uiRoot && isValid(this._uiRoot)) {
            return this._uiRoot;
        }
        const scene = director.getScene();
        if (!scene || !isValid(scene)) {
            return null;
        }
        return scene.getChildByName("Canvas");
    }

    /**
     * 添加防触摸层（Creator 3.x 使用 BlockInputEvents + Widget + UI_2D Layer）
     */
    private preventTouch(): Node | null {
        const root = this.getUIRoot();
        if (!root) {
            return null;
        }
        const node = new Node("preventTouch");
        node.layer = Layers.Enum.UI_2D;

        const uiCom = node.addComponent(UITransform);
        uiCom.setContentSize(view.getVisibleSize());

        node.addComponent(BlockInputEvents);

        const widget = node.addComponent(Widget);
        widget.isAlignTop = true;
        widget.isAlignBottom = true;
        widget.isAlignLeft = true;
        widget.isAlignRight = true;
        widget.top = 0;
        widget.bottom = 0;
        widget.left = 0;
        widget.right = 0;

        node.on(
            Node.EventType.TOUCH_START,
            (event: any) => {
                if (event) {
                    event.propagationStopped = true;
                }
            },
            node
        );

        root.addChild(node);
        return node;
    }

    /** 自动按入队因果顺序执行下一个待关闭或待打开的界面 */
    private autoExecNextUI(): void {
        if (this.isOpening || this.isClosing) {
            return;
        }
        const nextClose = this.UICloseQueue[0];
        const nextOpen = this.UIOpenQueue[0];
        if (!nextClose && !nextOpen) {
            return;
        }

        const runCloseFirst =
            nextClose !== undefined &&
            (nextOpen === undefined || nextClose.queueSeq <= (nextOpen.queueSeq ?? Number.MAX_SAFE_INTEGER));

        if (runCloseFirst) {
            this.UICloseQueue.shift();
            if (nextClose.target === "TOP") {
                this.close();
            } else {
                this.close(nextClose.target);
            }
        } else if (nextOpen) {
            this.UIOpenQueue.shift();
            this.open(nextOpen.uiId, nextOpen.uiArgs, nextOpen.progressCallback ?? null);
        }
    }

    /**
     * 自动检测动画组件以及特定动画，如存在则播放动画，无论动画是否播放，都执行回调
     */
    private autoExecAnimation(_uiView: UIView, _aniName: string, aniOverCallback: () => void): void {
        aniOverCallback();
    }

    /**
     * 自动检测资源预加载组件，如果存在则加载完成后调用completeCallback，否则直接调用
     */
    private autoLoadRes(_uiView: UIView, completeCallback: () => void): void {
        completeCallback();
    }

    private removeStackItem(target: UIInfo): void {
        const idx = this.UIStack.indexOf(target);
        if (idx !== -1) {
            this.UIStack.splice(idx, 1);
        }
    }

    /** 根据界面显示类型刷新显示与 3.x 兄弟节点层级顺序 */
    private updateUI(): void {
        let hideIndex = 0;
        let showIndex = this.UIStack.length - 1;
        for (; showIndex >= 0; --showIndex) {
            const viewItem = this.UIStack[showIndex].uiView;
            if (!viewItem || !isValid(viewItem.node)) {
                continue;
            }
            const mode = viewItem.showType;
            viewItem.node.active = true;

            if (UIShowTypes.UIFullScreen === mode) {
                break;
            } else if (UIShowTypes.UISingle === mode) {
                for (let i = 0; i < this.BackGroundUI && i < this.UIStack.length; ++i) {
                    const bgView = this.UIStack[i]?.uiView;
                    if (bgView && isValid(bgView.node)) {
                        bgView.node.active = true;
                    }
                }
                hideIndex = this.BackGroundUI;
                break;
            }
        }

        // 隐藏不应该显示的部分UI
        for (let hide = hideIndex; hide < showIndex; ++hide) {
            const viewItem = this.UIStack[hide]?.uiView;
            if (viewItem && isValid(viewItem.node)) {
                viewItem.node.active = false;
            }
        }

        // 同步遮罩显隐与 Creator 3.x 兄弟渲染/触摸命中顺序（遮罩紧邻对应 UIView 下方）
        const root = this.getUIRoot();
        for (const info of this.UIStack) {
            const viewNode = info.uiView?.node;
            if (!viewNode || !isValid(viewNode)) {
                continue;
            }
            if (info.preventNode && isValid(info.preventNode)) {
                info.preventNode.active = viewNode.active;
                if (root && info.preventNode.parent === root) {
                    info.preventNode.setSiblingIndex(root.children.length - 1);
                }
            }
            if (root && viewNode.parent === root) {
                viewNode.setSiblingIndex(root.children.length - 1);
            }
        }
    }

    /**
     * 异步加载或从缓存取出一个 UIView
     */
    private getOrCreateUI(
        uiId: number,
        uiInfo: UIInfo,
        epoch: number,
        processCallback: ProgressCallback | null,
        completeCallback: (uiView: UIView | null) => void,
        uiArgs: any
    ): void {
        // 命中缓存时先从缓存表移出，防止活跃界面同时留在 UICache 被 clearCache 误销毁
        const cachedView = this.UICache[uiId];
        if (cachedView) {
            delete this.UICache[uiId];
            if (isValid(cachedView) && isValid(cachedView.node)) {
                cachedView.UIid = uiId;
                completeCallback(cachedView);
                return;
            }
        }

        const conf = this.UIConf[uiId];
        if (!conf || !conf.prefab) {
            log(`getOrCreateUI ${uiId} failed, prefab conf not found!`);
            completeCallback(null);
            return;
        }

        const uiPath = conf.prefab;
        const onPrefabLoaded = (err: Error | null, prefab: Prefab) => {
            if (err || !prefab) {
                log(`getOrCreateUI loadRes ${uiId} failed, path: ${uiPath} error: ${err}`);
                completeCallback(null);
                return;
            }
            if (epoch !== this._sceneEpoch || uiInfo.isClose) {
                completeCallback(null);
                return;
            }

            const uiNode: Node = instantiate(prefab);
            if (!uiNode) {
                log(`getOrCreateUI instantiate ${uiId} failed, path: ${uiPath}`);
                completeCallback(null);
                return;
            }

            const uiView = uiNode.getComponent(UIView);
            if (!uiView) {
                log(`getOrCreateUI getComponent ${uiId} failed, path: ${uiPath}`);
                uiNode.destroy();
                completeCallback(null);
                return;
            }

            uiView.UIid = uiId;
            this.autoLoadRes(uiView, () => {
                if (epoch !== this._sceneEpoch || uiInfo.isClose || !isValid(uiNode) || !isValid(uiView)) {
                    if (isValid(uiNode)) {
                        uiNode.destroy();
                    }
                    completeCallback(null);
                    return;
                }
                // 先绑定资源引用再进入 init/onOpen，确保即使在回调中同步关闭销毁也能正确释放 prefab 引用
                uiView.cacheAsset(prefab);
                try {
                    uiView.init(uiArgs);
                } catch (initErr) {
                    error(initErr);
                }
                completeCallback(uiView);
            });
        };

        if (conf.bundle) {
            resLoader.load(conf.bundle, uiPath, Prefab, processCallback, onPrefabLoaded);
        } else {
            resLoader.load(uiPath, Prefab, processCallback, onPrefabLoaded);
        }
    }

    /**
     * UI被打开时回调，对UI进行挂载与初始化设置，刷新其他界面的显示
     */
    private onUIOpen(uiId: number, uiView: UIView, uiInfo: UIInfo, uiArgs: any): boolean {
        if (!uiView || !isValid(uiView.node)) {
            return false;
        }
        const root = this.getUIRoot();
        if (!root) {
            log(`onUIOpen ${uiId} failed: Canvas / UIRoot not found!`);
            return false;
        }

        uiInfo.uiView = uiView;
        uiView.UIid = uiId;
        uiView.node.active = true;
        if (!uiView.getComponent(UITransform)) {
            uiView.addComponent(UITransform);
        }

        // 快速关闭界面的设置，绑定界面中的 background（若自动创建则置于最底层 siblingIndex=0，避免遮挡按钮）
        if (uiView.quickClose) {
            let backGround = uiView.node.getChildByName("background");
            if (!backGround) {
                backGround = new Node("background");
                backGround.layer = Layers.Enum.UI_2D;
                const bgTransform = backGround.addComponent(UITransform);
                bgTransform.setContentSize(view.getVisibleSize());
                const widget = backGround.addComponent(Widget);
                widget.isAlignTop = true;
                widget.isAlignBottom = true;
                widget.isAlignLeft = true;
                widget.isAlignRight = true;
                widget.top = 0;
                widget.bottom = 0;
                widget.left = 0;
                widget.right = 0;
                uiView.node.insertChild(backGround, 0);
            }
            const prevHandler = (backGround as any).__quickCloseHandler;
            if (prevHandler) {
                backGround.off(Node.EventType.TOUCH_START, prevHandler, backGround);
            }
            const onBgTouch = (event: any) => {
                if (event) {
                    event.propagationStopped = true;
                }
                this.close(uiView);
            };
            (backGround as any).__quickCloseHandler = onBgTouch;
            backGround.on(Node.EventType.TOUCH_START, onBgTouch, backGround);
        }

        // 添加到场景 Canvas/UIRoot 中
        if (uiInfo.preventNode && isValid(uiInfo.preventNode) && uiInfo.preventNode.parent !== root) {
            root.addChild(uiInfo.preventNode);
        }
        root.addChild(uiView.node);

        // 刷新其他UI与兄弟顺序
        this.updateUI();

        // 从哪个界面打开的
        let fromUIID = 0;
        if (this.UIStack.length > 1) {
            fromUIID = this.UIStack[this.UIStack.length - 2].uiId;
        }

        if (this.uiOpenBeforeDelegate) {
            try {
                this.uiOpenBeforeDelegate(uiId, fromUIID);
            } catch (err) {
                error(err);
            }
        }

        try {
            uiView.onOpen(fromUIID, uiArgs);
        } catch (err) {
            error(err);
        }

        this.autoExecAnimation(uiView, "uiOpen", () => {
            if (!isValid(uiView) || !isValid(uiView.node)) {
                return;
            }
            try {
                uiView.onOpenAniOver();
                if (this.uiOpenDelegate) {
                    this.uiOpenDelegate(uiId, fromUIID);
                }
            } catch (err) {
                error(err);
            }
        });
        return true;
    }

    /** 打开界面并添加到界面栈中 */
    public open(uiId: number, uiArgs: any = null, progressCallback: ProgressCallback | null = null): void {
        const conf = this.UIConf[uiId];
        if (!conf || !conf.prefab) {
            log(`open ${uiId} failed: UIConf not found!`);
            return;
        }

        const uiInfo: UIInfo = {
            uiId,
            uiArgs,
            uiView: null,
            progressCallback,
        };

        if (this.isOpening || this.isClosing) {
            uiInfo.queueSeq = ++this._queueSeq;
            this.UIOpenQueue.push(uiInfo);
            return;
        }

        const uiIndex = this.getUIIndex(uiId);
        if (-1 !== uiIndex) {
            // 重复打开了同一个界面，直接回到该界面
            this.closeToUI(uiId, uiArgs);
            return;
        }

        uiInfo.zOrder = ++this.useCount;
        this.UIStack.push(uiInfo);

        if (conf.preventTouch) {
            uiInfo.preventNode = this.preventTouch();
        }

        this.isOpening = true;
        const epoch = this._sceneEpoch;
        this.getOrCreateUI(
            uiId,
            uiInfo,
            epoch,
            progressCallback,
            (uiView: UIView | null): void => {
                try {
                    if (epoch !== this._sceneEpoch || uiInfo.isClose || null == uiView) {
                        log(`getOrCreateUI ${uiId} aborted/failed! close state: ${uiInfo.isClose}, uiView: ${uiView}`);
                        this.removeStackItem(uiInfo);
                        if (uiInfo.preventNode && isValid(uiInfo.preventNode)) {
                            uiInfo.preventNode.destroy();
                        }
                        uiInfo.preventNode = null;
                        if (uiView && isValid(uiView.node)) {
                            uiView.releaseAssets();
                            uiView.node.destroy();
                        }
                        return;
                    }

                    const mounted = this.onUIOpen(uiId, uiView, uiInfo, uiArgs);
                    if (!mounted) {
                        this.removeStackItem(uiInfo);
                        if (uiInfo.preventNode && isValid(uiInfo.preventNode)) {
                            uiInfo.preventNode.destroy();
                        }
                        uiInfo.preventNode = null;
                        if (isValid(uiView.node)) {
                            uiView.releaseAssets();
                            uiView.node.destroy();
                        }
                    }
                } finally {
                    this.isOpening = false;
                    this.autoExecNextUI();
                }
            },
            uiArgs
        );
    }

    /** 替换栈顶界面（空栈时退化为直接打开；加载/关闭忙碌时按因果顺序排队先关栈顶再打开） */
    public replace(uiId: number, uiArgs: any = null): void {
        if (this.isOpening || this.isClosing) {
            if (this.UIStack.length > 0 || this.UIOpenQueue.length > 0) {
                this.UICloseQueue.push({
                    target: "TOP",
                    queueSeq: ++this._queueSeq,
                });
            }
            this.UIOpenQueue.push({
                uiId,
                uiArgs,
                uiView: null,
                queueSeq: ++this._queueSeq,
            });
            return;
        }

        if (this.UIStack.length > 0) {
            const topView = this.UIStack[this.UIStack.length - 1].uiView;
            if (topView) {
                this.close(topView);
            } else {
                this.close();
            }
        }
        this.open(uiId, uiArgs);
    }

    /**
     * 关闭当前栈顶界面或指定界面
     * @param closeUI 要关闭的界面（省略时关闭当前栈顶界面）
     */
    public close(closeUI?: UIView): void {
        if (this.isClosing || this.isOpening) {
            if (closeUI) {
                const exists = this.UICloseQueue.some((item) => item.target === closeUI);
                if (!exists) {
                    this.UICloseQueue.push({
                        target: closeUI,
                        queueSeq: ++this._queueSeq,
                    });
                }
            } else if (this.UIStack.length > 0 || this.UIOpenQueue.length > 0) {
                this.UICloseQueue.push({
                    target: "TOP",
                    queueSeq: ++this._queueSeq,
                });
            }
            return;
        }

        if (this.UIStack.length < 1) {
            this.autoExecNextUI();
            return;
        }

        let uiInfo: UIInfo | undefined;
        let wasTop = false;
        if (closeUI) {
            for (let index = this.UIStack.length - 1; index >= 0; index--) {
                const ui = this.UIStack[index];
                if (ui.uiView === closeUI) {
                    wasTop = index === this.UIStack.length - 1;
                    uiInfo = ui;
                    this.UIStack.splice(index, 1);
                    break;
                }
            }
        } else {
            wasTop = true;
            uiInfo = this.UIStack.pop();
        }

        if (uiInfo === undefined) {
            this.autoExecNextUI();
            return;
        }

        const uiId = uiInfo.uiId;
        const uiView = uiInfo.uiView;
        uiInfo.isClose = true;

        if (uiInfo.preventNode) {
            if (isValid(uiInfo.preventNode)) {
                uiInfo.preventNode.destroy();
            }
            uiInfo.preventNode = null;
        }

        if (!uiView || !isValid(uiView.node)) {
            this.updateUI();
            this.autoExecNextUI();
            return;
        }

        const newTopInfo = wasTop && this.UIStack.length > 0 ? this.UIStack[this.UIStack.length - 1] : undefined;
        this.updateUI();

        this.isClosing = true;
        const closeDone = () => {
            try {
                let closeRet: any;
                try {
                    closeRet = uiView.onClose();
                } catch (err) {
                    error(err);
                }

                // 仅当本次关闭的是原栈顶界面，且下层界面因此重新浮出成为新栈顶时才回调 onTop
                if (
                    wasTop &&
                    newTopInfo &&
                    newTopInfo.uiView &&
                    isValid(newTopInfo.uiView.node) &&
                    this.isTopUI(newTopInfo.uiId)
                ) {
                    newTopInfo.uiView.node.active = true;
                    try {
                        newTopInfo.uiView.onTop(uiId, closeRet);
                    } catch (err) {
                        error(err);
                    }
                }

                if (this.uiCloseDelegate) {
                    try {
                        this.uiCloseDelegate(uiId);
                    } catch (err) {
                        error(err);
                    }
                }

                if (uiView.cache && isValid(uiView.node)) {
                    this.UICache[uiId] = uiView;
                    uiView.node.removeFromParent();
                    log(`uiView removeFromParent ${uiId}`);
                } else {
                    delete this.UICache[uiId];
                    if (isValid(uiView)) {
                        uiView.releaseAssets();
                    }
                    if (isValid(uiView.node)) {
                        uiView.node.destroy();
                    }
                    log(`uiView destroy ${uiId}`);
                }
            } finally {
                this.isClosing = false;
                this.autoExecNextUI();
            }
        };

        this.autoExecAnimation(uiView, "uiClose", closeDone);
    }

    /** 关闭所有界面（不播放动画；保留开启了 cache 的界面进入缓存池） */
    public closeAll(): void {
        for (const uiInfo of this.UIStack) {
            uiInfo.isClose = true;
            if (uiInfo.preventNode) {
                if (isValid(uiInfo.preventNode)) {
                    uiInfo.preventNode.destroy();
                }
                uiInfo.preventNode = null;
            }
            const uiView = uiInfo.uiView;
            if (uiView && isValid(uiView.node)) {
                try {
                    uiView.onClose();
                } catch (err) {
                    error(err);
                }
                if (this.uiCloseDelegate) {
                    try {
                        this.uiCloseDelegate(uiInfo.uiId);
                    } catch (err) {
                        error(err);
                    }
                }
                if (uiView.cache) {
                    this.UICache[uiInfo.uiId] = uiView;
                    uiView.node.removeFromParent();
                } else {
                    delete this.UICache[uiInfo.uiId];
                    if (isValid(uiView)) {
                        uiView.releaseAssets();
                    }
                    uiView.node.destroy();
                }
            }
        }
        this.UIOpenQueue = [];
        this.UICloseQueue = [];
        this.UIStack = [];
        this.isOpening = false;
        this.isClosing = false;
    }

    /**
     * 关闭界面，一直关闭到顶部为 uiId 的界面
     */
    public closeToUI(uiId: number, uiArgs: any, bOpenSelf: boolean = true): void {
        let idx = this.getUIIndex(uiId);
        if (-1 === idx) {
            return;
        }

        const prevTopId = this.UIStack[this.UIStack.length - 1].uiId;
        idx = bOpenSelf ? idx : idx + 1;
        let lastCloseRet: any;
        for (let i = this.UIStack.length - 1; i >= idx; --i) {
            const uiInfo = this.UIStack.pop();
            if (!uiInfo) {
                continue;
            }

            const closedId = uiInfo.uiId;
            const uiView = uiInfo.uiView;
            uiInfo.isClose = true;

            if (uiInfo.preventNode) {
                if (isValid(uiInfo.preventNode)) {
                    uiInfo.preventNode.destroy();
                }
                uiInfo.preventNode = null;
            }

            if (uiView && isValid(uiView.node)) {
                try {
                    lastCloseRet = uiView.onClose();
                } catch (err) {
                    error(err);
                }
                if (this.uiCloseDelegate) {
                    try {
                        this.uiCloseDelegate(closedId);
                    } catch (err) {
                        error(err);
                    }
                }
                if (uiView.cache) {
                    this.UICache[closedId] = uiView;
                    uiView.node.removeFromParent();
                } else {
                    delete this.UICache[closedId];
                    if (isValid(uiView)) {
                        uiView.releaseAssets();
                    }
                    uiView.node.destroy();
                }
            } else if (this.uiCloseDelegate) {
                try {
                    this.uiCloseDelegate(closedId);
                } catch (err) {
                    error(err);
                }
            }
        }

        this.updateUI();
        if (bOpenSelf) {
            this.open(uiId, uiArgs);
        } else {
            const targetView = this.getTopUI();
            if (targetView && prevTopId !== uiId) {
                try {
                    targetView.onTop(prevTopId, uiArgs ?? lastCloseRet);
                } catch (err) {
                    error(err);
                }
            }
            this.autoExecNextUI();
        }
    }

    /** 清理当前不在栈中的闲置界面缓存 */
    public clearCache(): void {
        for (const key of Object.keys(this.UICache)) {
            const uiId = Number(key);
            if (this.getUIIndex(uiId) !== -1) {
                delete this.UICache[uiId];
                continue;
            }
            const ui = this.UICache[uiId];
            if (ui) {
                if (isValid(ui)) {
                    ui.releaseAssets();
                }
                if (isValid(ui.node)) {
                    ui.node.destroy();
                }
            }
            delete this.UICache[uiId];
        }
    }

    /******************** UI的便捷接口 *******************/
    public isTopUI(uiId: number): boolean {
        if (this.UIStack.length === 0) {
            return false;
        }
        return this.UIStack[this.UIStack.length - 1].uiId === uiId;
    }

    public getUI(uiId: number): UIView | null {
        for (let index = 0; index < this.UIStack.length; index++) {
            const element = this.UIStack[index];
            if (uiId === element.uiId) {
                return element.uiView;
            }
        }
        return null;
    }

    public getTopUI(): UIView | null {
        if (this.UIStack.length > 0) {
            return this.UIStack[this.UIStack.length - 1].uiView;
        }
        return null;
    }

    public getUIIndex(uiId: number): number {
        for (let index = 0; index < this.UIStack.length; index++) {
            const element = this.UIStack[index];
            if (uiId === element.uiId) {
                return index;
            }
        }
        return -1;
    }
}

export let uiManager: UIManager = new UIManager();
