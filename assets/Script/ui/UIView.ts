import { Enum, _decorator } from "cc";
import { ResKeeper } from "../res/ResKeeper";

/**
 * UIView界面基础类
 *
 * 1. 快速关闭与屏蔽点击的选项配置
 * 2. 界面缓存设置（开启后界面关闭不会被释放，以便下次快速打开）
 * 3. 界面显示类型配置
 *
 * 4. 加载资源接口（随界面释放自动释放），this.load(xxx)
 * 5. 由UIManager释放
 *
 * 6. 界面初始化回调（只调用一次）
 * 7. 界面打开回调（每次打开回调）
 * 8. 界面打开动画播放结束回调（动画播放完回调）
 * 9. 界面关闭回调
 * 10. 界面置顶回调
 *
 * 2018-8-28 by 宝爷
 */

const { ccclass, property } = _decorator;

/** 界面展示类型 */
export enum UIShowTypes {
    UIFullScreen,       // 全屏显示，全屏界面使用该选项可获得更高性能
    UIAddition,         // 叠加显示，性能较差
    UISingle,           // 单界面显示，只显示当前界面和背景界面，性能较好
}

@ccclass
export class UIView extends ResKeeper {
    /** 快速关闭 */
    @property
    public quickClose: boolean = false;
    /** 缓存选项 */
    @property
    public cache: boolean = false;
    /** 界面显示类型 */
    @property({ type: Enum(UIShowTypes) })
    public showType: UIShowTypes = UIShowTypes.UISingle;

    /** 界面id（由 UIManager 在初始化前自动赋值） */
    public UIid: number = 0;

    /********************** UI的回调 ***********************/
    /**
     * 当界面被创建时回调，生命周期内只调用一次
     * @param args 可变参数
     */
    public init(..._args: any[]): void {}

    /**
     * 当界面被打开时回调，每次调用Open时回调
     * @param fromUI 从哪个UI打开的
     * @param args 可变参数
     */
    public onOpen(_fromUI: number, ..._args: any[]): void {}

    /**
     * 每次界面Open动画播放完毕时回调
     */
    public onOpenAniOver(): void {}

    /**
     * 当界面被关闭时回调，每次调用Close时回调
     * 返回值会传递给下一个置顶界面的 onTop
     */
    public onClose(): any {}

    /**
     * 当界面被重新置顶时回调，首次Open时不会回调该函数
     * @param preID 前一个关闭的顶层ui
     * @param args 前一个ui onClose 的返回值或透传参数
     */
    public onTop(_preID: number, ..._args: any[]): void {}
}
