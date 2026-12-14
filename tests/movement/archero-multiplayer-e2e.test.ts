import assert from 'node:assert/strict';
import test from 'node:test';
import {
    Animation,
    EventKeyboard,
    EventTouch,
    input,
    Input,
    KeyCode,
    Node,
    UIOpacity,
    UITransform,
} from 'cc';
import { ArcheroRoomController } from '../../assets/Script/example/archero/ArcheroRoomController';
import { CharacterMovementSync } from '../../assets/Script/sync/components/CharacterMovementSync';
import { KeyboardMoveInput } from '../../assets/Script/sync/input/KeyboardMoveInput';
import { JoystickType, VirtualJoystick } from '../../assets/Script/sync/input/VirtualJoystick';

async function advanceSim(room: ArcheroRoomController, totalSec: number, stepSec = 1 / 60): Promise<void> {
    const steps = Math.ceil(totalSec / stepSec);
    for (let i = 0; i < steps; i++) {
        room.step(stepSec);
        if (i % 5 === 0) {
            await new Promise<void>((r) => queueMicrotask(r));
        }
    }
}

test('Archero multiplayer E2E (1 Server + 2 Clients, 100ms latency + 20ms jitter + 8% loss): 0ms prediction, Stop-and-Shoot wall-bounce volley, A* chase, controlEpoch knockback, SimulatedProxy anim & compact BinaryCodec', async () => {
    const room = new ArcheroRoomController({
        clientCount: 2,
        serverTickHz: 20,
        initialMonsterCount: 3,
        autoRespawnWave: false,
        networkSim: {
            latencyMs: 100,
            jitterMs: 20,
            packetLossRate: 0.08,
            seed: 424242,
        },
    });

    await room.init();

    const serverHero = room.getServerHero(0)!;
    const c1Hero = room.getClientHero(0, 0)!;
    const c2Hero = room.getClientHero(1, 0)!;
    assert.ok(serverHero && c1Hero && c2Hero, 'Hero 1 should be active on Server, Client 1, and Client 2');

    const sMove = serverHero.getComponent(CharacterMovementSync)!;
    const c1Move = c1Hero.getComponent(CharacterMovementSync)!;
    const c2Move = c2Hero.getComponent(CharacterMovementSync)!;
    assert.equal(sMove.hasAuthority, true);
    assert.equal(c1Move.isLocalPlayer, true);
    assert.equal(c2Move.isSimulated, true);

    const baselineEntityCount = room.serverWorld.entityCount;

    // 1. 0ms input latency on AutonomousProxy (Client 1 moves BEFORE server receives input over 100ms link)
    const startX = c1Move.getLogicalPosition().x;
    const serverStartX = sMove.getLogicalPosition().x;
    room.setLocalInput(0, 1, 0);
    room.step(1 / 30);
    const afterOneStepX = c1Move.getLogicalPosition().x;
    assert.ok(
        afterOneStepX > startX + 0.15,
        `Client 1 should predict movement immediately with 0ms latency (moved ${afterOneStepX - startX})`
    );
    assert.equal(
        sMove.getLogicalPosition().x,
        serverStartX,
        'Server should not have moved yet before 100ms uplink arrives'
    );

    // Move hero diagonally for 0.9s while upgrading bow via reliable @serverRpc
    room.setHeroUpgrades(0, {
        frontArrows: 2,
        diagonalArrows: 1,
        wallBounces: 2,
        pierceCount: 1,
    });
    room.setLocalInput(0, 0.75, 0.65);

    let sawClient2Running = false;
    for (let i = 0; i < 54; i++) {
        room.step(1 / 60);
        if (c2Move.currentAnimState === 'running') {
            sawClient2Running = true;
        }
    }
    assert.equal(sawClient2Running, true, 'Client 2 SimulatedProxy should derive running animation state');
    assert.equal(serverHero.frontArrows, 2, 'Upgrade RPC should replicate frontArrows=2 on server');
    assert.equal(serverHero.diagonalArrows, 1, 'Upgrade RPC should replicate diagonalArrows=1 on server');
    assert.equal(serverHero.wallBounces, 2, 'Upgrade RPC should replicate wallBounces=2 on server');
    assert.equal(serverHero.pierceCount, 1, 'Upgrade RPC should replicate pierceCount=1 on server');

    // 2. Stop-and-Shoot: stop hero -> auto-acquire nearest monster -> fire bouncing fan arrows
    room.setLocalInput(0, 0, 0);
    let sawClient2IdleAim = false;
    let sawClient1Bullets = false;
    let sawClient2Bullets = false;

    for (let i = 0; i < 120; i++) {
        room.step(1 / 60);
        const t = room.getTelemetry();
        if (c2Move.currentAnimState === 'idleAim') sawClient2IdleAim = true;
        if (t.activeClient1Projectiles > 0) sawClient1Bullets = true;
        if (t.activeClient2Projectiles > 0) sawClient2Bullets = true;
    }

    const midTelemetry = room.getTelemetry();
    assert.ok(midTelemetry.hero1ShotsFired >= 4, `Hero should auto-fire fan volley when stopped (shots=${midTelemetry.hero1ShotsFired})`);
    assert.equal(sawClient1Bullets, true, 'Client 1 ProjectileSyncManager should spawn lag-caught-up arrows');
    assert.equal(sawClient2Bullets, true, 'Client 2 ProjectileSyncManager should spawn lag-caught-up arrows');
    assert.equal(sawClient2IdleAim, true, 'Client 2 SimulatedProxy should derive idleAim animation state');

    // Verify cc.Animation on Client 2 visualRoot was driven by state machine transitions
    const c2Anim = c2Move.visualRoot?.getComponent(Animation);
    assert.ok(c2Anim, 'Client 2 visualRoot should have Animation component');
    assert.ok(
        c2Anim!.playedClips.includes('running') && c2Anim!.playedClips.includes('idleAim'),
        `Client 2 Animation should have played both running and idleAim (played=${JSON.stringify(c2Anim!.playedClips)})`
    );

    // Verify ZERO per-bullet NetIdentity overhead
    assert.ok(
        room.serverWorld.entityCount <= baselineEntityCount,
        `Server NetWorld entity count must NOT grow per bullet (baseline=${baselineEntityCount}, now=${room.serverWorld.entityCount})`
    );

    // Verify arrows actually hit at least one monster (and monsters navigated around walls via A*)
    assert.ok(
        midTelemetry.totalHits > 0,
        `Bouncing fan arrows should hit chasing monsters (hits=${midTelemetry.totalHits})`
    );

    // Ensure at least one living monster exists to verify A* chase + melee knockback
    if (room.getTelemetry().livingMonsters === 0) {
        room.spawnMonsterWave(2);
        await advanceSim(room, 0.3);
    }

    // Verify A* pathfinding computed waypoints for living monsters on server
    const serverRender = room.getWorldRenderSnapshot('server');
    const chasingMonster = serverRender.monsters.find((m) => m.isAlive && m.waypoints.length >= 2);
    assert.ok(chasingMonster, 'Server monsters should compute A* waypoints around central obstacles');

    // 3. ForcedKnockback controlEpoch reconciliation & exponential visual smoothing
    const epochBefore = c1Move.getControlEpoch();
    const reconcileBefore = c1Move.reconcileCount;
    // Keep pushing opposite joystick while server applies forced knockback
    room.setLocalInput(0, -1, 0);
    const newServerEpoch = room.triggerServerKnockback(0, 11.5, 0, 320);
    assert.ok(newServerEpoch > epochBefore, 'Server knockback must increment controlEpoch');

    let peakVisualOffset = 0;
    for (let i = 0; i < 45; i++) {
        room.step(1 / 60);
        const offsetMag = Math.hypot(c1Move.visualErrorOffsetX, c1Move.visualErrorOffsetZ);
        if (offsetMag > peakVisualOffset) peakVisualOffset = offsetMag;
    }

    assert.equal(
        c1Move.getControlEpoch(),
        newServerEpoch,
        'Client 1 AutonomousProxy must adopt incremented controlEpoch'
    );
    assert.ok(
        c1Move.reconcileCount > reconcileBefore,
        'Client 1 must reconcile on controlEpoch knockback'
    );
    assert.ok(
        peakVisualOffset > 0.05,
        `Visual smoothing offset should capture knockback reconcile delta (peak=${peakVisualOffset})`
    );

    // Stop input and let exponential decay settle visualErrorOffset toward 0
    room.setLocalInput(0, 0, 0);
    await advanceSim(room, 0.8);
    const settledOffset = Math.hypot(c1Move.visualErrorOffsetX, c1Move.visualErrorOffsetZ);
    assert.ok(
        settledOffset < peakVisualOffset * 0.25,
        `Visual offset should decay exponentially (peak=${peakVisualOffset}, settled=${settledOffset})`
    );

    // 4. Verify Client 1, Server, and Client 2 converge cleanly after settling
    const sPos = sMove.getLogicalPosition();
    const c1Pos = c1Move.getLogicalPosition();
    const c2Pos = c2Move.getLogicalPosition();
    assert.ok(
        Math.hypot(sPos.x - c1Pos.x, sPos.z - c1Pos.z) < 0.25,
        `Client 1 should converge to server after knockback settles (err=${Math.hypot(sPos.x - c1Pos.x, sPos.z - c1Pos.z)})`
    );
    assert.ok(
        Math.hypot(sPos.x - c2Pos.x, sPos.z - c2Pos.z) < 0.35,
        `Client 2 should interpolate to server position (err=${Math.hypot(sPos.x - c2Pos.x, sPos.z - c2Pos.z)})`
    );

    // 5. Verify BinaryCodec bandwidth remains compact even with 1 Server + 2 Clients + bouncing arrows
    const finalTelemetry = room.getTelemetry();
    assert.ok(
        finalTelemetry.bytesPerSec > 0 && finalTelemetry.bytesPerSec < 32 * 1024,
        `BinaryCodec bandwidth should stay compact (< 32 KB/s, got ${finalTelemetry.bytesPerSec} B/s)`
    );
});

test('VirtualJoystick and KeyboardMoveInput cleanly emit normalized directions and Dash without global event pollution', () => {
    // 1. VirtualJoystick touch lifecycle
    const joyNode = new Node('JoyRoot');
    joyNode.addComponent(UIOpacity);
    const ring = new Node('Ring');
    ring.addComponent(UITransform);
    ring.setPosition(100, 100, 0);
    const dot = new Node('Dot');
    ring.addChild(dot);
    joyNode.addChild(ring);

    const joy = joyNode.addComponent(VirtualJoystick);
    joy.ring = ring;
    joy.dot = dot;
    joy.joystickType = JoystickType.FIXED;
    joy.radius = 50;
    joy.onLoad();

    const received: Array<{ x: number; z: number; active: boolean }> = [];
    joy.bindInputCallback((p) => received.push({ x: p.moveDirX, z: p.moveDirZ, active: p.active }));

    // Drag right-up beyond radius -> clamped to unit magnitude
    joyNode.emit(Input.EventType.TOUCH_START, new EventTouch(100, 100));
    joyNode.emit(Input.EventType.TOUCH_MOVE, new EventTouch(200, 200));
    assert.ok(Math.abs(joy.moveDirX - Math.SQRT1_2) < 1e-4);
    assert.ok(Math.abs(joy.moveDirZ - Math.SQRT1_2) < 1e-4);
    assert.ok(Math.hypot(dot.position.x, dot.position.y) <= 50.001);

    // Release -> returns to zero
    joyNode.emit(Input.EventType.TOUCH_END, new EventTouch(200, 200));
    assert.equal(joy.moveDirX, 0);
    assert.equal(joy.moveDirZ, 0);
    assert.equal(joy.isTouching, false);
    assert.ok(received.length >= 3);
    joyNode.destroy();

    // 2. KeyboardMoveInput WASD + Space Dash
    const kbNode = new Node('KeyboardInput');
    const kb = kbNode.addComponent(KeyboardMoveInput);
    let lastX = 0;
    let lastZ = 0;
    let dashCount = 0;
    kb.bindMoveCallback((x, z) => {
        lastX = x;
        lastZ = z;
    });
    kb.bindDashCallback(() => {
        dashCount++;
    });

    input.emit(Input.EventType.KEY_DOWN, new EventKeyboard(KeyCode.KEY_W));
    input.emit(Input.EventType.KEY_DOWN, new EventKeyboard(KeyCode.KEY_D));
    assert.ok(Math.abs(lastX - Math.SQRT1_2) < 1e-4);
    assert.ok(Math.abs(lastZ - Math.SQRT1_2) < 1e-4);

    input.emit(Input.EventType.KEY_DOWN, new EventKeyboard(KeyCode.SPACE));
    assert.equal(dashCount, 1);

    input.emit(Input.EventType.KEY_UP, new EventKeyboard(KeyCode.KEY_W));
    input.emit(Input.EventType.KEY_UP, new EventKeyboard(KeyCode.KEY_D));
    assert.equal(lastX, 0);
    assert.equal(lastZ, 0);
    kbNode.destroy();
});

test('ArcheroMonster A* chases hero and naturally triggers melee ForcedKnockback incrementing controlEpoch', async () => {
    const room = new ArcheroRoomController({
        clientCount: 2,
        serverTickHz: 20,
        initialMonsterCount: 1,
        autoRespawnWave: false,
        networkSim: {
            latencyMs: 40,
            jitterMs: 5,
            packetLossRate: 0.02,
            seed: 98765,
        },
    });

    await room.init();

    const sHero = room.getServerHero(0)!;
    const c1Hero = room.getClientHero(0, 0)!;
    const sMove = sHero.getComponent(CharacterMovementSync)!;
    const c1Move = c1Hero.getComponent(CharacterMovementSync)!;

    // Make monster tanky and teleport hero near monster so monster closes in & strikes
    const monster = room.getServerMonsters()[0];
    assert.ok(monster, 'Expected initial monster');
    monster.maxHp = 5000;
    monster.hp = 5000;

    const mPos = monster.getComponent(CharacterMovementSync)!.getLogicalPosition();
    sMove.teleportTo(mPos.x + 2.2, 0, mPos.z, 0);
    await advanceSim(room, 0.25);

    const epochBefore = sMove.getControlEpoch();
    const hpBefore = sHero.hp;

    // Keep moving slowly so hero doesn't shoot too fast and monster catches up into melee range
    room.setLocalInput(0, -0.4, 0);
    await advanceSim(room, 1.8);

    const tel = room.getTelemetry();
    assert.ok(tel.meleeKnockbackCount >= 1, `Monster should naturally hit hero with melee knockback (count=${tel.meleeKnockbackCount})`);
    assert.ok(sHero.hp < hpBefore, `Hero should take melee damage (before=${hpBefore}, after=${sHero.hp})`);
    assert.ok(sMove.getControlEpoch() > epochBefore, 'Natural monster melee knockback must increment controlEpoch');
    assert.equal(c1Move.getControlEpoch(), sMove.getControlEpoch(), 'Client 1 must converge to post-knockback controlEpoch');
});
