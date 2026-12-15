/*
*   任务队列管理器
*   1. 传入任务，进入队列顺序执行
*   2. 支持优先级（从小到大排序，priority越小优先级越高）
*   3. 支持队列Tag，允许多个互不影响的队列执行
*   4. 支持清理任务队列
*   5. 一个任务只能完成一次，避免代码的原因多次调用完成，导致后续任务提前执行
*   6. 调试模式下记录了每个Task添加时的堆栈，方便调试（可以快速查看哪个任务没有结束）
*
*   2018-5-7 by 宝爷
*/

import { error, warn } from "cc";

export type TaskFinishCallback = () => void;
export type TaskCallback = (finish: TaskFinishCallback) => void;

class TaskInfo {
    public task: TaskCallback;
    public priority: number;
    public stack?: string;

    public constructor(task: TaskCallback, priority: number, recordStack: boolean = false) {
        this.task = task;
        this.priority = priority;
        if (recordStack) {
            this.stack = new Error().stack;
        }
    }
}

export class TaskQueue {
    public static debugMode: boolean = false;

    private _curTask: TaskInfo | null = null;
    private _taskQueue: TaskInfo[] = [];
    private _isDraining: boolean = false;
    private _syncFinished: boolean = false;
    private _epoch: number = 0;

    // 添加一个任务，如果当前没有任务在执行，该任务会立即执行，否则进入队列等待
    public pushTask(task: TaskCallback, priority: number = 0): void {
        const taskInfo = new TaskInfo(task, priority, TaskQueue.debugMode);
        let inserted = false;
        if (this._taskQueue.length > 0) {
            for (let i = this._taskQueue.length - 1; i >= 0; --i) {
                if (this._taskQueue[i].priority <= priority) {
                    this._taskQueue.splice(i + 1, 0, taskInfo);
                    inserted = true;
                    break;
                }
            }
        }
        if (!inserted) {
            this._taskQueue.splice(0, 0, taskInfo);
        }
        if (this._curTask === null) {
            this.drain();
        }
    }

    public clearTask(): void {
        this._epoch++;
        this._curTask = null;
        this._taskQueue.length = 0;
    }

    public getCurrentTaskStack(): string | undefined {
        return this._curTask?.stack;
    }

    private drain(): void {
        if (this._isDraining) {
            return;
        }
        this._isDraining = true;
        try {
            while (this._curTask === null && this._taskQueue.length > 0) {
                const taskInfo = this._taskQueue.shift()!;
                const epoch = this._epoch;
                this._curTask = taskInfo;
                this._syncFinished = false;
                let finishedOnce = false;

                const finish: TaskFinishCallback = () => {
                    if (finishedOnce) {
                        warn("your task finish twice!");
                        return;
                    }
                    finishedOnce = true;
                    if (epoch !== this._epoch || this._curTask !== taskInfo) {
                        return;
                    }
                    this._curTask = null;
                    if (this._isDraining) {
                        this._syncFinished = true;
                    } else {
                        this.drain();
                    }
                };

                try {
                    taskInfo.task(finish);
                } catch (err) {
                    error(err);
                    if (epoch === this._epoch && this._curTask === taskInfo) {
                        finishedOnce = true;
                        this._curTask = null;
                        this._syncFinished = true;
                    }
                }

                if (!this._syncFinished && this._curTask === taskInfo) {
                    break;
                }
            }
        } finally {
            this._isDraining = false;
        }
    }
}

export class TaskManager {
    private static _instance: TaskManager | null = null;
    private _taskQueues: Map<number, TaskQueue> = new Map();

    public static getInstance(): TaskManager {
        if (!this._instance) {
            this._instance = new TaskManager();
        }
        return this._instance;
    }

    public static destroy(): void {
        if (this._instance) {
            this._instance.clearAllTaskQueue();
            this._instance = null;
        }
    }

    /** @deprecated Use TaskManager.destroy() instead */
    public static destory(): void {
        this.destroy();
    }

    private constructor() {}

    public pushTask(task: TaskCallback, priority: number = 0): void {
        this.getTaskQueue().pushTask(task, priority);
    }

    public pushTaskByTag(task: TaskCallback, tag: number, priority: number = 0): void {
        this.getTaskQueue(tag).pushTask(task, priority);
    }

    public clearTaskQueue(tag: number = 0): void {
        const taskQueue = this._taskQueues.get(tag);
        if (taskQueue) {
            taskQueue.clearTask();
        }
    }

    public clearAllTaskQueue(): void {
        for (const queue of this._taskQueues.values()) {
            queue.clearTask();
        }
        this._taskQueues.clear();
    }

    private getTaskQueue(tag: number = 0): TaskQueue {
        let taskQueue = this._taskQueues.get(tag);
        if (!taskQueue) {
            taskQueue = new TaskQueue();
            this._taskQueues.set(tag, taskQueue);
        }
        return taskQueue;
    }
}
