import test from 'node:test';
import assert from 'node:assert/strict';
import { Node, Component, Vec2, Vec3, Quat, Color, Prefab, instantiate, _decorator, CCInteger } from 'cc';

const { ccclass, property } = _decorator;

@ccclass('SmokeComp')
class SmokeComp extends Component {
    @property(CCInteger)
    public hp: number = 100;
}

test('cc-stub supports Node hierarchy, Component attachment, Prefab instantiate, and math types', () => {
    const root = new Node('Root');
    const child = new Node('Child');
    root.addChild(child);
    assert.equal(child.parent, root);
    assert.equal(root.children.indexOf(child), 0);

    const comp = child.addComponent(SmokeComp);
    assert.equal(child.getComponent(SmokeComp), comp);
    assert.deepEqual(root.getComponentsInChildren(SmokeComp), [comp]);

    child.setPosition(1, 2, 3);
    assert.equal(child.position.equals(new Vec3(1, 2, 3)), true);
    child.setRotationFromEuler(0, 90, 0);
    assert.equal(child.eulerAngles.y, 90);
    child.setScale(2, 2, 2);
    assert.equal(child.scale.equals(new Vec3(2, 2, 2)), true);

    const v2 = new Vec2(3, 4);
    assert.equal(v2.equals(v2.clone()), true);
    const q = new Quat(0, 0, 0, 1);
    assert.equal(q.equals(q.clone()), true);
    const c = new Color(10, 20, 30, 255);
    assert.equal(c.equals(c.clone()), true);

    const prefab = new Prefab('SmokePrefab', () => {
        const n = new Node('Inst');
        n.addComponent(SmokeComp).hp = 42;
        return n;
    });
    const inst = instantiate(prefab);
    assert.equal(inst.getComponent(SmokeComp)?.hp, 42);
});
