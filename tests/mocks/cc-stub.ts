/**
 * Minimal Cocos Creator ('cc') runtime stub for headless Node.js CLI tests.
 * Only imported by tests and Layer 3 (sync/cocos) via tsconfig.test.json path mapping.
 */

let nextUuid = 1;
function allocUuid(): string {
    return `cc-stub-uuid-${nextUuid++}`;
}

export class Vec2 {
    public x: number;
    public y: number;

    constructor(x: number | Vec2 = 0, y = 0) {
        if (x instanceof Vec2) {
            this.x = x.x;
            this.y = x.y;
        } else {
            this.x = x;
            this.y = y;
        }
    }

    public set(x: number | Vec2, y?: number): this {
        if (x instanceof Vec2) {
            this.x = x.x;
            this.y = x.y;
        } else {
            this.x = x;
            if (y !== undefined) this.y = y;
        }
        return this;
    }

    public clone(): Vec2 {
        return new Vec2(this.x, this.y);
    }

    public equals(other: Vec2, epsilon = 1e-6): boolean {
        return Math.abs(this.x - other.x) <= epsilon && Math.abs(this.y - other.y) <= epsilon;
    }

    public strictEquals(other: Vec2): boolean {
        return this.x === other.x && this.y === other.y;
    }

    public toString(): string {
        return `(${this.x}, ${this.y})`;
    }
}

export class Vec3 {
    public static readonly ZERO = new Vec3(0, 0, 0);
    public static readonly ONE = new Vec3(1, 1, 1);

    public x: number;
    public y: number;
    public z: number;

    constructor(x: number | Vec3 = 0, y = 0, z = 0) {
        if (x instanceof Vec3) {
            this.x = x.x;
            this.y = x.y;
            this.z = x.z;
        } else {
            this.x = x;
            this.y = y;
            this.z = z;
        }
    }

    public set(x: number | Vec3, y?: number, z?: number): this {
        if (x instanceof Vec3) {
            this.x = x.x;
            this.y = x.y;
            this.z = x.z;
        } else {
            this.x = x;
            if (y !== undefined) this.y = y;
            if (z !== undefined) this.z = z;
        }
        return this;
    }

    public clone(): Vec3 {
        return new Vec3(this.x, this.y, this.z);
    }

    public equals(other: Vec3, epsilon = 1e-6): boolean {
        return (
            Math.abs(this.x - other.x) <= epsilon &&
            Math.abs(this.y - other.y) <= epsilon &&
            Math.abs(this.z - other.z) <= epsilon
        );
    }

    public strictEquals(other: Vec3): boolean {
        return this.x === other.x && this.y === other.y && this.z === other.z;
    }

    public add(other: Vec3): this {
        this.x += other.x;
        this.y += other.y;
        this.z += other.z;
        return this;
    }

    public subtract(other: Vec3): this {
        this.x -= other.x;
        this.y -= other.y;
        this.z -= other.z;
        return this;
    }

    public length(): number {
        return Math.hypot(this.x, this.y, this.z);
    }

    public normalize(): this {
        const len = this.length();
        if (len > 1e-12) {
            this.x /= len;
            this.y /= len;
            this.z /= len;
        }
        return this;
    }

    public multiplyScalar(scalar: number): this {
        this.x *= scalar;
        this.y *= scalar;
        this.z *= scalar;
        return this;
    }

    public toString(): string {
        return `(${this.x}, ${this.y}, ${this.z})`;
    }
}

export class Size {
    public width: number;
    public height: number;

    constructor(width = 0, height = 0) {
        this.width = width;
        this.height = height;
    }
}

export class Quat {
    public static readonly IDENTITY = new Quat(0, 0, 0, 1);

    public x: number;
    public y: number;
    public z: number;
    public w: number;

    constructor(x: number | Quat = 0, y = 0, z = 0, w = 1) {
        if (x instanceof Quat) {
            this.x = x.x;
            this.y = x.y;
            this.z = x.z;
            this.w = x.w;
        } else {
            this.x = x;
            this.y = y;
            this.z = z;
            this.w = w;
        }
    }

    public set(x: number | Quat, y?: number, z?: number, w?: number): this {
        if (x instanceof Quat) {
            this.x = x.x;
            this.y = x.y;
            this.z = x.z;
            this.w = x.w;
        } else {
            this.x = x;
            if (y !== undefined) this.y = y;
            if (z !== undefined) this.z = z;
            if (w !== undefined) this.w = w;
        }
        return this;
    }

    public clone(): Quat {
        return new Quat(this.x, this.y, this.z, this.w);
    }

    public equals(other: Quat, epsilon = 1e-6): boolean {
        return (
            Math.abs(this.x - other.x) <= epsilon &&
            Math.abs(this.y - other.y) <= epsilon &&
            Math.abs(this.z - other.z) <= epsilon &&
            Math.abs(this.w - other.w) <= epsilon
        );
    }

    public strictEquals(other: Quat): boolean {
        return this.x === other.x && this.y === other.y && this.z === other.z && this.w === other.w;
    }

    /**
     * Converts Euler angles in degrees (Cocos Y-X-Z order) into a unit quaternion.
     */
    public static fromEuler(out: Quat, xDeg: number, yDeg: number, zDeg: number): Quat {
        const halfToRad = (0.5 * Math.PI) / 180;
        const hx = xDeg * halfToRad;
        const hy = yDeg * halfToRad;
        const hz = zDeg * halfToRad;

        const sx = Math.sin(hx);
        const cx = Math.cos(hx);
        const sy = Math.sin(hy);
        const cy = Math.cos(hy);
        const sz = Math.sin(hz);
        const cz = Math.cos(hz);

        out.x = sx * cy * cz + cx * sy * sz;
        out.y = cx * sy * cz - sx * cy * sz;
        out.z = cx * cy * sz - sx * sy * cz;
        out.w = cx * cy * cz + sx * sy * sz;
        return out;
    }
}

export class Mat4 {
    public m00 = 1; public m01 = 0; public m02 = 0; public m03 = 0;
    public m04 = 0; public m05 = 1; public m06 = 0; public m07 = 0;
    public m08 = 0; public m09 = 0; public m10 = 1; public m11 = 0;
    public m12 = 0; public m13 = 0; public m14 = 0; public m15 = 1;

    public identity(): this {
        this.m00 = 1; this.m01 = 0; this.m02 = 0; this.m03 = 0;
        this.m04 = 0; this.m05 = 1; this.m06 = 0; this.m07 = 0;
        this.m08 = 0; this.m09 = 0; this.m10 = 1; this.m11 = 0;
        this.m12 = 0; this.m13 = 0; this.m14 = 0; this.m15 = 1;
        return this;
    }

    public clone(): Mat4 {
        const out = new Mat4();
        out.m00 = this.m00; out.m01 = this.m01; out.m02 = this.m02; out.m03 = this.m03;
        out.m04 = this.m04; out.m05 = this.m05; out.m06 = this.m06; out.m07 = this.m07;
        out.m08 = this.m08; out.m09 = this.m09; out.m10 = this.m10; out.m11 = this.m11;
        out.m12 = this.m12; out.m13 = this.m13; out.m14 = this.m14; out.m15 = this.m15;
        return out;
    }

    public static fromRTS(out: Mat4, q: Quat, v: Vec3, s: Vec3): Mat4 {
        const x = q.x, y = q.y, z = q.z, w = q.w;
        const x2 = x + x, y2 = y + y, z2 = z + z;
        const xx = x * x2, xy = x * y2, xz = x * z2;
        const yy = y * y2, yz = y * z2, zz = z * z2;
        const wx = w * x2, wy = w * y2, wz = w * z2;
        const sx = s.x, sy = s.y, sz = s.z;

        out.m00 = (1 - (yy + zz)) * sx;
        out.m01 = (xy + wz) * sx;
        out.m02 = (xz - wy) * sx;
        out.m03 = 0;
        out.m04 = (xy - wz) * sy;
        out.m05 = (1 - (xx + zz)) * sy;
        out.m06 = (yz + wx) * sy;
        out.m07 = 0;
        out.m08 = (xz + wy) * sz;
        out.m09 = (yz - wx) * sz;
        out.m10 = (1 - (xx + yy)) * sz;
        out.m11 = 0;
        out.m12 = v.x;
        out.m13 = v.y;
        out.m14 = v.z;
        out.m15 = 1;
        return out;
    }

    public static multiply(out: Mat4, a: Mat4, b: Mat4): Mat4 {
        const a00 = a.m00, a01 = a.m01, a02 = a.m02, a03 = a.m03;
        const a10 = a.m04, a11 = a.m05, a12 = a.m06, a13 = a.m07;
        const a20 = a.m08, a21 = a.m09, a22 = a.m10, a23 = a.m11;
        const a30 = a.m12, a31 = a.m13, a32 = a.m14, a33 = a.m15;

        let b0 = b.m00, b1 = b.m01, b2 = b.m02, b3 = b.m03;
        out.m00 = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
        out.m01 = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
        out.m02 = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
        out.m03 = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

        b0 = b.m04; b1 = b.m05; b2 = b.m06; b3 = b.m07;
        out.m04 = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
        out.m05 = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
        out.m06 = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
        out.m07 = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

        b0 = b.m08; b1 = b.m09; b2 = b.m10; b3 = b.m11;
        out.m08 = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
        out.m09 = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
        out.m10 = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
        out.m11 = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

        b0 = b.m12; b1 = b.m13; b2 = b.m14; b3 = b.m15;
        out.m12 = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
        out.m13 = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
        out.m14 = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
        out.m15 = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;
        return out;
    }

    public static invert(out: Mat4, a: Mat4): Mat4 | null {
        const a00 = a.m00, a01 = a.m01, a02 = a.m02, a03 = a.m03;
        const a10 = a.m04, a11 = a.m05, a12 = a.m06, a13 = a.m07;
        const a20 = a.m08, a21 = a.m09, a22 = a.m10, a23 = a.m11;
        const a30 = a.m12, a31 = a.m13, a32 = a.m14, a33 = a.m15;

        const b00 = a00 * a11 - a01 * a10;
        const b01 = a00 * a12 - a02 * a10;
        const b02 = a00 * a13 - a03 * a10;
        const b03 = a01 * a12 - a02 * a11;
        const b04 = a01 * a13 - a03 * a11;
        const b05 = a02 * a13 - a03 * a12;
        const b06 = a20 * a31 - a21 * a30;
        const b07 = a20 * a32 - a22 * a30;
        const b08 = a20 * a33 - a23 * a30;
        const b09 = a21 * a32 - a22 * a31;
        const b10 = a21 * a33 - a23 * a31;
        const b11 = a22 * a33 - a23 * a32;

        let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
        if (Math.abs(det) < 1e-12) return null;
        det = 1.0 / det;

        out.m00 = (a11 * b11 - a12 * b10 + a13 * b09) * det;
        out.m01 = (a02 * b10 - a01 * b11 - a03 * b09) * det;
        out.m02 = (a31 * b05 - a32 * b04 + a33 * b03) * det;
        out.m03 = (a22 * b04 - a21 * b05 - a23 * b03) * det;
        out.m04 = (a12 * b08 - a10 * b11 - a13 * b07) * det;
        out.m05 = (a00 * b11 - a02 * b08 + a03 * b07) * det;
        out.m06 = (a32 * b02 - a30 * b05 - a33 * b01) * det;
        out.m07 = (a20 * b05 - a22 * b02 + a23 * b01) * det;
        out.m08 = (a10 * b10 - a11 * b08 + a13 * b06) * det;
        out.m09 = (a01 * b08 - a00 * b10 - a03 * b06) * det;
        out.m10 = (a30 * b04 - a31 * b02 + a33 * b00) * det;
        out.m11 = (a21 * b02 - a20 * b04 - a23 * b00) * det;
        out.m12 = (a11 * b07 - a10 * b09 - a12 * b06) * det;
        out.m13 = (a00 * b09 - a01 * b07 + a02 * b06) * det;
        out.m14 = (a31 * b01 - a30 * b03 - a32 * b00) * det;
        out.m15 = (a20 * b03 - a21 * b01 + a22 * b00) * det;
        return out;
    }

    public static transformPoint(out: Vec3, v: Vec3, m: Mat4): Vec3 {
        const x = v.x, y = v.y, z = v.z;
        out.x = x * m.m00 + y * m.m04 + z * m.m08 + m.m12;
        out.y = x * m.m01 + y * m.m05 + z * m.m09 + m.m13;
        out.z = x * m.m02 + y * m.m06 + z * m.m10 + m.m14;
        return out;
    }
}

export class Color {
    public r: number;
    public g: number;
    public b: number;
    public a: number;

    constructor(r: number | Color = 255, g = 255, b = 255, a = 255) {
        if (r instanceof Color) {
            this.r = r.r;
            this.g = r.g;
            this.b = r.b;
            this.a = r.a;
        } else {
            this.r = r;
            this.g = g;
            this.b = b;
            this.a = a;
        }
    }

    public set(r: number | Color, g?: number, b?: number, a?: number): this {
        if (r instanceof Color) {
            this.r = r.r;
            this.g = r.g;
            this.b = r.b;
            this.a = r.a;
        } else {
            this.r = r;
            if (g !== undefined) this.g = g;
            if (b !== undefined) this.b = b;
            if (a !== undefined) this.a = a;
        }
        return this;
    }

    public clone(): Color {
        return new Color(this.r, this.g, this.b, this.a);
    }

    public equals(other: Color): boolean {
        return this.r === other.r && this.g === other.g && this.b === other.b && this.a === other.a;
    }
}

export type ComponentConstructor<T extends Component = Component> = abstract new (...args: any[]) => T;
export type ConcreteComponentConstructor<T extends Component = Component> = new (...args: any[]) => T;

export class Component {
    public node!: Node;
    public uuid: string = allocUuid();
    public enabled: boolean = true;
    private _isValid: boolean = true;

    public get isValid(): boolean {
        return this._isValid && (!this.node || this.node.isValid);
    }

    public onLoad?(): void;
    public onEnable?(): void;
    public start?(): void;
    public update?(dt: number): void;
    public lateUpdate?(dt: number): void;
    public onDisable?(): void;
    public onDestroy?(): void;

    public getComponent<T extends Component>(type: ComponentConstructor<T>): T | null {
        return this.node ? this.node.getComponent(type) : null;
    }

    public getComponents<T extends Component>(type: ComponentConstructor<T>): T[] {
        return this.node ? this.node.getComponents(type) : [];
    }

    public getComponentsInChildren<T extends Component>(type: ComponentConstructor<T>): T[] {
        return this.node ? this.node.getComponentsInChildren(type) : [];
    }

    public destroy(): boolean {
        if (!this._isValid) return false;
        this._isValid = false;
        this.onDisable?.();
        this.onDestroy?.();
        return true;
    }
}

export class Button extends Component {
    public static readonly EventType = {
        CLICK: 'click',
    };
}

export class Animation extends Component {
    public currentClip: string | null = null;
    public readonly playedClips: string[] = [];

    public play(name?: string): void {
        if (name) {
            this.currentClip = name;
            this.playedClips.push(name);
        }
    }

    public crossFade(name: string, _duration?: number): void {
        this.currentClip = name;
        this.playedClips.push(name);
    }

    public stop(): void {
        this.currentClip = null;
    }

    public getState(name: string): { name: string; isPlaying: boolean } | null {
        if (!name) return null;
        return { name, isPlaying: this.currentClip === name };
    }
}

export class SkeletalAnimation extends Animation {
    public static defaultUseBakedAnimation: boolean = true;
    public useBakedAnimation: boolean = SkeletalAnimation.defaultUseBakedAnimation;
    public sockets: Array<{ path: string; target: Node | null }> = [];

    public getSocketWorldPosition(socketIndex: number): Vec3 | null {
        const sock = this.sockets[socketIndex];
        if (!sock || !sock.target) return null;
        return sock.target.worldPosition;
    }
}

export class UITransform extends Component {
    public contentSize: Size = new Size(0, 0);

    public setContentSize(sizeOrW: Size | number, h?: number): void {
        if (sizeOrW instanceof Size) {
            this.contentSize = new Size(sizeOrW.width, sizeOrW.height);
        } else {
            this.contentSize = new Size(sizeOrW, h ?? sizeOrW);
        }
    }
}

export class UIOpacity extends Component {
    public opacity: number = 255;
}

export function Enum<T extends Record<string, any>>(enumObj: T): T {
    return enumObj;
}

export class EventTouch {
    private readonly _uiLocation: Vec2;

    constructor(x = 0, y = 0) {
        this._uiLocation = new Vec2(x, y);
    }

    public getUILocation(): Vec2 {
        return this._uiLocation.clone();
    }

    public getLocation(): Vec2 {
        return this._uiLocation.clone();
    }
}

export enum KeyCode {
    SPACE = 32,
    ARROW_LEFT = 37,
    ARROW_UP = 38,
    ARROW_RIGHT = 39,
    ARROW_DOWN = 40,
    KEY_A = 65,
    KEY_D = 68,
    KEY_J = 74,
    KEY_K = 75,
    KEY_S = 83,
    KEY_W = 87,
}

export class EventKeyboard {
    public readonly keyCode: KeyCode;

    constructor(keyCode: KeyCode) {
        this.keyCode = keyCode;
    }
}

export class Input {
    public static readonly EventType = {
        TOUCH_START: 'touch-start',
        TOUCH_MOVE: 'touch-move',
        TOUCH_END: 'touch-end',
        TOUCH_CANCEL: 'touch-cancel',
        KEY_DOWN: 'key-down',
        KEY_UP: 'key-up',
    };

    private _listeners = new Map<string, Array<{ cb: Function; target?: any }>>();

    public on(type: string, callback: Function, target?: any): void {
        let list = this._listeners.get(type);
        if (!list) {
            list = [];
            this._listeners.set(type, list);
        }
        list.push({ cb: callback, target });
    }

    public off(type: string, callback?: Function, target?: any): void {
        if (!callback) {
            this._listeners.delete(type);
            return;
        }
        const list = this._listeners.get(type);
        if (!list) return;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].cb === callback && (target === undefined || list[i].target === target)) {
                list.splice(i, 1);
            }
        }
    }

    public emit(type: string, ...args: any[]): void {
        const list = this._listeners.get(type);
        if (!list) return;
        for (const entry of [...list]) {
            entry.cb.apply(entry.target, args);
        }
    }
}

export const input = new Input();

export class Node {
    public name: string;
    public uuid: string = allocUuid();
    private _parent: Node | null = null;
    private _children: Node[] = [];
    private _components: Component[] = [];
    private _position: Vec3 = new Vec3(0, 0, 0);
    private _eulerAngles: Vec3 = new Vec3(0, 0, 0);
    private _syncedEulerX: number = 0;
    private _syncedEulerY: number = 0;
    private _syncedEulerZ: number = 0;
    private _rotation: Quat = new Quat(0, 0, 0, 1);
    private _scale: Vec3 = new Vec3(1, 1, 1);
    private _active: boolean = true;
    private _isValid: boolean = true;

    constructor(name = 'Node') {
        this.name = name;
    }

    public get isValid(): boolean {
        return this._isValid;
    }

    public get parent(): Node | null {
        return this._parent;
    }

    public set parent(value: Node | null) {
        this.setParent(value);
    }

    public get children(): Node[] {
        return this._children;
    }

    public get active(): boolean {
        return this._active;
    }

    public set active(value: boolean) {
        if (this._active === value) return;
        this._active = value;
        for (const comp of this._components) {
            if (value) {
                comp.onEnable?.();
            } else {
                comp.onDisable?.();
            }
        }
    }

    public get activeInHierarchy(): boolean {
        if (!this._active) return false;
        let p = this._parent;
        while (p) {
            if (!p._active) return false;
            p = p._parent;
        }
        return true;
    }

    public get position(): Vec3 {
        return this._position;
    }

    public set position(v: Vec3) {
        this._position.set(v);
    }

    public getPosition(out?: Vec3): Vec3 {
        if (out) {
            return out.set(this._position);
        }
        return this._position.clone();
    }

    public setPosition(x: number | Vec3, y?: number, z?: number): void {
        if (x instanceof Vec3) {
            this._position.set(x);
        } else {
            this._position.set(x, y ?? this._position.y, z ?? this._position.z);
        }
    }

    private syncRotationFromEulerIfMutated(): void {
        if (
            this._eulerAngles.x !== this._syncedEulerX ||
            this._eulerAngles.y !== this._syncedEulerY ||
            this._eulerAngles.z !== this._syncedEulerZ
        ) {
            this._syncedEulerX = this._eulerAngles.x;
            this._syncedEulerY = this._eulerAngles.y;
            this._syncedEulerZ = this._eulerAngles.z;
            Quat.fromEuler(
                this._rotation,
                this._eulerAngles.x,
                this._eulerAngles.y,
                this._eulerAngles.z
            );
        }
    }

    public getWorldMatrix(out?: Mat4): Mat4 {
        this.syncRotationFromEulerIfMutated();
        const local = Mat4.fromRTS(new Mat4(), this._rotation, this._position, this._scale);
        const target = out ?? new Mat4();
        if (this._parent) {
            const parentMat = this._parent.getWorldMatrix();
            return Mat4.multiply(target, parentMat, local);
        }
        target.m00 = local.m00; target.m01 = local.m01; target.m02 = local.m02; target.m03 = local.m03;
        target.m04 = local.m04; target.m05 = local.m05; target.m06 = local.m06; target.m07 = local.m07;
        target.m08 = local.m08; target.m09 = local.m09; target.m10 = local.m10; target.m11 = local.m11;
        target.m12 = local.m12; target.m13 = local.m13; target.m14 = local.m14; target.m15 = local.m15;
        return target;
    }

    public getWorldPosition(out?: Vec3): Vec3 {
        const m = this.getWorldMatrix();
        if (out) {
            return out.set(m.m12, m.m13, m.m14);
        }
        return new Vec3(m.m12, m.m13, m.m14);
    }

    public get worldPosition(): Vec3 {
        return this.getWorldPosition();
    }

    public setWorldPosition(x: number | Vec3, y?: number, z?: number): void {
        const target = x instanceof Vec3 ? x.clone() : new Vec3(x, y ?? 0, z ?? 0);
        if (this._parent) {
            const parentMat = this._parent.getWorldMatrix();
            const invParent = Mat4.invert(new Mat4(), parentMat);
            if (invParent) {
                Mat4.transformPoint(target, target, invParent);
            } else {
                target.subtract(this._parent.worldPosition);
            }
        }
        this._position.set(target);
    }

    public get eulerAngles(): Vec3 {
        return this._eulerAngles;
    }

    public set eulerAngles(v: Vec3) {
        this._eulerAngles.set(v);
        this.syncRotationFromEulerIfMutated();
    }

    public setRotationFromEuler(x: number, y: number, z: number): void {
        this._eulerAngles.set(x, y, z);
        this.syncRotationFromEulerIfMutated();
    }

    public get rotation(): Quat {
        this.syncRotationFromEulerIfMutated();
        return this._rotation;
    }

    public set rotation(q: Quat) {
        this._rotation.set(q);
        this._syncedEulerX = this._eulerAngles.x;
        this._syncedEulerY = this._eulerAngles.y;
        this._syncedEulerZ = this._eulerAngles.z;
    }

    public get scale(): Vec3 {
        return this._scale;
    }

    public set scale(v: Vec3) {
        this._scale.set(v);
    }

    public setScale(x: number | Vec3, y?: number, z?: number): void {
        if (x instanceof Vec3) {
            this._scale.set(x);
        } else {
            this._scale.set(x, y ?? this._scale.y, z ?? this._scale.z);
        }
    }

    public addChild(child: Node): void {
        if (child._parent === this) return;
        if (child._parent) {
            child.removeFromParent();
        }
        child._parent = this;
        this._children.push(child);
    }

    public removeChild(child: Node): void {
        const idx = this._children.indexOf(child);
        if (idx >= 0) {
            this._children.splice(idx, 1);
            child._parent = null;
        }
    }

    public removeFromParent(): void {
        if (this._parent) {
            this._parent.removeChild(this);
        }
    }

    public setParent(parent: Node | null, keepWorldTransform?: boolean): void {
        if (this._parent === parent) return;
        const savedWorldPos = keepWorldTransform ? this.worldPosition : null;
        if (this._parent) {
            this._parent.removeChild(this);
        }
        if (parent) {
            parent.addChild(this);
        }
        if (savedWorldPos) {
            this.setWorldPosition(savedWorldPos);
        }
    }

    public getChildByName(name: string): Node | null {
        for (const child of this._children) {
            if (child.name === name) return child;
        }
        return null;
    }

    public addComponent<T extends Component>(type: ConcreteComponentConstructor<T>): T {
        const comp = new type();
        comp.node = this;
        this._components.push(comp);
        comp.onLoad?.();
        if (this._active) {
            comp.onEnable?.();
        }
        return comp;
    }

    public getComponent<T extends Component>(type: ComponentConstructor<T>): T | null {
        for (const comp of this._components) {
            if (comp instanceof (type as unknown as Function)) {
                return comp as T;
            }
        }
        return null;
    }

    public getComponents<T extends Component>(type: ComponentConstructor<T>): T[] {
        const result: T[] = [];
        for (const comp of this._components) {
            if (comp instanceof (type as unknown as Function)) {
                result.push(comp as T);
            }
        }
        return result;
    }

    public getComponentsInChildren<T extends Component>(type: ComponentConstructor<T>): T[] {
        const result: T[] = this.getComponents(type);
        for (const child of this._children) {
            result.push(...child.getComponentsInChildren(type));
        }
        return result;
    }

    public get components(): readonly Component[] {
        return this._components;
    }

    public getAllComponents(): readonly Component[] {
        return this._components;
    }

    private _listeners = new Map<string, Array<{ cb: Function; target?: any }>>();

    public on(type: string, callback: Function, target?: any): void {
        let list = this._listeners.get(type);
        if (!list) {
            list = [];
            this._listeners.set(type, list);
        }
        list.push({ cb: callback, target });
    }

    public off(type: string, callback?: Function, target?: any): void {
        if (!callback) {
            this._listeners.delete(type);
            return;
        }
        const list = this._listeners.get(type);
        if (!list) return;
        for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].cb === callback && (target === undefined || list[i].target === target)) {
                list.splice(i, 1);
            }
        }
    }

    public emit(type: string, ...args: any[]): void {
        const list = this._listeners.get(type);
        if (!list) return;
        for (const entry of [...list]) {
            entry.cb.apply(entry.target, args);
        }
    }

    public destroy(): boolean {
        if (!this._isValid) return false;
        this._isValid = false;
        for (const child of [...this._children]) {
            child.destroy();
        }
        for (const comp of this._components) {
            comp.destroy();
        }
        this._components.length = 0;
        this.removeFromParent();
        return true;
    }

    /** Deep clone helper used by Prefab instantiate in tests. */
    public _cloneForInstantiate(): Node {
        const cloned = new Node(this.name);
        cloned._position.set(this._position);
        cloned._eulerAngles.set(this._eulerAngles);
        cloned._rotation.set(this._rotation);
        cloned._scale.set(this._scale);
        cloned._active = this._active;
        for (const comp of this._components) {
            const Ctor = comp.constructor as ConcreteComponentConstructor<Component>;
            const newComp = cloned.addComponent(Ctor);
            for (const key of Object.keys(comp)) {
                if (key === 'node' || key === 'uuid' || key === '_isValid') continue;
                const val = (comp as any)[key];
                if (val instanceof Vec3 || val instanceof Vec2 || val instanceof Quat || val instanceof Color) {
                    (newComp as any)[key] = val.clone();
                } else if (Array.isArray(val)) {
                    (newComp as any)[key] = [...val];
                } else {
                    (newComp as any)[key] = val;
                }
            }
        }
        for (const child of this._children) {
            cloned.addChild(child._cloneForInstantiate());
        }
        return cloned;
    }
}

export class Prefab {
    public readonly name: string;
    private readonly _factory: () => Node;

    constructor(nameOrFactory: string | (() => Node) = 'Prefab', factory?: () => Node) {
        if (typeof nameOrFactory === 'function') {
            this.name = 'Prefab';
            this._factory = nameOrFactory;
        } else {
            this.name = nameOrFactory;
            this._factory = factory ?? (() => new Node(nameOrFactory));
        }
    }

    public createNode(): Node {
        return this._factory();
    }
}

export function instantiate(prefabOrNode: Prefab | Node): Node {
    if (prefabOrNode instanceof Prefab) {
        return prefabOrNode.createNode();
    }
    return prefabOrNode._cloneForInstantiate();
}

export const resources = {
    _registry: new Map<string, any>(),
    register(path: string, asset: any): void {
        this._registry.set(path, asset);
    },
    clear(): void {
        this._registry.clear();
    },
    load<T = any>(
        path: string,
        typeOrCb?: any,
        maybeCb?: (err: Error | null, asset: T) => void
    ): void {
        const cb: ((err: Error | null, asset: T) => void) | undefined =
            typeof maybeCb === 'function'
                ? maybeCb
                : typeof typeOrCb === 'function'
                  ? typeOrCb
                  : undefined;
        const asset = this._registry.get(path);
        queueMicrotask(() => {
            if (!cb) return;
            if (asset === undefined) {
                cb(new Error(`cc-stub resources.load: asset not found at "${path}"`), undefined as any);
            } else {
                cb(null, asset);
            }
        });
    },
};

export const CCString = String;
export const CCInteger = Number;
export const CCFloat = Number;
export const CCBoolean = Boolean;

const ccClassRegistry = new Map<string, Function>();

function ccclassDecorator<T extends Function>(target: T): T;
function ccclassDecorator(name?: string): <T extends Function>(target: T) => T;
function ccclassDecorator(nameOrTarget?: string | Function): any {
    if (typeof nameOrTarget === 'function') {
        const name = nameOrTarget.name;
        if (name) {
            ccClassRegistry.set(name, nameOrTarget);
            Object.defineProperty(nameOrTarget, '__ccclassName__', {
                value: name,
                configurable: true,
                enumerable: false,
            });
        }
        return nameOrTarget;
    }
    return function <T extends Function>(target: T): T {
        const name = nameOrTarget || target.name;
        if (name) {
            ccClassRegistry.set(name, target);
            Object.defineProperty(target, '__ccclassName__', {
                value: name,
                configurable: true,
                enumerable: false,
            });
        }
        return target;
    };
}

function propertyDecorator(target: any, propertyKey: string | symbol, descriptor?: any): void;
function propertyDecorator(options?: any): (target: any, propertyKey?: string | symbol, descriptor?: any) => void;
function propertyDecorator(
    targetOrOptions?: any,
    propertyKey?: string | symbol,
    _descriptor?: any
): any {
    if (propertyKey !== undefined) {
        return;
    }
    return function (_target: any, _key?: string | symbol, _desc?: any): void {
        // No-op in headless stub; preserves both 2-arg tsc and 3-arg Babel invocation.
    };
}

export const _decorator = {
    ccclass: ccclassDecorator,
    property: propertyDecorator,
};

export function getRegisteredCCClass(name: string): Function | undefined {
    return ccClassRegistry.get(name);
}

export class EmptyDevice {
    public readonly gfxAPI: string = 'EMPTY';
    public drawCalls: number = 0;
    public initialize(): boolean {
        return true;
    }
    public acquire(): void {}
    public present(): void {}
    public destroy(): void {}
}

export const gfx = {
    EmptyDevice,
};

export class Director {
    public root: { frameMove(dt: number): void; frameMoveCalls: number } = {
        frameMoveCalls: 0,
        frameMove(_dt: number) {
            this.frameMoveCalls++;
        },
    };
    private _scene: Node | null = new Node('Scene');
    public tickCount: number = 0;

    public getScene(): Node | null {
        return this._scene;
    }

    public runScene(scene: Node): void {
        this._scene = scene;
    }

    public tick(dt: number): void {
        this.tickCount++;
        if (this._scene) {
            this.stepSubtree(this._scene, dt);
        }
        this.root.frameMove(dt);
    }

    private stepSubtree(node: Node, dt: number): void {
        if (!node.active || !node.isValid) return;
        for (const comp of node.components) {
            if (comp.enabled && comp.isValid) {
                comp.update?.(dt);
            }
        }
        for (const child of node.children) {
            this.stepSubtree(child, dt);
        }
        for (const comp of node.components) {
            if (comp.enabled && comp.isValid) {
                comp.lateUpdate?.(dt);
            }
        }
    }
}

export const director = new Director();

export const assetManager = {
    downloader: {
        _downloaders: {} as Record<string, Function>,
        register(extOrMap: string | Record<string, Function>, handler?: Function): void {
            if (typeof extOrMap === 'string' && handler) {
                this._downloaders[extOrMap] = handler;
            } else if (typeof extOrMap === 'object' && extOrMap) {
                Object.assign(this._downloaders, extOrMap);
            }
        },
    },
    parser: {
        _parsers: {} as Record<string, Function>,
        register(extOrMap: string | Record<string, Function>, handler?: Function): void {
            if (typeof extOrMap === 'string' && handler) {
                this._parsers[extOrMap] = handler;
            } else if (typeof extOrMap === 'object' && extOrMap) {
                Object.assign(this._parsers, extOrMap);
            }
        },
    },
};
