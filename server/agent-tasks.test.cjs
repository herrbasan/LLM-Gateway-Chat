// ============================================
// agent-tasks.test.cjs — the durable AHP delegation receiver.
//   node --test server/agent-tasks.test.cjs
//
// The load-bearing invariants:
//   1  one durable task per delegated turn (a duplicate send outcome cannot
//      create a second one), one watch loop, one completion event;
//   2  terminal `complete` is NOT success — terminalState and outcome are
//      separate axes, and missing evidence stays `unknown`;
//   3  exactly one injected completion message and at most one new run, across
//      every crash window, with no browser attached anywhere.
// ============================================
const test = require('node:test');
const assert = require('node:assert/strict');

const {
    createManager,
    parseSendOutcome,
    parseWatchResult,
    deriveOutcome,
    computeTaskId,
    buildCompletionMessage,
    planOwnerResume,
    AgentTaskContractError
} = require('./agent-tasks');

// ---------------------------------------------------------------- fakes

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function applyOp(doc, op) {
    if (op.op === 'array_push') {
        if (!Array.isArray(doc[op.path])) doc[op.path] = [];
        doc[op.path].push(clone(op.value));
        return;
    }
    if (op.op === 'remove') {
        const parts = op.path.split('.');
        let target = doc;
        for (let i = 0; i < parts.length - 1; i++) target = target?.[parts[i]];
        if (target) delete target[parts[parts.length - 1]];
        return;
    }
    if (op.op !== 'set') throw new Error(`fake store: unsupported op ${op.op}`);
    const parts = op.path.split('.');
    let target = doc;
    for (let i = 0; i < parts.length - 1; i++) {
        if (!target[parts[i]] || typeof target[parts[i]] !== 'object') target[parts[i]] = {};
        target = target[parts[i]];
    }
    target[parts[parts.length - 1]] = clone(op.value);
}

// In-memory nDB handle: seq CAS on patch, dotted set paths — the two engine
// behaviours the terminal-transition contract relies on.
function makeStore(seed = []) {
    const state = { docs: seed.map(clone), seq: 0, inserts: 0 };
    for (const doc of state.docs) doc.__seq = ++state.seq;

    const notFound = id => Object.assign(new Error(`not_found: ${id}`), { status: 404, code: 'not_found' });

    const db = {
        get docs() { return state.docs; },
        get inserts() { return state.inserts; },
        async findAll(field, value) {
            return state.docs.filter(doc => doc[field] === value).map(clone);
        },
        async find(field, value) {
            const results = state.docs.filter(doc => doc[field] === value).map(clone);
            return { count: results.length, results, took_ms: 0 };
        },
        async peek(id) {
            const doc = state.docs.find(d => d._id === id);
            if (!doc) throw notFound(id);
            return { id, seq: doc.__seq, doc: clone(doc), ranges: {} };
        },
        async insert(doc) {
            state.inserts += 1;
            const stored = { ...clone(doc), _id: `doc_${++state.seq}` };
            stored.__seq = ++state.seq;
            state.docs.push(stored);
            return { id: stored._id, doc: clone(stored), seq: stored.__seq };
        },
        async patch(id, ops, { ifSeq } = {}) {
            const doc = state.docs.find(d => d._id === id);
            if (!doc) throw notFound(id);
            if (ifSeq !== undefined && ifSeq !== doc.__seq) {
                throw Object.assign(new Error('seq mismatch'), { status: 409, code: 'seq_mismatch' });
            }
            for (const op of ops) applyOp(doc, op);
            doc.__seq = ++state.seq;
            return { applied: ops.length, seq: doc.__seq, doc: clone(doc) };
        },
        async set(id, path, value) {
            return db.patch(id, [{ op: 'set', path, value }]);
        }
    };
    return db;
}

function makeLog() {
    const entries = [];
    const record = level => (message, error, meta, category) => {
        entries.push({ level, message, error: error?.message ?? null, meta: meta ?? null, category: category ?? null });
    };
    return { entries, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
}

function watchBody(task, cursor = null) {
    const envelope = {
        host: 'h1',
        session: 's1',
        chat: 'c1',
        pendingId: 'p1',
        state: 'active',
        terminal: false,
        source: { channel: 'watch', serverSeq: 7 },
        ...task
    };
    return { ok: true, cursor, snapshots: [], actions: [], task: envelope };
}

const mcpText = value => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return { content: [{ type: 'text', text }] };
};

// watchImpl(args, callIndex) -> MCP tool result (may throw to simulate failure)
function makePool(watchImpl) {
    const calls = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    return {
        calls,
        registry: new Map([['tools', { originalName: 'tools' }]]),
        maxConcurrent: () => maxConcurrent,
        async ensureConnected() {},
        async callTool(name, args) {
            if (name !== 'tools') throw new Error(`fake pool: unexpected tool ${name}`);
            inFlight += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            try {
                calls.push(args);
                return await watchImpl(args, calls.length - 1);
            } finally {
                inFlight -= 1;
            }
        }
    };
}

// Fake runner that mirrors the real send() dedupe: one message per completion
// event id, and a wake only when the stored turn is the unanswered tail.
function makeRunner() {
    const conversations = new Map();
    const conversationFor = (user, conversationId) => {
        const key = `${user.id}:${conversationId}`;
        if (!conversations.has(key)) {
            conversations.set(key, { userId: user.id, conversationId, messages: [], sends: [], runs: 0 });
        }
        return conversations.get(key);
    };
    const runner = {
        conversations,
        conversationFor,
        getRunner: async (user, dbInstance, conversationId) => {
            const conversation = conversationFor(user, conversationId);
            return {
                async send(body) {
                    conversation.sends.push(clone(body));
                    const existing = conversation.messages.find(m => m.completionEventId === body.completionEventId);
                    if (existing) {
                        const isTail = conversation.messages[conversation.messages.length - 1] === existing;
                        if (isTail) conversation.runs += 1;
                        return { message: existing, duplicate: true, resumed: isTail };
                    }
                    const message = {
                        id: `msg_${conversation.messages.length + 1}`,
                        role: 'user',
                        content: body.content,
                        completionEventId: body.completionEventId
                    };
                    conversation.messages.push(message);
                    conversation.runs += 1;
                    return { message };
                }
            };
        }
    };
    return runner;
}

const USER = { id: 'u1', username: 'one' };

function harness({ store, pool, runner, managerOptions = {}, log } = {}) {
    const activeLog = log || makeLog();
    const manager = createManager({
        log: () => activeLog,
        getPool: () => pool,
        getRunner: runner.getRunner,
        pollMs: 2,
        cursorPersistMs: 0,
        backoffMaxMs: 8,
        deliveryAttempts: 3,
        ...managerOptions
    });
    return { manager, log: activeLog, dbInstance: { db: store, dbName: 'chat_one', userId: USER.id, username: USER.username } };
}

const SEND_RESULT = mcpText({
    state: 'started',
    host: 'h1',
    session: 's1',
    chat: 'c1',
    pendingId: 'p1'
});

async function waitFor(check, { timeoutMs = 3000, label = 'condition' } = {}) {
    const started = Date.now();
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() - started > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
        await new Promise(resolve => setTimeout(resolve, 2));
    }
}

function seedTask(store, {
    taskId = `atask_${'a'.repeat(32)}`,
    conversationId = 'chat_x',
    state = 'watching',
    observed = null,
    terminalState = null,
    outcome = null,
    completion = null,
    cursor = null,
    sendState = 'started',
    turnMapping = null,
    target = { host: 'h1', session: 's1', chat: 'c1', pendingId: 'p1', turnId: null }
} = {}) {
    const at = '2026-11-28T10:00:00.000Z';
    return store.insert({
        _type: 'agent_task',
        id: taskId,
        owner: { userId: USER.id, username: USER.username },
        conversationId,
        target,
        turnMapping,
        sendState,
        state,
        observed,
        terminalState,
        outcome,
        cursor,
        cursorAt: cursor ? at : null,
        completion,
            lastError: null,
            createdAt: at,
            updatedAt: at
        }).then(inserted => ({ ...inserted, taskId }));
}

function seededCompletion(doc, terminalState, { outcome, result = null, error = null, delivered = null, basis = 'seeded' } = {}) {
    const completion = {
        eventId: `${doc.id}:${terminalState}`,
        terminalState,
        outcome,
        basis,
        confidence: 'none',
        at: '2026-11-28T10:00:00.000Z',
        result,
        error,
        references: null,
        source: null,
        delivered
    };
    completion.message = buildCompletionMessage(doc, completion, 4000);
    return completion;
}

// ------------------------------------------------------- adapters (narrow)

test('parseSendOutcome: rejected creates nothing, unknown states and missing targets fail loudly', () => {
    assert.deepEqual(
        parseSendOutcome(mcpText({ state: 'rejected' })).rejected,
        true
    );
    assert.equal(parseSendOutcome(mcpText({ state: 'unconfirmed', session: 's1' })).state, 'unconfirmed');
    // target may come from the send call itself when the response omits it
    const fromArgs = parseSendOutcome(mcpText({ state: 'pending' }), { session: 's9', host: 'h9', chat: 'c9' });
    assert.equal(fromArgs.session, 's9');
    const fromPayload = parseSendOutcome(
        mcpText({ state: 'unconfirmed', pendingId: 'p9' }),
        { method: 'agents.send', payload: { host: 'h2', session: 's2', chat: 'c2', text: 'go' } }
    );
    assert.equal(fromPayload.session, 's2');
    assert.equal(fromPayload.chat, 'c2');
    assert.equal(fromPayload.handle, 'p9');
    assert.throws(() => parseSendOutcome(mcpText({ state: 'queued', session: 's1' })), AgentTaskContractError);
    assert.throws(() => parseSendOutcome(mcpText({ session: 's1' })), AgentTaskContractError);
    assert.throws(() => parseSendOutcome(mcpText({ state: 'started' })), AgentTaskContractError);
    assert.throws(() => parseSendOutcome(mcpText('Queued the message.')), AgentTaskContractError);
});

test('parseWatchResult: no task envelope, unknown states and self-contradiction are contract errors', () => {
    assert.throws(() => parseWatchResult(mcpText({ ok: true, cursor: 'c1' })), AgentTaskContractError);
    assert.throws(() => parseWatchResult(mcpText(watchBody({ state: 'running' }))), AgentTaskContractError);
    assert.throws(() => parseWatchResult(mcpText(watchBody({ state: 'unknown', terminal: true }))), AgentTaskContractError);
    assert.throws(() => parseWatchResult(mcpText(watchBody({ state: 'complete', terminal: false }))), AgentTaskContractError);
    const ok = parseWatchResult(mcpText(watchBody({ state: 'complete', terminal: true }, 'c2')));
    assert.equal(ok.terminal, true);
    assert.equal(ok.cursor, 'c2');
});

test('parseWatchResult: the host terminalState is consumed alongside the normalized state', () => {
    const explicit = parseWatchResult(mcpText(watchBody({ state: 'failed', terminal: true, terminalState: 'error' })));
    assert.equal(explicit.terminalState, 'error', 'the host vocabulary wins when present');

    const derived = parseWatchResult(mcpText(watchBody({ state: 'failed', terminal: true })));
    assert.equal(derived.terminalState, 'error', 'failed ⇔ error when the host omits it');

    assert.equal(parseWatchResult(mcpText(watchBody({ state: 'complete', terminal: true }))).terminalState, 'complete');
    assert.equal(parseWatchResult(mcpText(watchBody({ state: 'cancelled', terminal: true }))).terminalState, 'cancelled');

    assert.throws(
        () => parseWatchResult(mcpText(watchBody({ state: 'complete', terminal: true, terminalState: 'timeout' }))),
        AgentTaskContractError
    );
    assert.throws(
        () => parseWatchResult(mcpText(watchBody({ state: 'active', terminal: false, terminalState: 'complete' }))),
        AgentTaskContractError
    );
});

// ------------------------------------------------- terminalState vs outcome

test('deriveOutcome: a plain complete is unknown, and success cannot be claimed', () => {
    assert.deepEqual(
        deriveOutcome({ terminalState: 'complete', result: null, error: null }),
        { outcome: 'unknown', basis: 'no-success-evidence', confidence: 'none' }
    );
    assert.equal(deriveOutcome({ terminalState: 'complete', result: 'did the thing' }).outcome, 'unknown',
        'a result on its own is not success evidence');
    assert.equal(deriveOutcome({ terminalState: 'complete', success: true, result: 'done' }).outcome, 'unknown',
        'a success flag is not part of v1 and is not trusted');
    const claimed = deriveOutcome({ terminalState: 'complete', outcome: 'succeeded', result: 'done' });
    assert.equal(claimed.outcome, 'unknown');
    assert.ok(claimed.warning, 'an outcome outside the v1 vocabulary is reported, not trusted');
});

test('deriveOutcome: the exact bridge marker is interrupted (low confidence), a near miss is not', () => {
    const exact = deriveOutcome({
        terminalState: 'complete',
        result: '_Response interrupted: the model stopped before finishing. Try again._'
    });
    assert.deepEqual(exact, { outcome: 'interrupted', basis: 'interruption-marker', confidence: 'low' });

    const declared = deriveOutcome({
        terminalState: 'complete',
        outcome: 'interrupted',
        outcomeBasis: 'interruption-marker',
        result: 'Response interrupted: the model stopped before finishing. Try again.'
    });
    assert.deepEqual(declared, { outcome: 'interrupted', basis: 'interruption-marker', confidence: 'low' });

    const nearMiss = deriveOutcome({ terminalState: 'complete', result: 'the stream was interrupted twice' });
    assert.equal(nearMiss.outcome, 'unknown', 'only the exact marker is interruption evidence');
});

test('deriveOutcome: terminalState error/cancelled map to failed/cancelled, a protocol error payload to failed', () => {
    assert.deepEqual(deriveOutcome({ terminalState: 'error', error: 'boom' }),
        { outcome: 'failed', basis: 'terminal-state', confidence: 'high' });
    assert.deepEqual(deriveOutcome({ terminalState: 'cancelled' }),
        { outcome: 'cancelled', basis: 'terminal-state', confidence: 'high' });
    assert.deepEqual(deriveOutcome({ terminalState: 'complete', error: 'protocol fault' }),
        { outcome: 'failed', basis: 'error-payload', confidence: 'low' });
    assert.throws(() => deriveOutcome({ terminalState: 'failed' }), AgentTaskContractError);
});

// ------------------------------------------------------------- task create

test('a duplicate agents.send outcome creates exactly one durable task and one loop', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const runner = makeRunner();
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        const first = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: { session: 's1' }, result: SEND_RESULT });
        const second = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: { session: 's1' }, result: SEND_RESULT });
        assert.equal(first.taskId, second.taskId);
        assert.equal(first.created, true);
        assert.equal(second.created, false);
        assert.equal(store.docs.filter(d => d._type === 'agent_task').length, 1);
        assert.equal(store.inserts, 1);
        await waitFor(() => pool.calls.length >= 1, { label: 'first watch' });
        assert.equal(manager.loopCount(), 1);
    } finally {
        manager.stopAll();
    }
});

test('concurrent send outcomes race into one task, not two', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const runner = makeRunner();
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        const [a, b] = await Promise.all([
            manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT }),
            manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT })
        ]);
        assert.equal(a.taskId, b.taskId);
        assert.equal(store.inserts, 1, 'only one nDB insert for one handle');
        assert.equal(manager.loopCount(), 1);
    } finally {
        manager.stopAll();
    }
});

test('a rejected send outcome creates no task', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    try {
        const out = await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one', args: {},
            result: mcpText({ state: 'rejected', reason: 'chat is not full-interactivity' })
        });
        assert.equal(out.taskId, null);
        assert.equal(store.docs.length, 0);
        assert.equal(manager.loopCount(), 0);
    } finally {
        manager.stopAll();
    }
});

// ------------------------------------------------------------ watch cursor

test('cursor follows the watch feed but is persisted throttled, not per delta', async () => {
    const store = makeStore();
    const pool = makePool(async (args, index) => mcpText(watchBody({ state: 'active' }, `c${index + 1}`)));
    const { manager, dbInstance } = harness({
        store, pool, runner: makeRunner(), managerOptions: { cursorPersistMs: 60_000 }
    });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => pool.calls.length >= 4, { label: 'four watches' });
        assert.equal(pool.calls[0].payload.since, undefined, 'the first watch is a fresh snapshot');
        assert.equal(pool.calls[1].payload.since, 'c1', 'the in-memory cursor advances every poll');
        assert.equal(pool.calls[2].payload.since, 'c2');
        assert.equal(pool.calls[3].payload.since, 'c3');
        const doc = store.docs[0];
        assert.equal(doc.cursor, 'c1', 'only the first advance is persisted under a long throttle');
        assert.equal(doc.observed, 'active');
    } finally {
        manager.stopAll();
    }
});

test('an invalid cursor is dropped and the next watch is a fresh snapshot', async () => {
    const store = makeStore();
    const pool = makePool(async (args, index) => {
        if (index === 0) return mcpText(watchBody({ state: 'active' }, 'c1'));
        if (index === 1) throw new Error('MCP error: agents.watch: cursor_expired (workshop restarted)');
        return mcpText(watchBody({ state: 'active' }, 'c9'));
    });
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner(), managerOptions: { cursorPersistMs: 0 } });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => pool.calls.length >= 3, { label: 'three watches' });
        assert.equal(pool.calls[1].payload.since, 'c1');
        assert.equal(pool.calls[2].payload.since, undefined, 'cursor loss re-watches from a fresh snapshot');
        assert.equal(store.docs[0].state, 'watching', 'cursor loss never completes a task');
    } finally {
        manager.stopAll();
    }
});

// ---------------------------------------------------------------- terminal

async function runToTerminal(watchTask, { runner = makeRunner(), store = makeStore(), managerOptions = {} } = {}) {
    const pool = makePool(async () => mcpText(watchBody(watchTask, 'c-terminal')));
    const env = harness({ store, pool, runner, managerOptions });
    const out = await env.manager.handleSendOutcome({
        user: USER, dbInstance: env.dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT
    });
    await waitFor(() => {
        const doc = store.docs.find(d => d._type === 'agent_task');
        return doc && doc.state === 'terminal' && doc.completion?.delivered;
    }, { label: 'terminal + delivered' });
    return { ...env, taskId: out.taskId, store, runner };
}

test('terminal complete with no success evidence records outcome=unknown and says so honestly', async () => {
    const env = await runToTerminal({ state: 'complete', terminal: true, result: null });
    try {
        const doc = env.store.docs.find(d => d._type === 'agent_task');
        assert.equal(doc.terminalState, 'complete');
        assert.equal(doc.outcome, 'unknown');
        assert.equal(doc.state, 'terminal');
        assert.equal(doc.completion.eventId, `${doc.id}:complete`);
        assert.equal(doc.completion.basis, 'no-success-evidence');
        const conversation = env.runner.conversationFor(USER, 'chat_one');
        assert.equal(conversation.messages.length, 1, 'exactly one completion message');
        assert.equal(conversation.runs, 1, 'exactly one run started');
        const text = conversation.messages[0].content;
        assert.match(text, /terminalState=complete, outcome=unknown, basis=no-success-evidence/);
        assert.match(text, /unverified/i);
        assert.doesNotMatch(text, /completed successfully|succeeded successfully|outcome=succeeded/i);
    } finally {
        env.manager.stopAll();
    }
});

test('terminal complete carrying the exact bridge marker records outcome=interrupted with its basis', async () => {
    const env = await runToTerminal({
        state: 'complete',
        terminal: true,
        result: '_Response interrupted: the model stopped before finishing. Try again._'
    });
    try {
        const doc = env.store.docs.find(d => d._type === 'agent_task');
        assert.equal(doc.terminalState, 'complete');
        assert.equal(doc.outcome, 'interrupted');
        assert.equal(doc.completion.basis, 'interruption-marker');
        assert.equal(doc.completion.confidence, 'low');
        const text = env.runner.conversationFor(USER, 'chat_one').messages[0].content;
        assert.match(text, /terminalState=complete, outcome=interrupted, basis=interruption-marker, confidence=low/);
        assert.doesNotMatch(text, /outcome=succeeded/);
    } finally {
        env.manager.stopAll();
    }
});

test('terminal complete with a host success claim stays unknown — v1 has no success outcome', async () => {
    const env = await runToTerminal({ state: 'complete', terminal: true, success: true, result: 'All five files updated.' });
    try {
        const doc = env.store.docs.find(d => d._type === 'agent_task');
        assert.equal(doc.outcome, 'unknown');
        const text = env.runner.conversationFor(USER, 'chat_one').messages[0].content;
        assert.match(text, /outcome=unknown/);
        assert.match(text, /unverified/i);
    } finally {
        env.manager.stopAll();
    }
});

test('terminal failed and cancelled map straight through, with the host terminalState preserved', async () => {
    for (const [state, expectedTerminal, expectedOutcome] of [
        ['failed', 'error', 'failed'],
        ['cancelled', 'cancelled', 'cancelled']
    ]) {
        const env = await runToTerminal({ state, terminal: true, error: state === 'failed' ? 'the host crashed' : null });
        try {
            const doc = env.store.docs.find(d => d._type === 'agent_task');
            assert.equal(doc.terminalState, expectedTerminal);
            assert.equal(doc.outcome, expectedOutcome);
            assert.equal(doc.completion.basis, 'terminal-state');
            assert.equal(env.runner.conversationFor(USER, 'chat_one').runs, 1);
        } finally {
            env.manager.stopAll();
        }
    }
});

test('active and unknown observations never complete; the task finishes only on a terminal state', async () => {
    const store = makeStore();
    const pool = makePool(async (args, index) => {
        if (index < 2) return mcpText(watchBody({ state: 'active' }, `a${index}`));
        if (index < 4) return mcpText(watchBody({ state: 'unknown' }, `u${index}`));
        return mcpText(watchBody({ state: 'complete', terminal: true, result: 'late output' }, 'done'));
    });
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => pool.calls.length >= 4, { label: 'four non-terminal polls' });
        const mid = store.docs[0];
        assert.equal(mid.state, 'watching');
        assert.equal(mid.completion, null);
        assert.equal(mid.observed, 'unknown');
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'terminal completion' });
        assert.equal(store.docs[0].state, 'terminal');
        assert.equal(store.docs[0].outcome, 'unknown');
    } finally {
        manager.stopAll();
    }
});

test('a watch result without the task envelope is a contract error: no completion, error recorded, later terminal still lands', async () => {
    const store = makeStore();
    const pool = makePool(async (args, index) => {
        if (index === 0) return mcpText({ ok: true, cursor: 'c1', snapshots: [] });
        return mcpText(watchBody({ state: 'complete', terminal: true }, 'c2'));
    });
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner() });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => store.docs[0].lastError, { label: 'contract error recorded' });
        assert.match(store.docs[0].lastError.message, /no `task` envelope/);
        assert.equal(store.docs[0].state, 'watching');
        assert.ok(log.entries.some(e => e.level === 'warn' && /watch failing/.test(e.message)));
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'recovered completion' });
        assert.equal(store.docs[0].outcome, 'unknown');
    } finally {
        manager.stopAll();
    }
});

test('a backend/MCP outage keeps the task alive with backoff, then completes when the watch answers', async () => {
    const store = makeStore();
    const pool = makePool(async (args, index) => {
        if (index < 3) throw new Error('MCP connection lost (stream ended)');
        return mcpText(watchBody({ state: 'complete', terminal: true }, 'c-done'));
    });
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner(), managerOptions: { backoffMaxMs: 6 } });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => pool.calls.length >= 1, { label: 'first failed watch' });
        await waitFor(() => store.docs[0].lastError, { label: 'outage recorded' });
        assert.equal(store.docs[0].state, 'watching', 'an outage never completes');
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'completion after recovery' });
        assert.equal(store.docs[0].outcome, 'unknown');
        const failureLogs = log.entries.filter(e => e.message === 'agent task watch failing');
        assert.equal(failureLogs.length, 1, 'one transition log per failure signature, not one per attempt');
        assert.ok(log.entries.some(e => e.message === 'agent task watch recovered'));
    } finally {
        manager.stopAll();
    }
});

// ------------------------------------------------- departed host (#103)

const DEPARTED_RESULT = {
    isError: true,
    content: [{ type: 'text', text: 'agents: unknown host "h1"; registered: code-9b7671b448b6' }]
};

test('a departed host parks the task immediately, keeps its last state, and stops retrying (#103)', async () => {
    const store = makeStore();
    const pool = makePool(async () => DEPARTED_RESULT);
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner() });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => store.docs[0].state === 'parked', { label: 'task parked' });
        const doc = store.docs[0];
        assert.equal(doc.status, 'departed');
        assert.equal(doc.parked.reason, 'host-departed');
        assert.equal(doc.parked.host, 'h1');
        assert.match(doc.parked.message, /unknown host "h1"/);
        assert.equal(doc.parked.lastObserved, null);
        assert.equal(doc.target.pendingId, 'p1', 'the target is retained for reattach');
        assert.equal(doc.sendState, 'started');
        assert.equal(doc.completion ?? null, null, 'a departed host is never a terminal claim');
        assert.equal(doc.lastError.departed, true);

        await new Promise(resolve => setTimeout(resolve, 40));
        assert.equal(pool.calls.length, 1, 'no background retry after parking');
        assert.equal(manager.loopCount(), 0, 'the watch loop stops');
        assert.ok(log.entries.some(e => e.level === 'warn' && e.message === 'agent task parked — host departed'));
    } finally {
        manager.stopAll();
    }
});

test('startup never wakes a parked task — reattach is explicit (#103)', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x' });
    Object.assign(store.docs.find(d => d._id === seeded.id), {
        state: 'parked',
        status: 'departed',
        parked: { reason: 'host-departed', host: 'h1', message: 'unknown host "h1"', at: '2026-12-24T10:00:00.000Z', lastStatus: 'running', lastObserved: 'active' }
    });
    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true }, 'c1')));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    try {
        const result = await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        assert.deepEqual(result, { scanned: 1, started: 0, skipped: 1 });
        assert.equal(pool.calls.length, 0);
        assert.equal(store.docs[0].state, 'parked');
    } finally {
        manager.stopAll();
    }
});

test('reattachTask resumes a parked task when its host returns, and re-parks once if it is still gone (#103)', async () => {
    const store = makeStore();
    let hostBack = false;
    const pool = makePool(async () =>
        hostBack
            ? mcpText(watchBody({ state: 'complete', terminal: true }, 'c9'))
            : DEPARTED_RESULT);
    const runner = makeRunner();
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => store.docs[0].state === 'parked', { label: 'parked' });
        const taskId = store.docs[0].id;

        const stillGone = await manager.reattachTask({ user: USER, dbInstance, taskId });
        assert.equal(stillGone.reattached, true);
        await waitFor(() => store.docs[0].state === 'parked' && pool.calls.length === 2, { label: 're-parked once' });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(pool.calls.length, 2, 'one attempt, then parked again — still no loop');

        hostBack = true;
        const back = await manager.reattachTask({ user: USER, dbInstance, taskId });
        assert.equal(back.reattached, true);
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'completion after reattach' });
        assert.equal(store.docs[0].state, 'terminal');
        assert.equal(store.docs[0].parked, null);

        const again = await manager.reattachTask({ user: USER, dbInstance, taskId });
        assert.deepEqual(again, { taskId, reattached: false, reason: 'terminal' });
    } finally {
        manager.stopAll();
    }
});

test('reattachParked reattaches only parked tasks (#103)', async () => {
    const store = makeStore();
    const parkedSeed = await seedTask(store, { conversationId: 'chat_a', taskId: `atask_${'p'.repeat(32)}` });
    const watchingSeed = await seedTask(store, { conversationId: 'chat_b', taskId: `atask_${'w'.repeat(32)}` });
    Object.assign(store.docs.find(d => d._id === parkedSeed.id), {
        state: 'parked',
        status: 'departed',
        parked: { reason: 'host-departed', host: 'h1', message: 'unknown host', at: '2026-12-24T10:00:00.000Z', lastStatus: 'running', lastObserved: 'active' }
    });
    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true }, 'c1')));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    try {
        const result = await manager.reattachParked({ user: USER, dbInstance });
        assert.deepEqual(result.reattached, [parkedSeed.taskId]);
        assert.deepEqual(result.skipped, []);
        await waitFor(() => store.docs.find(d => d._id === parkedSeed.id).state === 'terminal', { label: 'reattached task completed' });
        assert.equal(store.docs.find(d => d._id === watchingSeed.id).state, 'watching');
    } finally {
        manager.stopAll();
    }
});

// ---------------------------------------------- exactly-once and crash windows

test('crash window: terminal recorded but never delivered — recovery injects once, then never again', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x' });
    const doc = store.docs.find(d => d._id === seeded.id);
    doc.state = 'terminal';
    doc.terminalState = 'complete';
    doc.outcome = 'unknown';
    doc.completion = seededCompletion(doc, 'complete', { outcome: 'unknown', result: null });

    const runner = makeRunner();
    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true })));
    const first = harness({ store, pool, runner });
    await first.manager.resumeAll({ users: [{ user: USER, dbInstance: first.dbInstance }] });
    await waitFor(() => store.docs[0].completion.delivered, { label: 'delivered marker' });

    let conversation = runner.conversationFor(USER, 'chat_x');
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.runs, 1);
    assert.equal(pool.calls.length, 0, 'a recorded completion is delivered, not re-watched');
    first.manager.stopAll();

    // A second backend start sees the delivered marker and does nothing at all.
    const second = harness({ store, pool, runner });
    await second.manager.resumeAll({ users: [{ user: USER, dbInstance: second.dbInstance }] });
    conversation = runner.conversationFor(USER, 'chat_x');
    assert.equal(conversation.messages.length, 1);
    assert.equal(conversation.runs, 1);
    assert.equal(second.manager.loopCount(), 0);
    second.manager.stopAll();
});

test('crash window: message persisted but delivery never recorded — no duplicate message, one resume wake', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x' });
    const doc = store.docs.find(d => d._id === seeded.id);
    doc.state = 'terminal';
    doc.terminalState = 'complete';
    doc.outcome = 'unknown';
    doc.completion = seededCompletion(doc, 'complete', { outcome: 'unknown' });
    const eventId = doc.completion.eventId;

    const runner = makeRunner();
    const conversation = runner.conversationFor(USER, 'chat_x');
    conversation.messages.push({ id: 'msg_1', role: 'user', content: doc.completion.message, completionEventId: eventId });

    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true })));
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        await waitFor(() => store.docs[0].completion.delivered, { label: 'delivered after recovery' });
        assert.equal(conversation.messages.length, 1, 'the completion message is not appended twice');
        assert.equal(conversation.runs, 1, 'the unanswered tail is woken exactly once');
        assert.equal(store.docs[0].completion.delivered.resumed, true);
    } finally {
        manager.stopAll();
    }
});

test('crash window: message already answered — recovery records delivery without starting a run', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x' });
    const doc = store.docs.find(d => d._id === seeded.id);
    doc.state = 'terminal';
    doc.terminalState = 'complete';
    doc.outcome = 'unknown';
    doc.completion = seededCompletion(doc, 'complete', { outcome: 'unknown' });
    const runner = makeRunner();
    const conversation = runner.conversationFor(USER, 'chat_x');
    conversation.messages.push({ id: 'msg_1', role: 'user', content: doc.completion.message, completionEventId: doc.completion.eventId });
    conversation.messages.push({ id: 'msg_2', role: 'assistant', content: 'acknowledged' });

    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true })));
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        await waitFor(() => store.docs[0].completion.delivered, { label: 'delivered marker' });
        assert.equal(conversation.messages.length, 2);
        assert.equal(conversation.runs, 0, 'an answered completion wakes nothing');
        assert.equal(store.docs[0].completion.delivered.resumed, false);
    } finally {
        manager.stopAll();
    }
});

test('a delivery failure after the terminal record is retried, and the marker is written once', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x' });
    const doc = store.docs.find(d => d._id === seeded.id);
    doc.state = 'terminal';
    doc.terminalState = 'error';
    doc.outcome = 'failed';
    doc.completion = seededCompletion(doc, 'error', { outcome: 'failed', error: 'host crashed' });

    const runner = makeRunner();
    let failures = 2;
    const flakySend = {
        getRunner: async (user, dbInstance, conversationId) => {
            const inner = await runner.getRunner(user, dbInstance, conversationId);
            return {
                async send(body) {
                    if (failures > 0) {
                        failures -= 1;
                        throw new Error('nDB unavailable while appending');
                    }
                    return inner.send(body);
                }
            };
        }
    };
    const pool = makePool(async () => mcpText(watchBody({ state: 'failed', terminal: true })));
    const { manager, dbInstance, log } = harness({ store, pool, runner: flakySend, managerOptions: { backoffMaxMs: 4 } });
    try {
        await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        await waitFor(() => store.docs[0].completion.delivered, { label: 'delivery after retries' });
        assert.equal(runner.conversationFor(USER, 'chat_x').messages.length, 1);
        assert.ok(log.entries.filter(e => e.message === 'agent task completion delivery failed').length === 2);
    } finally {
        manager.stopAll();
    }
});

// -------------------------------------------------------------- isolation

test('two owners with the same target keep separate tasks and separate completions', async () => {
    const storeA = makeStore();
    const storeB = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'complete', terminal: true }, 'c')));
    const runner = makeRunner();
    const log = makeLog();
    const ownerA = { user: USER, dbInstance: { db: storeA, dbName: 'chat_one' } };
    const ownerB = { user: { id: 'u2', username: 'two' }, dbInstance: { db: storeB, dbName: 'chat_two' } };
    const manager = createManager({
        log: () => log,
        getPool: () => pool,
        getRunner: runner.getRunner,
        pollMs: 2,
        cursorPersistMs: 0,
        backoffMaxMs: 8
    });
    try {
        const a = await manager.handleSendOutcome({ ...ownerA, conversationId: 'chat_shared', args: {}, result: SEND_RESULT });
        const b = await manager.handleSendOutcome({ ...ownerB, conversationId: 'chat_shared', args: {}, result: SEND_RESULT });
        assert.notEqual(a.taskId, b.taskId, 'task identity includes the owning user');
        await waitFor(() => storeA.docs[0].completion?.delivered && storeB.docs[0].completion?.delivered, { label: 'both delivered' });
        assert.equal(storeA.docs[0].owner.userId, 'u1');
        assert.equal(storeB.docs[0].owner.userId, 'u2');
        assert.equal(runner.conversationFor(USER, 'chat_shared').messages.length, 1);
        assert.equal(runner.conversationFor({ id: 'u2' }, 'chat_shared').messages.length, 1);
    } finally {
        manager.stopAll();
    }
});

// ----------------------------------------------- pending → turn mapping

test('the send result\'s pending→turn mapping is persisted durably', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    try {
        await manager.handleSendOutcome({
            user: USER,
            dbInstance,
            conversationId: 'chat_one',
            args: {},
            result: mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', pendingId: 'p1', turnId: 't1' })
        });
        const doc = store.docs[0];
        assert.equal(doc.target.pendingId, 'p1');
        assert.equal(doc.target.turnId, 't1');
        assert.equal(doc.turnMapping.source, 'send');
        assert.equal(doc.turnMapping.pendingId, 'p1');
        assert.equal(doc.turnMapping.turnId, 't1');
    } finally {
        manager.stopAll();
    }
});

test('a turnId first revealed by watch events is persisted and survives a restart', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active', turnId: 't-live' })));
    const first = harness({ store, pool, runner: makeRunner() });
    let doc;
    try {
        await first.manager.handleSendOutcome({
            user: USER, dbInstance: first.dbInstance, conversationId: 'chat_one', args: {},
            result: mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', pendingId: 'p1' })
        });
        await waitFor(() => store.docs[0].target.turnId === 't-live', { label: 'watch mapping persisted' });
        doc = store.docs[0];
        assert.equal(doc.turnMapping.turnId, 't-live');
        assert.equal(doc.turnMapping.source, 'watch');
    } finally {
        first.manager.stopAll();
    }

    // A backend restart continues the watch from the PERSISTED identity. The
    // contract is exclusive: the mapped turn is what a restart watches, and the
    // pending handle must NOT ride along once the turn is known.
    const restartedPool = makePool(async args => {
        assert.equal(args.payload.turnId, 't-live', 'the mapped turnId is what a restart watches');
        assert.ok(!('pendingId' in args.payload), 'pendingId and turnId are mutually exclusive on the wire');
        return mcpText(watchBody({ state: 'complete', terminal: true, turnId: 't-live' }, 'c-restart'));
    });
    const second = harness({ store, pool: restartedPool, runner: makeRunner() });
    try {
        await second.manager.resumeAll({ users: [{ user: USER, dbInstance: second.dbInstance }] });
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'completion after restart' });
        assert.equal(store.docs[0].completion.eventId, `${doc.id}:complete`);
    } finally {
        second.manager.stopAll();
    }
});

test('the live mcp send shape (string `handle`) keys distinct pending sends apart', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner() });
    const shape = handle => mcpText({
        state: 'pending', host: 'h1', session: 's1', chat: 'c1', handle, cursor: 'v3:abc'
    });
    const parsed = parseSendOutcome(shape('pnd-1'));
    assert.equal(parsed.pendingId, 'pnd-1', 'the string handle is the pending identity');
    assert.equal(parsed.handle, 'pnd-1');
    try {
        const first = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: shape('pnd-1') });
        const second = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: shape('pnd-2') });
        const again = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: shape('pnd-1') });
        assert.notEqual(first.taskId, second.taskId, 'two pending sends in one chat are two tasks');
        assert.equal(again.taskId, first.taskId, 'the same handle is the same task');
        assert.equal(again.created, false);
        const tasks = store.docs.filter(d => d._type === 'agent_task');
        assert.equal(tasks.length, 2);
        assert.deepEqual(tasks.map(t => t.target.pendingId).sort(), ['pnd-1', 'pnd-2']);
    } finally {
        manager.stopAll();
    }
});

test('outcome=unknown always carries confidence none, whatever basis mcp supplies', () => {
    assert.deepEqual(
        deriveOutcome({ terminalState: 'complete', outcome: 'unknown', outcomeBasis: 'no-success-evidence' }),
        { outcome: 'unknown', basis: 'no-success-evidence', confidence: 'none' }
    );
    assert.equal(
        deriveOutcome({ terminalState: 'complete', outcome: 'unknown', outcomeBasis: 'interruption-marker' }).confidence,
        'none'
    );
    // A declared non-unknown outcome keeps the basis/confidence contract.
    assert.equal(deriveOutcome({ terminalState: 'complete', outcome: 'interrupted', result: 'x' }).confidence, 'high');
});

test('successive persisted mutations in one watch iteration advance the seq instead of going stale', async () => {
    const store = makeStore();
    // One iteration writes the pending→turn mapping AND the progress record; the
    // second patch must not carry the pre-write seq.
    const pool = makePool(async () => mcpText(watchBody({
        state: 'active', turnId: 't-live', pendingId: 'p1'
    }, 'c1')));
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner(), managerOptions: { cursorPersistMs: 0 } });
    try {
        await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one', args: {},
            result: mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', handle: 'p1' })
        });
        await waitFor(() => store.docs[0].observed === 'active' && store.docs[0].target.turnId === 't-live', {
            label: 'both mutations persisted'
        });
        const doc = store.docs[0];
        assert.equal(doc.turnMapping.turnId, 't-live');
        assert.equal(doc.cursor, 'c1');
        assert.equal(log.entries.filter(e => /lost a race/.test(e.message)).length, 0,
            'no patch in the iteration was rejected for a stale seq');
    } finally {
        manager.stopAll();
    }
});

test('a restart with no pendingId and no persisted turnId stays unknown — never consumed, cancelled or failed', async () => {
    const store = makeStore();
    await seedTask(store, {
        conversationId: 'chat_x',
        target: { host: 'h1', session: 's1', chat: 'c1', pendingId: null, turnId: null }
    });
    const pool = makePool(async () => mcpText(watchBody({ state: 'unknown' }, 'c-unknown')));
    const runner = makeRunner();
    const { manager, dbInstance, log } = harness({ store, pool, runner });
    try {
        await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        await waitFor(() => pool.calls.length >= 3, { label: 'three unknown observations' });
        const doc = store.docs[0];
        assert.equal(doc.state, 'watching', 'an unmapped task is never finished by absence');
        assert.equal(doc.observed, 'unknown');
        assert.equal(doc.completion, null);
        assert.equal(doc.terminalState, null);
        assert.equal(runner.conversationFor(USER, 'chat_x').messages.length, 0);
        assert.ok(log.entries.some(e => /no pendingId and no mapped turnId/.test(e.message)));
    } finally {
        manager.stopAll();
    }
});

test('the same terminal turn reported under a different AHP serverSeq cannot create a second completion', async () => {
    const store = makeStore();
    const terminal = { state: 'complete', terminal: true, turnId: 't1', source: { channel: 'watch', serverSeq: 41 } };
    const firstPool = makePool(async () => mcpText(watchBody(terminal, 'c1')));
    const first = harness({ store, pool: firstPool, runner: makeRunner() });
    try {
        await first.manager.handleSendOutcome({
            user: USER, dbInstance: first.dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT
        });
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'first completion' });
        assert.equal(store.docs[0].completion.eventId, `${store.docs[0].id}:complete`,
            'the event id is the durable task id + terminal state, with no seq in it');
    } finally {
        first.manager.stopAll();
    }

    // Host restarted: seq and cursors are gone, the same turn reports again.
    const secondPool = makePool(async () => mcpText(watchBody({
        state: 'complete', terminal: true, turnId: 't1', source: { channel: 'snapshot', serverSeq: 1 }
    }, 'c-fresh')));
    const second = harness({ store, pool: secondPool, runner: makeRunner() });
    try {
        await second.manager.resumeAll({ users: [{ user: USER, dbInstance: second.dbInstance }] });
        assert.equal(secondPool.calls.length, 0, 'a delivered completion is not re-watched');
        assert.equal(store.docs[0].completion.eventId, `${store.docs[0].id}:complete`);
        assert.equal(store.docs.filter(d => d._type === 'agent_task').length, 1);
    } finally {
        second.manager.stopAll();
    }
});

test('an unconfirmed steering send records its ambiguity and never claims delivery', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'unknown' }, 'c1')));
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner() });
    try {
        const out = await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one', args: { session: 's1', chat: 'c1' },
            result: mcpText({ state: 'unconfirmed', host: 'h1', session: 's1', chat: 'c1' })
        });
        assert.ok(out.taskId, 'an ambiguous send still gets a durable task');
        const doc = store.docs[0];
        assert.equal(doc.sendState, 'unconfirmed');
        assert.equal(doc.completion, null);
        assert.ok(log.entries.some(e => e.level === 'warn' && /steering delivery is unknown/.test(e.message)));
        await waitFor(() => store.docs[0].observed === 'unknown', { label: 'observation recorded' });
        assert.equal(store.docs[0].state, 'watching');
    } finally {
        manager.stopAll();
    }
});

test('startup recovery plans only owners whose database is mounted', () => {
    const { planned, skipped } = planOwnerResume({
        users: [
            { id: 'u1', username: 'one' },
            { id: 'u2', username: 'two' },
            { id: 'u3' },
            null
        ],
        mountedDbNames: new Set(['chat_users', 'chat_one']),
        userPrefix: 'chat_'
    });
    assert.deepEqual(planned.map(entry => entry.dbName), ['chat_one']);
    assert.equal(planned[0].user.id, 'u1');
    assert.deepEqual(skipped.map(entry => entry.userId), ['u2', 'u3', null],
        'an unmapped owner is reported, never guessed');
    assert.throws(() => planOwnerResume({ users: [], mountedDbNames: null, userPrefix: 'chat_' }));
});

for (const sendState of ['pending', 'unconfirmed']) {
    test(`a ${sendState} send carrying a turnId never maps it and never completes on that turn`, async () => {
        const store = makeStore();
        let phase = 'pending';
        const pool = makePool(async () => (phase === 'pending'
            ? mcpText(watchBody({ state: 'pending', turnId: 't-active' }, 'c1'))
            : mcpText(watchBody({ state: 'complete', terminal: true, turnId: 't-active' }, 'c2'))));
        const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner() });
        try {
            await manager.handleSendOutcome({
                user: USER,
                dbInstance,
                conversationId: 'chat_one',
                args: {},
                result: mcpText({
                    state: sendState, host: 'h1', session: 's1', chat: 'c1', turnId: 't-active'
                })
            });
            await waitFor(() => store.docs[0].advisoryTurnId === 't-active', { label: 'advisory recorded' });
            assert.equal(store.docs[0].target.turnId, null, 'a non-started send turnId is never identity');
            assert.equal(store.docs[0].turnMapping, null);

            phase = 'terminal';
            await waitFor(() => log.entries.some(e => /ignores a terminal for an advisory/.test(e.message)), {
                label: 'advisory terminal refused'
            });
            assert.equal(store.docs[0].state, 'watching');
            assert.equal(store.docs[0].completion, null, 'the advisory turn cannot complete our pending');
            assert.equal(store.docs[0].target.turnId, null);
        } finally {
            manager.stopAll();
        }
    });
}

test('a pending watch observation carrying a turnId is advisory; only an active one maps', async () => {
    const store = makeStore();
    let phase = 'pending';
    const pool = makePool(async () => {
        if (phase === 'pending') return mcpText(watchBody({ state: 'pending', turnId: 't-pre', pendingId: 'pnd-1' }, 'c1'));
        if (phase === 'terminal-pre') return mcpText(watchBody({ state: 'complete', terminal: true, turnId: 't-pre', pendingId: 'pnd-1' }, 'c2'));
        if (phase === 'active-real') return mcpText(watchBody({ state: 'active', turnId: 't-real', pendingId: 'pnd-1' }, 'c3'));
        return mcpText(watchBody({ state: 'complete', terminal: true, turnId: 't-real', pendingId: 'pnd-1' }, 'c4'));
    });
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner(), managerOptions: { cursorPersistMs: 0 } });
    try {
        await manager.handleSendOutcome({
            user: USER,
            dbInstance,
            conversationId: 'chat_one',
            args: {},
            result: mcpText({ state: 'pending', host: 'h1', session: 's1', chat: 'c1', handle: 'pnd-1' })
        });
        await waitFor(() => store.docs[0].advisoryTurnId === 't-pre', { label: 'pending observation advisory' });
        assert.equal(store.docs[0].target.turnId, null, 'a pending observation never maps a turn');

        phase = 'terminal-pre';
        await waitFor(() => log.entries.some(e => /ignores a terminal for an advisory/.test(e.message)), {
            label: 'advisory terminal refused'
        });
        assert.equal(store.docs[0].completion, null);

        phase = 'active-real';
        await waitFor(() => store.docs[0].target.turnId === 't-real', { label: 'active observation maps' });
        assert.equal(store.docs[0].turnMapping.source, 'watch');
        assert.equal(store.docs[0].turnMapping.turnId, 't-real');

        phase = 'terminal-real';
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'mapped turn completes' });
        assert.equal(store.docs[0].completion.terminalState, 'complete');
    } finally {
        manager.stopAll();
    }
});

// --------------------------------------------------------- restart recovery

test('startup resumes an unfinished task and finishes it without any browser', async () => {
    const store = makeStore();
    const seeded = await seedTask(store, { conversationId: 'chat_x', cursor: 'c7' });
    const pool = makePool(async args => {
        assert.equal(args.payload.since, 'c7', 'the restart continues from the persisted cursor');
        return mcpText(watchBody({ state: 'complete', terminal: true }, 'c8'));
    });
    const runner = makeRunner();
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        const result = await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        assert.deepEqual(result, { scanned: 1, started: 1, skipped: 0 });
        await waitFor(() => store.docs[0].completion?.delivered, { label: 'resumed completion' });
        assert.equal(store.docs[0].id, seeded.taskId);
        assert.equal(runner.conversationFor(USER, 'chat_x').runs, 1);
    } finally {
        manager.stopAll();
    }
});

test('startup and a send racing on one task share a single loop', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' }, 'c1')));
    const runner = makeRunner();
    const { manager, dbInstance } = harness({ store, pool, runner });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => manager.loopCount() === 1, { label: 'first loop' });
        await Promise.all([
            manager.resumeAll({ users: [{ user: USER, dbInstance }] }),
            manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT })
        ]);
        await waitFor(() => pool.calls.length >= 3, { label: 'three polls' });
        assert.equal(manager.loopCount(), 1);
        assert.equal(pool.maxConcurrent(), 1, 'one watch call at a time for one task');
        assert.equal(store.docs.filter(d => d._type === 'agent_task').length, 1);
    } finally {
        manager.stopAll();
    }
});

test('an unusable agent_task record is left in place and reported, never guessed at', async () => {
    const store = makeStore();
    await store.insert({ _type: 'agent_task', id: 'atask_broken', conversationId: 'chat_x', target: {}, state: 'watching' });
    const pool = makePool(async () => mcpText(watchBody({ state: 'active' })));
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner() });
    try {
        const result = await manager.resumeAll({ users: [{ user: USER, dbInstance }] });
        assert.equal(result.started, 0);
        assert.equal(result.skipped, 1);
        assert.equal(store.docs.length, 1);
        assert.ok(log.entries.some(e => e.level === 'error' && /unusable/.test(e.message)));
    } finally {
        manager.stopAll();
    }
});

// ----------------------------------------------- task identity stability

test('task identity is stable for the same handle and separates on the handle', () => {
    const target = { host: 'h1', session: 's1', chat: 'c1' };
    const a = computeTaskId({ userId: 'u1', conversationId: 'chat', target, handle: 'p1' });
    const b = computeTaskId({ userId: 'u1', conversationId: 'chat', target, handle: 'p1' });
    const c = computeTaskId({ userId: 'u1', conversationId: 'chat', target, handle: 'p2' });
    const d = computeTaskId({ userId: 'u1', conversationId: 'other', target, handle: 'p1' });
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.notEqual(a, d);
    assert.match(a, /^atask_[0-9a-f]{32}$/);
});

// ------------------------------------------- real runner (send dedupe path)

const mcpPool = require('./mcp-pool');
const runner = require('./runner');
const agentTasks = require('./agent-tasks');

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };

// No MCP servers in a unit test: the real pool reaches for the network.
mcpPool.getForUser = async () => ({
    getFormattedTools: async () => [],
    getStorageOrigin: () => null,
    hasToolPrefix: () => false,
    registry: new Map()
});

function makeConversationDb(chatId) {
    const at = '2026-11-28T10:00:00.000Z';
    const docs = [
        {
            _id: `session_${chatId}`, _type: 'session', id: chatId, title: 'New Chat',
            messageCount: 0, model: 'test-model', createdAt: at, updatedAt: at
        },
        {
            _id: `conv_${chatId}`, _type: 'conversation', id: chatId, userId: 'u1', title: 'New Chat',
            messages: [], messageCount: 0, createdAt: at, updatedAt: at
        }
    ];
    const db = {
        async find(field, value) {
            const results = docs.filter(d => d[field] === value).map(clone);
            return { count: results.length, results, took_ms: 0 };
        },
        async findAll(field, value) {
            return docs.filter(d => d[field] === value).map(clone);
        },
        async query({ filter = {}, fields = null, limit = 100 } = {}) {
            const results = docs.filter(d => Object.entries(filter).every(([k, v]) => d[k] === v));
            return {
                total: results.length,
                count: results.length,
                took_ms: 0,
                results: results.slice(0, limit).map(d => fields
                    ? Object.fromEntries(fields.filter(f => d[f] !== undefined).map(f => [f, clone(d[f])]))
                    : clone(d))
            };
        },
        async peek(id, { fields = null, arraySlices = [] } = {}) {
            const doc = docs.find(d => d._id === id);
            if (!doc) throw Object.assign(new Error(`not_found: ${id}`), { status: 404, code: 'not_found' });
            const out = {};
            // The engine projects only named fields, and returns the whole doc
            // when no projection is asked for.
            const projection = fields ? fields.filter(f => doc[f] !== undefined) : Object.keys(doc);
            for (const field of projection) out[field] = clone(doc[field]);
            const ranges = {};
            for (const spec of arraySlices) {
                const arr = doc[spec.path] || [];
                const slice = arr.slice(spec.offset, spec.offset + spec.limit);
                out[spec.path] = clone(slice);
                ranges[spec.path] = {
                    offset: spec.offset, returned: slice.length, total: arr.length,
                    has_more: spec.offset + slice.length < arr.length, next_offset: spec.offset + slice.length
                };
            }
            return { id, seq: 1, doc: out, ranges };
        },
        async patch(id, ops) {
            const doc = docs.find(d => d._id === id);
            if (!doc) throw Object.assign(new Error(`not_found: ${id}`), { status: 404, code: 'not_found' });
            for (const op of ops) applyOp(doc, op);
            return { applied: ops.length, seq: 1, doc: clone(doc) };
        },
        async update(id, next) {
            const index = docs.findIndex(d => d._id === id);
            docs[index] = clone(next);
            return { id, doc: clone(next), seq: 1 };
        },
        async insert(doc) {
            const stored = { ...clone(doc), _id: `doc_${docs.length}` };
            docs.push(stored);
            return { id: stored._id, doc: clone(stored), seq: 1 };
        },
        async set(id, path, value) {
            return db.patch(id, [{ op: 'set', path, value }]);
        }
    };
    return { db, docs };
}

test('runner.send dedupes a completion event id and wakes only an unanswered tail', async () => {
    runner.init({
        gatewayUrl: 'http://127.0.0.1:1',
        gatewayKey: null,
        publicOrigin: 'http://localhost:8080',
        embedMessageAsync: async () => {},
        log: () => noopLog,
        getInstructions: async () => '',
        idleMs: 60_000
    });
    const { db, docs } = makeConversationDb('chat_dedupe');
    const user = { id: 'u_dedupe', username: 'dedupe' };
    const instance = await runner.getRunner(user, { db, userId: user.id }, 'chat_dedupe');
    let kicks = 0;
    instance.kick = async () => { kicks += 1; };
    const eventId = 'atask_abc:complete';
    try {
        const first = await instance.send({ content: 'turn ended', completionEventId: eventId });
        assert.equal(first.duplicate, undefined);
        assert.equal(kicks, 1);
        assert.equal(docs[1].messages.length, 1);
        assert.equal(docs[1].messages[0].completionEventId, eventId, 'the event id is persisted on the user message');

        const again = await instance.send({ content: 'turn ended', completionEventId: eventId });
        assert.equal(again.duplicate, true);
        assert.equal(again.resumed, true, 'the crash window between append and run start is repaired');
        assert.equal(kicks, 2);
        assert.equal(docs[1].messages.length, 1, 'the completion message is never appended twice');

        docs[1].messages.push({ id: 'msg_answered', role: 'assistant', content: 'done', idx: 1 });
        docs[1].messageCount = 2;
        const answered = await instance.send({ content: 'turn ended', completionEventId: eventId });
        assert.equal(answered.resumed, false);
        assert.equal(kicks, 2, 'an answered turn wakes nothing');
        assert.equal(docs[1].messages.length, 2);
    } finally {
        clearTimeout(instance.idleTimer);
    }
});

test('executeToolCalls hands an agents.send outcome to the receiver and keeps the tool JSON intact', async () => {
    runner.init({
        gatewayUrl: 'http://127.0.0.1:1',
        gatewayKey: null,
        publicOrigin: 'http://localhost:8080',
        embedMessageAsync: async () => {},
        log: () => noopLog,
        getInstructions: async () => '',
        idleMs: 60_000
    });
    const { db, docs } = makeConversationDb('chat_tool_intercept');
    const user = { id: 'u_tool', username: 'tool' };

    const dispatcherPool = {
        registry: new Map([['tools', {}]]),
        async ensureConnected() {},
        getStorageOrigin: () => null,
        hasToolPrefix: () => true,
        async callTool(name, args) {
            if (args.method === 'agents.watch') return mcpText(watchBody({ state: 'active' }));
            assert.equal(args.method, 'agents.send');
            return mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', pendingId: 'p1' });
        }
    };
    const originalGetForUser = mcpPool.getForUser;
    mcpPool.getForUser = async () => dispatcherPool;
    const manager = agentTasks.init({
        log: () => noopLog,
        getPool: () => dispatcherPool,
        getRunner: () => ({ send: async () => ({ message: { id: 'msg_x' } }) }),
        pollMs: 5,
        cursorPersistMs: 0,
        backoffMaxMs: 5
    });
    const instance = await runner.getRunner(user, { db, userId: user.id }, 'chat_tool_intercept');
    try {
        const executed = await instance.executeToolCalls({
            idx: 0,
            exchangeId: 'ex1',
            messageId: 'm1',
            toolCalls: [{
                id: 'tc1',
                function: {
                    name: 'tools',
                    arguments: JSON.stringify({ method: 'agents.send', payload: { host: 'h1', session: 's1', text: 'do it' } })
                }
            }]
        });
        assert.equal(executed, true);
        const toolMessage = docs[1].messages.find(m => m.role === 'tool');
        assert.ok(toolMessage, 'the tool result is persisted as before');
        const payload = JSON.parse(toolMessage.content);
        assert.equal(payload.state, 'started', 'the original send JSON is preserved');
        assert.match(payload.taskId, /^atask_[0-9a-f]{32}$/, 'the taskId is attached to the tool result');
        const tasks = docs.filter(d => d._type === 'agent_task');
        assert.equal(tasks.length, 1, 'exactly one durable task was created');
        assert.equal(tasks[0].id, payload.taskId);
        assert.equal(tasks[0].conversationId, 'chat_tool_intercept');
    } finally {
        manager.stopAll();
        mcpPool.getForUser = originalGetForUser;
        clearTimeout(instance.idleTimer);
    }
});

// ------------------------------------------- milestone statuses (stall/wait)

test('parseWatchResult: task.pending is consumed as pendingInput — malformed shape is a contract error', () => {
    const ok = parseWatchResult(mcpText(watchBody({
        state: 'active',
        pending: [{ kind: 'approval', toolCallId: 'tc1' }, { kind: 'stray' }]
    })));
    assert.deepEqual(
        ok.pendingInput,
        [{ kind: 'approval', toolCallId: 'tc1', inputNeededId: null, confirmation: null, toolName: null, displayName: null, invocationMessage: null }]
    );
    assert.equal(parseWatchResult(mcpText(watchBody({ state: 'active' }))).pendingInput, null,
        'absence is "not observable", never "nothing is waiting"');
    assert.throws(() => parseWatchResult(mcpText(watchBody({ state: 'active', pending: 'nope' }))), AgentTaskContractError);
});

test('no progress past the stall threshold marks the task stalled — never terminal, never cancelled — and progress clears it', async () => {
    const store = makeStore();
    let recovering = false;
    let parts = 0;
    const pool = makePool(async () => {
        if (recovering) {
            parts += 7;
            // the delegated turn streams parts — real, task-scoped progress
            return mcpText(watchBody({ state: 'active', turn: { id: 'turn-1', startedAt: '2026-11-28T10:00:00.000Z', parts } }, 'c1'));
        }
        return mcpText(watchBody({ state: 'active' }, 'c1'));
    });
    const { manager, dbInstance, log } = harness({ store, pool, runner: makeRunner(), managerOptions: { stallMs: 6, pollMs: 2 } });
    try {
        const { taskId } = await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => store.docs[0].status === 'running', { label: 'first progress persisted' });
        // envelope frozen from here: no host events for this task, no real progress
        await waitFor(() => store.docs[0].status === 'stalled', { label: 'stall threshold trips' });
        assert.equal(store.docs[0].state, 'watching', 'a stall is a mark, not a terminal');
        assert.equal(store.docs[0].completion, null, 'a stall never completes a task');
        assert.ok(pool.calls.length >= 2, 'the loop keeps polling through a stall');
        assert.ok(log.entries.some(e => e.level === 'info' && /agent task status/.test(e.message)), 'the transition is logged once');

        recovering = true; // scoped turn parts stream — real progress arrives
        await waitFor(() => store.docs[0].status === 'running', { label: 'progress clears the stall' });
        assert.equal(store.docs[0].state, 'watching');
        assert.equal(store.docs[0].lastError, null, 'a stall is not an error');
        assert.ok(taskId);
    } finally {
        manager.stopAll();
    }
});

test('watchPayload watches by turnId once a started send maps the handle — pendingId never rides along', async () => {
    const store = makeStore();
    const pool = makePool(async () => mcpText(watchBody({ state: 'active', turnId: 'turn-9', pendingId: 'pnd-9' }, 'c1')));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner(), managerOptions: {} });
    try {
        // the REAL started-send shape: string `handle` plus an echoed turnId —
        // the mapping is proven at creation, so every watch goes out by turn.
        await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one', args: {},
            result: mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', handle: 'pnd-9', turnId: 'turn-9' })
        });
        await waitFor(() => pool.calls.length >= 3, { label: 'three watches' });
        assert.equal(store.docs[0].target.turnId, 'turn-9');
        assert.equal(store.docs[0].target.pendingId, 'pnd-9', 'the handle stays recorded for audit');
        assert.ok(pool.calls.length >= 1);
        for (const [i, c] of pool.calls.entries()) {
            assert.equal(c.payload.turnId, 'turn-9', `watch ${i + 1} names the mapped turn`);
            assert.ok(!('pendingId' in c.payload), `watch ${i + 1} omits the pending handle — the contract is exclusive`);
        }
    } finally {
        manager.stopAll();
    }
});

test('watchPayload switches from pendingId to turnId exactly when the mapping lands — never both', async () => {
    const store = makeStore();
    const shapes = [
        { state: 'pending', pendingId: 'pnd-9' },
        { state: 'active', turnId: 'turn-9', pendingId: 'pnd-9' }
    ];
    const pool = makePool(async (args, index) => mcpText(watchBody(shapes[Math.min(index, shapes.length - 1)], `c${index + 1}`)));
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner(), managerOptions: {} });
    try {
        // handle-only send: nothing is mapped yet, so the early watches can only
        // address the pending handle
        await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one', args: {},
            result: mcpText({ state: 'started', host: 'h1', session: 's1', chat: 'c1', handle: 'pnd-9' })
        });
        await waitFor(() => store.docs[0].target.turnId === 'turn-9', { label: 'consumption proven by an active sighting' });
        await waitFor(() => pool.calls.length >= 4, { label: 'watches past the mapping' });
        assert.equal(pool.calls[0].payload.pendingId, 'pnd-9', 'pre-mapping watches address the pending handle');
        assert.ok(!('turnId' in pool.calls[0].payload), 'pre-mapping watches carry no turn');
        for (const [i, c] of pool.calls.entries()) {
            assert.ok(!('pendingId' in c.payload) || !('turnId' in c.payload), `watch ${i + 1}: the handles are mutually exclusive on the wire`);
        }
        for (const [i, c] of pool.calls.slice(2).entries()) {
            assert.equal(c.payload.turnId, 'turn-9', `post-mapping watch ${i + 3} names the turn`);
            assert.ok(!('pendingId' in c.payload), `post-mapping watch ${i + 3} omits pendingId entirely`);
        }
    } finally {
        manager.stopAll();
    }
});

test('parseWatchResult: task.note (singular) carries diagnostic text the same as notes', () => {
    assert.equal(parseWatchResult(mcpText(watchBody({ state: 'unknown', note: 'the host does not carry this turn' }))).notes,
        'the host does not carry this turn');
    assert.equal(parseWatchResult(mcpText(watchBody({ state: 'unknown', notes: 'plural wins when both appear' }))).notes,
        'plural wins when both appear');
});

test('a host-global cursor advance is NOT task progress: lastProgressAt holds and the task still stalls', async () => {
    const store = makeStore();
    let call = 0;
    const pool = makePool(async () => {
        call += 1;
        // identical task envelope every poll; only the top-level cursor moves —
        // unrelated sessions advancing the host-global sequence
        return mcpText(watchBody({ state: 'active' }, `global-${call}`));
    });
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner(), managerOptions: { stallMs: 6, pollMs: 2 } });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => pool.calls.length >= 2, { label: 'first polls' });
        const stampBefore = store.docs[0].lastProgressAt;
        assert.ok(stampBefore, 'the first state transition was real progress');
        await waitFor(() => pool.calls.length >= 7, { label: 'polls with advancing global cursor' });
        assert.equal(store.docs[0].lastProgressAt, stampBefore,
            'cursor movement alone must never refresh lastProgressAt');
        await waitFor(() => store.docs[0].status === 'stalled', { label: 'stall trips despite the advancing cursor' });
        assert.equal(store.docs[0].state, 'watching', 'still watching, never cancelled');
        assert.match(String(store.docs[0].cursor), /^global-/,
            'the drain cursor keeps following the host-global feed');
        assert.ok(store.docs[0].cursor === `global-${call}`, 'the persisted cursor is the latest drain position');
    } finally {
        manager.stopAll();
    }
});

test('an observable pending approval holds the task at waiting-input beyond the stall threshold, and clears on progress', async () => {
    const store = makeStore();
    let phase = 'approval';
    const pool = makePool(async () => {
        if (phase === 'approval') {
            return mcpText(watchBody({
                state: 'active',
                pending: [{ kind: 'approval', toolCallId: 'tc1', confirmation: 'parameters' }]
            }, 'c1'));
        }
        return mcpText(watchBody({ state: 'active' }, 'c2'));
    });
    const { manager, dbInstance } = harness({ store, pool, runner: makeRunner(), managerOptions: { stallMs: 6, pollMs: 2 } });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => store.docs[0].status === 'waiting-input', { label: 'approval observed' });
        await waitFor(() => pool.calls.length >= 5, { label: 'polls continue while waiting' });
        assert.equal(store.docs[0].status, 'waiting-input', 'a turn blocked on the user shows no stream progress yet is NOT stalled');
        assert.equal(store.docs[0].state, 'watching');
        phase = 'clear';
        await waitFor(() => store.docs[0].status === 'running', { label: 'approval cleared → running' });
    } finally {
        manager.stopAll();
    }
});

test('terminal transitions persist the milestone-facing status: complete→complete, error→failed, cancelled→cancelled', async () => {
    const cases = [
        [{ state: 'complete', terminal: true }, 'complete'],
        [{ state: 'failed', terminal: true }, 'failed'],
        [{ state: 'cancelled', terminal: true }, 'cancelled']
    ];
    for (const [watchTask, expected] of cases) {
        const env = await runToTerminal(watchTask);
        try {
            const doc = env.store.docs.find(d => d._type === 'agent_task');
            assert.equal(doc.status, expected, `terminal watch state maps to status '${expected}'`);
            assert.equal(doc.state, 'terminal');
        } finally {
            env.manager.stopAll();
        }
    }
});

// --------------------------------------------------- per-conversation indicator

test('summarizeConversationTasks: count, priority (waiting-input > stalled > running), terminal excluded, conversation isolated', () => {
    const { summarizeConversationTasks } = require('./agent-tasks');
    const docs = [
        { id: 'a', conversationId: 'chat_one', state: 'watching', status: 'running' },
        { id: 'b', conversationId: 'chat_one', state: 'watching', status: 'stalled' },
        { id: 'c', conversationId: 'chat_one', state: 'terminal', status: 'complete', terminalState: 'complete', outcome: 'unknown' },
        { id: 'd', conversationId: 'chat_two', state: 'watching', status: 'waiting-input' },
        { id: 'e', conversationId: 'chat_one', state: 'watching', status: 'waiting-input' }
    ];
    const one = summarizeConversationTasks(docs, 'chat_one');
    assert.equal(one.count, 3, 'own live tasks only');
    assert.equal(one.state, 'waiting-input', 'waiting-input outranks stalled and running');
    assert.deepEqual(one.tasks.map(t => t.id), ['a', 'b', 'e'], 'the live task list rides beside count/state');
    const two = summarizeConversationTasks(docs, 'chat_two');
    assert.equal(two.count, 1);
    assert.equal(two.state, 'waiting-input');
    assert.equal(two.tasks.length, 1);
    assert.equal(summarizeConversationTasks(docs, 'chat_none'), null, 'no records → null (hidden)');
    // every own record terminal (undated) → null; an unknown status counts but never outranks
    const settled = docs.map(d => ({ ...d, state: 'terminal', status: 'complete' }));
    assert.equal(summarizeConversationTasks(settled, 'chat_one'), null, 'terminal clearing hides the indicator');
    // a recently-terminal task rides in `tasks` for the done chip, still not in count/state
    const justDone = [{ id: 'z', conversationId: 'chat_one', state: 'terminal', status: 'complete', completion: { at: new Date().toISOString() } }];
    const doneSummary = summarizeConversationTasks(justDone, 'chat_one');
    assert.equal(doneSummary.count, 0);
    assert.equal(doneSummary.tasks.length, 1);
    assert.equal(doneSummary.tasks[0].status, 'complete');
    const odd = [{ id: 'x', conversationId: 'chat_one', state: 'watching', status: 'weird' }];
    const oddSummary = summarizeConversationTasks(odd, 'chat_one');
    assert.equal(oddSummary.count, 1);
    assert.equal(oddSummary.state, 'running', 'a status outside the vocabulary counts but falls back to running priority');
    assert.equal(summarizeConversationTasks(null, 'chat_one'), null);
});

test('the indicator rides persisted transitions only — creation, waiting-input, terminal — never poll spam', async () => {
    const store = makeStore();
    const notifies = [];
    let phase = 'active';
    const pool = makePool(async (args, index) => {
        if (phase === 'approval') {
            return mcpText(watchBody({ state: 'active', pending: [{ kind: 'approval', toolCallId: 'tc1' }] }, 'c2'));
        }
        if (phase === 'done') return mcpText(watchBody({ state: 'complete', terminal: true }, 'c3'));
        return mcpText(watchBody({ state: 'active' }, 'c1'));
    });
    const { manager, dbInstance } = harness({
        store, pool, runner: makeRunner(),
        managerOptions: { notifyStatus: (userId, conversationId, summary) => notifies.push({ userId, conversationId, summary }) }
    });
    try {
        await manager.handleSendOutcome({ user: USER, dbInstance, conversationId: 'chat_one', args: {}, result: SEND_RESULT });
        await waitFor(() => notifies.length >= 1, { label: 'creation notify' });
        assert.equal(notifies[0].userId, USER.id);
        assert.equal(notifies[0].conversationId, 'chat_one');
        assert.equal(notifies[0].summary.count, 1, 'creation itself is the first push — no snapshot fires mid-run');
        assert.equal(notifies[0].summary.state, 'running');
        assert.equal(notifies[0].summary.tasks.length, 1);
        assert.equal(notifies[0].summary.tasks[0].status, 'running');

        // unchanged status across several polls: no re-notify
        const pollsBefore = pool.calls.length;
        await waitFor(() => pool.calls.length >= pollsBefore + 3, { label: 'polls with no transition' });
        assert.equal(notifies.length, 1, 'poll spam never reaches the UI');

        phase = 'approval';
        await waitFor(() => notifies.some(n => n.summary?.state === 'waiting-input'), { label: 'waiting-input notify' });

        phase = 'done';
        await waitFor(() => notifies.some(n => n.summary?.count === 0), { label: 'terminal notify clears the live count' });
        assert.equal(notifies[notifies.length - 1].conversationId, 'chat_one', 'terminal notify stays bound to the originating chat');
    } finally {
        manager.stopAll();
    }
});

// --------------------------------------------------- status read surface

test('agent_tasks internal tool lists live tasks, hides terminal by default, and resolves one by id', async () => {
    const { executeInternalTool } = require('./internal-tools');
    const store = makeStore();
    const watching = await seedTask(store, { taskId: `atask_${'b'.repeat(32)}`, conversationId: 'chat_live' });
    await store.patch(watching.doc._id, [
        { op: 'set', path: 'status', value: 'waiting-input' },
        { op: 'set', path: 'lastProgressAt', value: '2026-11-28T10:00:05.000Z' }
    ]);
    const terminal = await seedTask(store, {
        taskId: `atask_${'c'.repeat(32)}`,
        conversationId: 'chat_done',
        state: 'terminal',
        terminalState: 'error',
        outcome: 'failed'
    });
    const completion = seededCompletion(terminal.doc, 'error', { outcome: 'failed', error: 'boom' });
    await store.patch(terminal.doc._id, [
        { op: 'set', path: 'completion', value: completion },
        { op: 'set', path: 'status', value: 'failed' },
        { op: 'set', path: 'terminalAt', value: '2026-11-28T10:01:00.000Z' }
    ]);
    const ctx = { user: USER, dbInstance: { db: store, dbName: 'chat_one' } };
    const live = JSON.parse((await executeInternalTool('agent_tasks', {}, ctx)).content[0].text);
    assert.equal(live.total, 1, 'terminal records are hidden by default');
    assert.equal(live.tasks[0].id, watching.taskId);
    assert.equal(live.tasks[0].status, 'waiting-input');
    assert.equal(live.tasks[0].target.session, 's1');

    const byId = JSON.parse((await executeInternalTool('agent_tasks', { id: terminal.taskId }, ctx)).content[0].text);
    assert.equal(byId.total, 1, 'an explicit id resolves even a terminal record');
    assert.equal(byId.tasks[0].status, 'failed');
    assert.equal(byId.tasks[0].outcome, 'failed');
    assert.equal(byId.tasks[0].basis, 'seeded');

    const all = JSON.parse((await executeInternalTool('agent_tasks', { include_terminal: true }, ctx)).content[0].text);
    assert.equal(all.total, 2);
});

test('agent_tasks surfaces parked departure state and reattaches explicitly (#103)', async () => {
    const { executeInternalTool } = require('./internal-tools');
    const store = makeStore();
    const seeded = await seedTask(store, { taskId: `atask_${'d'.repeat(32)}`, conversationId: 'chat_one' });
    Object.assign(store.docs[0], {
        state: 'parked',
        status: 'departed',
        parked: {
            reason: 'host-departed', host: 'h1', message: 'unknown host "h1"',
            at: '2026-12-24T10:00:00.000Z', lastStatus: 'running', lastObserved: 'active'
        },
        lastError: { at: '2026-12-24T10:00:00.000Z', message: 'unknown host "h1"', attempts: 1, departed: true }
    });
    let reattached = null;
    const manager = {
        async reattachTask(args) { reattached = args; return { taskId: args.taskId, reattached: true }; },
        async reattachParked() { return { reattached: [], skipped: [] }; }
    };
    const ctx = { user: USER, dbInstance: { db: store, dbName: 'chat_one' }, agentTasksManager: manager };

    const listed = JSON.parse((await executeInternalTool('agent_tasks', {}, ctx)).content[0].text);
    assert.equal(listed.total, 1, 'a parked task is live (not hidden as terminal)');
    assert.equal(listed.tasks[0].state, 'parked');
    assert.equal(listed.tasks[0].status, 'departed');
    assert.equal(listed.tasks[0].parked.reason, 'host-departed');
    assert.equal(listed.tasks[0].parked.lastObserved, 'active', 'the last useful state is retained');
    assert.equal(listed.tasks[0].lastError.message, 'unknown host "h1"');

    const res = JSON.parse((await executeInternalTool('agent_tasks', { action: 'reattach', id: seeded.taskId }, ctx)).content[0].text);
    assert.equal(res.ok, true);
    assert.equal(res.reattached, true);
    assert.equal(reattached.taskId, seeded.taskId);
});

// ------------------------------------------- activity heartbeat (agent.activity)

test('activity push fires only when lastActivityAt changes (real progress), never on unchanged polls; task facts carry through', async () => {
    const store = makeStore();
    const activities = [];
    let parts = 0;
    let streaming = true;
    const pool = makePool(async () => {
        if (streaming) parts += 1;
        const body = watchBody({
            state: 'active',
            turn: { id: 'turn-1', startedAt: '2026-11-28T10:00:00.000Z', parts }
        }, 'c1');
        return mcpText({
            ...body,
            session: { title: 'Delegated task', paths: ['D:\\DEV\\mcp_server'], activity: 'Editing chat.js' },
            chat: { phase: 'in-progress' }
        });
    });
    const { manager, dbInstance } = harness({
        store, pool, runner: makeRunner(),
        managerOptions: {
            pollMs: 5,
            notifyActivity: (userId, conversationId, summary) => activities.push({ userId, conversationId, summary })
        }
    });
    try {
        await manager.handleSendOutcome({
            user: USER, dbInstance, conversationId: 'chat_one',
            args: { text: 'Fix the memory writes', model: 'deepseek-flash-chat' }, result: SEND_RESULT
        });
        await waitFor(() => activities.length >= 2, { label: 'progress heartbeats' });
        const task = activities[activities.length - 1].summary.tasks[0];
        assert.equal(task.title, 'Fix the memory writes', 'send text is the task title');
        assert.equal(task.model, 'deepseek-flash-chat');
        assert.equal(task.repo, 'mcp_server', 'repo comes from the watched working directory');
        assert.equal(task.currentTool, 'Editing chat.js', 'current tool comes from session activity');
        assert.ok(task.lastActivityAt, 'lastActivityAt is carried');

        streaming = false; // parts freeze: no more progress
        const countBefore = activities.length;
        const pollsBefore = pool.calls.length;
        await waitFor(() => pool.calls.length >= pollsBefore + 3, { label: 'quiet polls' });
        assert.equal(activities.length, countBefore, 'unchanged polls never broadcast activity');
    } finally {
        manager.stopAll();
    }
});