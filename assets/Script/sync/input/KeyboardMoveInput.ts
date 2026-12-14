/**
 * Clean Cocos Creator 3.7.3 WASD + Arrow keys + Spacebar Dash input component.
 * Zero global event bus pollution; emits normalized `(moveDirX, moveDirZ)` and dash triggers
 * directly to bound callbacks.
 */

import { _decorator, Component, EventKeyboard, input, Input, KeyCode } from 'cc';

const { ccclass, property } = _decorator;

export type KeyboardMoveCallback = (moveDirX: number, moveDirZ: number) => void;
export type KeyboardDashCallback = () => void;

@ccclass('KeyboardMoveInput')
export class KeyboardMoveInput extends Component {
    /** Maps W / ArrowUp to +Z when false (default), or -Z when true. */
    @property
    public invertZ: boolean = false;

    public moveDirX: number = 0;
    public moveDirZ: number = 0;

    private readonly pressedKeys = new Set<number>();
    private readonly moveListeners = new Set<KeyboardMoveCallback>();
    private readonly dashListeners = new Set<KeyboardDashCallback>();

    public bindMoveCallback(cb: KeyboardMoveCallback): void {
        this.moveListeners.add(cb);
    }

    public unbindMoveCallback(cb: KeyboardMoveCallback): void {
        this.moveListeners.delete(cb);
    }

    public bindDashCallback(cb: KeyboardDashCallback): void {
        this.dashListeners.add(cb);
    }

    public unbindDashCallback(cb: KeyboardDashCallback): void {
        this.dashListeners.delete(cb);
    }

    public override onLoad(): void {
        input.on(Input.EventType.KEY_DOWN, this.onKeyDown, this);
        input.on(Input.EventType.KEY_UP, this.onKeyUp, this);
    }

    public override onDestroy(): void {
        input.off(Input.EventType.KEY_DOWN, this.onKeyDown, this);
        input.off(Input.EventType.KEY_UP, this.onKeyUp, this);
        this.pressedKeys.clear();
        this.moveListeners.clear();
        this.dashListeners.clear();
    }

    public onKeyDown(event: EventKeyboard): void {
        const code = event.keyCode;
        if (code === KeyCode.SPACE) {
            for (const cb of this.dashListeners) {
                cb();
            }
            return;
        }
        if (!this.pressedKeys.has(code)) {
            this.pressedKeys.add(code);
            this.recomputeDirection();
        }
    }

    public onKeyUp(event: EventKeyboard): void {
        if (this.pressedKeys.delete(event.keyCode)) {
            this.recomputeDirection();
        }
    }

    public clearKeys(): void {
        this.pressedKeys.clear();
        this.recomputeDirection();
    }

    private recomputeDirection(): void {
        let x = 0;
        let z = 0;
        if (this.pressedKeys.has(KeyCode.KEY_A) || this.pressedKeys.has(KeyCode.ARROW_LEFT)) {
            x -= 1;
        }
        if (this.pressedKeys.has(KeyCode.KEY_D) || this.pressedKeys.has(KeyCode.ARROW_RIGHT)) {
            x += 1;
        }
        if (this.pressedKeys.has(KeyCode.KEY_W) || this.pressedKeys.has(KeyCode.ARROW_UP)) {
            z += this.invertZ ? -1 : 1;
        }
        if (this.pressedKeys.has(KeyCode.KEY_S) || this.pressedKeys.has(KeyCode.ARROW_DOWN)) {
            z -= this.invertZ ? -1 : 1;
        }

        const len = Math.hypot(x, z);
        if (len > 1e-6) {
            this.moveDirX = x / len;
            this.moveDirZ = z / len;
        } else {
            this.moveDirX = 0;
            this.moveDirZ = 0;
        }

        for (const cb of this.moveListeners) {
            cb(this.moveDirX, this.moveDirZ);
        }
    }
}
