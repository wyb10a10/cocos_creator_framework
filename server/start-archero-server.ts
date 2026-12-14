/**
 * Standalone CLI entry point for the Headless Node.js Archero Dedicated Server.
 *
 * Usage:
 *   npm run server:archero
 *   PORT=8788 TICK_HZ=30 MAX_PLAYERS=4 BUILD_DIR=./build/web-desktop npm run server:archero
 */

import os from 'node:os';
import { DedicatedServer } from './DedicatedServer';

function getLanAddresses(): string[] {
    const nets = os.networkInterfaces();
    const out: string[] = [];
    for (const name of Object.keys(nets)) {
        const list = nets[name] ?? [];
        for (const net of list) {
            if (net.family === 'IPv4' && !net.internal) {
                out.push(net.address);
            }
        }
    }
    return out;
}

async function main(): Promise<void> {
    const port = Number(process.env.PORT) || 8788;
    const host = process.env.HOST || '0.0.0.0';
    const tickHz = Number(process.env.TICK_HZ) || 30;
    const maxPlayersPerRoom = Number(process.env.MAX_PLAYERS) || 4;
    const buildDir = process.env.BUILD_DIR || undefined;

    const server = new DedicatedServer({
        host,
        port,
        tickHz,
        maxPlayersPerRoom,
        buildDir,
    });

    const info = await server.start();
    const health = server.getHealth();

    console.log('');
    console.log('Archero State-Sync v2 — Headless Node.js Dedicated Server');
    console.log(`  Mode:       ${health.headlessMode} (Empty GFX, CPU Realtime Bones, ${tickHz}Hz)`);
    console.log(`  WebSocket:  ws://localhost:${info.port}/  (optional ?room=squad-1)`);
    console.log(`  Health:     http://localhost:${info.port}/health`);
    for (const ip of getLanAddresses()) {
        console.log(`  LAN WS:     ws://${ip}:${info.port}/`);
    }
    console.log(`  Room Cap:   ${maxPlayersPerRoom} Co-op players / room`);
    console.log('');

    let shuttingDown = false;
    const gracefulShutdown = async (signal: string): Promise<void> => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\n[DedicatedServer] Received ${signal}, shutting down cleanly...`);
        try {
            await server.stop();
        } finally {
            process.exit(0);
        }
    };

    process.on('SIGINT', () => {
        void gracefulShutdown('SIGINT');
    });
    process.on('SIGTERM', () => {
        void gracefulShutdown('SIGTERM');
    });
}

if (require.main === module) {
    main().catch((err) => {
        console.error('[DedicatedServer] Fatal startup error:', err);
        process.exit(1);
    });
}
