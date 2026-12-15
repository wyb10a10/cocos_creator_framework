import { error, log, warn } from "cc";
import {
    CallbackObject,
    INetworkTips,
    IProtocolHelper,
    ISocket,
    NetCallFunc,
    NetData,
    RequestObject,
} from "./NetInterface";

/*
*   CocosCreator网络节点基类，以及网络相关接口定义
*   1. 网络连接、断开、请求发送、数据接收等基础功能
*   2. 心跳机制
*   3. 断线重连 + 请求重发
*   4. 调用网络屏蔽层
*
*   2018-5-7 by 宝爷
*/

export type ExecuterFunc = (callback: CallbackObject, buffer: NetData, cmd?: number) => void;
export type CheckFunc = (checkedFunc: VoidFunc) => void;
export type VoidFunc = () => void;
export type BoolFunc = () => boolean;

export enum NetTipsType {
    Connecting,
    ReConnecting,
    Requesting,
}

export enum NetNodeState {
    Closed,                     // 已关闭
    Connecting,                 // 连接中（含断线等待重连期）
    Checking,                   // 验证中
    Working,                    // 可传输数据
}

export interface NetConnectOptions {
    host?: string;              // 地址
    ip?: string;                // 兼容旧字段名
    port?: number;              // 端口
    protocol?: string;          // ws / wss，默认 ws
    url?: string;               // url，与地址+端口二选一
    binaryType?: BinaryType;    // arraybuffer / blob
    autoReconnect?: number;     // -1 永久重连，0不自动重连，其他正整数为单次会话自动重试次数
}

export class NetNode {
    protected _connectOptions: NetConnectOptions | null = null;
    protected _autoReconnect: number = 0;
    protected _initialAutoReconnect: number = 0;
    protected _isReconnectingAttempt: boolean = false;
    protected _manualClose: boolean = false;
    protected _connEpoch: number = 0;

    protected _isSocketInit: boolean = false;
    protected _isSocketOpen: boolean = false;
    protected _state: NetNodeState = NetNodeState.Closed;
    protected _socket: ISocket | null = null;

    protected _networkTips: INetworkTips | null = null;
    protected _protocolHelper: IProtocolHelper | null = null;
    protected _connectedCallback: CheckFunc | null = null;
    protected _disconnectCallback: BoolFunc | null = null;
    protected _callbackExecuter: ExecuterFunc | null = null;

    protected _keepAliveTimer: any = null;
    protected _receiveMsgTimer: any = null;
    protected _reconnectTimer: any = null;
    protected _heartTime: number = 10000;                                   // 心跳间隔 (10s)
    protected _receiveTime: number = 60000;                                 // 多久没收到数据断开 (60s)
    protected _reconnetTimeOut: number = 3000;                              // 重连间隔 (3s，保留旧属性名兼容)
    protected _requestTimeout: number = 15000;                              // 单次请求超时 (15s，<=0 表示不超时)
    protected _requests: RequestObject[] = [];
    protected _listener: { [key: number]: CallbackObject[] | null } = {};

    public get _reconnectTimeOut(): number {
        return this._reconnetTimeOut;
    }

    public set _reconnectTimeOut(val: number) {
        this._reconnetTimeOut = val;
    }

    /********************** 网络相关处理 *********************/
    public init(
        socket: ISocket,
        protocol: IProtocolHelper,
        networkTips: INetworkTips | null = null,
        execFunc: ExecuterFunc | null = null
    ): void {
        log("NetNode init socket");
        if (this._socket && this._socket !== socket) {
            const old = this._socket;
            old.onConnected = null;
            old.onMessage = null;
            old.onError = null;
            old.onClosed = null;
            try {
                old.close();
            } catch (err) {
                error(err);
            }
            this._isSocketInit = false;
        }
        this._socket = socket;
        this._protocolHelper = protocol;
        this._networkTips = networkTips;
        this._callbackExecuter = execFunc
            ? execFunc
            : (callback: CallbackObject, buffer: NetData, cmd: number = 0) => {
                  callback.callback.call(callback.target, cmd, buffer);
              };
    }

    public connect(options: NetConnectOptions): boolean {
        if (!this._socket || !options || this._state !== NetNodeState.Closed) {
            return false;
        }
        if (!this._isSocketInit) {
            this.initSocket();
        }

        this._manualClose = false;
        this._connectOptions = options;
        if (!this._isReconnectingAttempt) {
            if (typeof options.autoReconnect === "number") {
                this._initialAutoReconnect = options.autoReconnect;
                this._autoReconnect = options.autoReconnect;
            } else {
                this._initialAutoReconnect = 0;
                this._autoReconnect = 0;
            }
        }

        const epoch = ++this._connEpoch;
        this._state = NetNodeState.Connecting;
        this.updateNetTips(NetTipsType.Connecting, true);

        let started = false;
        try {
            started = Boolean(this._socket.connect(options));
        } catch (err) {
            error(err);
            started = false;
        }

        if (!started) {
            if (epoch === this._connEpoch) {
                this._state = NetNodeState.Closed;
                this.updateNetTips(NetTipsType.Connecting, false);
            }
            return false;
        }
        return true;
    }

    protected initSocket(): void {
        if (this._socket) {
            this._socket.onConnected = (event) => {
                this.onConnected(event);
            };
            this._socket.onMessage = (msg) => {
                this.onMessage(msg);
            };
            this._socket.onError = (event) => {
                this.onError(event);
            };
            this._socket.onClosed = (event) => {
                this.onClosed(event);
            };
            this._isSocketInit = true;
        }
    }

    protected updateNetTips(tipsType: NetTipsType, isShow: boolean): void {
        if (this._networkTips) {
            if (tipsType === NetTipsType.Requesting) {
                this._networkTips.requestTips(isShow);
            } else if (tipsType === NetTipsType.Connecting) {
                this._networkTips.connectTips(isShow);
            } else if (tipsType === NetTipsType.ReConnecting) {
                this._networkTips.reconnectTips(isShow);
            }
        }
    }

    protected hideAllNetTips(): void {
        if (this._networkTips) {
            this._networkTips.connectTips(false);
            this._networkTips.reconnectTips(false);
            this._networkTips.requestTips(false);
        }
    }

    protected hasPendingResponseRequests(): boolean {
        return this._requests.some((req) => req.rspObject !== null);
    }

    // 网络连接成功
    protected onConnected(_event: any): void {
        if (this._manualClose || this._state === NetNodeState.Closed) {
            return;
        }
        log("NetNode onConnected!");
        this._isSocketOpen = true;
        const epoch = this._connEpoch;
        if (this._connectedCallback !== null) {
            this._state = NetNodeState.Checking;
            let checkedOnce = false;
            this._connectedCallback(() => {
                if (checkedOnce || epoch !== this._connEpoch || this._state !== NetNodeState.Checking) {
                    return;
                }
                checkedOnce = true;
                this.onChecked();
            });
        } else {
            this.onChecked();
        }
    }

    // 连接验证成功，进入工作状态
    protected onChecked(): void {
        log("NetNode onChecked!");
        this._state = NetNodeState.Working;
        this._autoReconnect = this._initialAutoReconnect;

        this.updateNetTips(NetTipsType.Connecting, false);
        this.updateNetTips(NetTipsType.ReConnecting, false);

        // 连接就绪即启动收包超时与周期心跳
        this.resetReceiveMsgTimer();
        this.resetHearbeatTimer();

        // 重发待发送信息
        if (this._requests.length > 0) {
            for (let i = 0; i < this._requests.length; ) {
                const req = this._requests[i];
                if (!req.sent) {
                    const sendRet = this._socket ? this._socket.send(req.buffer) : -1;
                    if (sendRet < 0) {
                        ++i;
                        continue;
                    }
                    req.sent = true;
                }
                if (req.rspObject === null) {
                    this.clearRequestTimer(req);
                    this._requests.splice(i, 1);
                } else {
                    ++i;
                }
            }
        }
        this.updateNetTips(NetTipsType.Requesting, this.hasPendingResponseRequests());
    }

    // 接收到一个完整的消息包
    protected onMessage(msg: any): void {
        if (this._state !== NetNodeState.Working && this._state !== NetNodeState.Checking) {
            return;
        }
        if (!this._protocolHelper || !this._protocolHelper.checkPackage(msg)) {
            error("NetNode checkHead Error");
            return;
        }
        this.resetReceiveMsgTimer();
        this.resetHearbeatTimer();

        const rspCmd = this._protocolHelper.getPackageId(msg);

        // 优先触发 request 队列：先移出队列再执行回调，避免回调内链式 requestUnique 被自身阻塞或抛错泄漏
        if (this._requests.length > 0) {
            for (let i = 0; i < this._requests.length; i++) {
                const req = this._requests[i];
                if (req.rspObject !== null && req.rspCmd === rspCmd) {
                    this.clearRequestTimer(req);
                    this._requests.splice(i, 1);
                    this.updateNetTips(NetTipsType.Requesting, this.hasPendingResponseRequests());
                    try {
                        this._callbackExecuter!(req.rspObject, msg, rspCmd);
                    } catch (err) {
                        error(err);
                    }
                    break;
                }
            }
        }

        const listeners = this._listener[rspCmd];
        if (listeners && listeners.length > 0) {
            const snapshot = [...listeners];
            for (const rsp of snapshot) {
                try {
                    this._callbackExecuter!(rsp, msg, rspCmd);
                } catch (err) {
                    error(err);
                }
            }
        }
    }

    protected onError(event: any): void {
        error(event);
    }

    protected onClosed(_event: any): void {
        this._isSocketOpen = false;
        this.clearTimer();

        for (const req of this._requests) {
            req.sent = false;
        }

        if (this._manualClose) {
            this._state = NetNodeState.Closed;
            this.hideAllNetTips();
            return;
        }

        if (this._disconnectCallback) {
            let shouldReconnect = true;
            try {
                shouldReconnect = Boolean(this._disconnectCallback());
            } catch (err) {
                error(err);
                shouldReconnect = false;
            }
            if (!shouldReconnect) {
                this._state = NetNodeState.Closed;
                this.hideAllNetTips();
                return;
            }
        }

        if (this.isAutoReconnect() && this._connectOptions) {
            // 等待重连期间切为 Connecting，确保期间 send() 进入缓冲队列而不是向已关闭 socket 发送丢包
            this._state = NetNodeState.Connecting;
            this.updateNetTips(NetTipsType.Connecting, false);
            this.updateNetTips(NetTipsType.ReConnecting, true);
            this._reconnectTimer = setTimeout(() => {
                this._reconnectTimer = null;
                if (this._manualClose || !this._connectOptions) {
                    this._state = NetNodeState.Closed;
                    this.hideAllNetTips();
                    return;
                }
                if (this._autoReconnect > 0) {
                    this._autoReconnect -= 1;
                }
                this._state = NetNodeState.Closed;
                this._isReconnectingAttempt = true;
                try {
                    this.connect(this._connectOptions);
                } finally {
                    this._isReconnectingAttempt = false;
                }
            }, this._reconnetTimeOut);
        } else {
            this._state = NetNodeState.Closed;
            this.hideAllNetTips();
        }
    }

    public close(code?: number, reason?: string): void {
        this._manualClose = true;
        this._connEpoch++;
        this._state = NetNodeState.Closed;
        this.clearTimer();
        this.clearRequests();
        this._listener = {};
        this.hideAllNetTips();
        if (this._socket) {
            this._socket.close(code, reason);
        }
    }

    // 只是关闭Socket套接字（用于触发或测试断线重连，保留缓存与监听器）
    public closeSocket(code?: number, reason?: string): void {
        if (this._socket) {
            this._socket.close(code, reason);
        }
    }

    // 发起请求，如果当前处于连接/鉴权/重连等待中，进入缓存列表等待重连完成后发送
    public send(buf: NetData, force: boolean = false): number {
        if ((this._state === NetNodeState.Working || force) && this._socket) {
            return this._socket.send(buf);
        }
        if (this._state === NetNodeState.Checking || this._state === NetNodeState.Connecting) {
            this._requests.push({
                buffer: buf,
                rspCmd: 0,
                rspObject: null,
                sent: false,
            });
            return 0;
        }
        error("NetNode request error! current state is " + this._state);
        return -1;
    }

    // 发起带响应回调的请求，并启动超时保护
    public request(
        buf: NetData,
        rspCmd: number,
        rspObject: CallbackObject,
        showTips: boolean = true,
        force: boolean = false
    ): void {
        const reqObj: RequestObject = {
            buffer: buf,
            rspCmd,
            rspObject,
            sent: false,
        };

        if (this._requestTimeout > 0) {
            reqObj.timeoutTimer = setTimeout(() => {
                reqObj.timeoutTimer = null;
                const idx = this._requests.indexOf(reqObj);
                if (idx !== -1) {
                    this._requests.splice(idx, 1);
                    warn(`NetNode request timeout for cmd ${rspCmd}`);
                    this.updateNetTips(NetTipsType.Requesting, this.hasPendingResponseRequests());
                }
            }, this._requestTimeout);
        }

        // 先入队再发送，兼容同步回环 Socket 立即回调 onMessage 的场景
        this._requests.push(reqObj);
        if (showTips) {
            this.updateNetTips(NetTipsType.Requesting, true);
        }

        if ((this._state === NetNodeState.Working || force) && this._socket) {
            const ret = this._socket.send(buf);
            if (ret >= 0) {
                reqObj.sent = true;
            }
        }
    }

    // 唯一 request，确保没有同一响应指令的待完成请求
    public requestUnique(
        buf: NetData,
        rspCmd: number,
        rspObject: CallbackObject,
        showTips: boolean = true,
        force: boolean = false
    ): boolean {
        for (let i = 0; i < this._requests.length; ++i) {
            if (this._requests[i].rspObject !== null && this._requests[i].rspCmd === rspCmd) {
                log(`NetNode requestUnique failed for ${rspCmd}`);
                return false;
            }
        }
        this.request(buf, rspCmd, rspObject, showTips, force);
        return true;
    }

    protected clearRequestTimer(req: RequestObject): void {
        if (req.timeoutTimer !== null && req.timeoutTimer !== undefined) {
            clearTimeout(req.timeoutTimer);
            req.timeoutTimer = null;
        }
    }

    protected clearRequests(): void {
        for (const req of this._requests) {
            this.clearRequestTimer(req);
        }
        this._requests.length = 0;
    }

    /********************** 回调相关处理 *********************/
    public setResponseHandler(cmd: number, callback: NetCallFunc, target?: any): boolean {
        if (callback == null) {
            error(`NetNode setResponseHandler error ${cmd}`);
            return false;
        }
        this._listener[cmd] = [{ target, callback }];
        return true;
    }

    public setResponeHandler(cmd: number, callback: NetCallFunc, target?: any): boolean {
        return this.setResponseHandler(cmd, callback, target);
    }

    public addResponseHandler(cmd: number, callback: NetCallFunc, target?: any): boolean {
        if (callback == null) {
            error(`NetNode addResponseHandler error ${cmd}`);
            return false;
        }
        const rspObject: CallbackObject = { target, callback };
        if (null == this._listener[cmd]) {
            this._listener[cmd] = [rspObject];
        } else {
            const index = this.getNetListenersIndex(cmd, rspObject);
            if (-1 === index) {
                this._listener[cmd]!.push(rspObject);
            }
        }
        return true;
    }

    public addResponeHandler(cmd: number, callback: NetCallFunc, target?: any): boolean {
        return this.addResponseHandler(cmd, callback, target);
    }

    public removeResponseHandler(cmd: number, callback: NetCallFunc, target?: any): void {
        if (null != this._listener[cmd] && callback != null) {
            const index = this.getNetListenersIndex(cmd, { target, callback });
            if (-1 !== index) {
                this._listener[cmd]!.splice(index, 1);
            }
        }
    }

    public removeResponeHandler(cmd: number, callback: NetCallFunc, target?: any): void {
        this.removeResponseHandler(cmd, callback, target);
    }

    public targetOff(target: any): void {
        if (target === undefined || target === null) {
            return;
        }
        for (const key of Object.keys(this._listener)) {
            const cmd = Number(key);
            const list = this._listener[cmd];
            if (!list) continue;
            for (let i = list.length - 1; i >= 0; i--) {
                if (list[i].target === target) {
                    list.splice(i, 1);
                }
            }
            if (list.length === 0) {
                this._listener[cmd] = null;
            }
        }
    }

    public cleanListeners(cmd: number = -1): void {
        if (cmd === -1) {
            this._listener = {};
        } else {
            this._listener[cmd] = null;
        }
    }

    protected getNetListenersIndex(cmd: number, rspObject: CallbackObject): number {
        const list = this._listener[cmd];
        if (!list) {
            return -1;
        }
        for (let i = 0; i < list.length; i++) {
            const iterator = list[i];
            if (iterator.callback === rspObject.callback && iterator.target === rspObject.target) {
                return i;
            }
        }
        return -1;
    }

    /********************** 心跳、超时相关处理 *********************/
    protected resetReceiveMsgTimer(): void {
        if (this._receiveMsgTimer !== null) {
            clearTimeout(this._receiveMsgTimer);
            this._receiveMsgTimer = null;
        }
        if (this._receiveTime <= 0) {
            return;
        }
        this._receiveMsgTimer = setTimeout(() => {
            this._receiveMsgTimer = null;
            warn("NetNode receiveMsgTimer close socket!");
            if (this._socket) {
                this._socket.close();
            }
        }, this._receiveTime);
    }

    protected resetHearbeatTimer(): void {
        if (this._keepAliveTimer !== null) {
            clearTimeout(this._keepAliveTimer);
            this._keepAliveTimer = null;
        }
        if (this._heartTime <= 0) {
            return;
        }
        this._keepAliveTimer = setTimeout(() => {
            this._keepAliveTimer = null;
            if (this._state === NetNodeState.Working && this._protocolHelper) {
                const hb = this._protocolHelper.getHeartbeat
                    ? this._protocolHelper.getHeartbeat()
                    : this._protocolHelper.getHearbeat();
                this.send(hb);
                this.resetHearbeatTimer();
            }
        }, this._heartTime);
    }

    protected resetHeartbeatTimer(): void {
        this.resetHearbeatTimer();
    }

    protected clearTimer(): void {
        if (this._receiveMsgTimer !== null) {
            clearTimeout(this._receiveMsgTimer);
            this._receiveMsgTimer = null;
        }
        if (this._keepAliveTimer !== null) {
            clearTimeout(this._keepAliveTimer);
            this._keepAliveTimer = null;
        }
        if (this._reconnectTimer !== null) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
    }

    public isAutoReconnect(): boolean {
        return this._autoReconnect !== 0;
    }

    public rejectReconnect(): void {
        this._autoReconnect = 0;
        this._initialAutoReconnect = 0;
        this.clearTimer();
        if (this._state === NetNodeState.Connecting && !this._isSocketOpen) {
            this._state = NetNodeState.Closed;
            this.hideAllNetTips();
        }
    }
}
