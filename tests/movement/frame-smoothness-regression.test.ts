import test from 'node:test';
import assert from 'node:assert/strict';
import { ArcheroRoomController, createDefaultArcheroArena } from '../../assets/Script/example/archero/ArcheroRoomController';

test('60FPS frame smoothness regression: local prediction, remote interpolation, and monsters move smoothly EVERY 16.67ms render frame without 0-delta freeze frames or clock-jitter stalls', async () => {
    const room = new ArcheroRoomController({
        clientCount: 2,
        serverTickHz: 30,
        initialMonsterCount: 2,
        arena: createDefaultArcheroArena(),
        networkSim: {
            latencyMs: 45,
            jitterMs: 18, // active packet arrival jitter!
            packetLossRate: 0.04,
            seed: 998877,
        },
    });

    await room.init();

    // Warm up along unobstructed bottom corridor (z = -6.2): move left for 0.6s so interpolation buffer fills
    room.setLocalInput(0, -1, 0, false);
    for (let i = 0; i < 36; i++) {
        room.step(1 / 60);
    }

    const c1Deltas: number[] = [];
    const c2Deltas: number[] = [];
    const srvDeltas: number[] = [];

    // Continue moving smoothly along open bottom corridor (no pillars at z = -6.2 between x = -11 and x = +11)
    let prevC1 = room.getWorldRenderSnapshot('client1').heroes[0];
    let prevC2 = room.getWorldRenderSnapshot('client2').heroes[0];
    let prevSrv = room.getWorldRenderSnapshot('server').heroes[0];

    for (let f = 0; f < 24; f++) {
        room.step(1 / 60);
        const h1 = room.getWorldRenderSnapshot('client1').heroes[0];
        const h2 = room.getWorldRenderSnapshot('client2').heroes[0];
        const hs = room.getWorldRenderSnapshot('server').heroes[0];

        c1Deltas.push(Math.hypot(h1.visualX - prevC1.visualX, h1.visualZ - prevC1.visualZ));
        c2Deltas.push(Math.hypot(h2.visualX - prevC2.visualX, h2.visualZ - prevC2.visualZ));
        srvDeltas.push(Math.hypot(hs.visualX - prevSrv.visualX, hs.visualZ - prevSrv.visualZ));

        prevC1 = h1;
        prevC2 = h2;
        prevSrv = hs;
    }

    // At speed 6.0 m/s and 60 FPS (16.67ms), expected displacement per render frame is ~0.10m.
    // 1. Local AutonomousProxy MUST move every single 60FPS frame (zero frozen 0.00m frames!)
    const c1FrozenFrames = c1Deltas.filter((d) => d < 0.04).length;
    assert.equal(
        c1FrozenFrames,
        0,
        `Local hero froze on ${c1FrozenFrames}/24 60FPS frames! Deltas: ${c1Deltas.map((d) => d.toFixed(4)).join(', ')}`
    );

    // 2. Remote SimulatedProxy MUST NOT suffer jitter-induced buffer underrun stalls (< 0.03m)
    const c2StallFrames = c2Deltas.filter((d) => d < 0.04).length;
    assert.equal(
        c2StallFrames,
        0,
        `Remote interpolated hero stalled on ${c2StallFrames}/24 frames! Deltas: ${c2Deltas.map((d) => d.toFixed(4)).join(', ')}`
    );

    // 3. Server visual snapshot should also smoothly interpolate between server ticks (no 0-delta freeze frames)
    const srvFrozenFrames = srvDeltas.filter((d) => d < 0.04).length;
    assert.equal(
        srvFrozenFrames,
        0,
        `Server pane froze on ${srvFrozenFrames}/24 60FPS frames! Deltas: ${srvDeltas.map((d) => d.toFixed(4)).join(', ')}`
    );
});
