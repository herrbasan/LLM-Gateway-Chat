// ============================================
// agent-tasks.js — durable receiver for AHP-delegated VS Code turns.
//
// The chat backend owns ONE durable background task per `agents.send` a model
// issues, and observes the delegated turn through the workshop
// `agents.watch` cursor/snapshot loop. When the observed turn reaches a
// terminal state the task records exactly ONE completion event and injects a
// user message into the ORIGINATING conversation through the normal runner,
// which persists it and starts/queues the follow-up model run. No browser
// attach is involved anywhere: a backend restart resumes from the persisted
// records alone.
//
// TWO SEPARATE AXES — the load-bearing correction (live evidence 2026-11-28):
// VS Code reported the turn state `complete` while the user saw "Response
// interrupted: the model stopped before finishing. Try again."
//
//   terminalState  'complete' | 'error' | 'cancelled'
//                  — what the HOST said about the end of the turn. Not success.
//   outcome        'unknown' | 'interrupted' | 'failed' | 'cancelled'
//                  — what the backend can HONESTLY infer, plus `basis` (why)
//                  and `confidence`. There is NO success outcome in v1: the
//                  BYOK bridge appends the interruption sentence as ordinary
//                  markdown and then emits a normal turnComplete, so no source
//                  here can prove success. Nothing is inferred from absence and
//                  no successor turn is ever retried automatically.
//
// Contract with mcp_server (implemented concurrently):
//   agents.watch { host, session, chat?, turnId?, pendingId?, since? }
//     -> normal watch fields + `task`:
//        { host, session, chat, pendingId?, turnId?,
//          state: 'pending'|'active'|'complete'|'failed'|'cancelled'|'unknown',
//          terminal: boolean, source: { channel, serverSeq?, action? },
//          result?/error?/references?,
//          terminalState?: 'complete'|'error'|'cancelled',
//          outcome?: 'unknown'|'interrupted'|'failed'|'cancelled',
//          outcomeBasis?: string, interrupted?: boolean, notes?: string }
//
// LOAD-BEARING RECOVERY FACTS (measured on the live host):
//  • pendingId→turnId exists ONLY on live `chat/turnStarted.queuedMessageId` and
//    is discarded from materialized state. The receiver therefore PERSISTS the
//    mapping the moment the send result or a watch task envelope reveals it —
//    that record is what a restart continues from.
//  • With no pendingId and no persisted turnId the task has NO recoverable
//    identity beyond the target: an `unknown` observation stays unknown and is
//    never treated as consumed, cancelled or failed.
//  • turns[] ages/truncates. mcp_server answers `unknown` once bounded
//    fetchTurns recovery is exhausted; that too is unfinished, never terminal.
//  • Idempotency never depends on AHP `serverSeq` (it resets with the host).
//    The durable key is the task id + the recorded terminal state.
// A watch result without that envelope, or one that contradicts itself
// (unknown+terminal), is a CONTRACT ERROR: the task stays unfinished, the
// error is recorded and logged, and nothing is inferred from absence.
// `unknown` is a real observed state and never completes a task.
//
// AHP push / webhooks / MCP-side owner metadata are explicitly NOT part of this
// receiver: the chat backend polls, the MCP server owns no chat identity.
// ============================================

const crypto = require('crypto');
const { findWorkshopDispatcher } = require('./mcp-pool');

const TASK_TYPE = 'agent_task';
const SEND_STATES = new Set(['started', 'pending', 'unconfirmed', 'rejected']);
// A later duplicate outcome may carry stronger evidence than the first
// (`unconfirmed` → `pending` → `started`); the record keeps the strongest.
const SEND_STATE_RANK = { unconfirmed: 1, pending: 2, started: 3 };
// A turnId is IDENTITY only when the host proves consumption: a `started` send
// result, or a watch observation that is active/terminal. A `pending` /
// `unconfirmed` steering result (or a `pending` watch) may echo the PRE-EXISTING
// active turn, which is not consumption evidence — mcp_server is removing that
// field, and this guard is the defence in depth behind that.
const MAPPABLE_WATCH_STATES = new Set(['active', 'complete', 'failed', 'cancelled']);
const WATCH_STATES = new Set(['pending', 'active', 'complete', 'failed', 'cancelled', 'unknown']);
// `task.state` terminal vocabulary (normalized by mcp_server) …
const STATE_TERMINALS = new Set(['complete', 'failed', 'cancelled']);
// … and the HOST's own terminal vocabulary, which the adapter consumes too.
const TERMINAL_STATES = new Set(['complete', 'error', 'cancelled']);
// v1 has no success outcome: the host cannot prove success (see header).
const OUTCOMES = new Set(['unknown', 'interrupted', 'failed', 'cancelled']);

// The BYOK bridge appends this fixed sentence as ordinary markdown, then emits a
// normal turnComplete — there is no hard interruption flag. An EXACT match is
// the only interruption evidence available, and it stays low-confidence.
const INTERRUPTION_MARKER_RE = /Response interrupted: the model stopped before finishing\. Try again\./;

// A watch failure that names the cursor/snapshot has lost the stream position
// (invalid or expired cursor, workshop restart). Everything else is a
// transport/tool failure: the task keeps its progress and retries.
const CURSOR_LOST_RE = /cursor|snapshot/i;

// The target host is gone (editor closed, host restarted with a new identity).
// mcp_server answers `agents: unknown host "<id>"; registered: …` or
// `no local agent host is registered`. Retrying cannot bring it back: the task
// is parked and only an explicit reattach resumes it (#103).
const HOST_DEPARTED_RE = /unknown host\b|no local agent host is registered/i;

class AgentTaskContractError extends Error {
    constructor(message) {
        super(message);
        this.name = 'AgentTaskContractError';
        this.contract = true;
    }
}

function isSeqConflict(err) {
    return err?.status === 409 || err?.code === 'seq_mismatch' || err?.code === 'precondition_failed';
}

function str(value) {
    return typeof value === 'string' && value ? value : null;
}

function parseJsonObject(text, label) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        throw new AgentTaskContractError(`${label}: expected a JSON object, got ${JSON.stringify(text.slice(0, 200))}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AgentTaskContractError(`${label}: expected a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
    }
    return parsed;
}

// MCP tools/call result -> { isError, text }. Prose results are allowed; the
// parsers below decide whether the prose satisfies the contract.
function readToolResult(result, label) {
    const parts = Array.isArray(result?.content) ? result.content : null;
    const text = (parts
        ? parts.filter(p => p?.type === 'text').map(p => p.text || '').join('\n')
        : typeof result === 'string' ? result : JSON.stringify(result ?? '')).trim();
    if (!text) throw new AgentTaskContractError(`${label}: tool result carries no text`);
    return { isError: result?.isError === true, text };
}

/**
 * agents.send result -> the delegated target. Narrow on purpose: the documented
 * state must be present, and a state outside the contract is an error, never a
 * guess. `rejected` is the one state that creates no task.
 */
function parseSendOutcome(result, args = {}) {
    const { isError, text } = readToolResult(result, 'agents.send');
    if (isError) throw new AgentTaskContractError(`agents.send reported an error: ${text.slice(0, 300)}`);
    const obj = parseJsonObject(text, 'agents.send');
    const handleObjects = [obj, obj.task, obj.handle].filter(c => c && typeof c === 'object' && !Array.isArray(c));
    const pickString = key => {
        for (const candidate of handleObjects) {
            const value = candidate[key];
            if (typeof value === 'string' && value) return value;
        }
        return null;
    };
    let state = null;
    for (const candidate of handleObjects) {
        if (typeof candidate.state === 'string') { state = candidate.state; break; }
    }
    if (state === null) {
        throw new AgentTaskContractError(`agents.send returned no state (expected one of ${[...SEND_STATES].join('|')})`);
    }
    if (!SEND_STATES.has(state)) {
        throw new AgentTaskContractError(`agents.send state '${state}' is not one of ${[...SEND_STATES].join('|')}`);
    }
    if (state === 'rejected') return { state, rejected: true, host: null, session: null, chat: '', pendingId: null, turnId: null, handle: null };

    // mcp_server's send result carries its pending handle as a STRING `handle`
    // (`handle: 'pnd-…'`), not as `pendingId`. It is the same identity, and it is
    // what keeps two pending sends in one chat from colliding on a task id.
    const stringHandles = [obj, obj.task].map(source => (
        source && typeof source.handle === 'string' && source.handle ? source.handle : null
    )).filter(Boolean);
    // The send call's own arguments are provenance for a target the response
    // leaves implicit — the dispatcher wraps them in `payload`. A target that
    // NOTHING names is unobservable, so it fails.
    const callArgs = args?.payload && typeof args.payload === 'object' ? args.payload : {};
    const host = pickString('host') || str(callArgs.host) || str(args?.host);
    const session = pickString('session') || str(callArgs.session) || str(args?.session);
    const chat = pickString('chat') || str(callArgs.chat) || str(args?.chat) || '';
    const pendingId = pickString('pendingId') || stringHandles[0] || null;
    const turnId = pickString('turnId');
    if (!session) throw new AgentTaskContractError('agents.send outcome names no session — the delegated turn cannot be watched');
    return { state, rejected: false, host, session, chat, pendingId, turnId, handle: pendingId || turnId || null };
}

/** agents.watch result -> the observed task snapshot (or a classified failure). */
function parseWatchResult(result) {
    const { isError, text } = readToolResult(result, 'agents.watch');
    if (isError) {
        if (CURSOR_LOST_RE.test(text)) {
            const err = new Error(`agents.watch lost its cursor: ${text.slice(0, 300)}`);
            err.cursorInvalid = true;
            throw err;
        }
        throw new Error(`agents.watch failed: ${text.slice(0, 300)}`);
    }
    const obj = parseJsonObject(text, 'agents.watch');
    const task = obj.task;
    if (!task || typeof task !== 'object' || Array.isArray(task)) {
        throw new AgentTaskContractError('agents.watch returned no `task` envelope — the mcp_server watch contract is not in effect, so no state is inferred');
    }
    const state = task.state;
    if (!WATCH_STATES.has(state)) {
        throw new AgentTaskContractError(`agents.watch task.state ${JSON.stringify(state)} is not one of ${[...WATCH_STATES].join('|')}`);
    }
    if (typeof task.terminal !== 'boolean') {
        throw new AgentTaskContractError(`agents.watch task.terminal must be a boolean (got ${typeof task.terminal}) for state '${state}'`);
    }
    if (task.terminal !== STATE_TERMINALS.has(state)) {
        throw new AgentTaskContractError(`agents.watch task is self-contradictory: state '${state}' with terminal=${task.terminal}`);
    }
    // The host's own terminal vocabulary is preferred when present; otherwise the
    // normalized state IS the definitional source (failed ⇔ error).
    let terminalState = null;
    if (task.terminalState !== undefined && task.terminalState !== null) {
        if (!TERMINAL_STATES.has(task.terminalState)) {
            throw new AgentTaskContractError(`agents.watch task.terminalState ${JSON.stringify(task.terminalState)} is not one of ${[...TERMINAL_STATES].join('|')}`);
        }
        terminalState = task.terminalState;
    } else if (STATE_TERMINALS.has(state)) {
        terminalState = state === 'failed' ? 'error' : state;
    }
    if (task.terminal && !terminalState) {
        throw new AgentTaskContractError(`agents.watch task is terminal ('${state}') but carries no usable terminalState`);
    }
    if (!task.terminal && terminalState) {
        throw new AgentTaskContractError(`agents.watch task carries terminalState '${terminalState}' while reporting terminal=false`);
    }
    const cursor = typeof obj.cursor === 'string' && obj.cursor
        ? obj.cursor
        : (typeof obj.cursor === 'number' ? String(obj.cursor) : null);
    // Pending confirmations on the watched turn (mcp_server merges chat + session
    // aggregates into `task.pending` when it watches by handle): the observable
    // "waiting-for-input" — the agent is blocked on an approval or an input
    // request. Absent is "not observable", never "nothing is waiting".
    if (task.pending !== undefined && task.pending !== null && !Array.isArray(task.pending)) {
        throw new AgentTaskContractError(`agents.watch task.pending must be an array when present (got ${typeof task.pending})`);
    }
    const pendingInput = Array.isArray(task.pending)
        ? task.pending
            .filter(p => p && typeof p === 'object' && (p.kind === 'approval' || p.kind === 'input'))
            .map(p => ({
                kind: p.kind,
                toolCallId: str(p.toolCallId),
                inputNeededId: str(p.inputNeededId),
                confirmation: str(p.confirmation),
                // Approval/input detail for the activity popover (absent = unknown).
                toolName: str(p.toolName),
                displayName: str(p.displayName),
                invocationMessage: str(p.invocationMessage)
            }))
        : null;
    // Compact watch session/chat projection (lenient — absence is never a guess).
    const sessionView = obj.session && typeof obj.session === 'object' ? obj.session : null;
    const chatView = obj.chat && typeof obj.chat === 'object' ? obj.chat : null;
    const sessionPaths = Array.isArray(sessionView?.paths)
        ? sessionView.paths.filter(p => typeof p === 'string' && p.trim())
        : [];
    const sessionActivity = activityText(sessionView?.activity);
    // The scoped turn summary is the task's OWN progress marker: `parts` grows
    // as the delegated turn streams, `state` materialization changes. Optional
    // and lenient like `references` (assumption 8) — malformed ⇒ absent, never
    // an error and never a guess.
    const turn = task.turn && typeof task.turn === 'object' && !Array.isArray(task.turn)
        ? {
            id: str(task.turn.id),
            startedAt: str(task.turn.startedAt),
            parts: Number.isFinite(task.turn.parts) ? task.turn.parts : null,
            state: str(task.turn.state) || null
        }
        : null;
    return {
        state,
        terminal: task.terminal,
        terminalState,
        cursor,
        host: str(task.host),
        session: str(task.session),
        chat: str(task.chat) || '',
        pendingId: str(task.pendingId),
        turnId: str(task.turnId),
        source: task.source && typeof task.source === 'object' ? task.source : null,
        result: task.result ?? null,
        error: task.error ?? null,
        references: Array.isArray(task.references) ? task.references : null,
        pendingInput,
        turn,
        // Diagnostic text: mcp_server carries it as `note` (singular) on the
        // task envelope and as `notes` in other positions — accept both.
        // Diagnostic text: mcp_server carries it as `note` (singular) on the
        // task envelope and as `notes` in other positions — accept both.
        notes: str(task.notes) || str(task.note),
        // Optional evidence fields: absence is "no evidence", never a claim.
        outcome: str(task.outcome),
        outcomeBasis: str(task.outcomeBasis),
        interrupted: task.interrupted === true,
        sessionTitle: str(sessionView?.title),
        sessionPaths,
        sessionActivity,
        chatPhase: str(chatView?.phase)
    };
}

// Lenient activity text: AHP may carry a plain string or a small object.
function activityText(value) {
    if (typeof value === 'string') return value.trim() || null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    for (const key of ['text', 'label', 'message', 'summary', 'title', 'name']) {
        if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    }
    return null;
}

function repoName(paths) {
    if (!Array.isArray(paths) || paths.length === 0) return null;
    const raw = String(paths[0] || '').trim().replace(/[\\/]+$/, '');
    if (!raw) return null;
    const parts = raw.split(/[\\/]/);
    return parts[parts.length - 1] || null;
}

function evidenceText(...values) {
    return values.filter(v => typeof v === 'string' && v.trim()).join('\n');
}

function hasPayload(value) {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
}

// Stable fingerprint of the pending-input set — its change is progress (a
// phase change), even when the stream cursor is frozen.
function pendingInputKey(pendingInput) {
    if (!Array.isArray(pendingInput) || pendingInput.length === 0) return '';
    return JSON.stringify(pendingInput.map(p => [p.kind, p.toolCallId, p.inputNeededId, p.confirmation]));
}

function hasPendingInput(observed) {
    return Array.isArray(observed.pendingInput) && observed.pendingInput.length > 0;
}

// The per-conversation indicator summary (chat UI): how many of THIS
// conversation's delegations are unfinished, the highest-priority state among
// them (waiting-input beats stalled beats running), and the task list behind the
// activity bar (live tasks + terminal ones for DONE_WINDOW_MS so the "done"
// chip can fade out). `count`/`state` keep their old live-only meaning.
const CHAT_STATUS_PRIORITY = ['waiting-input', 'departed', 'stalled', 'running'];
const DONE_WINDOW_MS = 10 * 60 * 1000;

function summarizeConversationTasks(docs, conversationId) {
    const all = (Array.isArray(docs) ? docs : []).filter(d =>
        d && d.conversationId === conversationId);
    const live = all.filter(d => d.state !== 'terminal');
    const now = Date.now();
    const done = all.filter(d => {
        if (d.state !== 'terminal') return false;
        const ended = Date.parse(d.completion?.at || d.updatedAt || d.createdAt || '');
        return Number.isFinite(ended) && (now - ended) < DONE_WINDOW_MS;
    });
    if (live.length === 0 && done.length === 0) return null;

    let best = 'running';
    for (const d of live) {
        const status = CHAT_STATUS_PRIORITY.includes(d.status) ? d.status : 'running';
        if (CHAT_STATUS_PRIORITY.indexOf(status) < CHAT_STATUS_PRIORITY.indexOf(best)) best = status;
    }
    const toTask = (d) => ({
        id: d.id,
        title: d.title || '',
        model: d.model || '',
        repo: d.repo || '',
        status: d.status || (d.state === 'terminal' ? 'complete' : 'running'),
        startedAt: d.createdAt || d.lastProgressAt || d.updatedAt || null,
        lastActivityAt: d.lastActivityAt || d.lastProgressAt || d.updatedAt || d.createdAt || null,
        currentTool: d.currentTool || null,
        pendingApproval: d.pendingApproval || null,
        host: d.target?.host || null,
        session: d.target?.session || null,
        chat: d.target?.chat || '',
        completedAt: d.state === 'terminal' ? (d.completion?.at || d.updatedAt || null) : null
    });
    const tasks = [...live, ...done].map(toTask).sort((a, b) =>
        String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
    return { count: live.length, state: live.length ? best : null, tasks };
}

/**
 * The honest outcome of an observed terminal turn.
 *
 * A host `complete` never means success — the only evidence available is the
 * fixed interruption marker the bridge appends as ordinary markdown, and even
 * that stays low-confidence. So:
 *   terminalState error / cancelled  -> failed / cancelled (high confidence)
 *   explicit host outcome            -> used, unless it is outside the v1
 *                                       vocabulary (then unknown + warning)
 *   exact interruption marker        -> interrupted (low confidence, marker basis)
 *   error payload on a complete      -> failed (low confidence)
 *   anything else / missing parts    -> unknown
 * `succeeded` does not exist in v1 and is never inferred.
 */
function deriveOutcome(observed) {
    const terminalState = observed.terminalState;
    if (terminalState === 'error') return { outcome: 'failed', basis: 'terminal-state', confidence: 'high' };
    if (terminalState === 'cancelled') return { outcome: 'cancelled', basis: 'terminal-state', confidence: 'high' };
    if (terminalState !== 'complete') {
        throw new AgentTaskContractError(`deriveOutcome: '${terminalState}' is not a host terminal state`);
    }

    if (observed.interrupted === true) {
        return { outcome: 'interrupted', basis: 'host-interrupted-flag', confidence: 'high' };
    }

    if (observed.outcome) {
        if (!OUTCOMES.has(observed.outcome)) {
            return {
                outcome: 'unknown',
                basis: `unsupported-outcome:${observed.outcome}`,
                confidence: 'none',
                warning: `task.outcome '${observed.outcome}' is not part of the v1 vocabulary (${[...OUTCOMES].join('|')}) — recorded as unknown`
            };
        }
        const basis = observed.outcomeBasis || 'outcome-field';
        // `unknown` can never carry confidence: nothing was proven, whatever basis
        // mcp_server attached to it.
        return {
            outcome: observed.outcome,
            basis,
            confidence: observed.outcome === 'unknown' ? 'none' : (basis === 'interruption-marker' ? 'low' : 'high')
        };
    }

    const text = evidenceText(observed.result, observed.error, observed.notes);
    if (INTERRUPTION_MARKER_RE.test(text)) {
        return { outcome: 'interrupted', basis: 'interruption-marker', confidence: 'low' };
    }
    if (hasPayload(observed.error)) return { outcome: 'failed', basis: 'error-payload', confidence: 'low' };
    return { outcome: 'unknown', basis: 'no-success-evidence', confidence: 'none' };
}

function targetMismatch(target, observed) {
    if (observed.session && target.session && observed.session !== target.session) {
        return `session '${observed.session}' != '${target.session}'`;
    }
    for (const field of ['host', 'chat', 'pendingId', 'turnId']) {
        const want = target[field];
        const got = observed[field];
        if (want && got && want !== got) return `${field} '${got}' != '${want}'`;
    }
    return null;
}

function watchPayload(target, cursor) {
    const payload = { session: target.session };
    if (target.host) payload.host = target.host;
    if (target.chat) payload.chat = target.chat;
    // mcp_server's watch treats pendingId and turnId as mutually exclusive
    // (cross-code review, 2026-11-28): once the handle is mapped to a turn,
    // watch by the turn; the pending handle only serves until then. Never both.
    if (target.turnId) payload.turnId = target.turnId;
    else if (target.pendingId) payload.pendingId = target.pendingId;
    if (cursor) payload.since = cursor;
    return payload;
}

/**
 * Stable task identity: owning user + conversation + host + session + chat +
 * the agents.send handle. A repeated send outcome (same handle, same target)
 * hashes to the same id, so it can never create a second task.
 */
function computeTaskId({ userId, conversationId, target, handle = null }) {
    if (!userId) throw new Error('computeTaskId: userId required');
    if (!conversationId) throw new Error('computeTaskId: conversationId required');
    if (!target?.session) throw new Error('computeTaskId: target.session required');
    const material = [
        userId,
        conversationId,
        target.host || '',
        target.session,
        target.chat || '',
        handle || ''
    ].join('\u0000');
    return 'atask_' + crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/** One completion event per task, stable across restarts. */
function completionEventIdFor(taskId, terminalState) {
    if (!TERMINAL_STATES.has(terminalState)) {
        throw new Error(`completionEventIdFor: '${terminalState}' is not a terminal state`);
    }
    return `${taskId}:${terminalState}`;
}

function truncate(text, max) {
    const value = String(text ?? '');
    return value.length <= max ? value : `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]`;
}

function describe(target) {
    return [target.host, target.session, target.chat].filter(Boolean).join(' · ');
}

function formatBody(value) {
    if (!hasPayload(value)) return null;
    if (typeof value === 'string') return value;
    return JSON.stringify(value, null, 2);
}

const OUTCOME_SENTENCE = {
    interrupted: 'The host ended the turn early — the fixed interruption notice ("Response interrupted: the model stopped before finishing") is present, so the response is incomplete.',
    failed: 'The delegated turn failed.',
    cancelled: 'The delegated turn was cancelled.',
    unknown: 'The turn ended without any evidence of success, so the result is unverified.'
};

const UNVERIFIED_NOTE = 'Treat this as unverified: inspect the delegated session/output before relying on it. "complete" only means the turn ended, not that it succeeded. Nothing was retried automatically.';

function buildCompletionMessage(task, completion, maxChars) {
    const lines = [`[VS Code turn ended] ${describe(task.target)}`];
    const confidence = completion.confidence === 'none' ? '' : `, confidence=${completion.confidence}`;
    lines.push(`terminalState=${completion.terminalState}, outcome=${completion.outcome}, basis=${completion.basis}${confidence}`);
    if (task.target.turnId) lines.push(`turn: ${task.target.turnId}`);
    if (task.target.pendingId) lines.push(`pending: ${task.target.pendingId}`);
    lines.push('');
    lines.push(OUTCOME_SENTENCE[completion.outcome]);
    const payload = completion.outcome === 'failed' || completion.outcome === 'cancelled'
        ? formatBody(completion.error) || formatBody(completion.result)
        : formatBody(completion.result);
    if (payload) lines.push('', payload);
    lines.push('', UNVERIFIED_NOTE);
    if (Array.isArray(completion.references) && completion.references.length) {
        lines.push('', 'References:');
        for (const ref of completion.references.slice(0, 20)) {
            lines.push(`- ${typeof ref === 'string' ? ref : JSON.stringify(ref)}`);
        }
    }
    lines.push('', `(event ${completion.eventId})`);
    return truncate(lines.join('\n').trim(), maxChars);
}

function validateTaskDoc(doc) {
    if (!doc || typeof doc !== 'object') return 'not an object';
    if (!str(doc.id) || !doc.id.startsWith('atask_')) return 'missing/invalid id';
    if (!str(doc.conversationId)) return 'missing conversationId';
    if (!str(doc.target?.session)) return 'missing target.session';
    if (doc.state !== 'watching' && doc.state !== 'parked' && doc.state !== 'terminal') {
        return `unknown state ${JSON.stringify(doc.state)}`;
    }
    if (doc.state === 'parked' && !str(doc.parked?.reason)) return 'parked without a reason';
    if (doc.state === 'terminal') {
        if (!TERMINAL_STATES.has(doc.terminalState)) return 'terminal without terminalState';
        if (!OUTCOMES.has(doc.outcome)) return 'terminal without outcome';
        if (!str(doc.completion?.eventId)) return 'terminal without a completion record';
    }
    return null;
}

/**
 * Which owners the startup scan resumes: exactly those whose
 * `<prefix><username>` database is mounted. An unresolvable owner is reported,
 * never guessed — mounting or scanning a differently-named database would read
 * another tenant's records.
 */
function planOwnerResume({ users, mountedDbNames, userPrefix }) {
    if (!mountedDbNames || typeof mountedDbNames.has !== 'function') {
        throw new Error('planOwnerResume: mountedDbNames Set required');
    }
    const planned = [];
    const skipped = [];
    for (const user of users || []) {
        if (!user?.username) {
            skipped.push({ userId: user?.id ?? null, reason: 'missing username' });
            continue;
        }
        const dbName = `${userPrefix}${user.username}`;
        if (!mountedDbNames.has(dbName)) {
            skipped.push({ userId: user.id, reason: `database ${dbName} is not mounted` });
            continue;
        }
        planned.push({ user, dbName });
    }
    return { planned, skipped };
}

/**
 * @param {object} options
 * @param {() => object} options.log            live logger getter (never captured stale)
 * @param {(user, dbInstance) => object} options.getPool   server-side MCP pool for that user
 * @param {(user, dbInstance, conversationId) => object} options.getRunner  ConversationRunner accessor
 * @param {number} [options.stallMs]  no-progress threshold that flips status to 'stalled' (default 120000)
 */
function createManager(options = {}) {
    if (typeof options.log !== 'function') throw new Error('createManager: log getter required');
    const log = options.log;
    if (typeof options.getPool !== 'function') throw new Error('createManager: getPool required');
    if (typeof options.getRunner !== 'function') throw new Error('createManager: getRunner required');
    const getPool = options.getPool;
    const getRunner = options.getRunner;

    const now = options.now || (() => new Date().toISOString());
    const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : 2000;
    const cursorPersistMs = Number(options.cursorPersistMs) >= 0 ? Number(options.cursorPersistMs) : 15000;
    const backoffMaxMs = Number(options.backoffMaxMs) > 0 ? Number(options.backoffMaxMs) : 60000;
    // No-progress threshold: past it the task's status becomes 'stalled' — a
    // mark, never a cancel. The loop keeps polling and progress clears it.
    const stallMs = Number(options.stallMs) > 0 ? Number(options.stallMs) : 120000;
    // Per-conversation indicator push (chat UI): called on PERSISTED status
    // transitions only — creation, waiting-input/stalled flips, terminal. The
    // server wiring forwards to a mounted runner's broadcast; a conversation no
    // view is attached to notifies nothing. Absent (tests without UI) = no-op.
    const notifyStatus = typeof options.notifyStatus === 'function' ? options.notifyStatus : null;
    // Activity heartbeat push (chat UI): a task's lastActivityAt changed (real
    // progress only — never an unchanged poll). Same fan-out as notifyStatus.
    const notifyActivity = typeof options.notifyActivity === 'function' ? options.notifyActivity : null;

    async function conversationSummary(db, conversationId) {
        const docs = await db.findAll('_type', TASK_TYPE);
        return summarizeConversationTasks(Array.isArray(docs) ? docs : [], conversationId);
    }

    // One notify per transition — the guard is the caller's from != to check.
    async function notifyTransition(db, userId, conversationId, fromStatus, toStatus) {
        if (!notifyStatus || fromStatus === toStatus) return;
        try {
            notifyStatus(userId, conversationId, await conversationSummary(db, conversationId));
        } catch (err) {
            // The indicator is presentation: a failed read must never break the
            // watch loop. The next transition (or any snapshot) repairs the view.
            log().warn('agent task indicator notify failed', { conversationId, error: err?.message }, 'AgentTasks');
        }
    }

    async function notifyProgress(db, userId, conversationId) {
        if (!notifyActivity) return;
        try {
            notifyActivity(userId, conversationId, await conversationSummary(db, conversationId));
        } catch (err) {
            log().warn('agent task activity notify failed', { conversationId, error: err?.message }, 'AgentTasks');
        }
    }
    const deliveryAttempts = Number(options.deliveryAttempts) > 0 ? Number(options.deliveryAttempts) : 3;
    const completionMaxChars = Number(options.completionMaxChars) > 0 ? Number(options.completionMaxChars) : 4000;

    const loops = new Map();          // taskId -> Promise (one watch loop per task)
    const creating = new Map();       // taskId -> Promise (idempotent creation)
    const delivering = new Map();     // completionEventId -> Promise (one injection per event)
    const failureSignatures = new Map(); // taskId -> last failure signature (transition logging)
    const waiters = new Set();
    let stopped = false;

    function wait(ms) {
        if (stopped) return Promise.resolve();
        return new Promise(resolve => {
            const entry = {
                resolve,
                timer: setTimeout(() => { waiters.delete(entry); resolve(); }, Math.max(0, ms))
            };
            waiters.add(entry);
        });
    }

    function backoffFor(failures) {
        return Math.min(backoffMaxMs, pollMs * Math.pow(2, Math.max(0, failures - 1)));
    }

    function logErrorTransition(taskId, err, failures, kind) {
        const signature = `${kind}:${err?.message || String(err)}`;
        if (failureSignatures.get(taskId) === signature) {
            log().debug('agent task watch still failing', { taskId, failures, kind, error: err?.message }, 'AgentTasks');
            return;
        }
        failureSignatures.set(taskId, signature);
        log().warn('agent task watch failing', { taskId, failures, kind, error: err?.message || String(err) }, 'AgentTasks');
    }

    function clearErrorTransition(taskId) {
        if (!failureSignatures.has(taskId)) return;
        failureSignatures.delete(taskId);
        log().info('agent task watch recovered', { taskId }, 'AgentTasks');
    }

    async function loadTask(db, taskId) {
        const { results } = await db.find('id', taskId);
        const doc = (results || []).find(d => d._type === TASK_TYPE);
        if (!doc) return null;
        const peeked = await db.peek(doc._id);
        return { ...peeked.doc, _seq: peeked.seq };
    }

    async function listOwnerTasks(db) {
        const docs = await db.findAll('_type', TASK_TYPE);
        return Array.isArray(docs) ? docs : [];
    }

    function ensureTask({ user, dbInstance, conversationId, target, handle, sendState, advisoryTurnId, title, model }) {
        const taskId = computeTaskId({ userId: user.id, conversationId, target, handle });
        const pending = creating.get(taskId);
        if (pending) return pending;
        const promise = (async () => {
            const db = dbInstance.db;
            const found = await loadTask(db, taskId);
            if (found) return { doc: found, created: false };
            const at = now();
            const doc = {
                _type: TASK_TYPE,
                id: taskId,
                owner: { userId: user.id, username: user.username || null },
                conversationId,
                target: {
                    host: target.host || null,
                    session: target.session,
                    chat: target.chat || '',
                    pendingId: target.pendingId || null,
                    turnId: target.turnId || null
                },
                // The pending→turn mapping is the ONLY recoverable identity after a
                // host restart (materialized state drops it), so it is recorded the
                // moment any source reveals it.
                turnMapping: target.turnId
                    ? { pendingId: target.pendingId || null, turnId: target.turnId, at, source: 'send' }
                    : null,
                // A turn the steering send did NOT consume. Recorded for the audit
                // trail, never used as identity and never a completion source.
                advisoryTurnId: advisoryTurnId || null,
                // The agents.send state this task was created from. `unconfirmed`
                // is ambiguous by nature (a withdrawn and a consumed pending are
                // indistinguishable), so it is recorded, never upgraded to "delivered".
                sendState: sendState || 'started',
                // Display facts for the activity popover (send args + watch updates).
                title: title || null,
                model: model || null,
                repo: null,
                currentTool: null,
                pendingApproval: null,
                state: 'watching',
                // Milestone-facing status: 'running' | 'waiting-input' | 'stalled'
                // while watching; 'complete' | 'failed' | 'cancelled' at terminal.
                status: 'running',
                lastProgressAt: at,
                lastActivityAt: at,
                observed: null,
                terminalState: null,
                outcome: null,
                cursor: null,
                cursorAt: null,
                completion: null,
                lastError: null,
                createdAt: at,
                updatedAt: at
            };
            const inserted = await db.insert(doc);
            log().info('agent task created', {
                taskId, chatId: conversationId, target: describe(doc.target), sendState: doc.sendState,
                mapped: !!doc.turnMapping
            }, 'AgentTasks');
            // The indicator must appear while the creating run is still going —
            // no snapshot fires mid-run, so creation itself is the push.
            await notifyTransition(db, user.id, conversationId, null, 'running');
            const fresh = await loadTask(db, taskId);
            return { doc: fresh || { ...doc, _id: inserted.id, _seq: inserted.seq }, created: true };
        })();
        creating.set(taskId, promise);
        promise.finally(() => {
            if (creating.get(taskId) === promise) creating.delete(taskId);
        }).catch(() => { /* caller observes the rejection */ });
        return promise;
    }

    /**
     * Durable mapping write. Cheap enough to do on first sight (it happens at
     * most twice per task) and it is exactly what a restart has to find.
     */
    async function persistTurnMapping(db, task, { turnId, pendingId, source }) {
        if (!turnId) return false;
        const at = now();
        const ops = [
            { op: 'set', path: 'target.turnId', value: turnId },
            { op: 'set', path: 'turnMapping', value: { pendingId: pendingId || task.target.pendingId || null, turnId, at, source } },
            { op: 'set', path: 'updatedAt', value: at }
        ];
        if (pendingId && !task.target.pendingId) ops.push({ op: 'set', path: 'target.pendingId', value: pendingId });
        let patched;
        try {
            patched = await db.patch(task._id, ops, { ifSeq: task._seq });
        } catch (err) {
            if (!isSeqConflict(err)) throw err;
            log().warn('agent task turn mapping lost a write race — retried on the next observation', { taskId: task.id, turnId }, 'AgentTasks');
            return null;
        }
        // The in-memory copy advances with the store, so the patches that follow in
        // this same iteration (progress, completion) are not born stale.
        task._seq = patched.seq;
        log().info('agent task pending→turn mapping persisted', {
            taskId: task.id, turnId, pendingId: pendingId || task.target.pendingId || null, source
        }, 'AgentTasks');
        return patched.seq ?? true;
    }

    /**
     * Advisory turn: a turn the host mentioned while our pending was NOT proven
     * consumed. Recorded for the audit trail only — never identity, never a
     * completion source.
     */
    async function persistAdvisoryTurn(db, task, turnId, pendingId) {
        if (!turnId) return null;
        const at = now();
        const ops = [
            { op: 'set', path: 'advisoryTurnId', value: turnId },
            { op: 'set', path: 'updatedAt', value: at }
        ];
        if (pendingId && !task.target.pendingId) ops.push({ op: 'set', path: 'target.pendingId', value: pendingId });
        let patched;
        try {
            patched = await db.patch(task._id, ops, { ifSeq: task._seq });
        } catch (err) {
            if (!isSeqConflict(err)) throw err;
            log().warn('agent task advisory turn lost a write race — retried on the next observation', { taskId: task.id, turnId }, 'AgentTasks');
            return null;
        }
        task._seq = patched.seq;
        log().info('agent task advisory turn recorded (not identity)', {
            taskId: task.id, turnId, pendingId: pendingId || task.target.pendingId || null
        }, 'AgentTasks');
        return patched.seq ?? true;
    }

    /**
     * A duplicate send outcome may reveal facts the first one did not: the
     * pending→turn mapping (only a `started` send proves consumption) or stronger
     * send evidence (`unconfirmed` → `pending` → `started`). Gaps are filled; the
     * record is never downgraded and never claims delivery.
     */
    async function applySendOutcomeFacts(db, task, outcome) {
        const ops = [];
        const at = now();
        if (outcome.pendingId && !task.target.pendingId) {
            ops.push({ op: 'set', path: 'target.pendingId', value: outcome.pendingId });
        }
        // IDENTITY GUARD: only a `started` send result maps pending→turn. A
        // pending/unconfirmed steering result may echo the PRE-EXISTING active turn,
        // which is not consumption evidence.
        if (outcome.state === 'started' && outcome.turnId && outcome.turnId !== task.target.turnId) {
            ops.push({ op: 'set', path: 'target.turnId', value: outcome.turnId });
            ops.push({
                op: 'set',
                path: 'turnMapping',
                value: {
                    pendingId: outcome.pendingId || task.target.pendingId || null,
                    turnId: outcome.turnId,
                    at,
                    source: 'send'
                }
            });
        } else if (outcome.turnId && !task.target.turnId && outcome.turnId !== task.advisoryTurnId) {
            ops.push({ op: 'set', path: 'advisoryTurnId', value: outcome.turnId });
        }
        if ((SEND_STATE_RANK[outcome.state] || 0) > (SEND_STATE_RANK[task.sendState] || 0)) {
            ops.push({ op: 'set', path: 'sendState', value: outcome.state });
        }
        if (!ops.length) return;
        ops.push({ op: 'set', path: 'updatedAt', value: at });
        try {
            const patched = await db.patch(task._id, ops, { ifSeq: task._seq });
            task._seq = patched.seq;
            if (outcome.state === 'started' && outcome.turnId && outcome.turnId !== task.target.turnId) {
                log().info('agent task pending→turn mapping persisted', {
                    taskId: task.id,
                    turnId: outcome.turnId,
                    pendingId: outcome.pendingId || task.target.pendingId || null,
                    source: 'send'
                }, 'AgentTasks');
            }
        } catch (err) {
            if (!isSeqConflict(err)) throw err;
            log().warn('agent task send facts lost a write race — retried on the next outcome or watch', { taskId: task.id }, 'AgentTasks');
        }
    }

    async function recordWatchError(task, err, attempts) {
        const at = now();
        const patched = await task.db.patch(task.doc._id, [
            { op: 'set', path: 'lastError', value: { at, message: err?.message || String(err), attempts } },
            { op: 'set', path: 'updatedAt', value: at }
        ], { ifSeq: task.doc._seq });
        task.doc._seq = patched.seq;
    }

    // Park a task whose target host is gone (#103): the last useful state is
    // kept (observed, sendState, target, turn mapping), the status becomes
    // `departed`, and the loop stops — no background retry, no terminal claim.
    async function parkTask(db, task, err, attempts, reason = 'host-departed') {
        const at = now();
        const fresh = await loadTask(db, task.id);
        if (!fresh) return null;
        if (fresh.state === 'terminal' || fresh.state === 'parked') return fresh;
        const parked = {
            reason,
            host: fresh.target?.host || null,
            message: err?.message || String(err),
            at,
            lastStatus: fresh.status || null,
            lastObserved: fresh.observed ?? null
        };
        try {
            await db.patch(fresh._id, [
                { op: 'set', path: 'state', value: 'parked' },
                { op: 'set', path: 'status', value: 'departed' },
                { op: 'set', path: 'parked', value: parked },
                { op: 'set', path: 'lastError', value: { at, message: parked.message, attempts, departed: true } },
                { op: 'set', path: 'updatedAt', value: at }
            ], { ifSeq: fresh._seq });
        } catch (patchErr) {
            if (!isSeqConflict(patchErr)) throw patchErr;
            log().warn('agent task park write lost a race — the winning writer owns state', { taskId: fresh.id }, 'AgentTasks');
            return null;
        }
        log().warn('agent task parked — host departed', {
            taskId: fresh.id, chatId: fresh.conversationId, host: parked.host,
            reason, lastObserved: parked.lastObserved, error: parked.message
        }, 'AgentTasks');
        return { ...fresh, state: 'parked', status: 'departed', parked };
    }

    async function clearCursor(task) {
        const at = now();
        const patched = await task.db.patch(task.doc._id, [
            { op: 'set', path: 'cursor', value: null },
            { op: 'set', path: 'cursorAt', value: null },
            { op: 'set', path: 'updatedAt', value: at }
        ], { ifSeq: task.doc._seq });
        task.doc._seq = patched.seq;
    }

    async function persistProgress(db, task, status, progressed, state, meta = {}) {
        const ops = [];
        const at = now();
        // Status is persisted only on change — meaningful transitions, never
        // per-poll spam. Entering/leaving 'stalled' and 'waiting-input' each
        // write exactly once.
        if (status !== task.status) {
            ops.push({ op: 'set', path: 'status', value: status });
            log().info('agent task status', { taskId: task.id, from: task.status || null, to: status }, 'AgentTasks');
        }
        if (state.observed !== task.observed) ops.push({ op: 'set', path: 'observed', value: state.observed });
        if (state.cursor !== task.cursor) {
            const due = Date.now() - state.cursorPersistedAt >= cursorPersistMs;
            if (due || state.observed !== task.observed) {
                ops.push({ op: 'set', path: 'cursor', value: state.cursor });
                ops.push({ op: 'set', path: 'cursorAt', value: at });
                state.cursorPersistedAt = Date.now();
            }
        }
        // Only real progress refreshes the durable stamp — a status flip into
        // 'stalled' is not progress and must not masquerade as one.
        if (progressed) {
            ops.push({ op: 'set', path: 'lastProgressAt', value: at });
            ops.push({ op: 'set', path: 'lastActivityAt', value: at });
        }
        // Display facts for the activity popover — written on change only.
        if (meta.title && !task.title) ops.push({ op: 'set', path: 'title', value: meta.title });
        if (meta.repo && meta.repo !== task.repo) ops.push({ op: 'set', path: 'repo', value: meta.repo });
        if (meta.currentTool && meta.currentTool !== task.currentTool) {
            ops.push({ op: 'set', path: 'currentTool', value: meta.currentTool });
        }
        if (meta.pendingApproval !== undefined
            && JSON.stringify(meta.pendingApproval) !== JSON.stringify(task.pendingApproval || null)) {
            ops.push({ op: 'set', path: 'pendingApproval', value: meta.pendingApproval });
        }
        if (task.lastError) ops.push({ op: 'set', path: 'lastError', value: null });
        if (!ops.length) return;
        ops.push({ op: 'set', path: 'updatedAt', value: at });
        try {
            const patched = await db.patch(task._id, ops, { ifSeq: task._seq });
            // Keep the in-memory seq in step with the store: anything patched later
            // in this iteration must not carry the pre-write seq.
            task._seq = patched.seq;
        } catch (err) {
            // Progress is repairable from the next watch; a concurrent writer
            // (restart scan) must not kill the loop over a lost race.
            if (!isSeqConflict(err)) throw err;
            log().debug('agent task progress write lost a race — next poll repairs it', { taskId: task.id }, 'AgentTasks');
        }
    }

    /**
     * Terminal transition. Exactly one completion record per task: an existing
     * record is returned untouched, and the write is CAS'd on the seq read
     * above so a second writer loses instead of overwriting the event.
     */
    async function completeTask(db, task, observed) {
        const terminalState = observed.terminalState;
        const eventId = completionEventIdFor(task.id, terminalState);
        const fresh = await loadTask(db, task.id);
        if (!fresh) {
            log().warn('agent task vanished before its completion was recorded', { taskId: task.id }, 'AgentTasks');
            return null;
        }
        if (fresh.completion) {
            if (fresh.completion.eventId !== eventId) {
                log().error('agent task already recorded a different completion — keeping the first', null, {
                    taskId: task.id, recorded: fresh.completion.eventId, observed: eventId
                }, 'AgentTasks');
            }
            return fresh;
        }
        const { outcome, basis, confidence, warning } = deriveOutcome(observed);
        if (warning) {
            log().warn('agent task outcome evidence is incomplete', { taskId: task.id, terminalState, basis, warning }, 'AgentTasks');
        }
        const at = now();
        const completion = {
            eventId,
            terminalState,
            outcome,
            basis,
            confidence,
            at,
            result: observed.result,
            error: observed.error,
            references: observed.references,
            source: observed.source,
            delivered: null
        };
        completion.message = buildCompletionMessage(fresh, completion, completionMaxChars);
        const ops = [
            { op: 'set', path: 'state', value: 'terminal' },
            { op: 'set', path: 'status', value: terminalState === 'error' ? 'failed' : terminalState },
            { op: 'set', path: 'terminalState', value: terminalState },
            { op: 'set', path: 'outcome', value: outcome },
            { op: 'set', path: 'observed', value: observed.state },
            { op: 'set', path: 'completion', value: completion },
            { op: 'set', path: 'terminalAt', value: at },
            { op: 'set', path: 'lastError', value: null },
            { op: 'set', path: 'updatedAt', value: at }
        ];
        if (observed.cursor && observed.cursor !== fresh.cursor) {
            ops.push({ op: 'set', path: 'cursor', value: observed.cursor });
            ops.push({ op: 'set', path: 'cursorAt', value: at });
        }
        try {
            await db.patch(fresh._id, ops, { ifSeq: fresh._seq });
        } catch (err) {
            if (!isSeqConflict(err)) throw err;
            log().warn('agent task completion write lost a race — the winning writer owns delivery', { taskId: task.id }, 'AgentTasks');
            return null;
        }
        log().info('agent task reached a terminal state', {
            taskId: task.id, terminalState, outcome, basis, confidence, eventId, chatId: fresh.conversationId
        }, 'AgentTasks');
        return {
            ...fresh,
            state: 'terminal',
            status: terminalState === 'error' ? 'failed' : terminalState,
            terminalState, outcome, observed: observed.state, completion
        };
    }

    async function deliver(user, dbInstance, task) {
        const completion = task.completion;
        if (!completion?.eventId) throw new Error(`agent task ${task.id} has no completion record to deliver`);
        if (completion.delivered) return { delivered: false, skipped: true };
        const inFlight = delivering.get(completion.eventId);
        if (inFlight) return inFlight;
        const promise = (async () => {
            const runner = await getRunner(user, dbInstance, task.conversationId);
            const sent = await runner.send({ content: completion.message, completionEventId: completion.eventId });
            const at = now();
            const fresh = await loadTask(dbInstance.db, task.id);
            if (fresh && !fresh.completion?.delivered) {
                try {
                    await dbInstance.db.patch(fresh._id, [
                        {
                            op: 'set',
                            path: 'completion.delivered',
                            value: {
                                at,
                                messageId: sent?.message?.id ?? null,
                                duplicate: sent?.duplicate === true,
                                resumed: sent?.resumed === true
                            }
                        },
                        { op: 'set', path: 'updatedAt', value: at }
                    ], { ifSeq: fresh._seq });
                } catch (err) {
                    if (!isSeqConflict(err)) throw err;
                }
            }
            log().info('agent task completion injected', {
                taskId: task.id,
                chatId: task.conversationId,
                eventId: completion.eventId,
                messageId: sent?.message?.id ?? null,
                duplicate: sent?.duplicate === true,
                resumed: sent?.resumed === true
            }, 'AgentTasks');
            return { delivered: true, messageId: sent?.message?.id ?? null, duplicate: sent?.duplicate === true };
        })();
        delivering.set(completion.eventId, promise);
        promise.finally(() => {
            if (delivering.get(completion.eventId) === promise) delivering.delete(completion.eventId);
        }).catch(() => { /* caller observes the rejection */ });
        return promise;
    }

    async function deliverWithRetry(user, dbInstance, task) {
        let attempt = 0;
        let current = task;
        for (;;) {
            try {
                return await deliver(user, dbInstance, current);
            } catch (err) {
                attempt += 1;
                log().error('agent task completion delivery failed', err, {
                    taskId: current.id, eventId: current.completion?.eventId ?? null, attempt
                }, 'AgentTasks');
                if (stopped || attempt >= deliveryAttempts) return null;
                await wait(backoffFor(attempt));
                const fresh = await loadTask(dbInstance.db, current.id);
                if (!fresh?.completion) return null;
                if (fresh.completion.delivered) return { delivered: false, skipped: true };
                current = fresh;
            }
        }
    }

    async function watchOnce(user, dbInstance, task, cursor) {
        const pool = await getPool(user, dbInstance);
        await pool.ensureConnected();
        const dispatcher = findWorkshopDispatcher(pool);
        if (!dispatcher) throw new Error('workshop dispatcher (`tools`) is not registered in the MCP pool');
        const result = await pool.callTool(dispatcher, { method: 'agents.watch', payload: watchPayload(task.target, cursor) });
        const observed = parseWatchResult(result);
        const mismatch = targetMismatch(task.target, observed);
        if (mismatch) throw new AgentTaskContractError(`agents.watch answered for a different target: ${mismatch}`);
        return observed;
    }

    function classifyWatchError(err) {
        if (err?.cursorInvalid === true) return 'cursor';
        if (HOST_DEPARTED_RE.test(err?.message || '')) return 'departed';
        if (err instanceof AgentTaskContractError) return 'contract';
        if (CURSOR_LOST_RE.test(err?.message || '')) return 'cursor';
        return 'transport';
    }

    async function loop({ user, dbInstance, taskId }) {
        let state = null;
        for (;;) {
            if (stopped) return;
            const task = await loadTask(dbInstance.db, taskId);
            if (!task) {
                log().warn('agent task record disappeared — watch loop stopped', { taskId }, 'AgentTasks');
                return;
            }
            if (!state) {
                state = {
                    cursor: task.cursor || null,
                    cursorPersistedAt: task.cursorAt ? Date.parse(task.cursorAt) || 0 : 0,
                    observed: task.observed ?? null,
                    failures: 0,
                    // Restart seed: the persisted stamp is at most one cursor-persist
                    // window stale, so a task that was progressing does not
                    // instantly re-enter 'stalled'.
                    lastProgressAt: task.lastProgressAt ? (Date.parse(task.lastProgressAt) || Date.now()) : Date.now(),
                    inputKey: '',
                    turnKey: ''
                };
            }
            if (task.state === 'terminal') {
                await deliverWithRetry(user, dbInstance, task);
                return;
            }
            let observed;
            try {
                observed = await watchOnce(user, dbInstance, task, state.cursor);
            } catch (err) {
                const kind = classifyWatchError(err);
                if (kind === 'cursor') {
                    log().warn('agent task watch lost its cursor — re-watching from a fresh snapshot', {
                        taskId, error: err?.message
                    }, 'AgentTasks');
                    state.cursor = null;
                    state.cursorPersistedAt = 0;
                    try {
                        await clearCursor({ db: dbInstance.db, doc: task });
                    } catch (writeErr) {
                        if (!isSeqConflict(writeErr)) throw writeErr;
                    }
                    continue;
                }
                state.failures += 1;
                logErrorTransition(taskId, err, state.failures, kind);
                if (kind === 'departed') {
                    // The host is gone: park once and stop. No retry loop, no
                    // terminal claim; the last useful state is retained with the
                    // departure reason and explicit reattach resumes it (#103).
                    try {
                        const parked = await parkTask(dbInstance.db, task, err, state.failures);
                        if (parked && parked.status !== task.status) {
                            await notifyTransition(dbInstance.db, user.id, task.conversationId, task.status, parked.status);
                        }
                    } catch (parkErr) {
                        log().error('agent task park failed', parkErr, { taskId }, 'AgentTasks');
                    }
                    return;
                }
                try {
                    await recordWatchError({ db: dbInstance.db, doc: task }, err, state.failures);
                } catch (writeErr) {
                    if (!isSeqConflict(writeErr)) {
                        log().warn('agent task failure record not persisted', { taskId, error: writeErr?.message }, 'AgentTasks');
                    }
                }
                await wait(backoffFor(state.failures));
                continue;
            }
            if (state.failures > 0) clearErrorTransition(taskId);
            state.failures = 0;
            // Real progress = any TASK-SCOPED marker moved: the observed state, a
            // PROVEN pending→turn mapping (only active/terminal sightings prove
            // consumption — a `pending` echo of the pre-existing turn is advisory,
            // not progress), the pending-input set, or the scoped turn marker
            // (response parts streaming, turn materializing).
            //
            // The top-level watch cursor is deliberately NOT progress: it follows
            // the HOST-GLOBAL sequence, so unrelated sessions advance it while this
            // task sits still — counting it defeated stall detection exactly during
            // multi-session orchestration (review, 2026-11-28). The cursor is still
            // followed and persisted below, but only as the drain position.
            const inputKey = pendingInputKey(observed.pendingInput);
            const turnKey = observed.turn
                ? JSON.stringify([observed.turn.id, observed.turn.startedAt, observed.turn.parts, observed.turn.state])
                : '';
            const provenMapping = !!observed.turnId && observed.turnId !== task.target.turnId
                && MAPPABLE_WATCH_STATES.has(observed.state);
            const progressed = observed.state !== state.observed
                || provenMapping
                || inputKey !== state.inputKey
                || turnKey !== state.turnKey;
            if (progressed) state.lastProgressAt = Date.now();
            state.observed = observed.state;
            if (observed.cursor) state.cursor = observed.cursor;
            state.inputKey = inputKey;
            state.turnKey = turnKey;

            // The host drops the pending→turn mapping from materialized state, so
            // the first sighting (here or in the send result) is written through.
            // IDENTITY GUARD: only an active/terminal observation proves the pending
            // was CONSUMED. A `pending` observation may echo the pre-existing active
            // turn, so it is advisory and never becomes identity.
            // A terminal for a turn we only ever saw as ADVISORY evidence — the
            // pre-existing active turn echoed by a pending observation — is not ours:
            // our pending may still be queued behind it. It must neither be mapped
            // nor completed.
            const advisoryTerminal = observed.terminal && !!observed.turnId && !task.target.turnId
                && !!task.advisoryTurnId && observed.turnId === task.advisoryTurnId;
            if (observed.turnId && observed.turnId !== task.target.turnId && !advisoryTerminal) {
                if (MAPPABLE_WATCH_STATES.has(observed.state)) {
                    const written = await persistTurnMapping(dbInstance.db, task, {
                        turnId: observed.turnId, pendingId: observed.pendingId, source: 'watch'
                    });
                    if (written !== null) {
                        task.target.turnId = observed.turnId;
                        if (observed.pendingId && !task.target.pendingId) task.target.pendingId = observed.pendingId;
                    }
                } else if (observed.turnId !== task.advisoryTurnId) {
                    const noted = await persistAdvisoryTurn(dbInstance.db, task, observed.turnId, observed.pendingId);
                    if (noted !== null) task.advisoryTurnId = observed.turnId;
                }
            }
            // No pending id and no persisted turn id: the task has no recoverable
            // identity beyond its target. It stays unfinished — `unknown` here is
            // "cannot see it", never "it was consumed".
            if (observed.state === 'unknown' && !task.target.pendingId && !task.target.turnId && !state.unmappedWarned) {
                state.unmappedWarned = true;
                log().warn('agent task has no pendingId and no mapped turnId — unknown observations stay unknown, never consumed', {
                    taskId
                }, 'AgentTasks');
            }

            if (observed.terminal) {
                // A terminal for an ADVISORY turn is not our completion: our pending
                // may still be queued behind that pre-existing turn. Defence in depth
                // behind mcp_server removing the pending turnId entirely.
                if (advisoryTerminal) {
                    if (!state.advisoryGuardWarned) {
                        state.advisoryGuardWarned = true;
                        log().warn('agent task ignores a terminal for an advisory (unmapped) turn', {
                            taskId, turnId: observed.turnId
                        }, 'AgentTasks');
                    }
                    await wait(pollMs);
                    continue;
                }
                // The host said the turn ended. That closes the watch loop; it does
                // NOT decide success — deriveOutcome() records only what is provable.
                const completed = await completeTask(dbInstance.db, task, observed);
                if (!completed) return;
                if (completed.status !== task.status) {
                    await notifyTransition(dbInstance.db, user.id, task.conversationId, task.status, completed.status);
                }
                await deliverWithRetry(user, dbInstance, completed);
                return;
            }
            // Milestone-facing status while watching: an observable pending
            // approval/input wins over stall — a turn blocked on the user shows
            // no stream progress but is not stalled.
            const status = hasPendingInput(observed)
                ? 'waiting-input'
                : (Date.now() - state.lastProgressAt >= stallMs ? 'stalled' : 'running');
            const statusChanged = status !== task.status;
            // Display facts for the activity popover, derived from this poll.
            const firstPending = Array.isArray(observed.pendingInput) ? observed.pendingInput[0] : null;
            const pendingApproval = firstPending ? {
                kind: firstPending.kind,
                toolName: firstPending.toolName || firstPending.displayName || null,
                question: firstPending.invocationMessage || firstPending.displayName || firstPending.toolName
                    || (firstPending.kind === 'input' ? 'Waiting for input' : 'Approval requested')
            } : null;
            const currentTool = pendingApproval
                ? (pendingApproval.toolName || pendingApproval.question)
                : (observed.sessionActivity || undefined);
            const meta = {
                title: observed.sessionTitle || undefined,
                repo: repoName(observed.sessionPaths) || undefined,
                currentTool,
                pendingApproval
            };
            await persistProgress(dbInstance.db, task, status, progressed, state, meta);
            // Indicator push rides the persisted transition, never the poll.
            if (statusChanged) {
                await notifyTransition(dbInstance.db, user.id, task.conversationId, task.status, status);
            }
            // Activity heartbeat: ONLY when lastActivityAt changed (real progress).
            if (progressed) {
                await notifyProgress(dbInstance.db, user.id, task.conversationId);
            }
            await wait(pollMs);
        }
    }

    /** One loop per task: a startup scan racing a send joins the same promise. */
    function startTask(user, dbInstance, taskId) {
        if (stopped) return null;
        const existing = loops.get(taskId);
        if (existing) return existing;
        const promise = loop({ user, dbInstance, taskId })
            .catch(err => {
                log().error('agent task watch loop crashed', err, { taskId }, 'AgentTasks');
            })
            .finally(() => {
                if (loops.get(taskId) === promise) loops.delete(taskId);
            });
        loops.set(taskId, promise);
        return promise;
    }

    /**
     * Runner interception point: called only for a successful/ambiguous
     * `agents.send` outcome. Returns the taskId the tool result should carry.
     */
    async function handleSendOutcome({ user, dbInstance, conversationId, args, result }) {
        if (!user?.id) throw new Error('agent-tasks: user required');
        if (!conversationId) throw new Error('agent-tasks: conversationId required');
        const outcome = parseSendOutcome(result, args);
        if (outcome.rejected) {
            log().info('agents.send rejected — no task created', {
                chatId: conversationId, target: describe(outcome)
            }, 'AgentTasks');
            return { taskId: null, rejected: true };
        }
        if (outcome.state === 'unconfirmed') {
            // Steering into an existing turn is ambiguous by design: a withdrawn
            // and a consumed pending are indistinguishable, so nothing here claims
            // the instruction landed. The task observes the turn and reports what
            // the host says, nothing more.
            log().warn('agents.send returned unconfirmed — steering delivery is unknown, only the turn is observed', {
                chatId: conversationId, target: describe(outcome)
            }, 'AgentTasks');
        }
        const started = outcome.state === 'started';
        if (!started && outcome.turnId) {
            // A steering send can echo the turn that was ALREADY active. That turn
            // is not consumption evidence for our pending, so it never becomes the
            // task's identity — recorded as advisory only.
            log().info('agents.send turnId is advisory for a non-started send — not used as identity', {
                chatId: conversationId, sendState: outcome.state, turnId: outcome.turnId
            }, 'AgentTasks');
        }
        const target = {
            host: outcome.host,
            session: outcome.session,
            chat: outcome.chat,
            pendingId: outcome.pendingId,
            turnId: started ? outcome.turnId : null
        };
        const sendArgs = args?.payload && typeof args.payload === 'object' ? args.payload : (args || {});
        const firstLine = typeof sendArgs.text === 'string'
            ? sendArgs.text.trim().split('\n')[0].trim().slice(0, 120)
            : '';
        const { doc, created } = await ensureTask({
            user,
            dbInstance,
            conversationId,
            target,
            handle: outcome.handle,
            sendState: outcome.state,
            advisoryTurnId: started ? null : outcome.turnId,
            title: firstLine,
            model: str(sendArgs.model) || null
        });
        if (!created) await applySendOutcomeFacts(dbInstance.db, doc, outcome);
        startTask(user, dbInstance, doc.id);
        return { taskId: doc.id, created, state: outcome.state };
    }

    /**
     * Startup recovery across every mounted user — no browser attach. Resumes
     * unfinished tasks and re-injects recorded-but-undelivered completions
     * through the idempotent runner path.
     */
    async function resumeAll({ users }) {
        if (!Array.isArray(users)) throw new Error('agent-tasks.resumeAll: users array required');
        let scanned = 0, started = 0, skipped = 0;
        for (const { user, dbInstance } of users) {
            if (stopped) break;
            if (!user?.id || !dbInstance?.db) {
                log().error('agent task resume: unusable owner entry skipped', null, { userId: user?.id ?? null }, 'AgentTasks');
                skipped += 1;
                continue;
            }
            const docs = await listOwnerTasks(dbInstance.db);
            for (const doc of docs) {
                scanned += 1;
                const problem = validateTaskDoc(doc);
                if (problem) {
                    log().error('agent_task record is unusable — left in place, not resumed', null, {
                        taskId: doc?.id ?? null, db: dbInstance.dbName ?? null, problem
                    }, 'AgentTasks');
                    skipped += 1;
                    continue;
                }
                // A task parked for a departed host is NOT woken by a restart: the
                // host stays gone until an explicit reattachTask (#103).
                if (doc.state === 'parked') { skipped += 1; continue; }
                if (doc.state === 'terminal' && doc.completion?.delivered) { skipped += 1; continue; }
                const promise = startTask(user, dbInstance, doc.id);
                if (!promise) { skipped += 1; continue; }
                started += 1;
            }
        }
        log().info('agent task resume scan complete', { scanned, started, skipped }, 'AgentTasks');
        return { scanned, started, skipped };
    }

    function stopAll() {
        stopped = true;
        for (const entry of waiters) {
            clearTimeout(entry.timer);
            entry.resolve();
        }
        waiters.clear();
        loops.clear();
        creating.clear();
        delivering.clear();
    }

    /**
     * Explicit reattach for a task parked because its host departed (#103).
     * Clears the parked state and restarts the watch loop; if the host is still
     * gone the first watch parks it again immediately (no loop).
     */
    async function reattachTask({ user, dbInstance, taskId }) {
        if (!user?.id) throw new Error('agent-tasks: user required');
        if (!dbInstance?.db) throw new Error('agent-tasks: dbInstance required');
        if (!str(taskId)) throw new Error('agent-tasks: taskId required');
        const db = dbInstance.db;
        const task = await loadTask(db, taskId);
        if (!task) throw new Error(`agent-tasks: task ${taskId} not found`);
        const problem = validateTaskDoc(task);
        if (problem) throw new Error(`agent-tasks: task ${taskId} cannot be reattached: ${problem}`);
        if (task.state === 'terminal') return { taskId, reattached: false, reason: 'terminal' };
        if (task.state === 'watching') return { taskId, reattached: false, reason: 'already-watching' };
        const at = now();
        try {
            await db.patch(task._id, [
                { op: 'set', path: 'state', value: 'watching' },
                { op: 'set', path: 'status', value: task.parked?.lastStatus || 'running' },
                { op: 'set', path: 'parked', value: null },
                { op: 'set', path: 'lastProgressAt', value: at },
                { op: 'set', path: 'lastError', value: null },
                { op: 'set', path: 'updatedAt', value: at }
            ], { ifSeq: task._seq });
        } catch (err) {
            if (!isSeqConflict(err)) throw err;
            return { taskId, reattached: false, reason: 'concurrent-write' };
        }
        log().info('agent task reattached by explicit request', {
            taskId, host: task.target?.host || null
        }, 'AgentTasks');
        startTask(user, dbInstance, taskId);
        return { taskId, reattached: true };
    }

    /** Reattach every parked task for an owner (optionally one conversation). */
    async function reattachParked({ user, dbInstance, conversationId } = {}) {
        if (!user?.id) throw new Error('agent-tasks: user required');
        if (!dbInstance?.db) throw new Error('agent-tasks: dbInstance required');
        const docs = await listOwnerTasks(dbInstance.db);
        const parked = docs.filter(doc =>
            doc && doc._type === TASK_TYPE && doc.state === 'parked'
            && (!conversationId || doc.conversationId === conversationId));
        const reattached = [];
        const skipped = [];
        for (const doc of parked) {
            const result = await reattachTask({ user, dbInstance, taskId: doc.id });
            if (result.reattached) reattached.push(doc.id);
            else skipped.push(result);
        }
        return { reattached, skipped };
    }

    return {
        handleSendOutcome,
        resumeAll,
        startTask,
        reattachTask,
        reattachParked,
        stopAll,
        // exposed for tests and for a future status surface
        loopCount: () => loops.size,
        loadTask
    };
}

// ---- module singleton (server wiring) ----
let MANAGER = null;

function init(options) {
    MANAGER = createManager(options);
    return MANAGER;
}

function getManager() {
    if (!MANAGER) throw new Error('agent-tasks: init() has not run');
    return MANAGER;
}

module.exports = {
    init,
    getManager,
    createManager,
    parseSendOutcome,
    parseWatchResult,
    deriveOutcome,
    computeTaskId,
    completionEventIdFor,
    buildCompletionMessage,
    validateTaskDoc,
    planOwnerResume,
    summarizeConversationTasks,
    TASK_TYPE,
    TERMINAL_STATES,
    WATCH_STATES,
    OUTCOMES,
    HOST_DEPARTED_RE,
    AgentTaskContractError
};
