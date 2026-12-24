'use strict';
// ============================================
// Private staging target — loopback-only HTTP server that serves a Change's
// staging worktree. It binds 127.0.0.1:0 (never a LAN/public interface) and
// is reached ONLY by the Chat Runner's authenticated preview proxy. Client
// HTML never contains this host or port.
// ============================================
const fs = require('fs');
const path = require('path');
const http = require('http');

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8',
    '.svg': 'image/svg+xml'
};

function resolveSafe(root, relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/');
    if (!clean || clean.includes('\0')) throw new Error('invalid path');
    const segments = clean.split('/');
    if (segments.some((part) => part === '..' || part === '.' || part === '.git')) throw new Error('invalid path');
    const rootResolved = path.resolve(root);
    const resolved = path.resolve(rootResolved, clean);
    if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) throw new Error('invalid path');
    return resolved;
}

function createStagingTargetServer() {
    const roots = new Map();
    let server = null;
    let starting = null;
    let port = null;

    function register(changeId, rootDir) {
        if (!changeId || !rootDir) throw new Error('staging target: register requires changeId and rootDir');
        roots.set(String(changeId), path.resolve(rootDir));
    }

    function handle(req, res) {
        try {
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, { 'Cache-Control': 'no-store' });
                res.end();
                return;
            }
            const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
            const match = pathname.match(/^\/changes\/([^/]+)\/(.*)$/);
            if (!match) {
                res.writeHead(404, { 'Cache-Control': 'no-store' });
                res.end('not found');
                return;
            }
            const changeId = decodeURIComponent(match[1]);
            const root = roots.get(changeId);
            if (!root) {
                res.writeHead(404, { 'Cache-Control': 'no-store' });
                res.end('target not registered');
                return;
            }
            let relPath = match[2].split('/').map(decodeURIComponent).join('/');
            if (!relPath || relPath.endsWith('/')) relPath += 'index.html';
            const filePath = resolveSafe(root, relPath);
            if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
                res.writeHead(404, { 'Cache-Control': 'no-store' });
                res.end('not found');
                return;
            }
            const body = fs.readFileSync(filePath);
            const ext = path.extname(filePath).toLowerCase();
            res.writeHead(200, {
                'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
                'Content-Length': body.length,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            });
            res.end(req.method === 'HEAD' ? undefined : body);
        } catch {
            res.writeHead(400, { 'Cache-Control': 'no-store' });
            res.end('bad request');
        }
    }

    async function ensureStarted() {
        if (port !== null) return { host: '127.0.0.1', port };
        if (starting) return starting;
        starting = new Promise((resolve, reject) => {
            server = http.createServer(handle);
            server.once('error', (err) => { starting = null; reject(err); });
            server.listen(0, '127.0.0.1', () => {
                port = server.address().port;
                resolve({ host: '127.0.0.1', port });
            });
        });
        return starting;
    }

    function urlFor(changeId, relPath = 'index.html') {
        if (port === null) throw new Error('staging target: not started');
        const segments = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent).join('/');
        return `http://127.0.0.1:${port}/changes/${encodeURIComponent(changeId)}/${segments}`;
    }

    async function close() {
        if (!server) return;
        await new Promise((resolve) => server.close(resolve));
        server = null;
        starting = null;
        port = null;
    }

    return { ensureStarted, register, urlFor, close, get port() { return port; } };
}

module.exports = { createStagingTargetServer };
