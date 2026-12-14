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

    public get worldPosition(): Vec3 {
        const out = this._position.clone();
        let p = this._parent;
        while (p) {
            out.add(p._position);
            p = p._parent;
        }
        return out;
    }

    public setWorldPosition(x: number | Vec3, y?: number, z?: number): void {
        const target = x instanceof Vec3 ? x.clone() : new Vec3(x, y ?? 0, z ?? 0);
        if (this._parent) {
            target.subtract(this._parent.worldPosition);
        }
        this._position.set(target);
    }

    public get eulerAngles(): Vec3 {
        return this._eulerAngles;
    }

    public set eulerAngles(v: Vec3) {
        this._eulerAngles.set(v);
    }

    public setRotationFromEuler(x: number, y: number, z: number): void {
        this._eulerAngles.set(x, y, z);
    }

    public get rotation(): Quat {
        return this._rotation;
    }

    public set rotation(q: Quat) {
        this._rotation.set(q);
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
