import test from 'node:test';
import assert from 'node:assert/strict';
import { Node } from 'cc';
import { EventManager, EventMgr } from '../../assets/Script/common/EventManager';
import { TaskQueue, TaskManager } from '../../assets/Script/common/TaskQueue';

test('EventManager.raiseEvent handles circular Node eventData without JSON.stringify crash and isolates throwing listeners', () => {
    EventManager.destroy();
    const mgr = EventManager.getInstance();

    const parent = new Node('Parent');
    const child = new Node('Child');
    parent.addChild(child); // parent._children -> child, child._parent -> parent (circular!)

    const received: Node[] = [];
    mgr.addEventListener('NODE_EVT', () => {
        throw new Error('listener boom');
    });
    mgr.addEventListener('NODE_EVT', (_name, data) => {
        received.push(data);
    });

    assert.doesNotThrow(() => {
        mgr.raiseEvent('NODE_EVT', parent);
    });
    assert.equal(received.length, 1);
    assert.equal(received[0], parent);
});

test('EventManager distinguishes omitted target from explicit target and supports targetOff + prototype event names', () => {
    EventManager.destroy();
    const mgr = EventManager.getInstance();

    const compA = { id: 'A', hits: 0 };
    const compB = { id: 'B', hits: 0 };
    let globalHits = 0;

    function sharedHandler(this: any): void {
        if (this && typeof this.hits === 'number') {
            this.hits++;
        } else {
            globalHits++;
        }
    }

    assert.equal(mgr.addEventListener('SHARED', sharedHandler, compA), true);
    assert.equal(mgr.addEventListener('SHARED', sharedHandler, compB), true);
    // Target-less registration with same function must NOT be dropped by dedup
    assert.equal(mgr.addEventListener('SHARED', sharedHandler), true);

    mgr.raiseEvent('SHARED');
    assert.equal(compA.hits, 1);
    assert.equal(compB.hits, 1);
    assert.equal(globalHits, 1);

    // Removing target-less listener must NOT delete compA's listener
    mgr.removeEventListener('SHARED', sharedHandler);
    mgr.raiseEvent('SHARED');
    assert.equal(compA.hits, 2);
    assert.equal(compB.hits, 2);
    assert.equal(globalHits, 1);

    // targetOff removes all events for compA across multiple event names
    mgr.addEventListener('OTHER', sharedHandler, compA);
    (mgr as any).targetOff(compA);
    mgr.raiseEvent('SHARED');
    mgr.raiseEvent('OTHER');
    assert.equal(compA.hits, 2);
    assert.equal(compB.hits, 3);

    // Prototype keys must not throw or pollute Object.prototype
    let protoHits = 0;
    for (const key of ['toString', 'constructor', '__proto__']) {
        mgr.addEventListener(key, () => {
            protoHits++;
        });
        mgr.raiseEvent(key);
    }
    assert.equal(protoHits, 3);
    assert.equal(({} as any).length, undefined);
});

test('EventManager.destroy clears listeners and does not split EventMgr from EventManager.getInstance()', () => {
    let oldHits = 0;
    EventMgr.addEventListener('SPLIT_CHECK', () => {
        oldHits++;
    });

    EventManager.destroy();
    // Old listener must be purged
    EventMgr.raiseEvent('SPLIT_CHECK');
    assert.equal(oldHits, 0);

    // EventMgr and EventManager.getInstance() must stay on the same event bus
    let newHits = 0;
    EventMgr.addEventListener('UNIFIED', () => {
        newHits++;
    });
    EventManager.getInstance().raiseEvent('UNIFIED');
    assert.equal(newHits, 1);
});

test('TaskQueue runs 6000 synchronous tasks in priority order without call-stack overflow and recovers from throwing task', () => {
    const queue = new TaskQueue();
    let count = 0;

    // Seed an outer task that enqueues 6000 synchronous tasks with priorities
    const orderSample: number[] = [];
    queue.pushTask((finish) => {
        for (let i = 0; i < 6000; i++) {
            const pri = i === 5999 ? -10 : 0;
            queue.pushTask((done) => {
                count++;
                if (pri === -10 || count === 1 || count === 6000) {
                    orderSample.push(i);
                }
                done();
            }, pri);
        }
        finish();
    });

    assert.equal(count, 6000);
    // Priority -10 task (i=5999) must run first right after outer task finishes
    assert.equal(orderSample[0], 5999);

    // Throwing task must NOT deadlock subsequent queued tasks
    const afterThrow: string[] = [];
    queue.pushTask((finish) => {
        queue.pushTask(() => {
            throw new Error('task crash');
        });
        queue.pushTask((done) => {
            afterThrow.push('recovered');
            done();
        });
        finish();
    });
    assert.deepEqual(afterThrow, ['recovered']);
});

test('TaskManager.destroy (and destory alias) clears active queues and invalidates stale finish callbacks', () => {
    const tm = TaskManager.getInstance();
    let staleNextRan = false;
    let capturedFinish: (() => void) | null = null;

    tm.pushTaskByTag((finish) => {
        capturedFinish = finish;
    }, 7);
    tm.pushTaskByTag((finish) => {
        staleNextRan = true;
        finish();
    }, 7);

    assert.equal(typeof (TaskManager as any).destroy, 'function');
    (TaskManager as any).destroy();

    // Calling stale finish from before destroy must not run cleared task
    capturedFinish!();
    assert.equal(staleNextRan, false);

    // Fresh task on new/reset instance works normally
    let freshRan = false;
    TaskManager.getInstance().pushTaskByTag((finish) => {
        freshRan = true;
        finish();
    }, 7);
    assert.equal(freshRan, true);
});
