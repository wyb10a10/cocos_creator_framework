#!/usr/bin/env node
/**
 * Zero-dependency local HTTP preview server for the 3-Pane Archero State-Sync Sandbox.
 * Serves `preview/` on 0.0.0.0 with configurable PORT (default 8787) and automatic port fallback.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PREVIEW_ROOT = path.resolve(__dirname);
const REPO_ROOT = path.resolve(__dirname, '..');

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.map': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
};

function resolveSafeFilePath(urlPath) {
    const cleanUrl = (urlPath || '/').split('?')[0].split('#')[0];
    let relPath = decodeURIComponent(cleanUrl);
    if (relPath === '/' || relPath === '') {
        relPath = '/index.html';
    }
    const candidate = path.resolve(PREVIEW_ROOT, '.' + relPath);
    if (!candidate.startsWith(PREVIEW_ROOT + path.sep) && candidate !== PREVIEW_ROOT) {
        return null;
    }
    return candidate;
}

function createPreviewServer() {
    return http.createServer((req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Method Not Allowed');
            return;
        }

        const filePath = resolveSafeFilePath(req.url || '/');
        if (!filePath) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Forbidden');
            return;
        }

        fs.stat(filePath, (err, stat) => {
            if (err || !stat.isFile()) {
                res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end(`Not Found: ${req.url}`);
                return;
            }

            const ext = path.extname(filePath).toLowerCase();
            const contentType = MIME_TYPES[ext] || 'application/octet-stream';
            res.writeHead(200, {
                'Content-Type': contentType,
                'Content-Length': stat.size,
                'Cache-Control': 'no-store',
            });

            if (req.method === 'HEAD') {
                res.end();
                return;
            }

            const stream = fs.createReadStream(filePath);
            stream.on('error', () => {
                if (!res.headersSent) {
                    res.writeHead(500);
                }
                res.end();
            });
            stream.pipe(res);
        });
    });
}

function getLanAddresses() {
    const nets = os.networkInterfaces();
    const out = [];
    for (const name of Object.keys(nets)) {
        const list = nets[name] || [];
        for (const net of list) {
            if (net.family === 'IPv4' && !net.internal) {
                out.push(net.address);
            }
        }
    }
    return out;
}

function startPreviewServer(preferredPort = Number(process.env.PORT) || 8787, host = '0.0.0.0') {
    return new Promise((resolve, reject) => {
        const server = createPreviewServer();
        let port = preferredPort;
        let attempts = 0;

        const onError = (err) => {
            if (err && err.code === 'EADDRINUSE' && attempts < 10) {
                attempts++;
                port++;
                server.listen(port, host);
                return;
            }
            reject(err);
        };

        server.on('error', onError);
        server.once('listening', () => {
            server.off('error', onError);
            const addr = server.address();
            const boundPort = typeof addr === 'object' && addr ? addr.port : port;
            resolve({ server, port: boundPort, host });
        });

        server.listen(port, host);
    });
}

if (require.main === module) {
    const withDedicatedServer = process.argv.includes('--with-server');
    let dedicatedChild = null;

    if (withDedicatedServer) {
        const registerCc = path.join(REPO_ROOT, 'temp', 'test-dist', 'tests', 'mocks', 'register-cc.js');
        const serverEntry = path.join(REPO_ROOT, 'temp', 'test-dist', 'server', 'start-archero-server.js');
        if (!fs.existsSync(serverEntry)) {
            console.error('Dedicated server build output missing. Run "npm run build:server" first.');
            process.exit(1);
        }
        dedicatedChild = spawn(
            process.execPath,
            ['--require', registerCc, serverEntry],
            { cwd: REPO_ROOT, stdio: 'inherit' }
        );
        dedicatedChild.on('exit', (code) => {
            if (code && code !== 0) {
                console.error(`[demo:live] Dedicated server exited with code ${code}`);
            }
        });
    }

    startPreviewServer()
        .then(({ server, port }) => {
            const bundlePath = path.join(PREVIEW_ROOT, 'dist', 'archero-sandbox.js');
            const bundleHint = fs.existsSync(bundlePath)
                ? `(${(fs.statSync(bundlePath).size / 1024).toFixed(1)} KB bundle ready)`
                : '(WARNING: run "npm run build:demo" to build preview/dist/archero-sandbox.js)';
            console.log('');
            console.log('Archero State-Sync v2 — Live Multiplayer Sandbox');
            console.log(`  Local:   http://localhost:${port}/`);
            for (const ip of getLanAddresses()) {
                console.log(`  Network: http://${ip}:${port}/`);
            }
            console.log(`  Bundle:  ${bundleHint}`);
            if (withDedicatedServer) {
                console.log(`  Co-op:   Switch header mode to "Live Dedicated Server (WebSocket Co-op)" (ws://localhost:${process.env.WS_PORT || 8788})`);
            }
            console.log('');

            const shutdown = () => {
                if (dedicatedChild && !dedicatedChild.killed) {
                    dedicatedChild.kill('SIGTERM');
                }
                server.close(() => process.exit(0));
            };
            process.on('SIGINT', shutdown);
            process.on('SIGTERM', shutdown);
        })
        .catch((err) => {
            if (dedicatedChild && !dedicatedChild.killed) {
                dedicatedChild.kill('SIGTERM');
            }
            console.error('Failed to start preview server:', err);
            process.exit(1);
        });
}

module.exports = { createPreviewServer, startPreviewServer };
