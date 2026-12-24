'use strict';
// ============================================
// M1 Changes — one staged work order for the isolated demo web app.
//
// A Change is a durable record in the owning user's database. Ownership is
// the same shape the durable agent-task receiver uses ({ userId, username } +
// conversationId), and each Change carries an agent-task-compatible projection
// (`agentTask`) so the existing delegation vocabulary/indicator can show it.
//
// staging = a real git worktree of the local demo repo; live = the repo's
// main working tree. Apply is gated by a FRESH deterministic verification
// (changed-file scope + backend check), never by the worker's reported result.
// Revert promotes a revert commit and proves the tree matches the prior base.
// ============================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const CHANGE_TYPE = 'change';
const LOCAL_TASK_HOST = 'local-sandbox';
const DEMO_SUBJECT = Object.freeze({ kind: 'demo-app', id: 'demo', label: 'Demo web app' });
const DEMO_SCOPE = Object.freeze(['index.html', 'styles.css']);
const TEMPLATE_DIR = path.join(__dirname, 'change-demo');
const DEFAULT_TARGET_ROOT = path.join(__dirname, 'data', 'change-demo');

const MILESTONE_LABELS = {
    understanding: 'Understood the request',
    building: 'Building the change in an isolated staging copy',
    checking: 'Checking the staged app',
    'ready-to-apply': 'Ready to try and apply — checks passed and the changed files are inside the agreed scope',
    blocked: 'Blocked — needs attention',
    applied: 'Applied — the live demo now includes this change',
    reverted: 'Reverted — the live demo is back to the previous version'
};

const CHECK_REASONS = {
    MISSING_INDEX: 'The demo page is missing, so the backend check failed.',
    MISSING_APP_ROOT: 'The demo page lost its app root element, so the backend check failed.',
    MISSING_HEADING: 'The demo page no longer has its main heading, so the backend check failed.',
    EMPTY_HEADING: 'The demo page heading is empty, so the backend check failed.',
    MISSING_SCRIPT: 'The demo page no longer loads its app script, so the backend check failed.',
    MISSING_STYLES: 'The demo page is missing its stylesheet, so the backend check failed.'
};

const CONTENT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.md': 'text/markdown; charset=utf-8'
};

const GIT_ENV = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'LLM Gateway Chat',
    GIT_AUTHOR_EMAIL: 'chat@local',
    GIT_COMMITTER_NAME: 'LLM Gateway Chat',
    GIT_COMMITTER_EMAIL: 'chat@local'
};

class ChangeError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.name = 'ChangeError';
        this.status = status;
    }
}

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const truncate = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);

function git(args, cwd, { allowFail = false } = {}) {
    const r = spawnSync('git', args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, ...GIT_ENV }
    });
    if (r.error) throw new Error(`git ${args.join(' ')}: ${r.error.message}`);
    if (r.status !== 0 && !allowFail) {
        throw new Error(`git ${args.join(' ')} failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim()}`);
    }
    return r;
}

function copyTree(fromDir, toDir) {
    fs.mkdirSync(toDir, { recursive: true });
    for (const entry of fs.readdirSync(fromDir, { withFileTypes: true })) {
        const from = path.join(fromDir, entry.name);
        const to = path.join(toDir, entry.name);
        if (entry.isDirectory()) copyTree(from, to);
        else fs.copyFileSync(from, to);
    }
}

function ensureLiveRepo(targetRoot) {
    const repo = path.join(targetRoot, 'repo');
    if (fs.existsSync(path.join(repo, '.git'))) return repo;
    if (!fs.existsSync(TEMPLATE_DIR)) throw new Error(`changes: demo template missing at ${TEMPLATE_DIR}`);
    fs.mkdirSync(targetRoot, { recursive: true });
    copyTree(TEMPLATE_DIR, repo);
    git(['init', '-b', 'main'], repo);
    git(['config', 'user.name', 'LLM Gateway Chat'], repo);
    git(['config', 'user.email', 'chat@local'], repo);
    git(['add', '-A'], repo);
    git(['commit', '-m', 'Initial demo app'], repo);
    return repo;
}

function scopeMatch(relPath, patterns) {
    return patterns.some((pattern) => {
        if (pattern === relPath) return true;
        if (pattern.endsWith('/**')) return relPath.startsWith(pattern.slice(0, -2));
        if (pattern.includes('*')) {
            const escaped = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
            return new RegExp(`^${escaped}$`).test(relPath);
        }
        return false;
    });
}

function scopeSummary(changed, outOfScope) {
    if (!changed.length) return 'No files have changed yet.';
    const inside = changed.length - outOfScope.length;
    if (outOfScope.length) {
        const outsideText = `${outOfScope.length} file${outOfScope.length === 1 ? '' : 's'} edited outside the agreed scope: ${outOfScope.join(', ')}.`;
        return inside
            ? `${outsideText} ${inside} file${inside === 1 ? '' : 's'} stayed inside the agreed scope.`
            : outsideText;
    }
    return `${changed.length} file${changed.length === 1 ? '' : 's'} changed inside the agreed scope: ${changed.map((c) => c.path).join(', ')}.`;
}

function computeScope(worktree, baseCommit, declaredScope) {
    const byPath = new Map();
    const diff = git(['diff', '--name-status', '--no-renames', baseCommit], worktree);
    for (const line of diff.stdout.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [code, ...rest] = line.split('\t');
        const rel = rest.join('\t');
        if (!rel) continue;
        byPath.set(rel, code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified');
    }
    const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], worktree);
    for (const rel of untracked.stdout.split('\0')) {
        if (rel) byPath.set(rel, 'added');
    }
    const changed = [...byPath.entries()]
        .map(([rel, status]) => ({ path: rel, status }))
        .sort((a, b) => a.path.localeCompare(b.path));
    const outOfScope = changed.map((c) => c.path).filter((rel) => !scopeMatch(rel, declaredScope));
    return {
        declared: [...declaredScope],
        changed,
        outOfScope,
        ok: outOfScope.length === 0,
        summary: scopeSummary(changed, outOfScope)
    };
}

function runDemoCheck(cwd, diagnostics, at, label) {
    const r = spawnSync(process.execPath, ['check.mjs'], {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000
    });
    const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
    const exitCode = r.status === null ? -1 : r.status;
    diagnostics.push({
        at,
        kind: 'check',
        label,
        command: 'node check.mjs',
        exitCode,
        output: truncate(output, 2000),
        ...(r.error ? { error: r.error.message } : {})
    });
    return { ok: exitCode === 0, output, exitCode };
}

function translateCheckFailure(output) {
    for (const [code, reason] of Object.entries(CHECK_REASONS)) {
        if (new RegExp(`\\b${code}\\b`).test(output)) return reason;
    }
    return 'The backend check failed, so nothing was promoted.';
}

function escapeHtml(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cleanValue(raw) {
    const value = String(raw).trim().replace(/^["“']|["”']$/g, '').replace(/[.!?]+$/, '').trim();
    return value || null;
}

function extractHeading(text) {
    const quoted = text.match(/["“]([^"”\n]{1,200})["”]/);
    if (quoted && /\b(?:heading|title|greeting|headline)\b/i.test(text)) return quoted[1].trim();
    const direct = text.match(/\b(?:heading|title|greeting|headline)\b\s*(?:to|as|:)\s*(.+)$/i);
    if (direct) return cleanValue(direct[1]);
    const verb = text.match(/\b(?:change|set|make|update)\b.*?\b(?:heading|title|greeting|headline)\b\s+(?:to|as)\s+(.+)$/i);
    return verb ? cleanValue(verb[1]) : null;
}

function extractBackground(text) {
    const m = text.match(/\bbackground(?:\s+colou?r)?\b\s*(?:to|=|:)?\s*(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})\b/i);
    return m ? m[1] : null;
}

function parseEditRequest(request) {
    const text = String(request || '').trim();
    if (!text) return [];
    const ops = [];
    const heading = extractHeading(text);
    if (heading) ops.push({ kind: 'heading', value: heading });
    const background = extractBackground(text);
    if (background) ops.push({ kind: 'background', value: background });
    return ops;
}

function applyEditOps(worktree, ops, diagnostics, at) {
    const summaries = [];
    const changed = [];
    for (const op of ops) {
        if (op.kind === 'heading') {
            const file = path.join(worktree, 'index.html');
            const before = fs.readFileSync(file, 'utf8');
            const re = /(<h1[^>]*\bid=["']heading["'][^>]*>)[\s\S]*?(<\/h1>)/;
            if (!re.test(before)) {
                throw new ChangeError('The demo page is missing its main heading, so I could not apply that change.', 409);
            }
            fs.writeFileSync(file, before.replace(re, `$1${escapeHtml(op.value)}$2`));
            const summary = `Changed the heading to "${op.value}".`;
            diagnostics.push({ at, kind: 'edit', file: 'index.html', summary });
            summaries.push(`Updated the heading to "${op.value}"`);
            changed.push('index.html');
        } else if (op.kind === 'background') {
            const file = path.join(worktree, 'styles.css');
            const before = fs.readFileSync(file, 'utf8');
            const re = /(--demo-bg:\s*)[^;]+;/;
            if (!re.test(before)) {
                throw new ChangeError('The demo page is missing its background setting, so I could not apply that change.', 409);
            }
            fs.writeFileSync(file, before.replace(re, `$1${op.value};`));
            const summary = `Changed the background to ${op.value}.`;
            diagnostics.push({ at, kind: 'edit', file: 'styles.css', summary });
            summaries.push(`Updated the background to ${op.value}`);
            changed.push('styles.css');
        }
    }
    return { summary: `${summaries.join(' ')}.`, changed };
}

function addMilestone(doc, key, at, detail = null) {
    const entry = { key, label: MILESTONE_LABELS[key], at, ...(detail ? { detail } : {}) };
    doc.milestone = entry;
    if (!Array.isArray(doc.milestones)) doc.milestones = [];
    doc.milestones.push(entry);
}

function verifyStaging(doc, worktree, diagnostics, at) {
    const scope = computeScope(worktree, doc.staging.baseCommit, doc.declaredScope);
    const run = runDemoCheck(worktree, diagnostics, at, 'staged app');
    const check = {
        name: 'demo-app-check',
        label: 'The staged demo page is valid and loads its stylesheet and script',
        ok: run.ok,
        reason: run.ok ? 'Passed.' : translateCheckFailure(run.output)
    };
    const checks = [check];
    const ok = scope.ok && check.ok;
    return {
        ok,
        at,
        revision: doc.revision,
        scope,
        checks,
        summary: ok
            ? 'Backend checks passed and every changed file is inside the agreed scope.'
            : (!scope.ok ? scope.summary : check.reason)
    };
}

function agentTaskIdFor(userId, conversationId, changeId) {
    const digest = crypto.createHash('sha256').update(`${userId}:${conversationId || ''}:${changeId}`).digest('hex');
    return `atask_${digest.slice(0, 32)}`;
}

function buildAgentTaskProjection(doc, at) {
    const terminal = doc.state === 'applied' || doc.state === 'reverted';
    const blocked = doc.state === 'blocked';
    return {
        id: doc.agentTaskId,
        owner: clone(doc.owner),
        conversationId: doc.conversationId,
        changeId: doc.id,
        target: { host: LOCAL_TASK_HOST, session: doc.id, chat: doc.conversationId || '', pendingId: null, turnId: null },
        state: terminal ? 'terminal' : 'watching',
        status: terminal ? 'complete' : blocked ? 'waiting-input' : 'running',
        observed: terminal ? 'complete' : 'active',
        terminalState: terminal ? 'complete' : null,
        outcome: terminal ? 'unknown' : null,
        lastProgressAt: at,
        updatedAt: at
    };
}

function agentTaskSummary(doc) {
    const task = doc.agentTask || {};
    return {
        id: task.id || doc.agentTaskId,
        owner: clone(doc.owner),
        conversationId: doc.conversationId,
        changeId: doc.id,
        state: task.state || 'watching',
        status: task.status || 'running',
        target: clone(task.target || { host: LOCAL_TASK_HOST, session: doc.id, chat: doc.conversationId || '' })
    };
}

function nextActionFor(doc) {
    if (doc.state === 'ready-to-apply') return { label: 'Apply Change', kind: 'apply' };
    if (doc.state === 'blocked') {
        if (doc.attention?.kind === 'needs-decision') return { label: 'Tell me what to change on the demo page', kind: 'refine' };
        if (doc.attention?.kind === 'out-of-scope') return { label: 'Remove the out-of-scope edit or ask for an allowed change, then try Apply again', kind: 'fix' };
        return { label: 'Fix the failing check or ask for another refinement, then try Apply again', kind: 'fix' };
    }
    if (doc.state === 'applied') return { label: 'Revert to the previous version', kind: 'revert' };
    if (doc.state === 'reverted') return null;
    return null;
}

function toPublicChange(doc, { includeDiagnostics = false } = {}) {
    const diagnostics = Array.isArray(doc.diagnostics) ? doc.diagnostics : [];
    const publicChange = {
        id: doc.id,
        owner: clone(doc.owner),
        conversationId: doc.conversationId,
        title: doc.originalIntent || doc.intent,
        subject: clone(doc.subject),
        intent: doc.intent,
        originalIntent: doc.originalIntent,
        requests: clone(doc.requests || []),
        state: doc.state,
        stateLabel: doc.milestone?.label || doc.state,
        milestone: clone(doc.milestone),
        milestones: clone(doc.milestones || []),
        nextAction: nextActionFor(doc),
        declaredScope: [...doc.declaredScope],
        scope: clone(doc.scope || null),
        checks: clone(doc.checks || null),
        reported: clone(doc.reported || null),
        verified: clone(doc.verified || null),
        attention: clone(doc.attention || null),
        preview: {
            url: `/api/changes/${doc.id}/preview/`,
            liveUrl: `/api/changes/${doc.id}/live/index.html`,
            revision: doc.revision
        },
        apply: doc.apply ? {
            commit: doc.apply.commit,
            appliedAt: doc.apply.appliedAt,
            verified: clone(doc.apply.verified || null)
        } : null,
        revert: doc.revert ? {
            commit: doc.revert.commit,
            revertedAt: doc.revert.revertedAt,
            restoredCommit: doc.revert.restoredCommit,
            verified: clone(doc.revert.verified || null)
        } : null,
        revision: doc.revision,
        agentTaskId: doc.agentTaskId,
        agentTask: agentTaskSummary(doc),
        audit: clone(doc.audit || []),
        diagnosticsCount: diagnostics.length,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
    };
    if (includeDiagnostics) publicChange.diagnostics = clone(diagnostics);
    return publicChange;
}

async function loadChangeDoc(db, changeId) {
    if (typeof changeId !== 'string' || !changeId.startsWith('chg_')) {
        throw new ChangeError('Change not found.', 404);
    }
    const { results } = await db.find('id', changeId);
    return (results || []).find((d) => d._type === CHANGE_TYPE) || null;
}

async function loadOwnedChange(db, user, changeId) {
    const doc = await loadChangeDoc(db, changeId);
    if (!doc || doc.owner?.userId !== user.id) throw new ChangeError('Change not found.', 404);
    return doc;
}

async function saveChange(db, doc, at) {
    doc.updatedAt = at;
    doc.agentTask = buildAgentTaskProjection(doc, at);
    const ops = [];
    for (const [key, value] of Object.entries(doc)) {
        if (key === '_id' || key === '_seq' || key === '_type' || key === 'id') continue;
        ops.push({ op: 'set', path: key, value: clone(value) });
    }
    await db.patch(doc._id, ops);
}

function createChangeService(options = {}) {
    const targetRoot = options.targetRoot || process.env.CHAT_CHANGE_TARGET_ROOT || DEFAULT_TARGET_ROOT;
    const now = options.now || (() => new Date().toISOString());
    const log = options.log || (() => ({ info() {}, warn() {}, error() {}, debug() {} }));
    const locks = new Map();

    function withLock(changeId, fn) {
        const previous = locks.get(changeId) || Promise.resolve();
        const run = previous.then(fn);
        const settled = run.then(() => {}, () => {});
        const tail = settled.finally(() => {
            if (locks.get(changeId) === tail) locks.delete(changeId);
        });
        locks.set(changeId, tail);
        return run;
    }

    function addAudit(doc, at, action, by, detail = null) {
        if (!Array.isArray(doc.audit)) doc.audit = [];
        doc.audit.push({ at, action, by: by || 'user', ...(detail ? { detail } : {}) });
    }

    function stagingWorktreePath(changeId) {
        return path.join(targetRoot, 'staging', changeId);
    }

    async function evaluateAndPersist(doc, worktree, at) {
        const verified = verifyStaging(doc, worktree, doc.diagnostics, at);
        doc.scope = verified.scope;
        doc.checks = verified.checks;
        doc.verified = verified;
        if (!verified.ok) {
            doc.state = 'blocked';
            const kind = verified.scope.ok ? 'check-failed' : 'out-of-scope';
            const message = verified.scope.ok
                ? `${verified.checks[0].reason} Nothing was promoted.`
                : `${verified.scope.summary} Apply is blocked until the edit is removed or the change stays inside the agreed scope.`;
            doc.attention = {
                kind,
                decision: 'fix-needed',
                label: kind === 'out-of-scope' ? 'Apply blocked — out-of-scope edit' : 'Apply blocked — check failed',
                message,
                action: { kind: 'refine', label: 'Ask for a refinement' },
                nextAction: nextActionFor({ state: 'blocked', attention: { kind } })?.label || null
            };
            addMilestone(doc, 'blocked', at, message);
        } else {
            doc.state = 'ready-to-apply';
            doc.attention = {
                kind: 'preview-ready',
                decision: 'preview-ready',
                label: 'Preview ready',
                message: 'The staged demo is ready to try. Review it, then Apply when you are happy.',
                action: { kind: 'preview', label: 'Open staging preview' },
                nextAction: 'Open staging preview, then Apply Change'
            };
            addMilestone(doc, 'ready-to-apply', at, verified.summary);
        }
        return verified;
    }

    async function createChange({ user, dbInstance, conversationId = null, request, subject = DEMO_SUBJECT } = {}) {
        if (!user?.id) throw new ChangeError('createChange: user required', 400);
        const db = dbInstance?.db;
        if (!db) throw new ChangeError('createChange: dbInstance required', 400);
        if (typeof request !== 'string' || !request.trim()) throw new ChangeError('A plain-language request is required.', 400);
        const at = now();
        const changeId = `chg_${crypto.randomBytes(12).toString('hex')}`;
        const repo = ensureLiveRepo(targetRoot);
        const baseCommit = git(['rev-parse', 'HEAD'], repo).stdout.trim();
        const branch = `change/${changeId}`;
        const worktree = stagingWorktreePath(changeId);
        fs.mkdirSync(path.dirname(worktree), { recursive: true });
        git(['worktree', 'add', '-b', branch, worktree, baseCommit], repo);

        const doc = {
            _type: CHANGE_TYPE,
            id: changeId,
            owner: { userId: user.id, username: user.username || null },
            conversationId: conversationId || '',
            agentTaskId: agentTaskIdFor(user.id, conversationId, changeId),
            subject: clone(subject),
            intent: request.trim(),
            originalIntent: request.trim(),
            requests: [{ revision: 1, text: request.trim(), at, kind: 'create' }],
            declaredScope: [...DEMO_SCOPE],
            state: 'building',
            milestone: null,
            milestones: [],
            revision: 1,
            staging: { branch, worktreePath: worktree, baseCommit },
            live: { repoPath: repo, branch: 'main', headAtCreate: baseCommit },
            reported: null,
            verified: null,
            scope: null,
            checks: null,
            attention: null,
            apply: null,
            revert: null,
            diagnostics: [],
            audit: [],
            createdAt: at,
            updatedAt: at
        };
        addMilestone(doc, 'understanding', at, `Request: ${doc.intent}`);
        addMilestone(doc, 'building', at, 'Created an isolated staging copy of the demo app.');
        addAudit(doc, at, 'created', 'user', { request: doc.intent });

        const ops = parseEditRequest(doc.intent);
        if (!ops.length) {
            doc.reported = { outcome: 'blocked', summary: 'I could not tell which part of the demo page to change.', at, revision: doc.revision };
            doc.state = 'blocked';
            doc.attention = {
                kind: 'needs-decision',
                decision: 'input-needed',
                label: 'Answer needed',
                message: 'I could not tell which part of the demo page to change. Ask for a new heading or background colour.',
                action: { kind: 'refine', label: 'Tell me what to change' },
                nextAction: 'Tell me what to change on the demo page'
            };
            addMilestone(doc, 'blocked', at, doc.attention.message);
        } else {
            try {
                const executed = applyEditOps(worktree, ops, doc.diagnostics, at);
                doc.reported = { outcome: 'succeeded', summary: executed.summary, at, revision: doc.revision, files: executed.changed };
                addMilestone(doc, 'checking', at);
                await evaluateAndPersist(doc, worktree, at);
            } catch (err) {
                if (!(err instanceof ChangeError)) throw err;
                doc.reported = { outcome: 'failed', summary: err.message, at, revision: doc.revision };
                doc.state = 'blocked';
                doc.attention = {
                    kind: 'needs-decision',
                    decision: 'input-needed',
                    label: 'Answer needed',
                    message: err.message,
                    action: { kind: 'refine', label: 'Tell me what to change' },
                    nextAction: 'Ask for a different change to the demo page'
                };
                addMilestone(doc, 'blocked', at, err.message);
            }
        }

        await db.insert(doc);
        const inserted = await loadOwnedChange(db, user, changeId);
        await saveChange(db, inserted, now());
        log().info('change created', { changeId, chatId: doc.conversationId, state: inserted.state, revision: inserted.revision }, 'Changes');
        return toPublicChange(inserted);
    }

    // One refinement updates the SAME Change (same id, branch, worktree, agentTaskId).
    async function refineChange({ user, dbInstance, changeId, request } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('refineChange: user and dbInstance required', 400);
        if (typeof request !== 'string' || !request.trim()) throw new ChangeError('A refinement request is required.', 400);
        return withLock(changeId, async () => {
            const doc = await loadOwnedChange(db, user, changeId);
            if (doc.state === 'applied') {
                throw new ChangeError('This change is already live. Revert it before refining it.', 409);
            }
            if (doc.state === 'reverted') {
                throw new ChangeError('This change was reverted. Start a new change to try another version.', 409);
            }
            const worktree = doc.staging.worktreePath;
            if (!fs.existsSync(worktree)) throw new ChangeError('The staging copy for this change is missing.', 409);
            const at = now();
            doc.revision += 1;
            doc.intent = request.trim();
            if (!Array.isArray(doc.requests)) doc.requests = [];
            doc.requests.push({ revision: doc.revision, text: request.trim(), at, kind: 'refine' });
            doc.verified = null;
            doc.attention = null;
            doc.apply = null;
            addAudit(doc, at, 'refined', 'user', { revision: doc.revision, request: doc.intent });

            const ops = parseEditRequest(doc.intent);
            if (!ops.length) {
                doc.reported = { outcome: 'blocked', summary: 'I could not tell which part of the demo page to change.', at, revision: doc.revision };
                doc.state = 'blocked';
                doc.attention = {
                    kind: 'needs-decision',
                    decision: 'input-needed',
                    label: 'Answer needed',
                    message: 'I could not tell which part of the demo page to change. Ask for a new heading or background colour.',
                    action: { kind: 'refine', label: 'Tell me what to change' },
                    nextAction: 'Tell me what to change on the demo page'
                };
                addMilestone(doc, 'blocked', at, doc.attention.message);
            } else {
                addMilestone(doc, 'building', at, `Refinement ${doc.revision} requested.`);
                try {
                    const executed = applyEditOps(worktree, ops, doc.diagnostics, at);
                    doc.reported = { outcome: 'succeeded', summary: executed.summary, at, revision: doc.revision, files: executed.changed };
                    addMilestone(doc, 'checking', at, `Checking revision ${doc.revision}.`);
                    await evaluateAndPersist(doc, worktree, at);
                } catch (err) {
                    if (!(err instanceof ChangeError)) throw err;
                    doc.reported = { outcome: 'failed', summary: err.message, at, revision: doc.revision };
                    doc.state = 'blocked';
                    doc.attention = {
                        kind: 'needs-decision',
                        decision: 'input-needed',
                        label: 'Answer needed',
                        message: err.message,
                        action: { kind: 'refine', label: 'Tell me what to change' },
                        nextAction: 'Ask for a different change to the demo page'
                    };
                    addMilestone(doc, 'blocked', at, err.message);
                }
            }
            await saveChange(db, doc, now());
            log().info('change refined', { changeId, revision: doc.revision, state: doc.state }, 'Changes');
            return toPublicChange(doc);
        });
    }

    async function applyChange({ user, dbInstance, changeId, by = 'user' } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('applyChange: user and dbInstance required', 400);
        return withLock(changeId, async () => {
            const doc = await loadOwnedChange(db, user, changeId);
            if (doc.state === 'applied') {
                return { applied: false, reason: 'This change is already applied to the live demo.', change: toPublicChange(doc) };
            }
            if (doc.state === 'reverted') {
                return { applied: false, reason: 'This change was reverted. Start a new change to apply another version.', change: toPublicChange(doc) };
            }
            const at = now();
            const worktree = doc.staging.worktreePath;
            if (!fs.existsSync(worktree)) throw new ChangeError('The staging copy for this change is missing.', 409);

            // Never trust reported success or an earlier verification: re-verify fresh.
            const verified = verifyStaging(doc, worktree, doc.diagnostics, at);
            doc.scope = verified.scope;
            doc.checks = verified.checks;
            doc.verified = verified;
            if (!verified.ok) {
                const kind = verified.scope.ok ? 'check-failed' : 'out-of-scope';
                const message = verified.scope.ok
                    ? `${verified.checks[0].reason} Nothing was promoted to the live demo.`
                    : `${verified.scope.summary} Apply was stopped so nothing unexpected goes live.`;
                doc.state = 'blocked';
                doc.attention = {
                    kind,
                    decision: 'fix-needed',
                    label: kind === 'out-of-scope' ? 'Apply blocked — out-of-scope edit' : 'Apply blocked — check failed',
                    message,
                    action: { kind: 'refine', label: 'Ask for a refinement' },
                    nextAction: nextActionFor({ state: 'blocked', attention: { kind } }).label
                };
                addMilestone(doc, 'blocked', at, message);
                addAudit(doc, at, 'apply-refused', by, { kind, reason: message });
                await saveChange(db, doc, at);
                return { applied: false, reason: message, change: toPublicChange(doc) };
            }
            if (!verified.scope.changed.length) {
                const message = 'There are no changes to apply yet. Ask for a refinement first.';
                doc.state = 'blocked';
                doc.attention = { kind: 'no-changes', decision: 'input-needed', label: 'Nothing to apply yet', message, action: { kind: 'refine', label: 'Ask for a change' }, nextAction: 'Ask for a change to the demo page' };
                addMilestone(doc, 'blocked', at, message);
                addAudit(doc, at, 'apply-refused', by, { kind: 'no-changes', reason: message });
                await saveChange(db, doc, at);
                return { applied: false, reason: message, change: toPublicChange(doc) };
            }

            const repo = doc.live.repoPath;
            const liveHead = git(['rev-parse', 'HEAD'], repo).stdout.trim();
            const liveDirty = git(['status', '--porcelain'], repo).stdout.trim();
            if (liveHead !== doc.staging.baseCommit || liveDirty) {
                const message = 'The live demo changed while this change was being prepared, so it was not promoted. Ask for a fresh change.';
                doc.state = 'blocked';
                doc.attention = { kind: 'live-changed', decision: 'fix-needed', label: 'Live demo changed', message, action: { kind: 'refine', label: 'Ask for a fresh change' }, nextAction: 'Start a fresh change against the current live demo' };
                addMilestone(doc, 'blocked', at, message);
                addAudit(doc, at, 'apply-refused', by, { kind: 'live-changed', reason: message });
                await saveChange(db, doc, at);
                return { applied: false, reason: message, change: toPublicChange(doc) };
            }

            git(['add', '-A'], worktree);
            const stagedStatus = git(['status', '--porcelain'], worktree).stdout.trim();
            if (!stagedStatus && !git(['rev-list', '--count', `${doc.staging.baseCommit}..HEAD`], worktree).stdout.trim().match(/^[1-9]/)) {
                const message = 'There are no changes to apply yet. Ask for a refinement first.';
                doc.state = 'blocked';
                doc.attention = { kind: 'no-changes', decision: 'input-needed', label: 'Nothing to apply yet', message, action: { kind: 'refine', label: 'Ask for a change' }, nextAction: 'Ask for a change to the demo page' };
                addMilestone(doc, 'blocked', at, message);
                await saveChange(db, doc, at);
                return { applied: false, reason: message, change: toPublicChange(doc) };
            }
            git(['commit', '-m', `Change ${doc.id}: ${doc.intent}`], worktree);
            const changeCommit = git(['rev-parse', 'HEAD'], worktree).stdout.trim();
            git(['merge', '--ff-only', changeCommit], repo);
            const promoted = git(['rev-parse', 'HEAD'], repo).stdout.trim() === changeCommit;
            const liveRun = runDemoCheck(repo, doc.diagnostics, at, 'live app');
            const liveOk = promoted && liveRun.ok;
            if (!liveOk) {
                git(['revert', '--no-edit', changeCommit], repo, { allowFail: true });
                const message = promoted
                    ? `${translateCheckFailure(liveRun.output)} The promotion was rolled back automatically.`
                    : 'The live demo did not accept the promotion, so it was rolled back.';
                doc.state = 'blocked';
                doc.verified = { ...verified, ok: false, summary: message };
                doc.attention = { kind: 'check-failed', decision: 'fix-needed', label: 'Apply blocked — check failed', message, action: { kind: 'refine', label: 'Ask for a refinement' }, nextAction: 'Fix the problem or ask for another refinement, then try Apply again' };
                addMilestone(doc, 'blocked', at, message);
                addAudit(doc, at, 'apply-refused', by, { kind: 'live-verification', reason: message });
                await saveChange(db, doc, at);
                return { applied: false, reason: message, change: toPublicChange(doc) };
            }

            doc.state = 'applied';
            doc.attention = null;
            doc.apply = {
                commit: changeCommit,
                appliedAt: at,
                verified: {
                    ok: true,
                    at,
                    liveCheck: { name: 'demo-app-check', ok: true, reason: 'Passed on the live demo.' },
                    commit: changeCommit
                }
            };
            addMilestone(doc, 'applied', at, `Promoted revision ${doc.revision} to the live demo.`);
            addAudit(doc, at, 'applied', by, { commit: changeCommit, revision: doc.revision });
            await saveChange(db, doc, at);
            log().info('change applied', { changeId, commit: changeCommit, revision: doc.revision }, 'Changes');
            return { applied: true, reason: null, change: toPublicChange(doc) };
        });
    }

    async function revertChange({ user, dbInstance, changeId, by = 'user' } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('revertChange: user and dbInstance required', 400);
        return withLock(changeId, async () => {
            const doc = await loadOwnedChange(db, user, changeId);
            if (doc.state !== 'applied' || !doc.apply?.commit) {
                return { reverted: false, reason: 'Only an applied change can be reverted.', change: toPublicChange(doc) };
            }
            const at = now();
            const repo = doc.live.repoPath;
            const liveHead = git(['rev-parse', 'HEAD'], repo).stdout.trim();
            const liveDirty = git(['status', '--porcelain'], repo).stdout.trim();
            if (liveHead !== doc.apply.commit || liveDirty) {
                const reason = 'The live demo has changed since this change was applied, so it was not reverted automatically.';
                doc.attention = { kind: 'revert-conflict', decision: 'fix-needed', label: 'Revert needs attention', message: reason, action: { kind: 'preview', label: 'Review the live demo' }, nextAction: 'Review the live demo before reverting manually' };
                addAudit(doc, at, 'revert-refused', by, { reason });
                await saveChange(db, doc, at);
                return { reverted: false, reason, change: toPublicChange(doc) };
            }
            git(['revert', '--no-edit', doc.apply.commit], repo);
            const revertCommit = git(['rev-parse', 'HEAD'], repo).stdout.trim();
            const diff = git(['diff', '--name-only', doc.staging.baseCommit, revertCommit], repo);
            const restored = diff.stdout.trim() === '';
            const liveRun = runDemoCheck(repo, doc.diagnostics, at, 'live app after revert');
            if (!restored || !liveRun.ok) {
                const reason = 'The revert did not restore the previous demo version cleanly.';
                doc.attention = { kind: 'revert-failed', decision: 'fix-needed', label: 'Revert needs attention', message: reason, action: { kind: 'preview', label: 'Review the live demo' }, nextAction: 'Inspect the live demo and restore it manually' };
                addAudit(doc, at, 'revert-failed', by, { reason, revertCommit });
                await saveChange(db, doc, at);
                return { reverted: false, reason, change: toPublicChange(doc) };
            }
            doc.state = 'reverted';
            doc.attention = null;
            doc.revert = {
                commit: revertCommit,
                revertedAt: at,
                restoredCommit: doc.staging.baseCommit,
                verified: {
                    ok: true,
                    at,
                    restoredBase: restored,
                    liveCheck: { name: 'demo-app-check', ok: true, reason: 'Passed after revert.' }
                }
            };
            addMilestone(doc, 'reverted', at, 'Restored the live demo to the version before this change.');
            addAudit(doc, at, 'reverted', by, { commit: revertCommit, restoredCommit: doc.staging.baseCommit });
            await saveChange(db, doc, at);
            log().info('change reverted', { changeId, revertCommit }, 'Changes');
            return { reverted: true, reason: null, change: toPublicChange(doc) };
        });
    }

    async function getChange({ user, dbInstance, changeId, includeDiagnostics = false } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('getChange: user and dbInstance required', 400);
        return toPublicChange(await loadOwnedChange(db, user, changeId), { includeDiagnostics });
    }

    async function listChanges({ user, dbInstance, conversationId = null, includeDiagnostics = false } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('listChanges: user and dbInstance required', 400);
        const docs = await db.findAll('_type', CHANGE_TYPE);
        let list = (Array.isArray(docs) ? docs : []).filter((d) => d.owner?.userId === user.id);
        if (conversationId) list = list.filter((d) => d.conversationId === conversationId);
        list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        return list.map((d) => toPublicChange(d, { includeDiagnostics }));
    }

    // Authenticated owner grant for the preview proxy: the caller must own the
    // Change. The private staging worktree path is resolved server-side only.
    async function resolvePreviewTarget({ user, dbInstance, changeId } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('resolvePreviewTarget: user and dbInstance required', 400);
        const doc = await loadOwnedChange(db, user, changeId);
        const worktreePath = doc.staging?.worktreePath;
        if (!worktreePath || !fs.existsSync(worktreePath)) {
            throw new ChangeError('The staging copy for this change is missing.', 404);
        }
        return { changeId: doc.id, worktreePath };
    }

    // Integration seam for the preview pane / live demo: read one file from the
    // staging worktree or the live repo, confined to the target directory.
    async function readChangeFile({ user, dbInstance, changeId, filePath, live = false } = {}) {
        const db = dbInstance?.db;
        if (!user?.id || !db) throw new ChangeError('readChangeFile: user and dbInstance required', 400);
        const doc = await loadOwnedChange(db, user, changeId);
        const root = live ? doc.live.repoPath : doc.staging.worktreePath;
        const rel = String(filePath || 'index.html').replace(/\\/g, '/');
        if (!rel || rel.includes('..') || rel.startsWith('/') || rel.split('/').some((part) => part === '.git')) {
            throw new ChangeError('Invalid demo file path.', 400);
        }
        const resolved = path.resolve(root, rel);
        const rootResolved = path.resolve(root);
        if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
            throw new ChangeError('Invalid demo file path.', 400);
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new ChangeError('Demo file not found.', 404);
        const ext = path.extname(resolved).toLowerCase();
        return {
            relPath: rel,
            content: fs.readFileSync(resolved),
            contentType: CONTENT_TYPES[ext] || 'application/octet-stream'
        };
    }

    async function readLiveFile({ filePath } = {}) {
        const repo = ensureLiveRepo(targetRoot);
        const rel = String(filePath || 'index.html').replace(/\\/g, '/');
        if (!rel || rel.includes('..') || rel.startsWith('/') || rel.split('/').some((part) => part === '.git')) {
            throw new ChangeError('Invalid demo file path.', 400);
        }
        const resolved = path.resolve(repo, rel);
        const repoResolved = path.resolve(repo);
        if (resolved !== repoResolved && !resolved.startsWith(repoResolved + path.sep)) {
            throw new ChangeError('Invalid demo file path.', 400);
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new ChangeError('Demo file not found.', 404);
        const ext = path.extname(resolved).toLowerCase();
        return {
            relPath: rel,
            content: fs.readFileSync(resolved),
            contentType: CONTENT_TYPES[ext] || 'application/octet-stream'
        };
    }

    return {
        targetRoot,
        createChange,
        refineChange,
        applyChange,
        revertChange,
        getChange,
        listChanges,
        resolvePreviewTarget,
        readChangeFile,
        readLiveFile,
        evaluate: async ({ user, dbInstance, changeId }) => {
            const db = dbInstance?.db;
            if (!user?.id || !db) throw new ChangeError('evaluate: user and dbInstance required', 400);
            const doc = await loadOwnedChange(db, user, changeId);
            const verified = verifyStaging(doc, doc.staging.worktreePath, doc.diagnostics, now());
            return toPublicChange({ ...doc, scope: verified.scope, checks: verified.checks, verified });
        }
    };
}

module.exports = {
    createChangeService,
    ChangeError,
    CHANGE_TYPE,
    LOCAL_TASK_HOST,
    DEMO_SCOPE,
    DEMO_SUBJECT,
    parseEditRequest,
    computeScope,
    translateCheckFailure,
    toPublicChange
};
