import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ArenaCollision,
    AuthorityInputQueue,
    buildArcheroFanVolley,
    createInitialMoveState,
    FIXED_MOVE_DT,
    FIXED_MOVE_DT_MS,
    FIXED_PROJ_DT,
    FIXED_PROJ_DT_MS,
    GridPathfinder,
    hasLineOfSight,
    lerpAngleDeg,
    MoveInputCmd,
    MoveInputFlags,
    MoveMode,
    MoveParams,
    PredictionBuffer,
    ProjectileSpawnDesc,
    ProjectileWorldSimulator,
    resolveCircleMove,
    shortestAngleDeltaDeg,
    SnapshotInterpolator,
    stepMove,
    TargetBody,
    traceSegmentWithBounce,
} from '../../assets/Script/sync/movement';

const DEFAULT_PARAMS: MoveParams = {
    moveSpeed: 6,
    radius: 0.5,
    dashSpeedMultiplier: 2.5,
    dashDurationMs: 200,
    knockbackFriction: 3.0,
};

test('Review Focus #1: Circle-vs-AABB 45-degree wall slide preserves tangential velocity & concave inner corner converges without NaN or tunneling', () => {
    const arena = new ArenaCollision(
        { minX: -10, maxX: 10, minZ: -10, maxZ: 10 },
        [
            // Perpendicular walls forming a concave inner corner at (4, 4)
            { id: 'wall_east', minX: 4, maxX: 6, minZ: -2, maxZ: 6 },
            { id: 'wall_north', minX: -2, maxX: 6, minZ: 4, maxZ: 6 },
        ]
    );
    const radius = 0.5;

    // 1. 45-degree diagonal push against flat face of wall_east (x = 4)
    const diag = Math.SQRT1_2 * 0.4;
    const slideRes = resolveCircleMove(3.5, 0, diag, diag, radius, arena);
    assert.equal(slideRes.collided, true);
    assert.ok(Number.isFinite(slideRes.posX) && Number.isFinite(slideRes.posZ));
    // X stays flush at 4 - 0.5 = 3.5; Z slides smoothly by full tangential delta
    assert.ok(Math.abs(slideRes.posX - 3.5) < 1e-6, `expected posX ~ 3.5, got ${slideRes.posX}`);
    assert.ok(Math.abs(slideRes.posZ - diag) < 1e-6, `expected posZ ~ ${diag}, got ${slideRes.posZ}`);

    // 2. Push aggressively into concave inner corner at (4, 4) from (3.5, 3.5)
    let x = 3.5;
    let z = 3.5;
    for (let i = 0; i < 30; i++) {
        const res = resolveCircleMove(x, z, 2.5, 2.5, radius, arena);
        assert.ok(Number.isFinite(res.posX) && Number.isFinite(res.posZ), 'must never produce NaN');
        assert.ok(res.posX <= 3.5 + 1e-6, `tunneled east wall: x=${res.posX}`);
        assert.ok(res.posZ <= 3.5 + 1e-6, `tunneled north wall: z=${res.posZ}`);
        x = res.posX;
        z = res.posZ;
    }
    assert.ok(Math.abs(x - 3.5) < 1e-5 && Math.abs(z - 3.5) < 1e-5);

    // 3. Degenerate case: circle center starts strictly inside an obstacle (0/0 vector guard)
    const insideRes = resolveCircleMove(4.2, 1.0, 0, 0, radius, arena);
    assert.ok(Number.isFinite(insideRes.posX) && Number.isFinite(insideRes.posZ));
    assert.ok(insideRes.posX <= 3.5 + 1e-6, `expected ejection to <= 3.5, got ${insideRes.posX}`);

    // 4. Line of sight blocked by wall_east, clear in open corridor
    assert.equal(hasLineOfSight(2, 1, 7, 1, arena), false);
    assert.equal(hasLineOfSight(-5, -5, 2, -5, arena), true);
    // Padding catches grazing rays
    assert.equal(hasLineOfSight(3.8, -5, 3.8, 2, arena, 0), true);
    assert.equal(hasLineOfSight(3.8, -5, 3.8, 2, arena, 0.3), false);
});

test('Review Focus #2: controlEpoch knockback, stun & teleport clear stale client savedMoves and reject old-epoch in-flight server inputs', () => {
    const arena = new ArenaCollision({ minX: -12, maxX: 12, minZ: -12, maxZ: 12 }, []);
    const initial = createInitialMoveState(0, 0, 0, 90, 1, 0);
    const clientPred = new PredictionBuffer(initial);
    const serverQueue = new AuthorityInputQueue({ initialState: initial });

    // Client predicts 8 steps moving +X in controlEpoch = 1
    let seq = 0;
    const oldEpochCmds: MoveInputCmd[] = [];
    for (let i = 0; i < 8; i++) {
        seq++;
        const cmd: MoveInputCmd = {
            seq,
            controlEpoch: clientPred.controlEpoch,
            moveDirX: 1,
            moveDirZ: 0,
            aimYaw: 90,
            flags: MoveInputFlags.None,
        };
        const nextState = stepMove(clientPred.state, cmd, DEFAULT_PARAMS, arena);
        clientPred.recordPredicted(cmd, nextState);
        oldEpochCmds.push(cmd);
    }
    assert.equal(clientPred.size, 8);
    assert.ok(clientPred.state.posX > 1.5);

    // Server processes only first 3 cmds, then triggers ForcedKnockback (-12, 0, 200ms)
    serverQueue.enqueue(oldEpochCmds.slice(0, 3));
    serverQueue.tick(100, DEFAULT_PARAMS, arena);
    assert.equal(serverQueue.lastProcessedSeq, 3);

    const kbSnap = serverQueue.triggerForcedKnockback(-12, 0, 200);
    assert.equal(kbSnap.controlEpoch, 2);
    assert.equal(kbSnap.moveMode, MoveMode.ForcedKnockback);

    // In-flight old-epoch commands (seq 4..8, controlEpoch 1) arrive at server -> MUST be discarded!
    const accepted = serverQueue.enqueue(oldEpochCmds.slice(3));
    assert.equal(accepted, 0);
    assert.equal(serverQueue.droppedStaleEpochCount, 5);
    assert.equal(serverQueue.pendingCount, 0);

    // Server advances 2 ticks (100ms total) autonomously during knockback -> moves strictly left (-X)
    const beforeKbX = serverQueue.state.posX;
    const t1 = serverQueue.tick(50, DEFAULT_PARAMS, arena);
    const t2 = serverQueue.tick(50, DEFAULT_PARAMS, arena);
    assert.ok(t1.autonomousStepsExecuted + t2.autonomousStepsExecuted >= 3);
    assert.ok(t2.state.posX < beforeKbX - 0.5, `expected knockback to push left, before=${beforeKbX}, after=${t2.state.posX}`);

    // Client receives epoch-2 knockback snapshot -> MUST purge all 8 stale savedMoves and snap
    const rec = clientPred.reconcile(t2.state, DEFAULT_PARAMS, arena);
    assert.equal(rec.reconciled, true);
    assert.equal(rec.epochReset, true);
    assert.equal(rec.replayedCount, 0);
    assert.equal(clientPred.controlEpoch, 2);
    assert.equal(clientPred.size, 0, 'all stale savedMoves from epoch 1 must be purged');
    assert.ok(Math.abs(clientPred.state.posX - t2.state.posX) < 1e-9);
    assert.equal(clientPred.state.moveMode, MoveMode.ForcedKnockback);

    // Server advances remaining knockback until expiry -> returns to Idle
    serverQueue.tick(150, DEFAULT_PARAMS, arena);
    assert.equal(serverQueue.state.moveMode, MoveMode.Idle);

    // Test triggerTeleport increments epoch again & client clears savedMoves
    const tpCmd: MoveInputCmd = {
        seq: ++seq,
        controlEpoch: 2,
        moveDirX: 0,
        moveDirZ: 1,
        aimYaw: 0,
        flags: MoveInputFlags.None,
    };
    clientPred.recordPredicted(tpCmd, stepMove(clientPred.state, tpCmd, DEFAULT_PARAMS, arena));
    assert.equal(clientPred.size, 1);

    const tpSnap = serverQueue.triggerTeleport(-8, 0, 7, -45);
    assert.equal(tpSnap.controlEpoch, 3);
    const tpRec = clientPred.reconcile(tpSnap, DEFAULT_PARAMS, arena);
    assert.equal(tpRec.epochReset, true);
    assert.equal(clientPred.size, 0);
    assert.equal(clientPred.state.posX, -8);
    assert.equal(clientPred.state.posZ, 7);

    // Test triggerStun increments epoch & holds velocity at 0 until expiry
    const stunSnap = serverQueue.triggerStun(100);
    assert.equal(stunSnap.controlEpoch, 4);
    assert.equal(stunSnap.moveMode, MoveMode.Stunned);
    serverQueue.enqueue({
        seq: ++seq,
        controlEpoch: 4,
        moveDirX: 1,
        moveDirZ: 0,
        aimYaw: 90,
        flags: MoveInputFlags.None,
    });
    serverQueue.tick(50, DEFAULT_PARAMS, arena);
    assert.equal(serverQueue.state.posX, -8, 'stunned entity must not move');
    assert.equal(serverQueue.state.velX, 0);
});

test('Same-epoch PredictionBuffer reconciliation: silent prune within tolerance & accurate replay on divergence', () => {
    const arena = new ArenaCollision({ minX: -20, maxX: 20, minZ: -20, maxZ: 20 }, []);
    const pred = new PredictionBuffer(createInitialMoveState(0, 0, 0, 90, 1, 0));

    for (let seq = 1; seq <= 5; seq++) {
        const cmd: MoveInputCmd = {
            seq,
            controlEpoch: 1,
            moveDirX: 1,
            moveDirZ: 0,
            aimYaw: 90,
            flags: MoveInputFlags.None,
        };
        pred.recordPredicted(cmd, stepMove(pred.state, cmd, DEFAULT_PARAMS, arena));
    }
    const entriesBefore = pred.getAllEntries();
    assert.equal(entriesBefore.length, 5);

    // 1. Auth ack for seq 2 with tiny error (0.02 < 0.08): should prune <=2 without reconciling
    const closeAuth = { ...entriesBefore[1].state, posX: entriesBefore[1].state.posX + 0.02 };
    const noRec = pred.reconcile(closeAuth, DEFAULT_PARAMS, arena, 0.08);
    assert.equal(noRec.reconciled, false);
    assert.equal(pred.size, 3); // seq 3, 4, 5 remain

    // 2. Auth ack for seq 3 with large divergence (+0.5m): must rewind to seq 3 and replay seq 4 & 5
    const divAuth = { ...entriesBefore[2].state, posX: entriesBefore[2].state.posX + 0.5 };
    const expectedAfterReplay = divAuth.posX + DEFAULT_PARAMS.moveSpeed * FIXED_MOVE_DT * 2;
    const didRec = pred.reconcile(divAuth, DEFAULT_PARAMS, arena, 0.08);
    assert.equal(didRec.reconciled, true);
    assert.equal(didRec.replayedCount, 2);
    assert.ok(Math.abs(didRec.state.posX - expectedAfterReplay) < 1e-6);
    assert.ok(Math.abs(didRec.visualDeltaX - (-0.5)) < 1e-6);

    // 3. Dash burst multiplier & 128-slot ring wrap-around overflow hard-reset
    const dashCmd: MoveInputCmd = {
        seq: 6,
        controlEpoch: 1,
        moveDirX: 0,
        moveDirZ: 1,
        aimYaw: 0,
        flags: MoveInputFlags.Dash,
    };
    const dashed = stepMove(pred.state, dashCmd, DEFAULT_PARAMS, arena);
    assert.equal(dashed.moveMode, MoveMode.Dashing);
    assert.ok(
        Math.abs(dashed.posZ - DEFAULT_PARAMS.moveSpeed * DEFAULT_PARAMS.dashSpeedMultiplier! * FIXED_MOVE_DT) < 1e-6
    );

    const overflowPred = new PredictionBuffer(createInitialMoveState(0, 0, 0, 0, 1, 0), 128);
    for (let s = 1; s <= 140; s++) {
        const c: MoveInputCmd = { seq: s, controlEpoch: 1, moveDirX: 0, moveDirZ: 1, aimYaw: 0, flags: 0 };
        overflowPred.recordPredicted(c, stepMove(overflowPred.state, c, DEFAULT_PARAMS, arena));
    }
    assert.equal(overflowPred.size, 128);
    // ackSeq = 5 fell outside 128-slot window (oldest is seq 13) -> hard reset cleanly
    const hardReset = overflowPred.reconcile(
        { ...createInitialMoveState(1, 0, 2, 0, 1, 200), ackSeq: 5 },
        DEFAULT_PARAMS,
        arena
    );
    assert.equal(hardReset.reconciled, true);
    assert.equal(hardReset.replayedCount, 0);
    assert.equal(overflowPred.size, 0);
    assert.equal(overflowPred.state.posX, 1);
    assert.equal(overflowPred.state.posZ, 2);
});

test('Review Focus #3: 20Hz AuthorityInputQueue digests 30Hz redundant 3-cmd packets with zero backlog, zero false speed-hack drops, and blocks real speed-hacks', () => {
    const arena = new ArenaCollision({ minX: -50, maxX: 50, minZ: -50, maxZ: 50 }, []);
    const init = createInitialMoveState(0, 0, 0, 0, 1, 0);
    const clientPred = new PredictionBuffer(init);
    const serverQueue = new AuthorityInputQueue({ initialState: init, maxBurstMs: 200, maxStepsPerTick: 6 });

    // Simulate 2000ms: client generates 30Hz (60 cmds), server ticks at 20Hz (40 ticks of 50ms)
    const clientStepMs = FIXED_MOVE_DT_MS; // 33.333ms
    const serverTickMs = 50;               // 20Hz
    let nextClientMs = clientStepMs;
    let nextServerMs = serverTickMs;
    let seq = 0;

    while (nextClientMs <= 2000.001 || nextServerMs <= 2000.001) {
        if (nextClientMs <= nextServerMs && nextClientMs <= 2000.001) {
            seq++;
            const cmd: MoveInputCmd = {
                seq,
                controlEpoch: 1,
                moveDirX: 0,
                moveDirZ: 1,
                aimYaw: 0,
                flags: MoveInputFlags.None,
            };
            const nextState = stepMove(clientPred.state, cmd, DEFAULT_PARAMS, arena);
            clientPred.recordPredicted(cmd, nextState);

            // Redundant 3-command packet every client step (3x raw volume!)
            const redundantBundle = clientPred.getRecentUnackedCmds(3);
            assert.ok(redundantBundle.length >= 1 && redundantBundle.length <= 3);
            serverQueue.enqueue(redundantBundle);

            nextClientMs += clientStepMs;
        } else {
            serverQueue.tick(serverTickMs, DEFAULT_PARAMS, arena);
            nextServerMs += serverTickMs;
        }
    }

    assert.equal(seq, 60);
    assert.equal(serverQueue.processedCount, 60, 'all 60 unique 30Hz commands must be digested');
    assert.equal(serverQueue.pendingCount, 0, '20Hz server must have zero queue backlog');
    assert.ok(serverQueue.droppedDuplicateCount >= 100, 'redundant commands must be deduped');
    assert.equal(serverQueue.droppedSpeedHackCount, 0, 'normal redundant 30Hz client must NEVER trigger speed-hack bucket');
    assert.ok(
        Math.abs(serverQueue.state.posZ - clientPred.state.posZ) < 1e-6,
        `server (${serverQueue.state.posZ}) and client (${clientPred.state.posZ}) must match exactly`
    );

    // Now test a real 2x speed-hack client flooding 120 unique cmds in 2000ms
    const hackQueue = new AuthorityInputQueue({ initialState: init, maxBurstMs: 200, initialCreditMs: 100 });
    let hackSeq = 0;
    for (let tick = 0; tick < 40; tick++) {
        // 3 unique cmds per 50ms tick = 60Hz (2x speed-hack!)
        const batch: MoveInputCmd[] = [];
        for (let k = 0; k < 3; k++) {
            batch.push({
                seq: ++hackSeq,
                controlEpoch: 1,
                moveDirX: 1,
                moveDirZ: 0,
                aimYaw: 90,
                flags: MoveInputFlags.None,
            });
        }
        hackQueue.enqueue(batch);
        hackQueue.tick(50, DEFAULT_PARAMS, arena);
    }
    assert.ok(hackQueue.droppedSpeedHackCount >= 50, `expected speed-hack drops >= 50, got ${hackQueue.droppedSpeedHackCount}`);
    // 100ms initial + 2000ms elapsed = 2100ms => at most 63 steps possible!
    assert.ok(hackQueue.processedCount <= 64, `speed-hack processed too many steps: ${hackQueue.processedCount}`);
});

test('Review Focus #4: Multi-wall & tight corner projectile bounces match < 1e-5 between real-time server and 120ms lag catch-up client', () => {
    const arena = new ArenaCollision(
        { minX: 0, maxX: 10, minZ: 0, maxZ: 10 },
        [
            { id: 'center_pillar', minX: 4, maxX: 6, minZ: 4, maxZ: 6 },
        ]
    );

    // Part A: Tight corner double sub-reflection inside a SINGLE FIXED_PROJ_DT quantum
    // Corner at (10 - r, 10 - r) = (9.8, 9.8); projectile starts 0.03m from east wall & 0.06m from north wall
    const cornerTrace = traceSegmentWithBounce(
        9.77,
        9.74,
        12,
        12,
        FIXED_PROJ_DT,
        0.2,
        2,
        arena,
        2
    );
    assert.equal(cornerTrace.bouncesUsed, 2, 'must resolve 2 corner reflections in a single quantum');
    assert.equal(cornerTrace.bouncesRemaining, 0);
    assert.equal(cornerTrace.stoppedByWall, false);
    assert.ok(cornerTrace.velX < 0 && cornerTrace.velZ < 0, 'velocity must reflect back into interior on both axes');
    assert.ok(cornerTrace.endX <= 9.8 + 1e-9 && cornerTrace.endZ <= 9.8 + 1e-9);

    // Part B: Full 60-tick trajectory comparison — Server real-time vs Client 120ms lag catch-up
    const spawnDesc: ProjectileSpawnDesc = {
        bulletId: 101,
        configId: 1,
        casterNetId: 1,
        targetNetId: 0,
        fireServerTimeMs: 1000,
        originX: 9.75,
        originY: 0.5,
        originZ: 9.7,
        dirX: 0.8,
        dirZ: 0.6,
        speed: 14,
        radius: 0.2,
        maxBounces: 6,
        pierceCount: 0,
        ttlMs: 3000,
        damage: 30,
    };

    const serverSim = new ProjectileWorldSimulator(arena);
    const clientSim = new ProjectileWorldSimulator(arena);

    // Server spawns at t = 1000ms (0 lag) and steps 60 fixed ticks
    serverSim.spawn(spawnDesc);
    for (let i = 0; i < 60; i++) {
        serverSim.stepFixed();
    }
    const serverProj = serverSim.getProjectile(101)!;
    assert.ok(serverProj, 'server projectile should still be alive');
    assert.ok(serverProj.bouncesRemaining <= 2, `projectile should have bounced at least 4 times (remaining=${serverProj.bouncesRemaining})`);

    // Client receives spawn 120ms late (syncedServerTimeMs = 1120)
    const clientSpawn = clientSim.spawn(spawnDesc, 1120);
    const expectedCatchUp = Math.floor(120 / FIXED_PROJ_DT_MS); // 7 steps
    assert.equal(clientSpawn.catchUpSteps, expectedCatchUp);

    // Verify visual muzzle offset starts seamlessly at muzzle origin
    const cpInit = clientSpawn.projectile;
    assert.ok(Math.abs(cpInit.posX + cpInit.visualOffsetX - spawnDesc.originX) < 1e-9);
    assert.ok(Math.abs(cpInit.posZ + cpInit.visualOffsetZ - spawnDesc.originZ) < 1e-9);
    const initOffsetMag = Math.hypot(cpInit.visualOffsetX, cpInit.visualOffsetZ);
    assert.ok(initOffsetMag > 0.1, 'catch-up should create non-zero visual muzzle offset');

    // Step remaining (60 - catchUpSteps) fixed ticks on client + decay visual offset
    const remainingSteps = 60 - clientSpawn.catchUpSteps;
    for (let i = 0; i < remainingSteps; i++) {
        clientSim.stepFixed();
        clientSim.updateVisualOffsets(FIXED_PROJ_DT);
    }
    const clientProj = clientSim.getProjectile(101)!;
    assert.ok(clientProj, 'client projectile should still be alive');

    const posErr = Math.hypot(serverProj.posX - clientProj.posX, serverProj.posZ - clientProj.posZ);
    const velErr = Math.hypot(serverProj.velX - clientProj.velX, serverProj.velZ - clientProj.velZ);
    assert.ok(posErr < 1e-5, `trajectory diverged! posErr=${posErr}`);
    assert.ok(velErr < 1e-5, `velocity diverged! velErr=${velErr}`);
    assert.equal(serverProj.bouncesRemaining, clientProj.bouncesRemaining);

    // Visual offset should have exponentially decayed to ~0 after ~0.88s
    const finalOffsetMag = Math.hypot(clientProj.visualOffsetX, clientProj.visualOffsetZ);
    assert.ok(finalOffsetMag < 1e-4, `visual offset failed to decay: ${finalOffsetMag}`);
});

test('Archero volley generator, target hit testing, piercing, and friendly-fire filtering', () => {
    const arena = new ArenaCollision({ minX: -20, maxX: 20, minZ: -20, maxZ: 20 }, []);
    const volley = buildArcheroFanVolley({
        startBulletId: 500,
        casterNetId: 10,
        casterTeam: 1,
        fireServerTimeMs: 0,
        originX: 0,
        originZ: 0,
        aimDirX: 0,
        aimDirZ: 1,
        speed: 12,
        frontArrows: 2,
        diagonalPairs: 2,
        maxBounces: 2,
        pierceCount: 1,
        damage: 40,
    });
    // 2 parallel front arrows + 2*2 diagonal arrows = 6 total
    assert.equal(volley.length, 6);
    assert.equal(volley[0].bulletId, 500);
    assert.equal(volley[5].bulletId, 505);
    assert.ok(Math.abs(volley[0].originX - (-0.175)) < 1e-6);
    assert.ok(Math.abs(volley[1].originX - 0.175) < 1e-6);
    assert.equal(volley[0].maxBounces, 2);

    // Test piercing projectile hitting two monsters in a line while ignoring same-team ally
    const sim = new ProjectileWorldSimulator(arena);
    sim.spawn({
        bulletId: 777,
        configId: 1,
        casterNetId: 10,
        casterTeam: 1,
        targetNetId: 0,
        fireServerTimeMs: 0,
        originX: 0,
        originY: 0,
        originZ: 0,
        dirX: 0,
        dirZ: 1,
        speed: 15,
        radius: 0.2,
        maxBounces: 0,
        pierceCount: 1,
        ttlMs: 2000,
        damage: 50,
    });

    const targets: TargetBody[] = [
        { netId: 11, x: 0, z: 1.0, radius: 0.4, team: 1 }, // same team -> ignored
        { netId: 21, x: 0, z: 2.0, radius: 0.4, team: 2 }, // enemy 1 -> pierced!
        { netId: 22, x: 0, z: 4.0, radius: 0.4, team: 2 }, // enemy 2 -> hit & destroy!
    ];

    const hits = [];
    for (let i = 0; i < 30; i++) {
        hits.push(...sim.stepFixed(targets));
    }
    assert.equal(hits.length, 2);
    assert.equal(hits[0].hitNetId, 21);
    assert.equal(hits[0].destroyBullet, false);
    assert.equal(hits[1].hitNetId, 22);
    assert.equal(hits[1].destroyBullet, true);
    assert.equal(sim.count, 0, 'bullet must be removed after final non-piercing hit');
});

test('Review Focus #5: Shortest-arc angle interpolation across ±180° / 0..360°, SnapshotInterpolator animState & wall-safe extrapolation', () => {
    // Direct angle math tests
    assert.equal(shortestAngleDeltaDeg(175, -175), 10);
    assert.equal(shortestAngleDeltaDeg(-175, 175), -10);
    assert.equal(lerpAngleDeg(175, -175, 0.5), 180);
    assert.ok(Math.abs(lerpAngleDeg(175, -175, 0.7) - (-178)) < 1e-9);
    assert.ok(Math.abs(lerpAngleDeg(-175, 175, 0.2) - (-177)) < 1e-9);
    assert.ok(Math.abs(lerpAngleDeg(355, 5, 0.5) - 0) < 1e-9);
    assert.ok(Math.abs(lerpAngleDeg(5, 355, 0.5) - 0) < 1e-9);

    const arena = new ArenaCollision({ minX: -10, maxX: 10, minZ: -10, maxZ: 10 }, [
        { id: 'blocker', minX: 4, maxX: 5, minZ: -2, maxZ: 2 },
    ]);
    const interp = new SnapshotInterpolator(16);

    // Push snapshots rotating across +175° -> -175° while moving
    interp.push({
        controlEpoch: 1,
        ackSeq: 1,
        serverTimeMs: 1000,
        posX: 0,
        posY: 0,
        posZ: 0,
        velX: 6,
        velZ: 0,
        yaw: 175,
        moveMode: MoveMode.Moving,
        isAiming: false,
    });
    interp.push({
        controlEpoch: 1,
        ackSeq: 2,
        serverTimeMs: 1100,
        posX: 3.3,
        posY: 0,
        posZ: 0,
        velX: 6,
        velZ: 0,
        yaw: -175,
        moveMode: MoveMode.Moving,
        isAiming: false,
    });

    // Render at 1150ms with 100ms interp delay -> targetTime = 1050ms (t = 0.5)
    const mid = interp.sample(1150, arena, 100, 150, 0.5);
    assert.equal(mid.extrapolated, false);
    assert.equal(mid.yaw, 180, 'must take 10° short arc through 180°, never 350° spin through 0°');
    assert.equal(mid.animState, 'running');
    assert.ok(Math.abs(mid.posX - 1.65) < 1e-6);

    // Extrapolate 100ms past 1100ms (renderTime = 1300ms, targetTime = 1200ms) toward blocker at x=4
    const extrap = interp.sample(1300, arena, 100, 150, 0.5);
    assert.equal(extrap.extrapolated, true);
    // Desired posX would be 3.3 + 6 * 0.1 = 3.9, which penetrates blocker (minX=4, radius=0.5 => max 3.5)
    assert.ok(extrap.posX <= 3.5 + 1e-6, `extrapolation clipped into wall: posX=${extrap.posX}`);

    // Verify all 4 animStates: idle, idleAim, running, walkAim
    const animInterp = new SnapshotInterpolator();
    animInterp.push({ ...createInitialMoveState(0, 0, 0, 0, 1, 100), moveMode: MoveMode.Idle, isAiming: false });
    assert.equal(animInterp.sample(200, arena, 100).animState, 'idle');

    animInterp.clear();
    animInterp.push({ ...createInitialMoveState(0, 0, 0, 0, 1, 100), moveMode: MoveMode.Idle, isAiming: true });
    assert.equal(animInterp.sample(200, arena, 100).animState, 'idleAim');

    animInterp.clear();
    animInterp.push({
        ...createInitialMoveState(0, 0, 0, 0, 1, 100),
        velX: 3,
        velZ: 0,
        moveMode: MoveMode.Moving,
        isAiming: true,
    });
    assert.equal(animInterp.sample(200, arena, 100).animState, 'walkAim');
});

test('GridPathfinder: A* navigates around central wall obstacle with smoothed waypoints & sharp-turn detection', () => {
    const arena = new ArenaCollision(
        { minX: -8, maxX: 8, minZ: -8, maxZ: 8 },
        [
            // Tall vertical wall blocking direct path from (-4, 0) to (+4, 0)
            { id: 'center_wall', minX: -0.75, maxX: 0.75, minZ: -4.5, maxZ: 4.5 },
        ]
    );
    const pathfinder = new GridPathfinder(arena, { cellSize: 0.5, agentRadius: 0.45 });

    // 1. Direct LOS path in open space returns exact 2 points
    const direct = pathfinder.findPath(-5, -6, 5, -6);
    assert.equal(direct.length, 2);
    assert.equal(direct[0].x, -5);
    assert.equal(direct[1].x, 5);

    // 2. Obstructed path around central wall
    const path = pathfinder.findPath(-4, 0, 4, 0);
    assert.ok(path.length >= 3, `expected detoured path with >= 3 waypoints, got ${path.length}`);
    assert.equal(path[0].x, -4);
    assert.equal(path[path.length - 1].x, 4);

    // Every consecutive segment in the smoothed path must have unobstructed LOS with agentRadius!
    for (let i = 0; i < path.length - 1; i++) {
        assert.equal(
            hasLineOfSight(path[i].x, path[i].z, path[i + 1].x, path[i + 1].z, arena, 0.45),
            true,
            `segment ${i} clipped obstacle: (${path[i].x},${path[i].z}) -> (${path[i + 1].x},${path[i + 1].z})`
        );
    }

    // 3. Steering & sharp turn detection when rounding wall corner
    const steer = pathfinder.computeSteering(-4, 0, 4, 0, 1, 0, 35);
    assert.equal(steer.reachable, true);
    const len = Math.hypot(steer.dirX, steer.dirZ);
    assert.ok(Math.abs(len - 1) < 1e-6);
    // Previous dir was straight east (1, 0), but wall forces a sharp north/south detour!
    assert.equal(steer.sharpTurn, true, 'must flag sharp turn when detouring around wall');

    // 4. Completely sealed-off target returns reachable = false
    const sealedArena = new ArenaCollision(
        { minX: -6, maxX: 6, minZ: -6, maxZ: 6 },
        [{ id: 'full_divider', minX: -0.5, maxX: 0.5, minZ: -6, maxZ: 6 }]
    );
    const sealedPf = new GridPathfinder(sealedArena, { cellSize: 0.5, agentRadius: 0.45 });
    const unreachable = sealedPf.computeSteering(-3, 0, 3, 0);
    assert.equal(unreachable.reachable, false);
    assert.equal(unreachable.waypoints.length, 0);
});
