/*
*   事件管理器，事件的监听、触发、移除
*
*   2018-9-20 by 宝爷
*/
import { error, log, warn } from "cc";

export type EventManagerCallFunc = (eventName: string, eventData: any) => void;

interface CallBackTarget {
    callBack: EventManagerCallFunc;
    target: any;
}

export class EventManager {
    private static instance: EventManager | null = null;

    public static getInstance(): EventManager {
        if (!this.instance) {
            this.instance = new EventManager();
            EventMgr = this.instance;
        }
        return this.instance;
    }

    public static destroy(): void {
        if (this.instance) {
            this.instance.clear();
        } else {
            this.instance = new EventManager();
        }
        EventMgr = this.instance;
    }

    private constructor() {}

    private _eventListeners: Map<string, CallBackTarget[]> = new Map();

    private getEventListenersIndex(eventName: string, callBack: EventManagerCallFunc, target?: any): number {
        const list = this._eventListeners.get(eventName);
        if (!list) {
            return -1;
        }
        for (let i = 0; i < list.length; i++) {
            const iterator = list[i];
            if (iterator.callBack === callBack && iterator.target === target) {
                return i;
            }
        }
        return -1;
    }

    public addEventListener(eventName: string, callBack: EventManagerCallFunc, target?: any): boolean {
        if (!eventName) {
            warn("eventName is empty" + eventName);
            return false;
        }
        if (null == callBack) {
            log("addEventListener callBack is nil");
            return false;
        }
        const callTarget: CallBackTarget = { callBack, target };
        const list = this._eventListeners.get(eventName);
        if (!list) {
            this._eventListeners.set(eventName, [callTarget]);
        } else {
            const index = this.getEventListenersIndex(eventName, callBack, target);
            if (index === -1) {
                list.push(callTarget);
            }
        }
        return true;
    }

    public setEventListener(eventName: string, callBack: EventManagerCallFunc, target?: any): boolean {
        if (!eventName) {
            warn("eventName is empty" + eventName);
            return false;
        }
        if (null == callBack) {
            log("setEventListener callBack is nil");
            return false;
        }
        const callTarget: CallBackTarget = { callBack, target };
        this._eventListeners.set(eventName, [callTarget]);
        return true;
    }

    public removeEventListener(eventName: string, callBack: EventManagerCallFunc, target?: any): void {
        const list = this._eventListeners.get(eventName);
        if (!list) {
            return;
        }
        const index = this.getEventListenersIndex(eventName, callBack, target);
        if (index !== -1) {
            list.splice(index, 1);
            if (list.length === 0) {
                this._eventListeners.delete(eventName);
            }
        }
    }

    public targetOff(target: any): void {
        if (target === undefined || target === null) {
            return;
        }
        for (const [eventName, list] of this._eventListeners.entries()) {
            for (let i = list.length - 1; i >= 0; i--) {
                if (list[i].target === target) {
                    list.splice(i, 1);
                }
            }
            if (list.length === 0) {
                this._eventListeners.delete(eventName);
            }
        }
    }

    public clear(): void {
        this._eventListeners.clear();
    }

    public raiseEvent(eventName: string, eventData?: any): void {
        const list = this._eventListeners.get(eventName);
        if (!list || list.length === 0) {
            return;
        }
        // Snapshot listeners before invoking so mutations during dispatch do not skip callbacks
        const callbackList: CallBackTarget[] = list.map((item) => ({
            callBack: item.callBack,
            target: item.target,
        }));
        for (const iterator of callbackList) {
            try {
                iterator.callBack.call(iterator.target, eventName, eventData);
            } catch (err) {
                error(err);
            }
        }
    }
}

export let EventMgr = EventManager.getInstance();
