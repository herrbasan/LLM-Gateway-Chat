// ============================================
// runner.js — the ConversationRunner (PA-3).
// One runner per active conversation, keyed {userId}:{conversationId}.
// The runner is the ONLY author of conversation state (single-author principle).
// Views attach over SSE: snapshot + live events. Connection state carries no
// semantics — abort is an explicit API call; a closed view is one less listener.
// Design: docs/architecture-conversation-runner.md · frames: docs/_Archive/pa-implementation-spec.md
// PA scope: TOOLS DISABLED (no tools advertised; tool_calls finish persists as-is).
// ============================================

const convStore = require('./conversation-store');
const { TAIL_PAGE_SIZE } = convStore;
const { buildApiMessages, parseFileRef, parseBucketPath, LEADING_TS_REGEX, INLINE_IMAGE_MAX_BYTES, isSupportedImageMime, isSupportedImageExtension } = require('./api-view');
const { buildSystemPrompt } = require('./system-prompt');
const { countApiMessages, breakdownApiMessages } = require('./token-count');
const mcpPool = require('./mcp-pool');
const internalTools = require('./internal-tools');
const agentTasks = require('./agent-tasks');
const { normalizeAppEvent } = require('./hosted-apps');

let DEPS = null;
// deps = { gatewayUrl, gatewayKey, publicOrigin, embedMessageAsync, log, getInstructions, idleMs,
//          embedBatch, getEmbedAvailable, getNvdbClient, nvdbCollection, getRerankerLoaded,
//          queryInstruct, relevanceFloor }
function init(deps) { DEPS = deps; }

// Canonicalize storage URLs in message content (issue #36 architecture):
// every absolute spelling of the storage box origin becomes the host-less
// proxy path /storage/... — implemented in conversation-store so the runner
// and the REST message route share one definition.


// chat.progress spec §2.1: poll interval for chat.status while a workshop
// `chat.send` dispatcher call is in flight.
const CHAT_STATUS_POLL_MS = 2000;

const { gatewayIdentityHeaders } = require('./gateway-identity.js');

// Model capabilities cache (vision filter) — gateway /v1/models, 5 min TTL.
let _modelsCache = { at: 0, models: [] };
async function getModels() {
    if (Date.now() - _modelsCache.at < 5 * 60 * 1000 && _modelsCache.models.length) return _modelsCache.models;
    const resp = await fetch(`${DEPS.gatewayUrl}/v1/models`, {
        headers: { ...gatewayIdentityHeaders(), ...(DEPS.gatewayKey ? { Authorization: `Bearer ${DEPS.gatewayKey}` } : {}) }
    });
    if (!resp.ok) throw new Error(`gateway /v1/models ${resp.status}`);
    const data = await resp.json();
    _modelsCache = { at: Date.now(), models: data.data || [] };
    return _modelsCache.models;
}

const registry = new Map(); // `${userId}:${conversationId}` -> Runner

async function getRunner(user, dbInstance, conversationId) {
    const key = `${user.id}:${conversationId}`;
    let r = registry.get(key);
    if (!r) {
        const candidate = new Runner(user, dbInstance, conversationId);
        await candidate.init();
        r = registry.get(key);
        if (!r) {
            registry.set(key, candidate);
            r = candidate;
        }
    }
    return r;
}

// server.js embedEvents 'status' → conversation stream embed.status event
function handleEmbedStatus(evt) {
    if (!evt?.chatId) return;
    for (const r of registry.values()) {
        if (r.conversationId === evt.chatId) {
            r.broadcast('embed.status', { messageId: evt.messageId, status: evt.embedStatus, embedError: evt.embedError ?? null, idx: evt.msgIdx });
        }
    }
}

// Abort the gateway stream if no data arrives for this long — prevents a hung
// gateway/model from wedging the run forever (the fetch + body reader have no
// other timeout). Reset on every chunk, so slow-but-progressing generations are
// unaffected; only total silence for this window is treated as a stall.
const STREAM_STALL_MS = 300000;
// TTFT trip (2026-08-31): no first chunk within this window = hung request
// (gateway accepted, upstream deadlocked — observed with gemini-flash after
// image-store tool chains: twice silent until reload). Distinct from the
// mid-stream stall: slow-prefill local models still get 2 min of grace, but
// the user no longer stares at a dead bubble for 5 min.
const TTFT_MS = 120000;

// Two-tier tool-hop cap — a safety line against an infinite tool loop,
// distinguished by whether anyone is attached. It must never trip in normal
// operation; it exists to catch "walked away" / "forgot the tab", not to
// bound supervised work. Steps, not time: a loop IS repeated hops, so hops
// are the real failure signal (a wall-clock limit would punish slow-but-
// correct work). Supersedes the flat MAX_TOOL_HOPS = 50 (too low for legit
// archive jobs, and it bit even when a human was watching).
const MAX_TOOL_HOPS_ATTENDED = 200;    // a client is attached (views.size > 0)
const MAX_TOOL_HOPS_UNATTENDED = 100;  // headless — no view (the BFF case that bit us)

// Transient-failure retry (VS Code Copilot-style): a gateway call that fails
// with a TRANSIENT error (network blip, stall, TTFT timeout, 408/429/5xx) is
// retried up to GATEWAY_ATTEMPTS times with linear backoff before the run
// gives up. Deterministic rejections (400/401/403/404/422 — payload, auth,
// model errors) never retry: the next attempt fails identically, so retrying
// is pure waste. When all attempts are spent the run fails loudly as before,
// and the persisted failure note gets the view's Retry affordance.
const GATEWAY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 1500;

// Attaching a conversation must not pay js-tiktoken (≈1.9 MB/s) over the whole
// history just to paint the context pill — 300–1190 ms of synchronous CPU on a
// 5.9 MB chat. A fresh `_countCache` answers instantly; otherwise the count the
// last assistant turn persisted is reused, and a real count only runs when the
// stored payload is small enough that its cost is invisible. 400k chars is
// ≈100k tokens, ≈200 ms worst case.
const SNAPSHOT_COUNT_CHAR_BUDGET = 400000;
function approximatePayloadChars(messages) {
    let chars = 0;
    for (const m of messages) {
        chars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? null).length;
        if (typeof m.reasoning_content === 'string') chars += m.reasoning_content.length;
        if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    }
    return chars;
}

// The HTTP statuses worth another attempt. Other 4xx are deterministic
// rejections the next attempt would repeat verbatim.
function isTransientStatus(status) {
    return status === 408 || status === 429 || status >= 500;
}

// Pull a readable one-liner out of a gateway/provider error body. The gateway
// wraps the provider's JSON inside its own message string (double-encoded), so
// peel layers until the innermost "message" surfaces, then flatten whitespace.
function errorDetailFromBody(text, fallback) {
    let msg = String(text || '');
    for (let i = 0; i < 3; i++) {
        let next = null;
        try { next = JSON.parse(msg)?.error?.message ?? null; } catch { /* not pure JSON */ }
        if (!next) {
            const m = msg.match(/"message"\s*:\s*"((?:[^"\\]|\\.)*)"/);
            next = m ? m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ') : null;
        }
        if (!next || next === msg) break;
        msg = next;
    }
    msg = msg.replace(/\s+/g, ' ').trim();
    if (!msg) return fallback;
    return msg.length > 300 ? msg.slice(0, 300) + '…' : msg;
}

// AHP task id rode into a tool result without rewriting what the tool said: a
// JSON object gains one field, prose gets one trailing line.
function attachTaskId(text, taskId) {
    const raw = String(text ?? '');
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { /* prose result — append instead */ }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (!('taskId' in parsed)) parsed.taskId = taskId;
        return JSON.stringify(parsed);
    }
    return `${raw}\n\n[taskId: ${taskId}]`;
}

// #30/#34 backstop: a chunk label in an outbound tool payload is a context-
// window rendering, never content, and the model cannot self-guard (it never
// sees its own labels). Bare-label values are RESOLVED to their full content
// from the last assembly's label→text map (#34 — the model legitimately means
// "write that content"). A compound near-dup [chunk_NEW ≈ chunk_BASE ...]
// resolves to whichever of its named ids is known — the BASE, per the
// convention "your copy at chunk_X applies", is what the model means and it
// may be the SECOND id, not the first. Unresolvable bare labels are rejected.
// Label-prefixed values are stripped; labels embedded mid-content (the
// YAML-breakage source) are stripped too. All strips/resolves are logged loud
// and flagged in the tool result.
const CHUNK_LABEL_LINE = /^\[chunk_[a-z0-9]+[^\]\n]*\]\n?/;
const CHUNK_LABEL_ONLY = /^(\[chunk_[a-z0-9]+[^\]\n]*\]\s*)+$/;
// Any bracketed chunk-label token anywhere in a string (inline leak): the
// simple [chunk_X], the compound near-dup [chunk_A ≈ chunk_B (...)], the
// diff [chunk_A, diff of chunk_B], and the tombstone [chunk_A RETIRED ...].
const CHUNK_LABEL_ANY = /\[chunk_[a-z0-9]+[^\]]*\]/g;
function scrubChunkLabels(value, hits, resolve = null) {
    if (typeof value === 'string') {
        // Address markers ([mN]) echoed from the transcript view — addressing,
        // never content. Strip silently; they are expected, not a leak.
        if (/\[m\d+\]/.test(value)) value = value.replace(/\[m\d+\]/g, '').trim();
        // Whole value is one or more labels — a "bare label" the model emitted
        // as content. Try EVERY chunk id named in the label: a near-dup is
        // [chunk_NEW ≈ chunk_BASE ...] and the BASE is the content the model
        // means, but it may be the SECOND id, not the first. Prefer the first
        // resolvable id; reject only if none resolve.
        if (CHUNK_LABEL_ONLY.test(value.trim())) {
            const ids = value.match(/chunk_[a-z0-9]+/g) || [];
            for (const id of ids) {
                const resolved = (typeof resolve === 'function') ? resolve(id) : null;
                if (resolved != null) {
                    hits.resolved.push(id);
                    return resolved;
                }
            }
            hits.bare.push(value.trim().slice(0, 60));
            return value;
        }
        // Leading label prefix → strip (existing #30).
        if (CHUNK_LABEL_LINE.test(value)) {
            hits.stripped.push(value.slice(0, 40));
            return value.replace(/^(\[chunk_[a-z0-9]+[^\]\n]*\]\n?)+/, '');
        }
        // Inline label leak mid-content (the YAML-breakage source): strip each
        // token, resolving a known id to its content where possible. Never
        // silent — logged loud and flagged in the tool result.
        let changed = false;
        const out = value.replace(CHUNK_LABEL_ANY, (match) => {
            changed = true;
            const hitIds = match.match(/chunk_[a-z0-9]+/g) || [];
            for (const id of hitIds) {
                const resolved = (typeof resolve === 'function') ? resolve(id) : null;
                if (resolved != null) {
                    hits.resolved.push(id);
                    return resolved;
                }
            }
            hits.stripped.push(match.slice(0, 40));
            return '';
        });
        if (changed) return out;
        return value;
    }
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) value[i] = scrubChunkLabels(value[i], hits, resolve); return value; }
    if (value && typeof value === 'object') { for (const k of Object.keys(value)) value[k] = scrubChunkLabels(value[k], hits, resolve); return value; }
    return value;
}

class Runner {
    constructor(user, dbInstance, conversationId) {
        this.user = user;
        this.dbInstance = dbInstance;
        this.conversationId = conversationId;
        this.session = null;
        this.conv = null;
        this.views = new Set();
        this.inFlight = null;
        // Model captured per send (first-wins per batch run): a later send
        // from another view must not retcon an already-queued run (#27).
        // session.model stays as "last used" — the default for new views.
        this.pendingModel = null;
        this.running = false;
        this.pendingSends = 0;
        this.abortRequested = false;
        this.idleTimer = null;
        this._stallTimer = null;
        this._ttftTimer = null;
        // §5a reporting: per-turn context records (raw/wire/savings/cache hint),
        // ring buffer of the last N turns — the data source for the report view.
        this.contextHistory = [];
        this._lastMsgHashes = null;
        // Context-pill count cache (see buildSnapshot) — invalidated by key change.
        this._countCache = null;
        // init() hydrated this runner; the first buildSnapshot reuses that state.
        this._hydratedFresh = false;
        this._storageOriginCache = undefined;
        // Tail-loading state (Track 2a). `_fullLoaded` false means `conv.messages`
        // holds only the tail window starting at `_baseIdx` — every path that
        // needs the whole history goes through ensureFull()/refresh() first.
        this._fullLoaded = true;
        this._baseIdx = 0;
        this._totalMessages = 0;
        this._convSeq = null;
    }

    /**
     * Hydration is a network round-trip now (nDB lives behind `ndb serve`), so
     * the constructor only stores identity and init() hydrates.
     */
    async init() {
        await this._hydrate();
        this._storageOriginCache = await this._loadStorageOrigin();
        // Orphaned run? The previous process died mid-chain and left its stamp
        // behind — mark the conversation LOUDLY, then clear the stamp. Without
        // this a restart mid-run is a permanent silent stall (2026-08-25).
        if (this.session.activeRun) {
            await this._persistFailureNote('Run interrupted — the server restarted while a run was in flight. Send a message to continue.')
                .catch(err => DEPS.log().error('Orphan-run note failed', null, { chatId: this.conversationId, error: err?.message }, 'Runner'));
            await this._clearActiveRunStamp();
        }
        // Nothing can have written since the read above: the runner is not in
        // the registry until init() resolves, so the first snapshot may reuse it.
        this._hydratedFresh = true;
        this.scheduleIdle();
    }

    /**
     * Cold hydration: the session (tiny), the conversation's nDB id (one
     * `_id`-only query), then a peeked tail. A multi-MB conversation never
     * crosses the wire whole on attach — `db.get` on the full document is
     * exactly what this avoids.
     */
    async _hydrate() {
        const db = this.dbInstance.db;
        const session = await convStore.findSessionOrThrow(db, this.conversationId);
        this.session = session;
        const convId = await convStore.findConversationId(db, this.conversationId);
        if (!convId) {
            // First write of this conversation — nothing to page through.
            const conv = await convStore.findOrCreateConversation(db, session, this.user);
            this.conv = conv;
            this._fullLoaded = true;
            this._baseIdx = 0;
            this._totalMessages = (conv.messages || []).length;
            this._convSeq = null;
            return;
        }
        const tail = await convStore.loadConversationTail(db, convId, { totalHint: session.messageCount });
        this.conv = tail.conv;
        this._fullLoaded = tail.fullLoaded;
        this._baseIdx = tail.baseIdx;
        this._totalMessages = tail.totalMessages;
        this._convSeq = tail.seq;
    }

    ctx() {
        return { user: this.user, dbInstance: this.dbInstance, embedMessageAsync: DEPS.embedMessageAsync, log: DEPS.log() };
    }
    // nDB queries do NOT return live references — the conv/session objects held
    // here go stale when appendConversationMessage (or the old client) writes.
    // Re-read at every state-consuming point. (First acceptance bug, 2026-08-24.)
    // The FULL load: any mutating or payload-assembling path needs the whole
    // history, so refresh() always supersedes a partial tail.
    async refresh() {
        const { session, conv } = await convStore.loadSessionAndConversation(this.dbInstance.db, this.conversationId, this.user);
        this.session = session;
        this.conv = conv;
        this._fullLoaded = true;
        this._baseIdx = 0;
        this._totalMessages = (conv.messages || []).length;
        this._convSeq = null;
    }

    // A partially loaded runner must load the whole conversation before it can
    // read, assemble or mutate history. Cheap no-op once full.
    async ensureFull() {
        if (this._fullLoaded) return;
        await this.refresh();
    }
    scheduleIdle() {
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.maybeUnload(), DEPS.idleMs || 10 * 60 * 1000);
    }
    maybeUnload() {
        if (this.views.size === 0 && !this.running) {
            clearTimeout(this.idleTimer);
            registry.delete(`${this.user.id}:${this.conversationId}`);
        } else {
            this.scheduleIdle();
        }
    }
    touch() { this.scheduleIdle(); }

    // Active-run stamp: durable "a run chain is in flight" marker on the
    // session doc — set when the loop starts, cleared when it drains. Survives
    // a process kill, which is exactly when it's needed (orphan detection).
    async _setActiveRunStamp() {
        await this.refresh();
        this.session.activeRun = { startedAt: new Date().toISOString() };
        await this.dbInstance.db.update(this.session._id, this.session);
        // Let attached views reflect in-flight state in the chat list (#23).
        this.broadcast('run.state', { running: true });
    }

    async _clearActiveRunStamp() {
        await this.refresh();
        if (!this.session.activeRun) return;
        delete this.session.activeRun;
        await this.dbInstance.db.update(this.session._id, this.session);
        this.broadcast('run.state', { running: false });
    }

    // Persist a run failure as an assistant message (error flag) — the durable
    // counterpart of the transient 'error' broadcast, which only reaches
    // continuously-attached views. Everyone else (reconnect, background
    // reclaim, restart) got a quiet stop; this makes the failure part of the
    // conversation record. ⚠️ in the content makes it unmistakable; error:true
    // lets the view style the bubble.
    // retryable marks whether the view should offer the Retry affordance on
    // this note (default true). Notes whose remedy is NOT a re-run pass false
    // (no-model → pick a model; tool-hop cap → "continue", not "redo").
    async _persistFailureNote(detail, { atIdx = null, messageId = null, model = null, retryable = true } = {}) {
        const msg = {
            conversationId: this.conversationId,
            role: 'assistant',
            content: `⚠️ ${detail}`,
            model: model || this.conv?.model || undefined,
            error: true,
            retryable
        };
        if (messageId) msg.id = messageId;
        const { message: stored } = atIdx !== null
            ? await convStore.insertConversationMessageAt(this.ctx(), { conversationId: this.conversationId, message: msg, atIdx })
            : await convStore.appendConversationMessage(this.ctx(), msg);
        this.broadcast('msg.assistant', this.viewMessage(stored));
        return stored;
    }

    // Stall detector: abort the in-flight gateway request if no data flows for
    // STREAM_STALL_MS. Reset on every chunk (consume) — a hung stream (gateway
    // accepted but never streams, or stalls mid-generation) is the failure mode
    // this guards against.
    resetStallTimer() {
        clearTimeout(this._stallTimer);
        this._stallTimer = setTimeout(() => {
            if (this.inFlight && !this.inFlight.stalled) {
                this.inFlight.stalled = true;
                DEPS.log().warn('Runner stream stall', { chatId: this.conversationId, ms: STREAM_STALL_MS }, 'Runner');
                this.inFlight.controller.abort();
            }
        }, STREAM_STALL_MS);
    }

    // ---- view attach (SSE: snapshot + live events) ----
    attach(req, res) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-transform',
            'Connection': 'keep-alive'
        });
        res.write(':ok\n\n');
        // buildSnapshot is async (real payload count) — send when ready.
        this.buildSnapshot().then(snap => this.sendTo(res, 'snapshot', snap))
            .catch(e => DEPS.log().warn('Snapshot build failed', { chatId: this.conversationId, error: e.message }, 'Runner'));
        this.views.add(res);
        const ka = setInterval(() => { try { res.write(':ka\n\n'); } catch { /* view gone */ } }, 15000);
        req.on('close', () => { clearInterval(ka); this.views.delete(res); });
        this.touch();
    }

    sendTo(res, event, data) {
        try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { /* view gone */ }
    }
    broadcast(event, data) {
        for (const res of this.views) this.sendTo(res, event, data);
        // Multiplex into the user-level stream (issue #19): the browser view
        // listens on ONE shared /api/events SSE and routes by chatId, instead of
        // holding one EventSource open per chat.
        DEPS.emitUserEvent?.(this.user.id, this.conversationId, event, data);
    }

    async recordAppEvent(raw) {
        const input = normalizeAppEvent(raw);
        await this.refresh();
        const issued = this.conv.messages.find(m => m.role === 'tool'
            && m.toolName === 'chat_app_open'
            && m.toolUi?.kind === 'hosted-app'
            && m.toolUi?.appInstanceId === input.appInstanceId
            && m.toolUi?.app === input.app);
        if (!issued) {
            const err = new Error(`app event: appInstanceId ${input.appInstanceId} was not issued in this conversation`);
            err.statusCode = 403;
            throw err;
        }
        const events = Array.isArray(this.conv.appEvents) ? [...this.conv.appEvents] : [];
        const duplicate = events.find(event => event.appInstanceId === input.appInstanceId
            && event.type === input.type
            && event.path === input.path
            && event.sourceSha256 === input.sourceSha256
            && event.pdfUrl === input.pdfUrl);
        if (duplicate) return { event: duplicate, duplicate: true };

        const event = {
            id: 'appEvent_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10),
            ...input,
            at: new Date().toISOString(),
            consumedAt: null
        };
        events.push(event);
        const updatedAt = new Date().toISOString();
        await this.dbInstance.db.patch(this.conv._id, [
            { op: 'set', path: 'appEvents', value: events },
            { op: 'set', path: 'updatedAt', value: updatedAt }
        ]);
        this.conv.appEvents = events;
        this.conv.updatedAt = updatedAt;
        this.broadcast('app.event', event);
        this.touch();
        return { event, duplicate: false };
    }

    _pendingAppEvents() {
        return (Array.isArray(this.conv.appEvents) ? this.conv.appEvents : []).filter(event => !event.consumedAt);
    }

    async _consumeAppEventsInRun() {
        if (!this._appEventIdsInRun || this._appEventIdsInRun.size === 0) return;
        await this.refresh();
        const consumedAt = new Date().toISOString();
        let changed = false;
        const events = (Array.isArray(this.conv.appEvents) ? this.conv.appEvents : []).map(event => {
            if (!this._appEventIdsInRun.has(event.id) || event.consumedAt) return event;
            changed = true;
            return { ...event, consumedAt };
        });
        this._appEventIdsInRun.clear();
        if (!changed) return;
        await this.dbInstance.db.patch(this.conv._id, [
            { op: 'set', path: 'appEvents', value: events },
            { op: 'set', path: 'updatedAt', value: consumedAt }
        ]);
        this.conv.appEvents = events;
        this.conv.updatedAt = consumedAt;
    }

    // Progress indication: log + broadcast a phase transition so a view (and the
    // logs) can show what the backend is doing between run.start and the first
    // delta. Phases: assembling → streaming → (tool.start/end) → run.end.
    _status(phase, message) {
        DEPS.log().info('Runner phase', { chatId: this.conversationId, phase, message }, 'Runner');
        this.broadcast('run.status', { messageId: this.inFlight?.messageId ?? null, phase, message });
    }

    // View form (contract #1): densified attachments + {content, timestamp} split.
    // Shared with GET /api/chats/:id/messages (conversation-store.viewMessage) so
    // a paged older message renders exactly like a snapshot one.
    viewMessage(m, absIdx) {
        return convStore.viewMessage(m, absIdx, { storageOrigin: this._storageOrigin() });
    }

    // Storage-box origin for URL canonicalization — resolved once at init (the
    // user's MCP server list is a DB read now, so viewMessage cannot reach for
    // it synchronously). A null origin still canonicalizes the known spellings.
    async _loadStorageOrigin() {
        const pool = await mcpPool.getForUser(this.user, this.dbInstance);
        return pool.getStorageOrigin();
    }

    _storageOrigin() {
        return this._storageOriginCache === undefined ? null : this._storageOriginCache;
    }

    // The browser only ever renders a tail window — a 500-message conversation
    // must not ship 500 messages on every attach. Absolute indexes are preserved
    // (`baseIdx`) so the view can page older turns from
    // GET /api/chats/:id/messages without a coordinate change.
    _snapshotWindow() {
        const all = this.conv.messages || [];
        if (!this._fullLoaded) return { slice: all, baseIdx: this._baseIdx, totalMessages: this._totalMessages };
        const totalMessages = all.length;
        if (totalMessages <= TAIL_PAGE_SIZE) return { slice: all, baseIdx: 0, totalMessages };
        let start = Math.max(0, totalMessages - TAIL_PAGE_SIZE);
        const inflightIdx = this.inFlight?.idx;
        if (typeof inflightIdx === 'number' && inflightIdx >= 0 && inflightIdx < start) start = inflightIdx;
        // Same turn-boundary rule as the store: a window must not open mid-turn.
        while (start > 0 && all[start].role !== 'user') start--;
        return { slice: all.slice(start), baseIdx: start, totalMessages };
    }

    async buildSnapshot() {
        // init() just hydrated this runner; the flag is consumed once, so every
        // later warm snapshot still re-reads state written by other routes — the
        // tail while only a tail is loaded, the full document once it is.
        if (this._hydratedFresh) this._hydratedFresh = false;
        else if (this._fullLoaded) await this.refresh();
        else await this._hydrate();
        const { slice, baseIdx, totalMessages } = this._snapshotWindow();
        const endsAtTail = baseIdx + slice.length === totalMessages;
        const lastAssistant = [...slice].reverse().find(m => m.role === 'assistant' && (m.usage || m.context));
        // The pill means "how close am I to the limit" — the on-the-wire payload
        // (post retirement transform), NOT the raw stored history. Run
        // the same assembly a turn would, and count that, so load and live agree.
        let realContext = null;
        try {
            const models = await getModels();
            const entry = models.find(m => m.id === this.session.model);
            const vision = entry?.capabilities?.vision === true;
            const windowSize = lastAssistant?.context?.window_size ?? entry?.capabilities?.contextWindow ?? null;
            const tools = await this._assembleTools(vision);
            // Counting 786k tokens costs ~1.5s per pass (js-tiktoken ~1.9 MB/s) and
            // every attach paid it TWICE — even with no retirements, where raw IS
            // the wire array (same reference). Cache by everything the count
            // depends on: every writer of those inputs bumps conv/session
            // updatedAt (message writes, setRetirements, PATCH), so a matching
            // key means the count is still current.
            const cacheKey = JSON.stringify([
                this.conversationId, this.conv.updatedAt, this.session.updatedAt,
                this.session.model, vision, tools.length
            ]);
            let used = null;
            let raw = null;
            if (this._countCache && this._countCache.key === cacheKey) {
                used = this._countCache.realUsed;
                raw = this._countCache.rawUsed;
            } else if (lastAssistant?.context?.used_tokens != null && endsAtTail && slice.lastIndexOf(lastAssistant) === slice.length - 1) {
                // Zero-tiktoken attach: the last assistant turn persisted the
                // exact context shape the view renders, counted from the payload
                // that turn sent. With nothing appended since, it IS the freshest
                // reading available — painting it costs no CPU at all.
                realContext = lastAssistant.context;
            } else if (this._fullLoaded && approximatePayloadChars(this.conv.messages) <= SNAPSHOT_COUNT_CHAR_BUDGET) {
                // Never assemble a payload from a partial tail: the count has to
                // describe the whole history the next turn sends.
                const { apiMessages, rawMessages } = await this._assemblePayload();
                used = countApiMessages(apiMessages, this.session.model, tools);
                raw = rawMessages === apiMessages ? used : countApiMessages(rawMessages, this.session.model, tools);
                this._countCache = { key: cacheKey, realUsed: used, rawUsed: raw };
            } else {
                // Large history (or only a tail loaded), no cached count, nothing
                // persisted to reuse: skip the tiktoken pass and leave the pill
                // without a fresh reading rather than stall the snapshot. Said out
                // loud so a missing number is traceable, never a mystery.
                DEPS.log().debug('Snapshot context count skipped (large history)', { chatId: this.conversationId, messages: totalMessages, fullLoaded: this._fullLoaded }, 'Runner');
            }
            // A large unpainted history falls through to the persisted context
            // below — an undercount bounded by the turns since that reading,
            // never a silent 1.2s stall inside GET /snapshot.
            if (used != null) {
                realContext = {
                    window_size: windowSize,
                    used_tokens: used,
                    raw_tokens: raw,
                    available_tokens: windowSize != null ? Math.max(0, windowSize - used) : null,
                    strategy_applied: false,
                    counted: 'runner'
                };
            }
        } catch (e) {
            DEPS.log().warn('Snapshot context count failed', { chatId: this.conversationId, error: e.message }, 'Runner');
        }
        if (realContext == null && lastAssistant?.context) realContext = lastAssistant.context;
        // Delegated VS Code work for THIS conversation — the view's indicator
        // binds to the attach/reconnect snapshot, live flips ride agent.task.
        const agentTaskSummary = await agentTasks.summarizeConversationTasks(
            await this.dbInstance.db.findAll('_type', agentTasks.TASK_TYPE),
            this.conversationId
        );
        return {
            meta: {
                id: this.session.id,
                title: this.session.title,
                model: this.session.model,
                systemPrompt: this.session.systemPrompt || '',
                mode: this.session.mode || 'direct',
                chunkTransform: this.session.chunkTransform === true,
                category: this.session.category ?? null,
                summary: this.session.summary ?? null,
                pinned: !!this.session.pinned,
                // Active retirements ({ hash: { distill, at, label } }) so the view
                // can show WHICH chunks the model retired + read each distillation.
                retirements: this.session.retirements || {}
            },
            messages: slice.map((m, i) => this.viewMessage(m, baseIdx + i)),
            baseIdx,
            totalMessages,
            hasMore: baseIdx > 0,
            convSeq: this._convSeq,
            appEvents: Array.isArray(this.conv.appEvents) ? this.conv.appEvents : [],
            inFlight: this.inFlight ? this.inFlightView() : null,
            running: this.running,
            agentTasks: agentTaskSummary,
            contextHistory: this.contextHistory,
            lastRun: lastAssistant ? { usage: lastAssistant.usage ?? null, context: realContext } : { usage: null, context: realContext }
        };
    }

    inFlightView() {
        const f = this.inFlight;
        return {
            id: f.messageId, idx: f.idx, role: 'assistant', model: f.model,
            content: f.content, reasoning_content: f.reasoning_content,
            thinking_signature: f.thinkingSignature ?? null,
            streamStats: null, usage: null, context: null,
            tool_calls: f.toolCalls.filter(Boolean).length ? f.toolCalls.filter(Boolean) : null,
            timestamp: f.startedAt, exchangeId: f.exchangeId, finishReason: null,
            isStreaming: true, embedStatus: 'pending'
        };
    }

    // ---- send: append user message (single author), queue the run ----
    async send(body) {
        // Validate BEFORE any write: an invalid preview payload is a caller bug
        // and must leave the conversation untouched (the route maps it to 400).
        const previewContext = convStore.validatePreviewContext(body.previewContext);
        const clientId = typeof body.clientId === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(body.clientId)
            ? body.clientId : null;
        // Server-side completion injection (agent-tasks) carries the completion
        // event id so a re-send after a crash can never append the turn twice.
        let completionEventId = null;
        if (body.completionEventId !== undefined && body.completionEventId !== null) {
            if (typeof body.completionEventId !== 'string' || !/^[A-Za-z0-9_.:#-]{8,200}$/.test(body.completionEventId)) {
                throw new Error('send: completionEventId must be a completion event id');
            }
            completionEventId = body.completionEventId;
        }
        // A retry after a lost response must not append the same user turn twice.
        // The optional client id makes send idempotent while the view keeps its
        // optimistic outbox entry outside canonical history (#54).
        await this.refresh();
        if (clientId) {
            const existing = this.conv.messages.find(m => m.role === 'user' && m.clientId === clientId);
            if (existing) return { message: existing, duplicate: true };
        }
        // The event id is the durable dedupe key for a completion message. A
        // duplicate only needs a wake when the stored turn is the tail and no run
        // is active — the crash window between "message persisted" and "run
        // started". An answered or in-flight turn is left alone, so recovery can
        // never start a second run for the same event.
        if (completionEventId) {
            const existing = this.conv.messages.find(m => m.role === 'user' && m.completionEventId === completionEventId);
            if (existing) {
                const isTail = this.conv.messages[this.conv.messages.length - 1]?.id === existing.id;
                const resumed = isTail && !this.running;
                if (resumed) {
                    this.pendingSends++;
                    await this.kick();
                }
                return { message: existing, duplicate: true, resumed };
            }
        }
        const { message } = await convStore.appendConversationMessage(this.ctx(), {
            conversationId: this.conversationId,
            role: 'user',
            content: body.content || '',
            attachments: body.attachments,
            model: body.model || this.session.model || null,
            clientId,
            completionEventId,
            ...(previewContext ? { previewContext } : {})
        });
        if (!this.pendingModel) this.pendingModel = message.model || null;
        if (body.model && body.model !== this.session.model) {
            this.session.model = body.model;
            await this.dbInstance.db.set(this.session._id, 'model', body.model);
            // #27 — converge all attached views on the actual conversation model.
            this.broadcast('model.changed', { model: body.model });
        }
        this.broadcast('msg.user', this.viewMessage(message));
        this.touch();
        this.pendingSends++;
        this.generationParams = {};
        for (const k of ['temperature', 'max_tokens', 'reasoning_effort', 'enable_thinking']) {
            if (body[k] !== undefined) this.generationParams[k] = body[k];
        }
        // PARITY with the old chat: never force enable_thinking. When no
        // reasoning_effort is selected, send NOTHING and let the gateway apply
        // its per-model default (thinking on for local models). Forcing
        // enable_thinking=false made small models roleplay the tool manual
        // (2026-08-25) — thinking is the scratchpad that digests it.
        await this.kick();
        return { message };
    }

    async kick() {
        if (this.running) return; // queued — the loop picks it up (batch)
        this.running = true;
        await this._setActiveRunStamp();
        this.runLoop()
            .catch(async err => {
                DEPS.log().error('Runner runLoop crashed', null, { chatId: this.conversationId, error: err?.message, stack: err?.stack }, 'Runner');
                this.broadcast('error', { code: 'runner', message: err?.message || 'runLoop crashed' });
                await this._persistFailureNote(`Runner crashed: ${err?.message || 'unknown error'}`).catch(() => {});
            })
            .finally(async () => {
                this.running = false;
                if (this.pendingSends > 0) await this.kick();
                else await this._clearActiveRunStamp();
            });
    }

    async runLoop() {
        await this._stripTransientToolImages();
        this._appEventIdsInRun = new Set();
        let more = this.pendingSends > 0;
        this.pendingSends = 0;
        let hops = 0;
        while (more) {
            const toolChain = await this.runOnce();
            if (toolChain) {
                hops++;
                // Dynamic per-hop comparison, NOT a reset: attaching mid-run
                // (views.size goes non-zero) naturally raises the ceiling — at
                // hop 20 unattended you open the session and the bar becomes the
                // attended tier, so it keeps going. Detaching lowers it again.
                const limit = this.views.size > 0 ? MAX_TOOL_HOPS_ATTENDED : MAX_TOOL_HOPS_UNATTENDED;
                if (hops >= limit) {
                    const tier = this.views.size > 0 ? 'attended' : 'unattended';
                    DEPS.log().warn('Runner tool-hop cap reached', { chatId: this.conversationId, hops, tier, limit }, 'Runner');
                    this.broadcast('error', { code: 'tool-hop-cap', message: `Tool chain stopped after ${limit} hops (${tier}).` });
                    await this._persistFailureNote(`Tool chain stopped after ${limit} hops (${tier}) — send "continue" to resume.`, { retryable: false });
                    break;
                }
                more = true;
                continue;
            }
            if (this.pendingSends > 0) {
                this.pendingSends = 0;
                // A send that arrived mid-run is usually already answered: the
                // next tool hop's payload included it. Another turn then sends a
                // history ending on the model's own answer — nothing to answer
                // (kimi-k3 empty → 502 ×3, DeepSeek 400; 2026-10-04).
                more = await this._hasUnansweredTurn();
                if (!more) DEPS.log().info('Queued send already answered — no extra turn', { chatId: this.conversationId }, 'Runner');
            }
            else more = false;
        }
    }

    // The stored history ends on something the model has not answered yet.
    async _hasUnansweredTurn() {
        await this.refresh();
        const messages = this.conv.messages;
        return messages.length > 0 && messages[messages.length - 1].role !== 'assistant';
    }

    // Tool images are run-scoped: the pixels exist so the model can look at its
    // own render DURING a run's hops. When a NEW run starts, previous tool images
    // stop riding requests — the message keeps toolImagesStripped so the UI can
    // still show them, while api-view resolves only unstripped images. Filtering
    // all unstripped images also migrates legacy print.render results, which were
    // permanent history before this policy covered every tool.
    async _stripTransientToolImages() {
        try {
            await this.refresh();
        } catch { return; } // conversation gone — nothing to strip
        const messages = this.conv.messages || [];
        const pending = messages.filter(m => m.role === 'tool' && m.toolImagesStripped !== true && Array.isArray(m.toolImages) && m.toolImages.length > 0);
        if (!pending.length) return;
        for (const m of pending) {
            m.toolImagesTransient = undefined;
            m.toolImagesStripped = true;
        }
        await this.dbInstance.db.set(this.conv._id, 'messages', messages);
        DEPS.log().info('Stripped transient tool image(s) at run start', { chatId: this.conversationId, count: pending.length }, 'Runner');
    }

    // Assemble the exact outgoing payload (system prompt + retirement transform/
    // retirement transform + image resolution). Single source of truth shared by
    // runOnce (the live turn) and buildSnapshot (the on-load context figure), so
    // the pill counts the SAME thing whether the conversation is fresh-loaded or
    // mid-stream — fixing the load-vs-live divergence (#10).
    // PB-b: internal tools (archive/browser_fetch/attachment_save, retirement in
    // chunkTransform chats) + the user's MCP tools (pool auto-connects lazily),
    // vision-filtered like the client. Extracted so runOnce and buildSnapshot
    // count the SAME toolset — the pill must not read differently on load than
    // on send, which is the one regression this pipeline already suffered once.
    //
    // pool must be defined HERE — the _assemblePayload extraction (394f965)
    // moved the original declaration away and 04a415d fixed mcpOrigin but left
    // this dangling: every turn since logged "MCP pool unavailable: pool is not
    // defined" and ran tool-less.
    async _assembleTools(modelSupportsVision) {
        const pool = await mcpPool.getForUser(this.user, this.dbInstance);
        let tools = internalTools.getToolDefs({ chunkTransform: this.session.chunkTransform === true });
        let mcpTools = [];
        try {
            mcpTools = await pool.getFormattedTools();
        } catch (e) {
            DEPS.log().warn('MCP pool unavailable', { chatId: this.conversationId, error: e.message }, 'Runner');
        }
        // Vision-tool gating on capability alone. The old [Auto-vision: marker
        // sniff was dead — nothing produced that marker between the rework and
        // the server-side auto-vision restore (2026-08-29). Vision model → sees
        // images natively, vision tools are redundant indirection → filtered.
        // Non-vision model → tools kept as the fallback path. (#21 / #18)
        return tools.concat(internalTools.filterVisionTools(mcpTools, { modelSupportsVision }));
    }

    /**
     * Image bytes for the payload, read BEFORE the sync projection runs. Bucket
     * reads are HTTP calls to `ndb serve` now, so buildApiMessages cannot pull
     * them inline; this prefetch keeps api-view a pure function.
     */
    async _prefetchImageBuffers(messages) {
        const cache = new Map();
        const pending = new Map();
        const load = (bucket, id, ext) => {
            const key = `${bucket}:${id}.${ext}`;
            if (!pending.has(key)) {
                pending.set(key, this.dbInstance.db.getFile(bucket, `${id}.${ext}`)
                    .then(file => { cache.set(key, file ? file.buffer : null); })
                    .catch(err => {
                        DEPS.log().warn('Image prefetch failed', { chatId: this.conversationId, key, error: err.message }, 'Runner');
                        cache.set(key, null);
                    }));
            }
            return pending.get(key);
        };
        const jobs = [];
        for (const m of messages) {
            for (const att of Array.isArray(m.attachments) ? m.attachments : []) {
                const ref = parseFileRef(att?._file);
                const mime = att?.dataUrl?.startsWith('data:') ? att.dataUrl.slice(5).split(/[;,]/, 1)[0] : att?.type;
                const supported = mime ? isSupportedImageMime(mime) : (ref && isSupportedImageExtension(ref.ext));
                if (ref && supported) jobs.push(load(ref.bucket, ref.id, ref.ext));
            }
            if (m.toolImagesStripped === true) continue;
            for (const url of Array.isArray(m.toolImages) ? m.toolImages : []) {
                const ref = parseBucketPath(url);
                if (ref && isSupportedImageExtension(ref.ext)) jobs.push(load(ref.bucket, ref.id, ref.ext));
            }
        }
        await Promise.all(jobs);
        return (bucket, id, ext) => cache.get(`${bucket}:${id}.${ext}`) ?? null;
    }

    async _assemblePayload(turnModel = null) {
        const instructions = await DEPS.getInstructions(this.user);
        const pool = await mcpPool.getForUser(this.user, this.dbInstance);
        const mcpOrigin = await pool.getStorageOrigin();
        const pendingAppEvents = this._pendingAppEvents();
        if (turnModel && this._appEventIdsInRun) {
            for (const event of pendingAppEvents) this._appEventIdsInRun.add(event.id);
        }
        const systemPrompt = buildSystemPrompt({
            instructions,
            user: await this.userProfile(),
            sessionPrompt: this.session.systemPrompt || '',
            archiveTools: { sessionId: this.conversationId, mcpOrigin, serverSide: true },
            mcpResources: null,
            memoryToolsAvailable: await pool.hasToolPrefix('memory.'),
            // #28 — the model of THIS turn, so the seat knows its own substrate.
            // turnModel is authoritative: runOnce clears pendingModel BEFORE
            // assembly, so pendingModel here would already be null (2026-08-31
            // blank-substrate bug). Resolved to the full models-list entry
            // (5-min TTL cache — same poll the model select uses) so the seat
            // knows its upstream, context window, vision, thinking levels.
            substrate: await this._substrateEntry(turnModel || this.pendingModel || this.session.model || null),
            // Input-source tags (per message, 2026-09-20): include the block when
            // this conversation HAS spoken turns — either because hands-free mode
            // is on now, or because a voice message is already in the history
            // (otherwise a later typed-only turn would leave `[voice]` tags in
            // the payload with nothing explaining them).
            voiceInput: this.session.assistantMode === true
                || this.conv.messages.some(m => m.voice === true),
            appEvents: pendingAppEvents
        });
        const readImageBytes = await this._prefetchImageBuffers(this.conv.messages);
        const { messages, retireStats } = buildApiMessages(this.conv.messages, {
            systemPrompt,
            publicOrigin: DEPS.publicOrigin,
            chunkTransform: this.session.chunkTransform === true,
            retirements: this.session.retirements || {},
            log: DEPS.log(),
            readImageBytes
        });
        // §5a reporting needs the no-measures number (rawTokens). With no active
        // retirements raw === wire (markers aside) — skip the second projection.
        // With retirements, project once more with the transform off. Costs a
        // duplicate pass (incl. image inlining) only on retired conversations.
        let rawMessages = messages;
        if (this.session.chunkTransform === true && this.session.retirements && Object.keys(this.session.retirements).length > 0) {
            rawMessages = buildApiMessages(this.conv.messages, {
                systemPrompt,
                publicOrigin: DEPS.publicOrigin,
                chunkTransform: false,
                retirements: {},
                log: DEPS.log(),
                readImageBytes
            }).messages;
        }
        return { apiMessages: messages, rawMessages, retireStats, mcpOrigin };
    }

    // Auto-vision (restored server-side 2026-08-29; the pre-BFF client-side
    // workflow was dropped in 4367b54 and never re-homed): a non-vision model
    // can't see attached images natively, so run the MCP vision pipeline
    // (session_create → analyze → session_close) over each NEW image
    // attachment and store the analysis ON the attachment. api-view injects it
    // into the payload text — the model receives real image understanding with
    // the request instead of a bare manifest. Vision models never enter here
    // (native path). The analysis persists, so later turns keep it as context.
    async _ensureVisionAnalysis(modelSupportsVision) {
        if (modelSupportsVision) return;
        await this.refresh();
        const msgs = this.conv.messages;
        // Only TRAILING user messages (since the last assistant reply) — new,
        // unprocessed sends. History must not re-analyze on a model switch.
        let start = msgs.length - 1;
        while (start >= 0 && msgs[start].role !== 'assistant') start--;
        const pending = [];
        for (let i = start + 1; i < msgs.length; i++) {
            const m = msgs[i];
            if (m.role !== 'user' || !Array.isArray(m.attachments)) continue;
            for (const att of m.attachments) {
                if (!att || typeof att !== 'object') continue;
                if (att.visionAnalysis || att.visionAnalysisError) continue;
                const ref = parseFileRef(att._file);
                if (!ref && !(typeof att.dataUrl === 'string' && att.dataUrl.startsWith('data:'))) continue;
                pending.push({ msg: m, att, ref });
            }
        }
        if (pending.length === 0) return;

        const pool = await mcpPool.getForUser(this.user, this.dbInstance);
        await pool.ensureConnected();
        // The workshop MCP server (mcp/compact, sse/compact) exposes a SINGLE
        // dispatcher tool named 'tools' — vision.session_create / vision.analyze
        // are agent.action METHODS routed through it, not individual tools.
        let dispatcher = null;
        for (const name of pool.registry.keys()) {
            if (name === 'tools' || name.endsWith('__tools')) { dispatcher = name; break; }
        }
        if (!dispatcher) {
            // Boundary tolerance WITH a trace: attachments ride as manifest only.
            DEPS.log().warn('Auto-vision: MCP dispatcher tool unavailable — attachments ride as manifest only', { chatId: this.conversationId }, 'Runner');
            return;
        }
        const callVision = async (method, payload) => {
            const result = await pool.callTool(dispatcher, { method, payload });
            const text = (await this.extractToolResult(result)).text;
            let obj = null;
            try { obj = JSON.parse(text); } catch { obj = null; }
            return { obj, text };
        };

        const EXT_MIME_LOCAL = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
        let dirty = false;
        for (const { msg, att, ref } of pending) {
            this._status('vision', `Analyzing attached image "${att.name || 'image'}" (model has no native vision)…`);
            this.broadcast('vision.start', { messageId: msg.id, name: att.name || null });
            let visionSession = null;
            try {
                let b64, mime;
                if (ref) {
                    const file = await this.dbInstance.db.getFile(ref.bucket, `${ref.id}.${ref.ext}`);
                    if (!file || file.buffer.length === 0) throw new Error(`bucket read empty for ${att._file}`);
                    b64 = file.buffer.toString('base64');
                    mime = att.type || EXT_MIME_LOCAL[ref.ext] || 'application/octet-stream';
                } else {
                    const comma = att.dataUrl.indexOf(',');
                    mime = att.type || att.dataUrl.slice(5, comma).split(';')[0] || 'image/png';
                    b64 = att.dataUrl.slice(comma + 1);
                }
                const created = await callVision('vision.session_create', { image_data: b64, image_mime_type: mime });
                // session_create answers PROSE ("Session created: img_……. …"),
                // not JSON — take the structured id when present, else extract
                // it from the text.
                visionSession = created.obj?.sessionId || created.obj?.session_id || created.obj?.id
                    || (String(created.text).match(/Session created:\s*([A-Za-z0-9_-]+)/)?.[1])
                    || (String(created.text).match(/\b(img_[A-Za-z0-9_-]+)\b/)?.[1])
                    || null;
                if (!visionSession) throw new Error('vision session_create returned no session id: ' + String(created.text).slice(0, 200));

                const analyzed = await callVision('vision.analyze', {
                    session_id: visionSession,
                    query: 'Describe this image in detail for a text-only model that cannot see it: any visible text (verbatim), objects, people, layout, colors, and anything needed to answer questions about it.'
                });
                const analysis = (typeof analyzed.obj === 'string' ? analyzed.obj : null)
                    || analyzed.obj?.analysis || analyzed.obj?.text || analyzed.obj?.result
                    || (typeof analyzed.text === 'string' ? analyzed.text.trim() : '');
                if (!analysis) throw new Error('vision analyze returned no text');
                att.visionAnalysis = analysis;
                att.visionAnalyzedAt = new Date().toISOString();
                dirty = true;
                this.broadcast('vision.end', { messageId: msg.id, name: att.name || null, status: 'success', analysis });
                DEPS.log().info('Auto-vision analysis stored', { chatId: this.conversationId, messageId: msg.id, name: att.name || null, analysisLen: analysis.length }, 'Runner');
            } catch (e) {
                att.visionAnalysisError = e.message;
                dirty = true; // persist the error marker — no silent retry-loop every turn
                this.broadcast('vision.end', { messageId: msg.id, name: att.name || null, status: 'error', error: e.message });
                DEPS.log().warn('Auto-vision analysis failed', { chatId: this.conversationId, messageId: msg.id, name: att.name || null, error: e.message }, 'Runner');
            } finally {
                if (visionSession) {
                    try { await callVision('vision.session_close', { session_id: visionSession }); } catch { /* session hygiene — the vision server times sessions out itself */ }
                }
            }
        }
        if (dirty) {
            await this.dbInstance.db.set(this.conv._id, 'messages', msgs);
        }
    }

    // §5a: per-turn context report — the two numbers (raw = no-measures payload,
    // wire = exact payload sent) + per-measure savings + a cache hint (did this
    // turn's prefix survive from last turn). reasoningStripped is not reported
    // here: the reasoning policy is gateway-side (§3) and invisible to the
    // runner — reasoningTokens (what's ON the wire) is the honest number.
    _contextReport({ apiMessages, rawMessages, retireStats, breakdown, model, tools }) {
            // Tools count on BOTH sides. raw is "the same request before the
            // measures ran" — the toolset is not a measure, it ships either way.
            // Counting it on one side only would let the delta read as negative
            // savings on a turn where dedup saved less than the toolset costs.
            const rawTokens = countApiMessages(rawMessages, model, tools);
        // Cache hint: per-message hashes compared against last turn at the same
        // indices. Append-only history → all previous messages match → 'stable'.
        // A mutation (retirement, edit, reasoning change) breaks at its index —
        // report WHERE, not just that. (Whole-prefix hash can't work: every
        // turn appends, so the prefix legitimately grows each turn.)
        const mix = (h, s) => { for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h; };
        const hashes = apiMessages.map(m => {
            let h = 0x811c9dc5;
            h = mix(h, m.role);
            h = mix(h, typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
            if (m.reasoning_content) h = mix(h, m.reasoning_content);
            if (m.tool_calls) h = mix(h, JSON.stringify(m.tool_calls));
            return h;
        });
        let cacheHint = null;
        if (this._lastMsgHashes) {
            const prev = this._lastMsgHashes;
            let breakAt = -1;
            for (let i = 0; i < prev.length; i++) {
                if (i >= hashes.length || hashes[i] !== prev[i]) { breakAt = i; break; }
            }
            cacheHint = breakAt === -1 ? 'stable' : `broken at msg[${breakAt}]`;
        }
        this._lastMsgHashes = hashes;
        return {
            at: new Date().toISOString(),
            rawTokens,
            wireTokens: breakdown.total,
            reasoningTokens: breakdown.byField.reasoning,
            retiredSavedBytes: retireStats?.retiredSavedBytes ?? 0,
            retiredCount: retireStats?.retired ?? 0,
            cacheHint
        };
    }

    // The full models-list entry for a model id (cached poll), or the bare id
    // when the gateway list is unreachable — substrate is informational, a
    // lookup failure must never kill a run.
    async _substrateEntry(modelId) {
        if (!modelId) return null;
        try {
            const entries = await getModels();
            return entries.find(m => m.id === modelId) || modelId;
        } catch (e) {
            DEPS.log().warn('Substrate lookup failed, using bare model id', { chatId: this.conversationId, model: modelId, error: e.message }, 'Runner');
            return modelId;
        }
    }

    async runOnce() {
        await this.refresh();
        // Per-send capture: the model the FIRST queued send chose, not whatever
        // session.model says now (a second view may have switched it mid-queue).
        const model = this.pendingModel || this.session.model;
        this.pendingModel = null;
        if (!model) {
            this.broadcast('error', { code: 'no-model', message: 'No model selected for this conversation.' });
            await this._persistFailureNote('No model selected for this conversation — pick a model and resend.', { retryable: false });
            this.broadcast('run.end', { finishReason: 'error', usage: null, context: null, aborted: false, messageId: null });
            return;
        }

        const exchangeId = 'ex_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        this.inFlight = {
            exchangeId,
            messageId: 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10),
            idx: this.conv.messages.length,
            model,
            content: '', reasoning_content: '', thinkingSignature: null,
            toolCalls: [], usage: null, context: null, finishReason: null,
            startedAt: Date.now(), firstDeltaAt: null,
            controller: new AbortController()
        };
        this.abortRequested = false;
        this.broadcast('run.start', { exchangeId, model, messageId: this.inFlight.messageId });
        this._status('assembling', 'Assembling context + tool definitions…');

        let outcome = 'stop';
        try {
            // Vision capability BEFORE assembly: for non-vision models the
            // auto-vision step below produces + persists the analysis that
            // api-view then injects into the payload.
            let modelSupportsVision = false;
            try {
                const models = await getModels();
                modelSupportsVision = models.find(m => m.id === model)?.capabilities?.vision === true;
            } catch (e) {
                DEPS.log().warn('Model capability lookup failed', { chatId: this.conversationId, error: e.message }, 'Runner');
            }
            await this._ensureVisionAnalysis(modelSupportsVision);

            const { apiMessages, rawMessages, retireStats, mcpOrigin } = await this._assemblePayload(model);
            // Keep the exact payload for the run-end context count (the real
            // on-the-wire size — the limit-relevant number).
            this.inFlight.apiMessages = apiMessages;

            // Verification log: the full token breakdown of what's actually sent,
                        // so the console shows exactly where the tokens are each turn.
                        // Runs AFTER the tool assembly below — tool definitions are part of
                        // the payload and must be in the count (see token-count.countTools).

                        // Keep the model's true window for the context denominator. The
                        // used_tokens figure is computed at run end from this same dedup'd
                        // request payload (see endRun) — that is the limit-relevant number.
                        try {
                            const modelsForWindow = await getModels();
                            const win = modelsForWindow.find(m => m.id === model)?.capabilities?.contextWindow;
                            if (win) this.inFlight.realWindowSize = win;
                        } catch { /* window lookup is cosmetic — the count is the fix */ }

            // PB-b: internal tools + the user's MCP tools, vision-filtered like the client.
                        const tools = await this._assembleTools(modelSupportsVision);
                        this._toolsAdvertised = tools.length > 0;
                        this._mcpOrigin = mcpOrigin;

                        // Tools are part of the request payload, so the count that drives the
                        // pill has to see them. Captured on inFlight because endRun owns the
                        // authoritative number and the tools are gone by then.
                        this.inFlight.tools = tools;
                        {
                            const b = breakdownApiMessages(apiMessages, model, tools);
                            this.inFlight.contextReport = this._contextReport({ apiMessages, rawMessages, retireStats, breakdown: b, model, tools });
                            const head = `[token-count] ${this.conversationId.slice(-8)} turn payload: ${b.total} tok ` +
                                `(content ${b.byField.content} + reasoning ${b.byField.reasoning} + toolCalls ${b.byField.toolCalls} + toolDefs ${b.byField.toolDefs} + overhead ${b.byField.overhead}) across ${apiMessages.length} msgs + ${b.toolCount} tools`;
                            console.log(head); // stdout — visible in the nPM console, not just the JSON log
                            DEPS.log().info(head, null, 'Runner');
                            for (const row of b.messages) {
                                DEPS.log().info(`[token-count]   msg[${row.i}] ${row.role}: total=${row.total} (content=${row.content} reasoning=${row.reasoning} toolCalls=${row.toolCalls})`, null, 'Runner');
                            }
                        }
            // ---- gateway call with transient-failure retry (Copilot-style) ----
            // One request = one attempt. Transient failures (stall, TTFT, network,
            // 408/429/5xx) loop; deterministic failures and user aborts break out
            // immediately. A retry regenerates from scratch: the previous
            // attempt's partial deltas are discarded and the view is told via
            // run.retry to clear its bubble.
            let attempt = 0;
            while (true) {
                attempt++;
                // Fresh per-attempt state: a retry must not inherit the dead
                // attempt's partial deltas or tripped stall flags — and the
                // previous attempt's TTFT/stall timers must not fire into the
                // new request (an uncleared TTFT timer would abort attempt N+1
                // and misclassify it as a stall).
                clearTimeout(this._stallTimer);
                clearTimeout(this._ttftTimer);
                Object.assign(this.inFlight, {
                    content: '', reasoning_content: '', thinkingSignature: null,
                    toolCalls: [], usage: null, context: null, finishReason: null,
                    firstDeltaAt: null, stalled: false, ttftTimeout: false,
                    streamError: null, controller: new AbortController()
                });
                this.resetStallTimer();
                this._ttftTimer = setTimeout(() => {
                    if (this.inFlight && !this.inFlight.firstDeltaAt && !this.inFlight.stalled) {
                        this.inFlight.stalled = true;
                        this.inFlight.ttftTimeout = true;
                        DEPS.log().warn('Runner TTFT timeout', { chatId: this.conversationId, ms: TTFT_MS, model, attempt }, 'Runner');
                        this.inFlight.controller.abort();
                    }
                }, TTFT_MS);
                this._status('streaming', attempt === 1 ? 'Calling model…' : `Retry ${attempt}/${GATEWAY_ATTEMPTS} — calling model…`);

                // Non-null → transient failure, loop for the next attempt.
                let retryReason = null;
                try {
                    const resp = await fetch(`${DEPS.gatewayUrl}/v1/chat/completions`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            ...gatewayIdentityHeaders(this.conversationId),
                            ...(DEPS.gatewayKey ? { Authorization: `Bearer ${DEPS.gatewayKey}` } : {})
                        },
                        body: JSON.stringify({ model, messages: apiMessages, stream: true, session_id: this.conversationId, ...(tools.length ? { tools } : {}), ...(this.generationParams || {}) }),
                        signal: this.inFlight.controller.signal
                    });
                    if (!resp.ok) {
                        const text = await resp.text().catch(() => '');
                        // FAIL LOUD: a gateway non-2xx is a real error. Log it (nLogger) so
                        // it's never a silent hang, and broadcast to attached views.
                        DEPS.log().error('Gateway error', null, { chatId: this.conversationId, status: resp.status, attempt, body: text.slice(0, 1000) }, 'Runner');
                        if (isTransientStatus(resp.status) && attempt < GATEWAY_ATTEMPTS) {
                            retryReason = `gateway ${resp.status}`;
                        } else {
                            // Debug capture: the exact payload that failed (thinking-contract
                            // hunts) — final failures only, retries would spam it.
                            try {
                                require('fs').writeFileSync(require('path').join(__dirname, '..', '_scratch', 'last-error-payload.json'),
                                    JSON.stringify({ status: resp.status, model, generationParams: this.generationParams, toolsCount: tools.length, messages: apiMessages }, null, 2));
                            } catch { /* debug only */ }
                            this.broadcast('error', { code: `gateway-${resp.status}`, message: `Gateway ${resp.status}`, raw: text.slice(0, 2000), exchangeId });
                            this.inFlight.errorDetail = `Gateway ${resp.status}: ${errorDetailFromBody(text, 'no error body')}`;
                            outcome = 'error';
                        }
                    } else {
                        await this.consume(resp);
                        outcome = this.abortRequested ? 'aborted' : (this.inFlight.finishReason || 'stop');
                    }
                } catch (err) {
                    if (this.abortRequested) {
                        outcome = 'aborted';
                    } else if (this.inFlight?.stalled) {
                        const stallMsg = this.inFlight.ttftTimeout
                            ? `No response from gateway within ${TTFT_MS / 1000}s — first token never arrived (hung request).`
                            : `Gateway stream stalled — no data for ${STREAM_STALL_MS / 1000}s.`;
                        DEPS.log().error('Runner stream stalled', null, { chatId: this.conversationId, ttft: this.inFlight.ttftTimeout === true, ms: this.inFlight.ttftTimeout ? TTFT_MS : STREAM_STALL_MS, attempt }, 'Runner');
                        if (attempt < GATEWAY_ATTEMPTS) {
                            retryReason = this.inFlight.ttftTimeout ? 'ttft-timeout' : 'stream-stall';
                        } else {
                            this.broadcast('error', { code: this.inFlight.ttftTimeout ? 'ttft-timeout' : 'stream-stall', message: stallMsg, exchangeId });
                            this.inFlight.errorDetail = stallMsg;
                            outcome = 'error';
                        }
                    } else if (err?.name === 'AbortError') {
                        outcome = 'aborted';
                    } else {
                        // Surface the REAL cause — undici wraps a connection failure as
                        // a bare "fetch failed" TypeError with the underlying reason in
                        // err.cause (ECONNREFUSED / ECONNRESET / UND_ERR_CONNECT_TIMEOUT…).
                        // Without it, "fetch failed" stops the run and hides why.
                        const rootCause = err?.cause
                            ? (err.cause?.message || err.cause?.code || String(err.cause))
                            : undefined;
                        DEPS.log().error('Runner stream error', null, { chatId: this.conversationId, error: err?.message, cause: rootCause, attempt }, 'Runner');
                        const detail = rootCause ? `${err?.message || 'stream error'} — cause: ${rootCause}` : (err?.message || 'stream error');
                        // A connection error WITH a cause is the network class —
                        // transient, retry. A throw without one is something else
                        // (bad URL, serialization) — deterministic, fail now.
                        if (rootCause && attempt < GATEWAY_ATTEMPTS) {
                            retryReason = rootCause;
                        } else {
                            this.broadcast('error', { code: 'stream', message: detail, exchangeId });
                            this.inFlight.errorDetail = detail;
                            outcome = 'error';
                        }
                    }
                }
                if (!retryReason) break;
                DEPS.log().warn('Transient gateway failure — retrying', { chatId: this.conversationId, attempt, attempts: GATEWAY_ATTEMPTS, reason: retryReason }, 'Runner');
                this.broadcast('run.retry', { exchangeId, attempt, attempts: GATEWAY_ATTEMPTS, reason: retryReason });
                await new Promise(r => setTimeout(r, RETRY_BACKOFF_MS * attempt));
                // Abort during the backoff window: the next attempt must not start.
                if (this.abortRequested) { outcome = 'aborted'; break; }
            }
        } catch (err) {
            // Failure OUTSIDE the retry loop (capability lookup, vision, payload
            // assembly): one-shot and deterministic — the classification the
            // old single catch gave every throw. No retry: the next attempt
            // would throw identically.
            const rootCause = err?.cause
                ? (err.cause?.message || err.cause?.code || String(err.cause))
                : undefined;
            DEPS.log().error('Runner run error', null, { chatId: this.conversationId, error: err?.message, cause: rootCause }, 'Runner');
            const detail = rootCause ? `${err?.message || 'run error'} — cause: ${rootCause}` : (err?.message || 'run error');
            this.broadcast('error', { code: 'stream', message: detail, exchangeId });
            this.inFlight.errorDetail = detail;
            outcome = 'error';
        }
        const f = this.inFlight;
        await this.endRun(outcome);
        if (outcome === 'tool_calls' && this._toolsAdvertised && f) {
            return await this.executeToolCalls(f); // true → runLoop continues immediately
        }
        if (outcome !== 'error' && outcome !== 'aborted') await this._consumeAppEventsInRun();
        return false;
    }

    // PB: execute the run's tool calls server-side, persist each tool message
    // (single author), broadcast tool.start/tool.end. Returns true when at least
    // one tool ran (the runLoop then issues the follow-up gateway request).
    async executeToolCalls(f) {
        const toolCalls = f.toolCalls.filter(Boolean);
        if (toolCalls.length === 0) return false;
        const pool = await mcpPool.getForUser(this.user, this.dbInstance);
        await pool.ensureConnected();
        // chat.progress spec §2.1: find the workshop dispatcher (same scan as the
        // auto-vision block) so chat.send calls can be detected below.
        let chatDispatcher = null;
        for (const name of pool.registry.keys()) {
            if (name === 'tools' || name.endsWith('__tools')) { chatDispatcher = name; break; }
        }
        let executed = false;
        for (let i = 0; i < toolCalls.length; i++) {
            const tc = toolCalls[i];
            let args = {};
            try { args = JSON.parse(tc.function.arguments || '{}'); } catch { args = {}; }
            const labelHits = { bare: [], stripped: [], resolved: [] };
            // Legacy label defense stays (#30 era): old conversations taught
            // models to emit labels; nothing resolves them anymore — bare
            // labels reject, leading/inline labels strip.
            args = scrubChunkLabels(args, labelHits);
            DEPS.log().info('Runner tool call', { chatId: this.conversationId, tool: tc.function.name }, 'Runner');
            this.broadcast('tool.start', { toolCallId: tc.id, name: tc.function.name, args, exchangeId: f.exchangeId, messageId: f.messageId });
            let status = 'success', resultText = '', resultImages = [], resultUi = null;
            let result = null;
            let isAgentSend = false;
            try {
                if (labelHits.bare.length > 0) {
                    throw new Error(`Chunk label (${labelHits.bare.join(', ')}) used as argument content but is unknown to this conversation's chunk view — labels are context references, never content. Re-emit the call with the full text the label refers to.`);
                }
                if (labelHits.stripped.length > 0) {
                    DEPS.log().warn('Stripped chunk label(s) from tool arguments (#30)', { chatId: this.conversationId, tool: tc.function.name, labels: labelHits.stripped }, 'Runner');
                }
                if (labelHits.resolved.length > 0) {
                    DEPS.log().info('Resolved chunk label(s) to full content in tool arguments (#34)', { chatId: this.conversationId, tool: tc.function.name, labels: labelHits.resolved }, 'Runner');
                }
                const isChatSend = chatDispatcher !== null
                    && tc.function.name === chatDispatcher
                    && args.method === 'chat.send';
                // AHP delegation (agents.send): the outcome is handed to the
                // durable task receiver below, never awaited for the observation.
                isAgentSend = chatDispatcher !== null
                    && tc.function.name === chatDispatcher
                    && args.method === 'agents.send';
                // MCP progress relay: opts.onProgress registers a progressToken
                // with the pool; notifications/progress frames from the server
                // (forge tools call ctx.progress throughout) become tool.progress
                // broadcasts the UI renders live under the tool bubble.
                const onProgress = (message, progress, total) => {
                    this.broadcast('tool.progress', { toolCallId: tc.id, message, progress, total, exchangeId: f.exchangeId, messageId: f.messageId });
                };
                result = internalTools.isInternalTool(tc.function.name)
                    ? await internalTools.executeInternalTool(tc.function.name, args, this.internalToolCtx())
                    : isChatSend
                        ? await this._callToolWithChatProgress(pool, chatDispatcher, args, f)
                        : await pool.callTool(tc.function.name, args, { onProgress });
                ({ text: resultText, images: resultImages, ui: resultUi } = await this.extractToolResult(result));
                const labelNotes = [];
                if (labelHits.stripped.length > 0) labelNotes.push('chunk label(s) were stripped from your arguments');
                if (labelHits.resolved.length > 0) labelNotes.push(`bare chunk label(s) (${labelHits.resolved.join(', ')}) were resolved to their full content`);
                if (labelNotes.length > 0) {
                    resultText += `\n\n[System note: ${labelNotes.join('; ')} before execution — labels are context references, never content. Do not emit them in tool arguments.]`;
                }
            } catch (e) {
                status = 'error';
                resultText = `Tool error: ${e.message}`;
            }
            // AHP delegation receiver: a successful or ambiguous agents.send
            // creates (or recovers) exactly one durable task, keyed by the owning
            // user + conversation + target + send handle. The taskId rides in the
            // tool result; the watch loop runs independently of this run and of
            // any browser, so aborting here does not abandon the delegation.
            if (isAgentSend && status === 'success') {
                try {
                    const tracked = await agentTasks.getManager().handleSendOutcome({
                        user: this.user,
                        dbInstance: this.dbInstance,
                        conversationId: this.conversationId,
                        args,
                        result
                    });
                    if (tracked?.taskId) resultText = attachTaskId(resultText, tracked.taskId);
                } catch (err) {
                    // The delegation already happened upstream; a receiver failure
                    // must not rewrite the tool outcome. Fail loud in the log.
                    DEPS.log().error('agents.send outcome not tracked', err, {
                        chatId: this.conversationId, error: err?.message
                    }, 'AgentTasks');
                }
            }
            // Insert the tool result at its RESERVED position — right after the
            // assistant (f.idx + 1 + i). A queued user send that landed between
            // endRun and here must NOT split the assistant's tool_calls from its
            // result (anthropic rejects "tool_use without tool_result"). The insert
            // re-indexes everything after it.
            const { message: toolMsg } = await convStore.insertConversationMessageAt(this.ctx(), {
                conversationId: this.conversationId,
                atIdx: f.idx + 1 + i,
                message: {
                    role: 'tool',
                    content: resultText,
                    toolName: tc.function.name,
                    toolArgs: args,
                    toolStatus: status,
                    toolImages: resultImages.length ? resultImages : undefined,
                    toolImagesTransient: resultImages.length > 0 ? true : undefined,
                    toolUi: resultUi || undefined,
                    tool_call_id: tc.id
                }
            });
            executed = true;
            this.broadcast('tool.end', { toolCallId: tc.id, name: tc.function.name, status, resultMessage: resultText, resultImages, ui: resultUi || undefined, toolMessageId: toolMsg.id, messageId: f.messageId });
        }
        return executed;
    }

    // chat.progress spec §2.1: await one `chat.send` dispatcher call while a
    // chat.status poller (CHAT_STATUS_POLL_MS) broadcasts each result as a
    // `chat.progress` runner event. Poller failure is boundary tolerance WITH
    // a trace: warn per tick and continue — the poller must never reject the
    // tool call it observes. When the call settles the interval is cleared and
    // one final { done: true } broadcast fires with the last known sessions.
    async _callToolWithChatProgress(pool, dispatcher, args, f) {
        let lastSessions = [];
        let timer = null;
        const poll = async () => {
            try {
                const result = await pool.callTool(dispatcher, { method: 'chat.status', payload: {} });
                const obj = JSON.parse((await this.extractToolResult(result)).text);
                if (!obj || !Array.isArray(obj.sessions)) throw new Error('chat.status returned no sessions array');
                lastSessions = obj.sessions;
                this.broadcast('chat.progress', { sessions: lastSessions, messageId: f.messageId, exchangeId: f.exchangeId });
            } catch (e) {
                DEPS.log().warn('chat.progress: poll failed — continuing', { chatId: this.conversationId, error: e.message }, 'Runner');
            }
        };
        poll(); // fire immediately (not after 2s) so the human sees something fast
        timer = setInterval(poll, CHAT_STATUS_POLL_MS);
        try {
            return await pool.callTool(dispatcher, args);
        } finally {
            clearInterval(timer);
            this.broadcast('chat.progress', { done: true, sessions: lastSessions, messageId: f.messageId, exchangeId: f.exchangeId });
        }
    }

    // PB-b: ctx for internal tool execution — everything over dbInstance,
    // no HTTP hop to our own API. Retirement writes go through the session
    // doc (single author: this runner). Positional resolution: the retire
    // tools name stored-message indexes; these accessors re-read the canonical
    // store fresh (nDB find() returns detached copies — never cache).
    internalToolCtx() {
        return {
            user: this.user,
            dbInstance: this.dbInstance,
            conversationId: this.conversationId,
            log: DEPS.log(),
            mcpOrigin: this._mcpOrigin || null,
            publicOrigin: DEPS.publicOrigin,
            // async () => stored messages array (fresh) — null when not loaded.
            getStoredMessages: async () => {
                await this.refresh();
                return Array.isArray(this.conv?.messages) ? this.conv.messages : null;
            },
            embedDeps: {
                userId: this.user.id,
                nvdbClient: DEPS.getNvdbClient ? DEPS.getNvdbClient() : this.dbInstance?.nvdbClient || null,
                nvdbCollection: DEPS.nvdbCollection || this.dbInstance?.nvdbCollection || 'chat',
                rerankerLoaded: DEPS.getRerankerLoaded ? DEPS.getRerankerLoaded() : false,
                queryInstruct: DEPS.queryInstruct,
                relevanceFloor: DEPS.relevanceFloor,
                embedBatch: DEPS.embedBatch,
                embedAvailable: DEPS.getEmbedAvailable ? DEPS.getEmbedAvailable() : true,
                onNvdbError: DEPS.onNvdbError
                    ? (err) => DEPS.onNvdbError(this.dbInstance, err, 'searchArchive')
                    : null
            },
            getRetirements: async () => {
                await this.refresh();
                return this.session.retirements || {};
            },
            setRetirements: async (map) => {
                await this.refresh();
                this.session.retirements = map;
                this.session.updatedAt = new Date().toISOString();
                await this.dbInstance.db.update(this.session._id, this.session);
                // Let attached views update the retirement indicator live.
                this.broadcast('retirements', { retirements: map });
            }
        };
    }

    // MCP result { content: [{type:'text'|'image', ...}] } → { text, images, ui }.
    // Images: base64 → nDB bucket (internal storeFile — no HTTP hop, no 401s).
    // A tool-owned UI action may arrive as result.ui or as the `ui` field of a
    // JSON text payload (the workshop dispatcher's result shape, #56).
    async extractToolResult(result) {
        const parts = result?.content;
        const text = !Array.isArray(parts)
            ? (typeof result === 'string' ? result : JSON.stringify(result ?? ''))
            : null;
        if (!Array.isArray(parts)) {
            let ui = result?.ui && typeof result.ui === 'object' ? result.ui : null;
            if (!ui) {
                try { const parsed = JSON.parse(text); ui = parsed?.ui && typeof parsed.ui === 'object' ? parsed.ui : null; } catch { /* plain text */ }
            }
            return { text, images: [], ui };
        }
        const texts = [], images = [], omittedImages = [];
        for (const p of parts) {
            if (p?.type === 'text') texts.push(p.text || '');
            else if (p?.type === 'image' && p.data) {
                const mime = String(p.mimeType || '').split(';', 1)[0].trim().toLowerCase();
                const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' })[mime];
                if (!ext) {
                    omittedImages.push(`unsupported MIME ${mime || 'unknown'}`);
                    continue;
                }
                const buffer = Buffer.from(p.data, 'base64');
                if (buffer.byteLength > INLINE_IMAGE_MAX_BYTES) {
                    omittedImages.push(`${buffer.byteLength} bytes > ${INLINE_IMAGE_MAX_BYTES}-byte limit`);
                    continue;
                }
                const filename = `tool_${Date.now()}_${images.length}.${ext}`;
                const meta = await this.dbInstance.db.storeFile('images', buffer, filename);
                images.push(`/api/buckets/images/${meta.hash}.${meta.ext}`);
            }
        }
        if (omittedImages.length > 0) {
            texts.push(`[System note: ${omittedImages.length} tool image(s) omitted from model input: ${omittedImages.join('; ')}.]`);
        }
        const joined = texts.join('\n');
        let ui = result?.ui && typeof result.ui === 'object' ? result.ui : null;
        if (!ui) {
            try { const parsed = JSON.parse(joined); ui = parsed?.ui && typeof parsed.ui === 'object' ? parsed.ui : null; } catch { /* plain text */ }
        }
        return { text: joined, images, ui };
    }

    async consume(resp) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        const f = this.inFlight;

        const processFrame = (frame) => {
            const dataLines = [];
            for (const line of frame.split('\n')) {
                if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (dataLines.length === 0) return;
            const data = dataLines.join('\n');
            if (data === '[DONE]') return;
            let json;
            try { json = JSON.parse(data); } catch { return; }
            // In-band upstream failure: the gateway can only report a stream that
            // dies AFTER SSE headers were flushed as a `data: {"error":{...}}`
            // frame (see StreamHandler.process). Dropping it here made a failed
            // run indistinguishable from an empty answer — nothing persisted, no
            // error, view left holding a frozen "Calling model…" bubble
            // (kimi-k3-chat ZERO_CONTENT, 2026-09-20). Capture it; endRun decides.
            if (json.error && !json.choices) {
                const e = json.error;
                f.streamError = {
                    code: e.code || e.type || 'stream-error',
                    message: e.message || 'Upstream stream error'
                };
                DEPS.log().error('Gateway stream error (in-band)', null, {
                    chatId: this.conversationId, model: f.model, ...f.streamError
                }, 'Runner');
                return;
            }
            if (json.usage) f.usage = json.usage;
            if (json.context) f.context = json.context;
            const choice = json.choices?.[0];
            if (!choice) return;
            // Any real upstream frame disarms the TTFT trip — a tool_calls-only
            // stream never produces content deltas and must not trip it.
            clearTimeout(this._ttftTimer);
            const delta = choice.delta || {};
            const out = { messageId: f.messageId, exchangeId: f.exchangeId };
            let any = false;
            if (typeof delta.content === 'string' && delta.content) {
                if (f.firstDeltaAt === null) f.firstDeltaAt = Date.now();
                f.content += delta.content;
                out.content = delta.content; any = true;
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
                if (f.firstDeltaAt === null) f.firstDeltaAt = Date.now();
                f.reasoning_content += delta.reasoning_content;
                out.reasoningContent = delta.reasoning_content; any = true;
            }
            if (delta.thinking_signature) {
                f.thinkingSignature = delta.thinking_signature;
            }
            // Some adapters deliver the signature on the final message object, not deltas
            if (choice.message?.thinking_signature) f.thinkingSignature = choice.message.thinking_signature;
            if (json.thinking_signature) f.thinkingSignature = json.thinking_signature;
            // The gateway's canonical delivery shape for thinking + signature is
            // thinking_blocks[] on the message (verified deepseek-flash-chat
            // 2026-09-13: {type:'thinking', thinking, signature}) — the bare
            // thinking_signature field never arrives. Without this capture the
            // payload echoes reasoning_content UNSIGNED on the follow-up turn
            // and the provider 400s ("content[].thinking must be passed back").
            const blocksSrc = Array.isArray(delta.thinking_blocks) ? delta.thinking_blocks
                : Array.isArray(choice.message?.thinking_blocks) ? choice.message.thinking_blocks
                    : Array.isArray(json.thinking_blocks) ? json.thinking_blocks : null;
            if (blocksSrc) {
                const sig = blocksSrc.find?.((b) => b?.signature)?.signature;
                if (sig) f.thinkingSignature = sig;
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const frag of delta.tool_calls) {
                    const ti = frag.index ?? 0;
                    if (!f.toolCalls[ti]) f.toolCalls[ti] = { id: frag.id || `call_${ti}`, type: 'function', function: { name: '', arguments: '' } };
                    if (frag.id) f.toolCalls[ti].id = frag.id;
                    if (frag.function?.name) f.toolCalls[ti].function.name += frag.function.name;
                    if (frag.function?.arguments) f.toolCalls[ti].function.arguments += frag.function.arguments;
                }
                out.toolCalls = delta.tool_calls; any = true;
            }
            if (choice.finish_reason) f.finishReason = choice.finish_reason;
            if (any) { this.broadcast('delta', out); this.resetStallTimer(); }
        };

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) !== -1) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                if (frame.trim()) processFrame(frame);
            }
        }
        if (buffer.trim()) processFrame(buffer);
    }

    async endRun(outcome) {
        clearTimeout(this._stallTimer);
        clearTimeout(this._ttftTimer);
        const f = this.inFlight;
        if (!f) return;
        const durationMs = Date.now() - f.startedAt;
        const streamStats = {
            ttftMs: f.firstDeltaAt ? f.firstDeltaAt - f.startedAt : null,
            durationMs,
            approxTokens: Math.ceil(f.content.length / 4),
            aborted: outcome === 'aborted'
        };
        const hasPayload = !!(f.content || f.reasoning_content || f.toolCalls.filter(Boolean).length > 0);

        // A run that ends with nothing AND no error is the worst possible
        // outcome: no message persisted, no error broadcast, run.end nulls the
        // view's in-flight element without anyone having finalized it — the
        // bubble stays on screen showing the last phase ("Calling model…") with
        // its ticker stopped. That is a real failure, not an empty answer.
        if (!hasPayload && outcome !== 'error' && outcome !== 'aborted') {
            const se = f.streamError;
            const detail = se
                ? `No content returned by ${f.model} (${se.code}): ${se.message}`
                : `No content returned by ${f.model} — the stream ended without an answer.`;
            DEPS.log().error('Run produced no content', null, {
                chatId: this.conversationId, model: f.model,
                finishReason: f.finishReason, streamError: se || null
            }, 'Runner');
            this.broadcast('error', { code: se?.code || 'zero-content', message: detail, exchangeId: f.exchangeId });
            f.errorDetail = detail;
            outcome = 'error';
        }
        if (f.streamError && hasPayload) {
            // Partial answer: the upstream died mid-stream after emitting
            // content. It is persisted, but it is NOT complete — say so in the
            // message instead of presenting a truncated reply as finished.
            DEPS.log().error('Stream ended early — partial answer persisted', null, {
                chatId: this.conversationId, model: f.model, ...f.streamError
            }, 'Runner');
        }

        // Authoritative context = the actual on-the-wire payload (what hits the
        // context-window limit), counted from the exact apiMessages array sent.
        // This is "how close am I to the limit" — the limit-relevant number.
        // f.apiMessages was captured at assembly time in runOnce.
        let context = f.context || null;
        if (f.apiMessages) {
            const windowSize = f.realWindowSize || context?.window_size || null;
            const used = countApiMessages(f.apiMessages, f.model, f.tools);
            context = {
                window_size: windowSize,
                used_tokens: used,
                available_tokens: windowSize != null ? Math.max(0, windowSize - used) : null,
                strategy_applied: context?.strategy_applied ?? false,
                counted: 'runner' // provenance: real on-the-wire payload count
            };
            // §5a: fold the per-turn report into the context payload so views
            // get raw/wire/savings/cache-hint with run.end — no second request.
            if (f.contextReport) {
                context.raw_tokens = f.contextReport.rawTokens;
                context.reasoning_tokens = f.contextReport.reasoningTokens;
                context.savings = {
                    retired_bytes: f.contextReport.retiredSavedBytes,
                    retired_count: f.contextReport.retiredCount
                };
                context.cache_hint = f.contextReport.cacheHint;
            }
        }
        if (f.contextReport) {
            f.contextReport.outcome = outcome;
            this.contextHistory.push(f.contextReport);
            if (this.contextHistory.length > 50) this.contextHistory.shift();
        }

        if (outcome === 'error') {
            // FAIL LOUD, durably: persist the failure at the reserved slot so
            // every current AND future view sees where and why the run died.
            // The transient 'error' broadcast alone only reaches continuously-
            // attached views — everyone else got a quiet stop (2026-08-25).
            await this._persistFailureNote(f.errorDetail || 'Run failed.', { atIdx: f.idx, messageId: f.messageId, model: f.model });
        } else if (hasPayload) {
            const toolCalls = f.toolCalls.filter(Boolean);
            // Sanitize malformed tool-call arguments BEFORE they enter history.
            // A truncated args string (stream cut, max_tokens) persisted verbatim
            // poisons every follow-up request: the provider validates history
            // tool_calls and 502s the whole turn until the nodes are deleted
            // manually (deepseek-flash truncated memory.store args, 2026-09-03).
            // '{}' keeps the wire valid; the tool-execution error result tells
            // the model its call failed and why.
            for (const tc of toolCalls) {
                const args = tc?.function?.arguments;
                if (typeof args !== 'string') continue;
                try { JSON.parse(args); } catch {
                    DEPS.log().warn('Sanitizing malformed tool-call arguments before persist', { chatId: this.conversationId, tool: tc.function?.name, rawPreview: args.slice(0, 120) }, 'Runner');
                    tc.function.arguments = '{}';
                }
            }
            // Aborted runs persist CONTENT only. Reasoning cut mid-stream is a
            // truncated thinking block — persisting it poisons every follow-up
            // payload (provider thinking-mode contract: "content[].thinking must
            // be passed back" → 400). E2E queue+abort, 2026-08-24.
            const isAbort = outcome === 'aborted';
            const { message } = await convStore.insertConversationMessageAt(this.ctx(), {
                conversationId: this.conversationId,
                atIdx: f.idx, // reserved at run start — queued sends must not push the assistant past them
                message: {
                    id: f.messageId,
                    role: 'assistant',
                    // Stored content is timestamp-free by invariant (2026-08-31):
                    // timestamps live in the api-view projection from createdAt.
                    // Strip any model-echoed leading prefix so it can never double,
                    // and any [mN] address markers echoed from the transcript —
                    // addresses are view-only, canonical content never carries them.
                    content: f.content.replace(LEADING_TS_REGEX, '').replace(/\[m\d+\]/g, '').trim() + (f.streamError
                        ? `\n\n⚠️ The stream ended early — ${f.streamError.message} (${f.streamError.code}). The answer above may be incomplete.`
                        : ''),
                    model: f.model,
                    reasoning_content: isAbort ? undefined : (f.reasoning_content || undefined),
                    thinking_signature: isAbort ? undefined : (f.thinkingSignature || undefined),
                    streamStats,
                    usage: f.usage || undefined,
                    context: context || undefined,
                    tool_calls: toolCalls.length ? toolCalls : undefined
                }
            });
            this.broadcast('msg.assistant', this.viewMessage(message));
        }
        this.broadcast('run.end', {
            finishReason: outcome,
            usage: f.usage, context,
            aborted: outcome === 'aborted',
            messageId: f.messageId
        });
        this.inFlight = null;
        this.touch();
    }

    abort() {
        if (!this.inFlight) return false;
        this.abortRequested = true;
        this.inFlight.controller.abort();
        return true;
    }

    // Retry the last failed run (the view's Retry affordance on an error
    // bubble): drop the trailing persisted failure note(s) and re-kick the
    // chain — the pending user message is still in history, so runOnce
    // regenerates the turn. Consecutive failure notes (a failed retry of a
    // failed run) all go: they are stale markers for the same pending turn.
    // Tail-only by design: a note buried under newer turns describes a turn
    // that already has its answer — re-running it would duplicate work.
    async retry() {
        if (this.running) throw new Error('A run is already in progress.');
        await this.refresh();
        const ids = [];
        for (let i = this.conv.messages.length - 1; i >= 0; i--) {
            const m = this.conv.messages[i];
            if (m.role === 'assistant' && m.error === true) { ids.push(m.id); continue; }
            break;
        }
        if (ids.length === 0) throw new Error('Nothing to retry — the last message is not a failed run.');
        for (const id of ids) {
            await convStore.deleteConversationMessage(this.ctx(), { conversationId: this.conversationId, messageId: id });
        }
        await this.refresh(); // conv/session objects are stale after the writes
        for (const id of ids) this.broadcast('msg.deleted', { messageId: id, role: 'assistant' });
        // The failed run may have been one that should never have started (a
        // queued send already answered): removing its note is the whole repair.
        if (!(await this._hasUnansweredTurn())) return { retried: false, removed: ids.length };
        this.pendingSends++;
        await this.kick();
        return { retried: true, removed: ids.length };
    }

    // Delete a message (PC): the runner is the single author, so a view deletes
    // through it and every attached view hears msg.deleted. Deleting a USER
    // message cascades — the whole turn (user + its assistant + any tool
    // messages) goes, matching the old exchange-level delete and preventing an
    // orphaned assistant (which would 400 the next gateway payload).
    async deleteMessage(messageId) {
        await this.refresh();
        const pos = this.conv.messages.findIndex(m => m.id === messageId);
        if (pos === -1) throw new Error(`deleteMessage: message not found: ${messageId}`);

        const target = this.conv.messages[pos];
        const ids = [messageId];
        if (target.role === 'user') {
            for (let i = pos + 1; i < this.conv.messages.length; i++) {
                if (this.conv.messages[i].role === 'user') break;
                ids.push(this.conv.messages[i].id);
            }
        }

        for (const id of ids) {
            await convStore.deleteConversationMessage(this.ctx(), {
                conversationId: this.conversationId, messageId: id
            });
        }
        await this.refresh(); // conv/session objects are stale after the writes
        this.broadcast('msg.deleted', { messageId, role: target.role });
        this.touch();
        return { deleted: true, messageId, removedCount: ids.length };
    }

    // Edit a message in place (PC). Dispatch by role: USER edit truncates after
    // it and re-runs (the edited message becomes the pending turn); ASSISTANT
    // edit updates the answer in place WITHOUT re-running (correcting/trimming,
    // not re-generating the turn).
    async editMessage(messageId, content) {
        await this.refresh();
        const target = this.conv.messages.find(m => m.id === messageId);
        if (!target) throw new Error(`editMessage: message not found: ${messageId}`);

        if (target.role === 'assistant') {
            await convStore.editAssistantMessageContent(this.ctx(), {
                conversationId: this.conversationId, messageId, content
            });
            await this.refresh();
            this.broadcast('snapshot', await this.buildSnapshot());
            return { edited: true, messageId };
        }

        const { edited, removedCount } = await convStore.editUserMessageAndTruncate(this.ctx(), {
            conversationId: this.conversationId, messageId, content
        });
        await this.refresh();
        // Full snapshot: one edit + N removals is cleaner as a re-render than
        // N incremental events.
        this.broadcast('snapshot', await this.buildSnapshot());
        this.pendingSends++;
        await this.kick();
        return { edited: true, messageId, removedCount };
    }

    async userProfile() {
        const docs = await this.dbInstance.db.findAll('id', this.user.id);
        const doc = docs.find(d => d._type === 'user_settings');
        return {
            name: doc?.displayName || this.user.displayName || '',
            location: doc?.settings?.location || '',
            language: doc?.settings?.language || ''
        };
    }
}

// Return a mounted runner without creating one (route handlers that mutate
// session state outside send() — e.g. PATCH model — use this to notify views).
function peekRunner(userId, conversationId) {
    return registry.get(`${userId}:${conversationId}`) || null;
}

module.exports = { init, getRunner, peekRunner, handleEmbedStatus, scrubChunkLabels };
