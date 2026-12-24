'use strict';
// HTTP seam for the M1 Change model. Server.js spreads this table into its
// routes object; the browser UI / preview pane and the chat model's tool seam
// call these same routes (no browser UI in this slice).
const { createChangeService, ChangeError } = require('./changes');
const { createStagingTargetServer } = require('./staging-target');
const runner = require('./runner');

module.exports = function createChangesRoutes({ requireAuth, json, readBody, log } = {}) {
    const service = createChangeService({
        log: typeof log === 'function' ? log : () => ({ info() {}, warn() {}, error() {}, debug() {} })
    });
    // Private loopback staging target: bound to 127.0.0.1:0, reachable only by
    // this server's authenticated preview proxy. Never sent to the client.
    const stagingTarget = createStagingTargetServer();

    async function handlePreviewProxy(req, res, { id, file }) {
        const authResult = requireAuth(req, res);
        if (!authResult) return;
        try {
            const target = await service.resolvePreviewTarget({
                user: authResult.user,
                dbInstance: authResult.dbInstance,
                changeId: id
            });
            let relPath;
            try { relPath = decodeURIComponent(file || 'index.html'); } catch {
                json(res, { error: 'Malformed preview path' }, 400, req);
                return;
            }
            const { port } = await stagingTarget.ensureStarted();
            stagingTarget.register(id, target.worktreePath);
            const encodedPath = relPath.replace(/\\/g, '/').split('/').filter(Boolean).map(encodeURIComponent).join('/');
            const upstreamUrl = `http://127.0.0.1:${port}/changes/${encodeURIComponent(id)}/${encodedPath}`;
            const upstream = await fetch(upstreamUrl, { redirect: 'manual' });
            const body = Buffer.from(await upstream.arrayBuffer());
            res.writeHead(upstream.status, {
                'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
                'Content-Length': body.length,
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
            });
            res.end(body);
        } catch (err) { fail(res, req, err); }
    }

    // Live updates ride the existing runner SSE: only a mounted runner has
    // attached views; the card also refreshes from the API response directly.
    function broadcastChange(change) {
        if (!change?.conversationId || !change?.owner?.userId) return;
        try {
            runner.peekRunner(change.owner.userId, change.conversationId)?.broadcast('change.updated', change);
        } catch {
            // Presentation fan-out only — the record is already durable.
        }
    }

    function fail(res, req, err) {
        const status = err instanceof ChangeError ? err.status : 500;
        json(res, { error: err?.message || 'Change request failed' }, status, req);
    }

    function query(req) {
        return new URL(req.url, `http://${req.headers?.host || 'localhost'}`).searchParams;
    }

    async function serveFile(res, req, result) {
        res.writeHead(200, {
            'Content-Type': result.contentType,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
        });
        res.end(result.content);
    }

    return {
        'POST /api/changes': async (req, res) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const body = await readBody(req);
                const change = await service.createChange({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    conversationId: typeof body.conversationId === 'string' ? body.conversationId : null,
                    request: body.request
                });
                broadcastChange(change);
                json(res, { change }, 201, req);
            } catch (err) { fail(res, req, err); }
        },

        'GET /api/changes': async (req, res) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const params = query(req);
                const changes = await service.listChanges({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    conversationId: params.get('conversationId') || null,
                    includeDiagnostics: params.get('diagnostics') === '1'
                });
                json(res, { changes }, 200, req);
            } catch (err) { fail(res, req, err); }
        },

        'GET /api/changes/:id': async (req, res, { id }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const change = await service.getChange({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    includeDiagnostics: query(req).get('diagnostics') === '1'
                });
                json(res, { change }, 200, req);
            } catch (err) { fail(res, req, err); }
        },

        'POST /api/changes/:id/refine': async (req, res, { id }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const body = await readBody(req);
                const change = await service.refineChange({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    request: body.request
                });
                broadcastChange(change);
                json(res, { change }, 200, req);
            } catch (err) { fail(res, req, err); }
        },

        'POST /api/changes/:id/apply': async (req, res, { id }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const body = await readBody(req);
                const result = await service.applyChange({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    by: typeof body.by === 'string' ? body.by : 'user'
                });
                broadcastChange(result.change);
                json(res, result, result.applied ? 200 : 409, req);
            } catch (err) { fail(res, req, err); }
        },

        'POST /api/changes/:id/revert': async (req, res, { id }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const body = await readBody(req);
                const result = await service.revertChange({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    by: typeof body.by === 'string' ? body.by : 'user'
                });
                broadcastChange(result.change);
                json(res, result, result.reverted ? 200 : 409, req);
            } catch (err) { fail(res, req, err); }
        },

        'GET /api/changes/:id/preview': async (req, res, { id }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            res.writeHead(302, {
                Location: `/api/changes/${encodeURIComponent(id)}/preview/`,
                'Cache-Control': 'no-store'
            });
            res.end();
        },

        // Authenticated same-origin preview: owner grant checked, private
        // staging target resolved server-side, proxied to 127.0.0.1. Relative
        // asset requests under /preview/ hit this same route.
        'GET /api/changes/:id/preview/:file': handlePreviewProxy,

        'GET /api/changes/:id/live/:file': async (req, res, { id, file }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const result = await service.readChangeFile({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    filePath: file,
                    live: true
                });
                await serveFile(res, req, result);
            } catch (err) { fail(res, req, err); }
        }
    };
};
