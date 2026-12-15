import { error, log } from "cc";
import { ISocket, MessageFunc, NetData, SocketFunc } from "./NetInterface";

/*
*   WebSocket封装
*   1. 连接/断开相关接口
*   2. 网络异常回调
*   3. 数据发送与接收
*
*   2018-5-14 by 宝爷
*/

export class WebSock implements ISocket {
    private _ws: WebSocket | null = null;

    public onConnected: SocketFunc | null = null;
    public onMessage: MessageFunc | null = null;
    public onError: SocketFunc | null = null;
    public onClosed: SocketFunc | null = null;

    private detachAndClose(ws: WebSocket, code?: number, reason?: string): void {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
            if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close(code, reason);
            }
        } catch (err) {
            error(err);
        }
    }

    public connect(options: any): boolean {
        if (!options) {
            return false;
        }
        if (this._ws) {
            if (this._ws.readyState === WebSocket.CONNECTING) {
                log("websocket connecting, wait for a moment...");
                return false;
            }
            const stale = this._ws;
            this._ws = null;
            this.detachAndClose(stale);
        }

        let url: string;
        if (options.url) {
            url = options.url;
        } else {
            const host = options.host ?? options.ip;
            const port = options.port;
            const protocol = options.protocol ?? "ws";
            if (!host || port === undefined || port === null) {
                error("WebSock.connect failed: missing url or host/port");
                return false;
            }
            url = `${protocol}://${host}:${port}`;
        }

        try {
            const ws = new WebSocket(url);
            ws.binaryType = options.binaryType ? options.binaryType : "arraybuffer";
            ws.onopen = (event) => {
                if (this._ws !== ws) return;
                this.onConnected?.(event);
            };
            ws.onmessage = (event) => {
                if (this._ws !== ws) return;
                this.onMessage?.(event.data);
            };
            ws.onerror = (event) => {
                if (this._ws !== ws) return;
                this.onError?.(event);
            };
            ws.onclose = (event) => {
                if (this._ws !== ws) return;
                this._ws = null;
                ws.onopen = null;
                ws.onmessage = null;
                ws.onerror = null;
                ws.onclose = null;
                this.onClosed?.(event);
            };
            this._ws = ws;
            return true;
        } catch (err) {
            error(err);
            return false;
        }
    }

    public send(buffer: NetData): number {
        if (this._ws && this._ws.readyState === WebSocket.OPEN) {
            try {
                this._ws.send(buffer);
                return 1;
            } catch (err) {
                error(err);
                return -1;
            }
        }
        return -1;
    }

    public close(code?: number, reason?: string): void {
        if (this._ws) {
            const ws = this._ws;
            this._ws = null;
            this.detachAndClose(ws, code, reason);
            this.onClosed?.({ code: code ?? 1000, reason: reason ?? "" });
        }
    }
}
