// ============================================
// changes.test.mjs — M1 Change state machine (server-side slice).
//   node --test server/changes.test.mjs
//
// Real git worktrees + real `ndb serve` + real backend check script.
// Covers: create/refine same identity, Apply, Revert, out-of-scope gate,
// failed-check gate, and durable ownership isolation.
// ============================================
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNdbClient } = require('./ndb-client');
const { createChangeService, ChangeError } = require('./changes');
const { createStagingTargetServer } = require('./staging-target');

const NDB_EXE = process.env.NDB_EXE || 'D:\\DEV\\nDB\\target\\release\\ndb.exe';
const USER = { id: 'user_m1', username: 'm1_user' };
const OTHER_USER = { id: 'user_other', username: 'other_user' };
const CONVERSATION = 'chat_m1';

let ndb;
let dbCounter = 0;
const tempRoots = [];

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startNdb() {
    if (!fs.existsSync(NDB_EXE)) throw new Error(`nDB binary not found: ${NDB_EXE}`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-changes-ndb-'));
    const root = path.join(dir, 'dbs');
    fs.mkdirSync(root, { recursive: true });
    const port = await freePort();
    let stderr = '';
    const child = spawn(
        NDB_EXE,
        ['serve', '--dir', root, '--db', 'chat_users=' + path.join(dir, 'chat_users'), '--bind', '127.0.0.1', '--port', String(port)],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    child.stdout.on('data', () => {});
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const client = createNdbClient(`http://127.0.0.1:${port}`);
    const deadline = Date.now() + 15000;
    let last = null;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`ndb serve exited: ${stderr.slice(-1000)}`);
        try {
            const health = await client.health();
            if (health?.ok) return { dir, child, client };
            last = new Error(JSON.stringify(health));
        } catch (err) {
            last = err;
        }
        await sleep(100);
    }
    throw new Error(`ndb serve never became healthy: ${last?.message}\n${stderr.slice(-1000)}`);
}

async function stopChild(child) {
    if (!child || child.exitCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    const timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5000);
    await exited;
    clearTimeout(timer);
}

function rmTemp(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
        // Windows can hold transient locks on git pack files; temp cleanup is best-effort.
    }
}

function makeTarget() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-change-target-'));
    tempRoots.push(root);
    return { root, service: createChangeService({ targetRoot: root }) };
}

async function freshDb() {
    const name = `chat_chg_${++dbCounter}`;
    await ndb.client.createDb(name, { format: 'ram' });
    return { dbName: name, dbInstance: { db: ndb.client.db(name) } };
}

function stagingPath(root, changeId, rel = '') {
    return path.join(root, 'staging', changeId, rel);
}

function readStaging(root, changeId, rel) {
    return fs.readFileSync(stagingPath(root, changeId, rel), 'utf8');
}

function readLive(root, rel = 'index.html') {
    return fs.readFileSync(path.join(root, 'repo', rel), 'utf8');
}

before(async () => {
    ndb = await startNdb();
});

after(async () => {
    if (!ndb) return;
    await stopChild(ndb.child);
    rmTemp(ndb.dir);
    for (const dir of tempRoots) rmTemp(dir);
});

test('a plain-language request creates ONE Change in a staging worktree; refinement keeps the same identity', async () => {
    const { root, service } = makeTarget();
    const { dbInstance } = await freshDb();

    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Hello from the sandbox"'
    });
    assert.match(created.id, /^chg_/);
    assert.equal(created.state, 'ready-to-apply');
    assert.equal(created.revision, 1);
    assert.equal(created.owner.userId, USER.id);
    assert.equal(created.conversationId, CONVERSATION);
    assert.equal(created.reported.outcome, 'succeeded');
    assert.equal(created.verified.ok, true);
    assert.equal(created.scope.ok, true);
    assert.deepEqual(created.scope.changed.map((c) => c.path), ['index.html']);
    assert.equal(created.checks[0].ok, true);
    assert.equal(created.preview.url, `/api/changes/${created.id}/preview/`);
    assert.equal(created.preview.liveUrl, `/api/changes/${created.id}/live/index.html`);
    assert.ok(!/^https?:\/\//.test(created.preview.url), 'preview URL is same-origin, never a host/port');
    assert.ok(!created.preview.url.includes('127.0.0.1') && !created.preview.url.includes('192.168.'));
    assert.equal(created.agentTask.state, 'watching');
    assert.equal(created.agentTask.target.host, 'local-sandbox');
    assert.ok(created.milestones.some((m) => m.key === 'building'));
    assert.ok(readStaging(root, created.id, 'index.html').includes('Hello from the sandbox'));
    assert.ok(readLive(root).includes('Hello from the demo app'), 'live demo is untouched until Apply');

    const refined = await service.refineChange({
        user: USER, dbInstance, changeId: created.id,
        request: 'Change the demo heading to "Hello after refinement"'
    });
    assert.equal(refined.id, created.id, 'refinement updates the SAME Change');
    assert.equal(refined.revision, 2);
    assert.equal(refined.agentTaskId, created.agentTaskId);
    assert.equal(refined.state, 'ready-to-apply');
    assert.equal(refined.reported.outcome, 'succeeded');
    assert.equal(refined.verified.ok, true);
    assert.ok(readStaging(root, refined.id, 'index.html').includes('Hello after refinement'));
    assert.ok(readLive(root).includes('Hello from the demo app'), 'live demo still untouched after refinement');
    assert.ok(refined.audit.some((entry) => entry.action === 'refined'));

    const docs = await dbInstance.db.findAll('_type', 'change');
    assert.equal(docs.length, 1, 'still exactly one durable Change record');
    assert.equal(docs[0].owner.userId, USER.id);
});

test('Apply promotes staging to the live demo, and Revert restores the prior version', async () => {
    const { root, service } = makeTarget();
    const { dbInstance } = await freshDb();

    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Promoted heading"'
    });
    const applied = await service.applyChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(applied.applied, true);
    assert.equal(applied.change.state, 'applied');
    assert.equal(applied.change.reported.outcome, 'succeeded');
    assert.equal(applied.change.verified.ok, true);
    assert.ok(applied.change.apply.commit);
    assert.equal(applied.change.apply.verified.ok, true);
    assert.equal(applied.change.agentTask.state, 'terminal');
    assert.ok(readLive(root).includes('Promoted heading'), 'live demo carries the applied change');

    const stagingFile = await service.readChangeFile({ user: USER, dbInstance, changeId: created.id, filePath: 'index.html' });
    const liveFile = await service.readChangeFile({ user: USER, dbInstance, changeId: created.id, filePath: 'index.html', live: true });
    assert.match(stagingFile.content.toString(), /Promoted heading/);
    assert.match(liveFile.content.toString(), /Promoted heading/);
    assert.equal(stagingFile.contentType, 'text/html; charset=utf-8');

    const reverted = await service.revertChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(reverted.reverted, true);
    assert.equal(reverted.change.state, 'reverted');
    assert.equal(reverted.change.revert.verified.ok, true);
    assert.equal(reverted.change.revert.verified.restoredBase, true);
    assert.ok(readLive(root).includes('Hello from the demo app'), 'live demo restored to the prior version');
    assert.ok(reverted.change.audit.some((entry) => entry.action === 'reverted'));

    const liveAfterRevert = await service.readLiveFile({ filePath: 'index.html' });
    assert.match(liveAfterRevert.content.toString(), /Hello from the demo app/);
});

test('an out-of-scope edit blocks Apply with a plain-language reason and leaves live untouched', async () => {
    const { root, service } = makeTarget();
    const { dbInstance } = await freshDb();

    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Should not go live"'
    });
    fs.writeFileSync(stagingPath(root, created.id, 'deploy.config.json'), '{"target":"changed","public":true}\n');

    const refused = await service.applyChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(refused.applied, false);
    assert.equal(refused.change.state, 'blocked');
    assert.equal(refused.change.attention.kind, 'out-of-scope');
    assert.equal(refused.change.attention.decision, 'fix-needed');
    assert.match(refused.change.attention.label, /Apply blocked/i);
    assert.match(refused.reason, /outside the agreed scope/i);
    assert.match(refused.reason, /deploy\.config\.json/);
    assert.equal(refused.change.verified.ok, false);
    assert.deepEqual(refused.change.scope.outOfScope, ['deploy.config.json']);
    assert.ok(readLive(root).includes('Hello from the demo app'), 'nothing was promoted');
    assert.ok(refused.change.audit.some((entry) => entry.action === 'apply-refused'));
});

test('a failed backend check blocks Apply even when the worker reported success; reported and verified stay distinct', async () => {
    const { root, service } = makeTarget();
    const { dbInstance } = await freshDb();

    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Reported as done"'
    });
    assert.equal(created.reported.outcome, 'succeeded');
    const indexFile = stagingPath(root, created.id, 'index.html');
    fs.writeFileSync(indexFile, fs.readFileSync(indexFile, 'utf8').replace('<main id="app">', '<main>'));

    const refused = await service.applyChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(refused.applied, false);
    assert.equal(refused.change.state, 'blocked');
    assert.equal(refused.change.attention.kind, 'check-failed');
    assert.match(refused.reason, /app root element/i);
    assert.match(refused.reason, /Nothing was promoted/i);
    assert.equal(refused.change.reported.outcome, 'succeeded', 'reported success is preserved as reported');
    assert.equal(refused.change.verified.ok, false, 'backend verification is the gate and stayed distinct');
    assert.equal(refused.change.checks[0].ok, false);
    assert.ok(readLive(root).includes('Hello from the demo app'), 'nothing was promoted');
});

test('ownership is enforced: another user cannot read, apply, or revert the Change', async () => {
    const { service } = makeTarget();
    const { dbInstance } = await freshDb();
    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Owned by one user"'
    });
    await assert.rejects(
        service.getChange({ user: OTHER_USER, dbInstance, changeId: created.id }),
        (err) => err instanceof ChangeError && err.status === 404
    );
    await assert.rejects(
        service.applyChange({ user: OTHER_USER, dbInstance, changeId: created.id }),
        (err) => err instanceof ChangeError && err.status === 404
    );
    await assert.rejects(
        service.resolvePreviewTarget({ user: OTHER_USER, dbInstance, changeId: created.id }),
        (err) => err instanceof ChangeError && err.status === 404,
        'cross-owner preview grant is denied'
    );
});

test('private staging target binds loopback only and serves root HTML plus relative assets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-staging-target-'));
    tempRoots.push(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><link rel="stylesheet" href="styles.css"><h1 id="heading">Hi</h1><script src="app.js"></script>');
    fs.writeFileSync(path.join(dir, 'styles.css'), 'body { background: #f5f7fb; }');
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("demo");');
    const target = createStagingTargetServer();
    try {
        const bind = await target.ensureStarted();
        assert.equal(bind.host, '127.0.0.1', 'staging target binds loopback only');
        target.register('chg_test', dir);
        const root = await fetch(`http://127.0.0.1:${bind.port}/changes/chg_test/index.html`);
        assert.equal(root.status, 200);
        assert.match(root.headers.get('content-type'), /text\/html/);
        const html = await root.text();
        assert.match(html, /href="styles\.css"/);
        assert.ok(!/https?:\/\//.test(html), 'staging HTML carries no host');
        const css = await fetch(`http://127.0.0.1:${bind.port}/changes/chg_test/styles.css`);
        assert.equal(css.status, 200);
        assert.match(css.headers.get('content-type'), /text\/css/);
        const js = await fetch(`http://127.0.0.1:${bind.port}/changes/chg_test/app.js`);
        assert.equal(js.status, 200);
        assert.match(js.headers.get('content-type'), /javascript/);
        const traversal = await fetch(`http://127.0.0.1:${bind.port}/changes/chg_test/..%2F..%2Fetc%2Fpasswd`);
        assert.notEqual(traversal.status, 200, 'path traversal is refused');
        const unknown = await fetch(`http://127.0.0.1:${bind.port}/changes/other_change/index.html`);
        assert.equal(unknown.status, 404);
    } finally {
        await target.close();
    }
});

test('attention is durable server state: survives a reload and clears on server-observed resolution', async () => {
    const { service } = makeTarget();
    const { dbInstance } = await freshDb();
    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Change the demo heading to "Attention state"'
    });
    assert.equal(created.attention.kind, 'preview-ready');
    assert.equal(created.attention.label, 'Preview ready');
    assert.equal(created.attention.decision, 'preview-ready');
    assert.deepEqual(created.attention.action, { kind: 'preview', label: 'Open staging preview' });

    const reloaded = await service.getChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(reloaded.attention.kind, 'preview-ready', 'unresolved attention survives a fresh read/reload');

    const refined = await service.refineChange({
        user: USER, dbInstance, changeId: created.id,
        request: 'Change the demo heading to "Attention after refine"'
    });
    assert.equal(refined.revision, 2);
    assert.equal(refined.attention.kind, 'preview-ready');

    const applied = await service.applyChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(applied.applied, true);
    assert.equal(applied.change.attention, null, 'server-observed Apply clears attention');
    const afterApply = await service.getChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(afterApply.attention, null);

    const reverted = await service.revertChange({ user: USER, dbInstance, changeId: created.id });
    assert.equal(reverted.reverted, true);
    assert.equal(reverted.change.attention, null);
});

test('an unrecognized request still creates the Change but blocks with a plain-language decision', async () => {
    const { service } = makeTarget();
    const { dbInstance } = await freshDb();
    const created = await service.createChange({
        user: USER, dbInstance, conversationId: CONVERSATION,
        request: 'Please make it nicer somehow'
    });
    assert.equal(created.state, 'blocked');
    assert.equal(created.attention.kind, 'needs-decision');
    assert.match(created.attention.message, /could not tell which part of the demo page to change/i);
    assert.equal(created.reported.outcome, 'blocked');
});
