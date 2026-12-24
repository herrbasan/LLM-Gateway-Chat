'use strict';
// HTTP seam for the M1 Change model. Server.js spreads this table into its
// routes object; the browser UI / preview pane and the chat model's tool seam
// call these same routes (no browser UI in this slice).
const { createChangeService, ChangeError } = require('./changes');
const runner = require('./runner');

module.exports = function createChangesRoutes({ requireAuth, json, readBody, log } = {}) {
    const service = createChangeService({
        log: typeof log === 'function' ? log : () => ({ info() {}, warn() {}, error() {}, debug() {} })
    });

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

        'GET /api/changes/:id/preview/:file': async (req, res, { id, file }) => {
            const authResult = requireAuth(req, res);
            if (!authResult) return;
            try {
                const result = await service.readChangeFile({
                    user: authResult.user,
                    dbInstance: authResult.dbInstance,
                    changeId: id,
                    filePath: file
                });
                await serveFile(res, req, result);
            } catch (err) { fail(res, req, err); }
        },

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
