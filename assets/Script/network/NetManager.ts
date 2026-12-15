import { NetNode, NetConnectOptions } from "./NetNode";
import { NetData, CallbackObject } from "./NetInterface";

/*
*   网络节点管理类
*
*   2019-10-8 by 宝爷
*/

export class NetManager {
    private static _instance: NetManager | null = null;
    protected _channels: { [key: number]: NetNode } = {};

    public static getInstance(): NetManager {
        if (!this._instance) {
            this._instance = new NetManager();
        }
        return this._instance;
    }

    // 添加Node（若同channel已有不同Node，先安全关闭旧Node防止泄漏）
    public setNetNode(newNode: NetNode, channelId: number = 0): void {
        const existing = this._channels[channelId];
        if (existing && existing !== newNode) {
            existing.close();
        }
        this._channels[channelId] = newNode;
    }

    // 移除并关闭Node
    public removeNetNode(channelId: number): void {
        const existing = this._channels[channelId];
        if (existing) {
            existing.close();
            delete this._channels[channelId];
        }
    }

    // 调用Node连接
    public connect(options: NetConnectOptions, channelId: number = 0): boolean {
        if (this._channels[channelId]) {
            return this._channels[channelId].connect(options);
        }
        return false;
    }

    // 调用Node发送
    public send(buf: NetData, force: boolean = false, channelId: number = 0): number {
        const node = this._channels[channelId];
        if (node) {
            return node.send(buf, force);
        }
        return -1;
    }

    // 发起请求，并在结果返回时调用指定好的回调函数
    public request(
        buf: NetData,
        rspCmd: number,
        rspObject: CallbackObject,
        showTips: boolean = true,
        force: boolean = false,
        channelId: number = 0
    ): void {
        const node = this._channels[channelId];
        if (node) {
            node.request(buf, rspCmd, rspObject, showTips, force);
        }
    }

    // 同request，但在request之前会先判断队列中是否已有rspCmd，如有重复的则直接返回
    public requestUnique(
        buf: NetData,
        rspCmd: number,
        rspObject: CallbackObject,
        showTips: boolean = true,
        force: boolean = false,
        channelId: number = 0
    ): boolean {
        const node = this._channels[channelId];
        if (node) {
            return node.requestUnique(buf, rspCmd, rspObject, showTips, force);
        }
        return false;
    }

    // 主动关闭连接并停止重连与定时器
    public close(code?: number, reason?: string, channelId: number = 0): void {
        if (this._channels[channelId]) {
            this._channels[channelId].close(code, reason);
        }
    }

    // 仅断开底层Socket（保留重连与待发队列）
    public closeSocket(code?: number, reason?: string, channelId: number = 0): void {
        if (this._channels[channelId]) {
            this._channels[channelId].closeSocket(code, reason);
        }
    }
}
