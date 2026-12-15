/*
*   网络相关接口定义
*
*   2019-10-8 by 宝爷
*/

export type NetData = string | ArrayBufferLike | Blob | ArrayBufferView;
export type NetCallFunc = (cmd: number, data: any) => void;

// 回调对象
export interface CallbackObject {
    target: any;                // 回调对象，不为null时调用target.callback(xxx)
    callback: NetCallFunc;      // 回调函数
}

// 请求对象
export interface RequestObject {
    buffer: NetData;                    // 请求的Buffer
    rspCmd: number;                     // 等待响应指令
    rspObject: CallbackObject | null;   // 等待响应的回调对象
    sent?: boolean;                     // 是否已在当前连接上发送过
    timeoutTimer?: any;                 // 请求超时定时器句柄
}

// 协议辅助接口
export interface IProtocolHelper {
    getHeadlen(): number;                   // 返回包头长度
    getHearbeat(): NetData;                 // 返回一个心跳包（兼容旧拼写）
    getHeartbeat?(): NetData;               // 返回一个心跳包
    getPackageLen(msg: NetData): number;    // 返回整个包的字节长度
    checkPackage(msg: NetData): boolean;    // 检查包数据是否合法
    getPackageId(msg: NetData): number;     // 返回包的id或协议类型
}

// 默认字符串协议对象
export class DefStringProtocol implements IProtocolHelper {
    public getHeadlen(): number {
        return 0;
    }

    public getHearbeat(): NetData {
        return "";
    }

    public getHeartbeat(): NetData {
        return this.getHearbeat();
    }

    public getPackageLen(msg: NetData): number {
        if (typeof msg === "string") {
            if (typeof TextEncoder !== "undefined") {
                return new TextEncoder().encode(msg).byteLength;
            }
            return msg.length;
        }
        if (ArrayBuffer.isView(msg)) {
            return msg.byteLength;
        }
        if (
            msg instanceof ArrayBuffer ||
            (typeof SharedArrayBuffer !== "undefined" && msg instanceof SharedArrayBuffer)
        ) {
            return msg.byteLength;
        }
        if (typeof Blob !== "undefined" && msg instanceof Blob) {
            return msg.size;
        }
        return String(msg).length;
    }

    public checkPackage(_msg: NetData): boolean {
        return true;
    }

    public getPackageId(_msg: NetData): number {
        return 0;
    }
}

export type SocketFunc = (event: any) => void;
export type MessageFunc = (msg: NetData) => void;

// Socket接口
export interface ISocket {
    onConnected: SocketFunc | null;         // 连接回调
    onMessage: MessageFunc | null;          // 消息回调
    onError: SocketFunc | null;             // 错误回调
    onClosed: SocketFunc | null;            // 关闭回调

    connect(options: any): boolean;                 // 连接接口
    send(buffer: NetData): number;                  // 数据发送接口
    close(code?: number, reason?: string): void;    // 关闭接口
}

// 网络提示接口
export interface INetworkTips {
    connectTips(isShow: boolean): void;
    reconnectTips(isShow: boolean): void;
    requestTips(isShow: boolean): void;
}
