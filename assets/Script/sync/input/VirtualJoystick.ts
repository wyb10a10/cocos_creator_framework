/**
 * 面向 Cocos Creator 3.7.3 精简重构的虚拟摇杆组件（源自 `origin/joystick:assets/Script/joystick/Joystick.ts`）。
 *
 * 移除了全局 `eventInst` 单例事件总线污染，直接向绑定的监听者
 * （如 ArcheroHero 或 CharacterMovementSync）派发归一化 `(moveDirX, moveDirZ)` 方向输入。
 */

import {
    _decorator,
    CCInteger,
    Component,
    Enum,
    EventTouch,
    Input,
    Node,
    Size,
    UIOpacity,
    UITransform,
    Vec2,
    Vec3,
} from 'cc';

const { ccclass, property } = _decorator;

export enum JoystickType {
    FIXED = 0,
    FOLLOW = 1,
}

export interface JoystickInputPayload {
    moveDirX: number;
    moveDirZ: number;
    magnitude: number;
    active: boolean;
}

export type JoystickChangeCallback = (payload: JoystickInputPayload) => void;

@ccclass('VirtualJoystick')
export class VirtualJoystick extends Component {
    @property({
        type: Node,
        displayName: 'Dot',
        tooltip: 'Joystick knob node',
    })
    public dot: Node | null = null;

    @property({
        type: Node,
        displayName: 'Ring',
        tooltip: 'Joystick ring background node',
    })
    public ring: Node | null = null;

    @property({
        type: Enum(JoystickType),
        displayName: 'Touch Type',
    })
    public joystickType: JoystickType = JoystickType.FIXED;

    @property({
        type: CCInteger,
        displayName: 'Ring Radius',
    })
    public radius: number = 50;

    @property
    public deadZone: number = 0.08;

    /** 为 true 时将 2D 屏幕向上（+Y）拖动映射为 3D -Z（俯视角前向）；为 false 时映射为 +Z。 */
    @property
    public invertZ: boolean = false;

    public moveDirX: number = 0;
    public moveDirZ: number = 0;
    public magnitude: number = 0;
    public isTouching: boolean = false;

    private _touchStartLoc: Vec2 = new Vec2();
    private readonly _listeners = new Set<JoystickChangeCallback>();

    public bindInputCallback(cb: JoystickChangeCallback): void {
        this._listeners.add(cb);
    }

    public unbindInputCallback(cb: JoystickChangeCallback): void {
        this._listeners.delete(cb);
    }

    public override onLoad(): void {
        if (this.ring) {
            const size = this.radius * 2;
            const ringSize = new Size(size, size);
            this.ring.getComponent(UITransform)?.setContentSize(ringSize);
            this.ring.getChildByName('bg')?.getComponent(UITransform)?.setContentSize(ringSize);
        }

        if (this.node) {
            this.node.on(Input.EventType.TOUCH_START, this.onTouchStart, this);
            this.node.on(Input.EventType.TOUCH_MOVE, this.onTouchMove, this);
            this.node.on(Input.EventType.TOUCH_END, this.onTouchEnd, this);
            this.node.on(Input.EventType.TOUCH_CANCEL, this.onTouchEnd, this);
        }

        const uiOpacity = this.node?.getComponent(UIOpacity);
        if (this.joystickType === JoystickType.FOLLOW && uiOpacity) {
            uiOpacity.opacity = 0;
        }
    }

    public override onDestroy(): void {
        if (this.node) {
            this.node.off(Input.EventType.TOUCH_START, this.onTouchStart, this);
            this.node.off(Input.EventType.TOUCH_MOVE, this.onTouchMove, this);
            this.node.off(Input.EventType.TOUCH_END, this.onTouchEnd, this);
            this.node.off(Input.EventType.TOUCH_CANCEL, this.onTouchEnd, this);
        }
        this._listeners.clear();
    }

    /** 供测试与虚拟覆盖层使用的编程式输入接口。 */
    public setProgrammaticInput(dirX: number, dirZ: number): void {
        const len = Math.hypot(dirX, dirZ);
        if (len <= this.deadZone) {
            this.emitState(0, 0, 0, false);
            return;
        }
        const mag = Math.min(1, len);
        this.emitState((dirX / len) * mag, (dirZ / len) * mag, mag, true);
    }

    public onTouchStart(event: EventTouch): void {
        if (!this.ring || !this.dot) return;
        const loc = event.getUILocation();
        const touchPos = new Vec3(loc.x, loc.y, 0);

        if (this.joystickType === JoystickType.FIXED) {
            const ringPos = this.ring.getPosition();
            const moveVec = touchPos.clone().subtract(ringPos);
            this.applyStickVector(moveVec);
        } else {
            this._touchStartLoc = loc.clone();
            const uiOpacity = this.node?.getComponent(UIOpacity);
            if (uiOpacity) uiOpacity.opacity = 255;
            this.ring.setPosition(touchPos);
            this.dot.setPosition(new Vec3(0, 0, 0));
            this.emitState(0, 0, 0, true);
        }
    }

    public onTouchMove(event: EventTouch): void {
        if (!this.ring || !this.dot) return;
        const loc = event.getUILocation();
        if (
            this.joystickType === JoystickType.FOLLOW &&
            loc.equals(this._touchStartLoc)
        ) {
            return;
        }
        const touchPos = new Vec3(loc.x, loc.y, 0);
        const moveVec = touchPos.subtract(this.ring.getPosition());
        this.applyStickVector(moveVec);
    }

    public onTouchEnd(_event?: EventTouch): void {
        if (this.dot) {
            this.dot.setPosition(new Vec3(0, 0, 0));
        }
        if (this.joystickType === JoystickType.FOLLOW) {
            const uiOpacity = this.node?.getComponent(UIOpacity);
            if (uiOpacity) uiOpacity.opacity = 0;
        }
        this.emitState(0, 0, 0, false);
    }

    private applyStickVector(moveVec: Vec3): void {
        const dist = moveVec.length();
        const safeRadius = Math.max(1, this.radius);
        const normMag = Math.min(1, dist / safeRadius);

        if (this.dot) {
            if (dist <= safeRadius) {
                this.dot.setPosition(moveVec);
            } else {
                this.dot.setPosition(moveVec.clone().normalize().multiplyScalar(safeRadius));
            }
        }

        if (normMag <= this.deadZone || dist <= 1e-6) {
            this.emitState(0, 0, 0, true);
            return;
        }

        const nx = moveVec.x / dist;
        const ny = moveVec.y / dist;
        const dirX = nx * normMag;
        const dirZ = (this.invertZ ? -ny : ny) * normMag;
        this.emitState(dirX, dirZ, normMag, true);
    }

    private emitState(dirX: number, dirZ: number, magnitude: number, active: boolean): void {
        this.moveDirX = dirX;
        this.moveDirZ = dirZ;
        this.magnitude = magnitude;
        this.isTouching = active;

        const payload: JoystickInputPayload = {
            moveDirX: dirX,
            moveDirZ: dirZ,
            magnitude,
            active,
        };
        for (const cb of this._listeners) {
            cb(payload);
        }
    }
}
