import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DefStringProtocol,
    INetworkTips,
    IProtocolHelper,
    ISocket,
    MessageFunc,
    NetData,
    SocketFunc,
} from '../../assets/Script/network/NetInterface';
import { WebSock } from '../../assets/Script/network/WebSock';
import { NetNode, NetNodeState } from '../../assets/Script/network/NetNode';
import { NetManager } from '../../assets/Script/network/NetManager';

class MockSocket implements ISocket {
    public onConnected: SocketFunc | null = null;
    public onMessage: MessageFunc | null = null;
    public onError: SocketFunc | null = null;
    public onClosed: SocketFunc | null = null;

    public isOpen = false;
    public failNextConnect = false;
    public throwOnNextConnect = false;
    public sent: NetData[] = [];
    public closeCalls = 0;

    public connect(_options: any): boolean {
        if (this.throwOnNextConnect) {
            this.throwOnNextConnect = false;
            throw new SyntaxError('Invalid WebSocket URL');
        }
        if (this.failNextConnect) {
            this.failNextConnect = false;
            return false;
        }
        return true;
    }

    public triggerOpen(): void {
        this.isOpen = true;
        this.onConnected?.({});
    }

    public triggerMessage(data: NetData): void {
        this.onMessage?.(data);
    }

    public triggerServerDrop(): void {
        this.isOpen = false;
        this.onClosed?.({ code: 1006, reason: 'abnormal' });
    }

    public send(buffer: NetData): number {
        if (!this.isOpen) {
            return -1;
        }
        this.sent.push(buffer);
        return 1;
    }

    public close(_code?: number, _reason?: string): void {
        this.closeCalls++;
        const wasOpen = this.isOpen;
        this.isOpen = false;
        if (wasOpen) {
            queueMicrotask(() => {
                this.onClosed?.({ code: 1000, reason: 'normal' });
            });
        }
    }
}

class JsonCmdProtocol implements IProtocolHelper {
    public getHeadlen(): number {
        return 0;
    }
    public getHearbeat(): NetData {
        return JSON.stringify({ cmd: 1, body: 'ping' });
    }
    public getPackageLen(msg: NetData): number {
        return typeof msg === 'string' ? msg.length : (msg as ArrayBuffer).byteLength;
    }
    public checkPackage(_msg: NetData): boolean {
        return true;
    }
    public getPackageId(msg: NetData): number {
        return JSON.parse(msg as string).cmd;
    }
}

class SpyTips implements INetworkTips {
    public connecting = false;
    public reconnecting = false;
    public requesting = false;

    public connectTips(isShow: boolean): void {
        this.connecting = isShow;
    }
    public reconnectTips(isShow: boolean): void {
        this.reconnecting = isShow;
    }
    public requestTips(isShow: boolean): void {
        this.requesting = isShow;
    }
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test('NetNode passes real rspCmd to callbacks, clears Requesting tip after fire-and-forget flush, and preserves rspCmd=0 callbacks', () => {
    const sock = new MockSocket();
    const tips = new SpyTips();
    const node = new NetNode();
    node.init(sock, new JsonCmdProtocol(), tips);

    assert.equal(node.connect({ url: 'ws://127.0.0.1:8080' }), true);
    assert.equal(tips.connecting, true);

    // Queue a fire-and-forget send while Connecting
    assert.equal(node.send(JSON.stringify({ cmd: 99, body: 'hello' })), 0);

    // Connect completes -> flush fire-and-forget -> Requesting tip MUST remain false (not this.request.length > 0!)
    sock.triggerOpen();
    assert.equal(tips.connecting, false);
    assert.equal(tips.requesting, false);
    assert.equal(sock.sent.length, 1);

    // Listener and request callback must receive real rspCmd (1001 / 1002), NOT hardcoded 0
    let listenerCmd = -1;
    node.addResponeHandler(1001, (cmd) => {
        listenerCmd = cmd;
    });

    let reqReplyCmd = -1;
    node.request(
        JSON.stringify({ cmd: 1002 }),
        1002,
        {
            target: null,
            callback(cmd) {
                reqReplyCmd = cmd;
            },
        }
    );
    assert.equal(tips.requesting, true);

    sock.triggerMessage(JSON.stringify({ cmd: 1001 }));
    assert.equal(listenerCmd, 1001);

    sock.triggerMessage(JSON.stringify({ cmd: 1002 }));
    assert.equal(reqReplyCmd, 1002);
    assert.equal(tips.requesting, false);

    // Clean up timers
    node.close();
});

test('NetNode rolls back Connecting state when socket.connect returns false or throws, and preserves rspCmd=0 pending request across reconnect', () => {
    const sock = new MockSocket();
    const tips = new SpyTips();
    const node = new NetNode();
    node.init(sock, new DefStringProtocol(), tips);

    sock.failNextConnect = true;
    assert.equal(node.connect({ url: 'ws://bad' }), false);
    assert.equal(tips.connecting, false);

    sock.throwOnNextConnect = true;
    assert.equal(node.connect({ url: 'ws://throws' }), false);
    assert.equal(tips.connecting, false);

    // Subsequent valid connect must succeed (not permanently stuck in Connecting!)
    assert.equal(node.connect({ url: 'ws://good' }), true);
    let zeroCmdResolved = false;
    node.request('req-cmd-0', 0, {
        target: null,
        callback(_cmd, data) {
            if (data === 'rsp-cmd-0') zeroCmdResolved = true;
        },
    });
    sock.triggerOpen();
    sock.triggerMessage('rsp-cmd-0');
    assert.equal(zeroCmdResolved, true);
    node.close();
});

test('NetNode starts periodic self-rescheduling heartbeat on connect, buffers send during reconnect wait, restores reconnect quota, and stops reconnect on manual close', async () => {
    const sock = new MockSocket();
    const tips = new SpyTips();
    const node = new NetNode();
    // Configure fast timers for deterministic test
    (node as any)._heartTime = 15;
    (node as any)._receiveTime = 200;
    (node as any)._reconnetTimeOut = 20;

    // Verify default timeouts on a fresh NetNode are sane (< 120s, not 6,000,000ms / 8,000,000ms)
    const defaultNode = new NetNode();
    assert.ok((defaultNode as any)._receiveTime <= 120000);
    assert.ok((defaultNode as any)._reconnetTimeOut <= 30000);

    node.init(sock, new JsonCmdProtocol(), tips);
    assert.equal(node.connect({ url: 'ws://127.0.0.1:8080', autoReconnect: 1 }), true);
    sock.triggerOpen();

    // Without ANY incoming server packet, periodic heartbeat must fire >= 2 times
    await delay(42);
    assert.ok(sock.sent.length >= 2, `expected >= 2 heartbeats without server reply, got ${sock.sent.length}`);

    // Simulate abrupt disconnect -> enters reconnect wait window
    sock.sent.length = 0;
    sock.triggerServerDrop();
    assert.equal(tips.reconnecting, true);

    // Sending during reconnect wait window must buffer (return 0), NOT drop (-1) on dead socket
    const sendRes = node.send(JSON.stringify({ cmd: 500, body: 'buffered-while-reconnecting' }));
    assert.equal(sendRes, 0);

    // Wait for reconnect timer (20ms) -> triggerOpen -> buffered packet flushes and quota restores to 1
    await delay(30);
    sock.triggerOpen();
    assert.equal(tips.reconnecting, false);
    assert.ok(sock.sent.some((m) => String(m).includes('buffered-while-reconnecting')));

    // Drop a second time: because quota was restored after successful reconnect, it must still auto-reconnect!
    sock.triggerServerDrop();
    assert.equal(tips.reconnecting, true);
    await delay(30);
    sock.triggerOpen();
    assert.equal(tips.reconnecting, false);

    // Manual close via NetManager.close() must stop timers, set Closed, and NOT trigger auto-reconnect!
    const mgr = NetManager.getInstance();
    mgr.setNetNode(node, 1);
    mgr.close(1000, 'bye', 1);
    await delay(35);
    assert.equal(tips.reconnecting, false);
    assert.equal((node as any)._state, NetNodeState.Closed);
    mgr.removeNetNode(1);
});

test('NetNode supports chained requestUnique inside callback, request timeout cleanup, listener snapshot/isolation/targetOff, and NetManager channel cleanup', async () => {
    const sock = new MockSocket();
    const tips = new SpyTips();
    const node = new NetNode();
    (node as any)._requestTimeout = 25;
    node.init(sock, new JsonCmdProtocol(), tips);
    node.connect({ url: 'ws://127.0.0.1:8080' });
    sock.triggerOpen();

    // 1. Chained requestUnique with same rspCmd inside response callback
    let secondAccepted = false;
    let secondCompleted = false;
    assert.equal(
        node.requestUnique(JSON.stringify({ cmd: 200 }), 200, {
            target: null,
            callback: () => {
                secondAccepted = node.requestUnique(JSON.stringify({ cmd: 200, step: 2 }), 200, {
                    target: null,
                    callback: () => {
                        secondCompleted = true;
                    },
                });
            },
        }),
        true
    );
    sock.triggerMessage(JSON.stringify({ cmd: 200 }));
    assert.equal(secondAccepted, true);
    sock.triggerMessage(JSON.stringify({ cmd: 200 }));
    assert.equal(secondCompleted, true);

    // 2. Unanswered request times out, hiding Requesting tip and unblocking requestUnique
    assert.equal(
        node.requestUnique(JSON.stringify({ cmd: 300 }), 300, {
            target: null,
            callback: () => {},
        }),
        true
    );
    assert.equal(tips.requesting, true);
    assert.equal(
        node.requestUnique(JSON.stringify({ cmd: 300 }), 300, {
            target: null,
            callback: () => {},
        }),
        false
    );
    await delay(40);
    assert.equal(tips.requesting, false);
    assert.equal(
        node.requestUnique(JSON.stringify({ cmd: 300 }), 300, {
            target: null,
            callback: () => {},
        }),
        true
    );
    sock.triggerMessage(JSON.stringify({ cmd: 300 }));

    // 3. Listener removal & exception during dispatch must not skip subsequent listeners; targetOff cleans target
    const order: string[] = [];
    const compTarget = { tag: 'comp' };
    const selfRemoving = () => {
        order.push('first');
        node.removeResponeHandler(400, selfRemoving);
        throw new Error('boom in listener');
    };
    node.addResponeHandler(400, selfRemoving);
    node.addResponeHandler(
        400,
        () => {
            order.push('second');
        },
        compTarget
    );
    sock.triggerMessage(JSON.stringify({ cmd: 400 }));
    assert.deepEqual(order, ['first', 'second']);

    (node as any).targetOff(compTarget);
    sock.triggerMessage(JSON.stringify({ cmd: 400 }));
    assert.deepEqual(order, ['first', 'second']);

    // 4. NetManager.setNetNode / removeNetNode closes replaced/removed NetNode
    const mgr = NetManager.getInstance();
    mgr.setNetNode(node, 9);
    const replacementSock = new MockSocket();
    const replacementNode = new NetNode();
    replacementNode.init(replacementSock, new JsonCmdProtocol());
    mgr.setNetNode(replacementNode, 9);
    assert.equal((node as any)._state, NetNodeState.Closed);
    mgr.removeNetNode(9);
});

test('WebSock builds ws:// URL from host/port, isolates stale socket events across reconnect, guards null callbacks, and DefStringProtocol computes byte length', () => {
    const fakeSockets: Array<{
        url: string;
        readyState: number;
        onopen: any;
        onmessage: any;
        onerror: any;
        onclose: any;
        closed: boolean;
        close: (code?: number, reason?: string) => void;
        send: (data: any) => void;
    }> = [];

    class FakeGlobalWebSocket {
        public static readonly CONNECTING = 0;
        public static readonly OPEN = 1;
        public static readonly CLOSING = 2;
        public static readonly CLOSED = 3;

        public url: string;
        public binaryType: string = 'blob';
        public readyState: number = FakeGlobalWebSocket.CONNECTING;
        public onopen: any = null;
        public onmessage: any = null;
        public onerror: any = null;
        public onclose: any = null;
        public closed = false;

        constructor(url: string) {
            if (!/^wss?:\/\//.test(url)) {
                throw new SyntaxError(`Invalid URL: ${url}`);
            }
            this.url = url;
            fakeSockets.push(this);
        }

        public send(_data: any): void {}

        public close(): void {
            this.closed = true;
            this.readyState = FakeGlobalWebSocket.CLOSED;
        }
    }

    const origWS = (globalThis as any).WebSocket;
    (globalThis as any).WebSocket = FakeGlobalWebSocket;
    try {
        const ws = new WebSock();
        // Connects using NetConnectOptions { host, port } without explicit protocol
        assert.equal(ws.connect({ host: '127.0.0.1', port: 8899 }), true);
        assert.equal(fakeSockets[0].url, 'ws://127.0.0.1:8899');

        // Null onMessage callback must not throw when frame arrives early
        fakeSockets[0].readyState = FakeGlobalWebSocket.OPEN;
        assert.doesNotThrow(() => {
            fakeSockets[0].onmessage?.({ data: 'early' });
        });

        // Re-connecting while first socket is OPEN must close old socket and ignore old socket's late events
        const received: any[] = [];
        let closeEvents = 0;
        ws.onMessage = (msg) => {
            received.push(msg);
        };
        ws.onClosed = () => {
            closeEvents++;
        };

        assert.equal(ws.connect({ url: 'wss://game.example.com/ws' }), true);
        assert.equal(fakeSockets[0].closed, true);
        fakeSockets[1].readyState = FakeGlobalWebSocket.OPEN;

        // Late message/close from stale socket[0] must be ignored!
        fakeSockets[0].onmessage?.({ data: 'stale' });
        fakeSockets[0].onclose?.({ code: 1000 });
        assert.equal(received.length, 0);
        assert.equal(closeEvents, 0);

        // Active socket[1] delivers normally
        fakeSockets[1].onmessage?.({ data: 'fresh' });
        assert.deepEqual(received, ['fresh']);
    } finally {
        (globalThis as any).WebSocket = origWS;
    }

    // DefStringProtocol byte lengths
    const proto = new DefStringProtocol();
    assert.equal(proto.getPackageLen(new ArrayBuffer(12)), 12);
    assert.equal(proto.getPackageLen(new Uint8Array(7)), 7);
    assert.equal(proto.getPackageLen('你好'), 6);
});
