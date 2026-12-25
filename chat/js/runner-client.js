// ============================================
// runner-client.js — the view's backend for a runner-owned conversation.
// Same-origin, cookie-auth. send → POST /api/chats/:id/send, state ← REST
// snapshot, live events ← ONE shared multiplexed SSE (issue #19).
//
// Transport (multiplexing): every runner event also flows through the
// user-level stream /api/events as an `r.<event>` frame whose data carries
// `chatId`. This module holds ONE EventSource for the whole tab and routes
// frames to the handlers registered per chat. Rationale: browsers cap ~6
// concurrent connections per host on HTTP/1.1 — one EventSource per chat
// (plus the list stream) starved same-origin fetches (sends hung with zero
// server-side trace) as soon as 2–3 tabs were open.
//
// No state. No orchestration. The controller (chat.js) feeds its renderer
// from the handlers this module invokes.
// Event contract: docs/architecture-conversation-runner.md §3 · server/runner.js.
// ============================================

// Event names the runner emits (server fan-out prefixes them with `r.`).
const EVENT_NAMES = [
    'snapshot', 'run.start', 'run.retry', 'delta', 'tool.start', 'tool.end', 'tool.progress',
    'msg.assistant', 'msg.user', 'msg.deleted',
    'run.end', 'run.status', 'error', 'embed.status', 'model.changed',
    'chat.progress', 'agent.task', 'agent.activity', 'change.updated'
];

// Agent-task events are conversation-scoped but NOT view-scoped: they carry a
// chatId and must reach the sidebar even when that chat has no attached view.
const AGENT_EVENT_NAMES = ['agent.task', 'agent.activity'];

// Event names the user-level list stream emits (sidebar sync across devices).
const LIST_EVENT_NAMES = ['chat.created', 'chat.updated', 'chat.deleted'];

const SEND_TIMEOUT_MS = 20000;

const authErrorListeners = new Set();
const offlineListeners = new Set();
let offline = false;

function onAuthError(fn) {
    authErrorListeners.add(fn);
    return () => authErrorListeners.delete(fn);
}

function onOfflineChange(fn) {
    offlineListeners.add(fn);
    return () => offlineListeners.delete(fn);
}

function _setOffline(value) {
    if (offline === value) return;
    offline = value;
    for (const fn of offlineListeners) fn(value);
}

function _observeResponse(res) {
    _setOffline(false);
    if (res.status === 401 || res.status === 403) {
        for (const fn of authErrorListeners) fn();
    }
}

function _parseJSON(data) {
    if (!data) return {};
    try { return JSON.parse(data); } catch { return {}; }
}

async function _api(method, path, body) {
    // Fail loud: a send that produces no server response within the window is a
    // wedged transport (starved connection pool, dead server) — surface it
    // instead of queueing forever (issue #19 symptom class: "nothing happens").
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
    let res;
    try {
        res = await fetch(path, {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: ctrl.signal
        });
    } catch (err) {
        _setOffline(true);
        if (err?.name === 'AbortError') {
            throw new Error(`Request timed out after ${SEND_TIMEOUT_MS / 1000}s — server unreachable. If several tabs are open, close the extras and retry.`);
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
    _observeResponse(res);
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data };
}

// ---- Shared multiplexed EventSource (one per tab, page-lifetime) ----

let sharedEs = null;
const chatHandlers = new Map();   // chatId → handlers object
const listHandlers = new Set();   // handlers objects for list events
const agentHandlers = new Set();  // handlers objects for agent.task / agent.activity (any chat)

function _ensureStream() {
    if (sharedEs) return sharedEs;

    const es = new EventSource('/api/events');
    sharedEs = es;

    // Runner events arrive as `r.<name>` frames with chatId in the payload.
    for (const name of EVENT_NAMES) {
        es.addEventListener('r.' + name, (e) => {
            const data = _parseJSON(e.data);
            const handlers = data.chatId ? chatHandlers.get(data.chatId) : null;
            if (typeof handlers?.[name] === 'function') handlers[name](data);
            if (AGENT_EVENT_NAMES.includes(name)) {
                for (const h of agentHandlers) {
                    if (typeof h[name] === 'function') h[name](data);
                }
            }
        });
    }
    for (const name of LIST_EVENT_NAMES) {
        es.addEventListener(name, (e) => {
            const data = _parseJSON(e.data);
            for (const h of listHandlers) {
                if (typeof h[name] === 'function') h[name](data);
            }
        });
    }

    // Reconnect (drop or server restart): EventSource replays nothing —
    // re-snapshot every attached chat so views rebuild from persisted state.
    es.onopen = () => {
        _setOffline(false);
        for (const [chatId, handlers] of chatHandlers) {
            _fetchSnapshot(chatId, handlers);
        }
    };
    es.onerror = () => _setOffline(true);
    return es;
}

async function _fetchSnapshot(chatId, handlers) {
    try {
        const res = await fetch(`/api/chats/${chatId}/snapshot`);
        _observeResponse(res);
        if (!res.ok) return;
        const snap = await res.json().catch(() => null);
        if (snap && typeof handlers.snapshot === 'function') handlers.snapshot(snap);
    } catch {
        _setOffline(true);
        // transient — next reconnect retries
    }
}

// Register a view for a conversation. `handlers` maps event name →
// callback(parsedData). Returns { close() } — call on detach/switch.
// Snapshot is fetched over REST on attach (and on every stream reconnect),
// then live events are routed from the shared stream by chatId.
function attach(chatId, handlers = {}) {
    chatHandlers.set(chatId, handlers);
    _ensureStream();
    _fetchSnapshot(chatId, handlers);
    return { close: () => { if (chatHandlers.get(chatId) === handlers) chatHandlers.delete(chatId); } };
}

// Append a user message + start a run (queued if one is active).
// body: { content, attachments?, model?, temperature?, max_tokens?, reasoning_effort? }
// → { status, ok, data: { message } }
function send(chatId, body) {
    return _api('POST', `/api/chats/${chatId}/send`, body);
}

// Abort the active run. → { status, ok, data: { aborted } }
function abort(chatId) {
    return _api('POST', `/api/chats/${chatId}/abort`);
}

// Retry the last failed run (the error bubble's Retry button). The server
// drops the trailing failure note(s) and re-kicks the chain. → { status, ok }
function retry(chatId) {
    return _api('POST', `/api/chats/${chatId}/retry`);
}

// Delete one message (single-author write through the runner).
function deleteMessage(chatId, messageId) {
    return _api('DELETE', `/api/chats/${chatId}/messages/${encodeURIComponent(messageId)}`);
}

// Edit a user message in place and re-run from it. → { status, ok, data }
function editMessage(chatId, messageId, content) {
    return _api('PATCH', `/api/chats/${chatId}/messages/${encodeURIComponent(messageId)}`, { content });
}

// The whole earlier prefix `[0 .. beforeIdx)` in ONE request — the view's
// background hydration after the instant tail paint.
// → { status, ok, data: { messages, baseIdx: 0, endIdx, totalMessages, hasMore: false, seq } }
function loadAllEarlierMessages(chatId, beforeIdx) {
    return _api('GET', `/api/chats/${encodeURIComponent(chatId)}/messages?before=${beforeIdx}&all=1`);
}

// Attach to the user-level list stream. handlers maps event name → callback(data).
// Shares the same single EventSource as the per-chat view. Long-lived for the
// page — the sidebar must track new chats created on another device.
function attachListEvents(handlers = {}) {
    listHandlers.add(handlers);
    _ensureStream();
    return { close: () => { listHandlers.delete(handlers); } };
}

// Agent-task events for EVERY conversation (sidebar dots + the current chat's
// activity bar). handlers maps 'agent.task' / 'agent.activity' → callback(data).
function attachAgentEvents(handlers = {}) {
    agentHandlers.add(handlers);
    _ensureStream();
    return { close: () => { agentHandlers.delete(handlers); } };
}

export const runnerClient = { attach, send, abort, retry, deleteMessage, editMessage, loadAllEarlierMessages, attachListEvents, attachAgentEvents, onAuthError, onOfflineChange };
