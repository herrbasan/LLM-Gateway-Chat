// ============================================
// LLM Gateway Chat - Main Controller
// ============================================

import { Conversation, messagesToExchanges } from './conversation.js';
import { renderMarkdown, parseThinking } from './markdown.js';
import { fileStore } from './file-store.js';
import { mcpClient } from './mcp-client.js';
import { chatHistory } from './chat-history.js';
import { storage } from './storage.js';
import { getPlainText } from './tts-utils.js';
import { backendClient } from './api-client.js';
import { NSpeechController } from '../../lib/tts/nspeech-controller.js';
import { TtsPlayerHost } from '../../lib/tts/tts-player.js';
import { createVoiceDictation } from './voice-dictation.js';
import { createVoiceAssistant } from './voice-assistant.js';
import { preview } from './preview.js';
import { hostedApps } from './hosted-app.js';
import { runnerClient } from './runner-client.js';
import { changesUI } from './changes-ui.js';
import { thinkingBlockClass, rememberThinkingOpen } from './thinking-pref.js';

// Fire-and-forget client log to server nLogger — never throws
function _logTool(message, meta = {}) {
    if (backendClient?.clientLog) {
        backendClient.clientLog('Tool', message, meta).catch(() => {});
    }
}

// Persistence hook for MCP request lifecycle endpoints (resolved/rejected/
// timeout/zombie/orphan). Wired here because mcp-client.js has no backendClient
// access; the client calls window._mcpTracePersist for terminal events only.
window._mcpTracePersist = (entry) => {
    _logTool(`MCP ${entry.event}`, {
        requestId: entry.requestId,
        tool: entry.tool,
        server: entry.server,
        elapsedMs: entry.elapsed,
        error: entry.error || null
    });
};

// Config values with defaults
const CONFIG = window.CHAT_CONFIG || {};

// All app icon-only buttons carry explicit aria-labels (audited 2026-10-10);
// silence nui's a11y auto-label warnings (autoLabel stays on as safety net).
window.nui?.configure?.({ a11y: { warnings: 'silent' } });
const DEFAULT_MODEL = CONFIG.defaultModel || '';
const DEFAULT_TEMPERATURE = CONFIG.defaultTemperature ?? 0.7;
const DEFAULT_MAX_TOKENS = CONFIG.defaultMaxTokens || '';
const TTS_ENDPOINT = CONFIG.ttsEndpoint || '/api/tts'; // same-origin backend proxy → nSpeech
const TTS_VOICE = CONFIG.ttsVoice || '';
const TTS_SPEED = CONFIG.ttsSpeed ?? 1.0;
const BACKEND_URL = CONFIG.backendUrl !== undefined ? CONFIG.backendUrl : 'http://localhost:3500';
const BACKEND_API_KEY = CONFIG.backendApiKey || '';

// Resolve the configured MCP server origin — the single source of truth for
// how THIS client reaches the workshop (LAN IP locally, dyndns remotely).
// Never hardcode a storage/MCP host: derive it from the user's configured
// server list so the same code works from any network location.
//
// mcp-client.js is retired — the browser no longer loads MCP servers, they run
// server-side in the runner. So mcpClient.servers is normally EMPTY and the
// preview url-mode origin must come from the server-provided CONFIG.mcpOrigin.
// Fall back to it when no client-configured server URL exists.
function getMcpServerOrigin() {
    const server = (mcpClient.servers || []).find(s => s.url);
    if (server) {
        try { return new URL(server.url).origin; } catch (_) { /* fall through */ }
    }
    if (CONFIG.mcpOrigin) {
        try { return new URL(CONFIG.mcpOrigin).origin; } catch (_) { return null; }
    }
    return null;
}

// Browser-facing hosted-app mapping (#62). Internal MCP addresses belong to the
// backend and are never a fallback. 'same-origin' works for both the public
// nPort site and its LAN mirror, including exact postMessage origins.
function getHostedAppOrigin() {
    const mapping = CONFIG.mcpPublicOrigin;
    if (!mapping) return null;
    if (mapping === 'same-origin') return window.location.origin;
    try { return new URL(mapping).origin; } catch (_) { return null; }
}







// State
let currentChatId = null;
let conversation = null;

// Multi-conversation: per-chat DOM containers (hidden containers for background chats)
const chatContainers = new Map(); // chatId -> HTMLDivElement
// Multi-conversation: in-memory conversation objects (avoid re-loading from backend)
const activeConversations = new Map(); // chatId -> Conversation
// Chats that received new content while in background (cleared when viewed)
const chatsWithNewContent = new Set();

// Embed status — SSE event source for real-time updates
let _embedEventSource = null;
let _embedEventChatId = null;

let models = [];
let currentModel = '';
let isStreaming = false;
let currentExchangeId = null;
let attachedImages = []; // Array of {dataUrl, name, type}

// A new chat is a DRAFT until the user starts it (#60): nothing is written to
// the database, so abandoning the setup card cannot leave an empty session
// behind. The draft container is keyed by this sentinel instead of a chat id.
const DRAFT_CHAT_ID = '__draft';
let _draftMaterializing = false; // guards Start against a double click creating two sessions
let _draftReturnChatId = null;   // where Cancel goes back to (the chat New Chat was pressed from)

// TTS State — managed by NSpeechController (instantiated after DOM elements are bound)
let tts = null;
let ttsPlayer = null;
let currentTtsExchangeId = null;
let narrationPlayback = null; // { blockEl, buttonEl } — narration block owning the active playback

// DOM Elements
const elements = {
    modelSelect: document.getElementById('model-select'),
    temperature: document.getElementById('temperature'),
    thinkingEffortSelect: document.getElementById('thinking-effort-select'),
    maxTokens: document.getElementById('max-tokens'),
    systemPrompt: document.getElementById('system-prompt'),
    presetSelect: document.getElementById('preset-select'),
    managePresetsBtn: document.getElementById('manage-presets-btn'),
    presetsDialog: document.getElementById('presets-dialog'),
    userName: document.getElementById('user-name'),
    userLocation: document.getElementById('user-location'),
    userLanguage: document.getElementById('user-language'),
    messages: document.getElementById('messages'),
    messageInput: document.getElementById('message-input'),
    sendBtn: document.getElementById('send-btn'),
    attachBtn: document.getElementById('attach-btn'),
    dictateBtn: document.getElementById('dictate-btn'),
    voiceStatus: document.getElementById('voice-status'),
    voiceStatusLabel: document.getElementById('voice-status-label'),
    voiceStatusTime: document.getElementById('voice-status-time'),
    voiceStatusProvisional: document.getElementById('voice-status-provisional'),
    voiceDoneBtn: document.getElementById('voice-done-btn'),
    voiceCancelBtn: document.getElementById('voice-cancel-btn'),
    assistantBtn: document.getElementById('assistant-btn'),
    assistantView: document.getElementById('assistant-view'),
    assistantState: document.getElementById('assistant-state'),
    assistantHint: document.getElementById('assistant-hint'),
    assistantText: document.getElementById('assistant-text'),
    assistantReply: document.getElementById('assistant-reply'),
    assistantExitBtn: document.getElementById('assistant-exit-btn'),
    assistantCollapseBtn: document.getElementById('assistant-collapse-btn'),
    assistantStopBtn: document.getElementById('assistant-stop-btn'),
    assistantOrb: document.getElementById('assistant-orb'),
    assistantOrbIcon: document.getElementById('assistant-orb-icon'),
    assistantDock: document.getElementById('assistant-dock'),
    assistantDockState: document.getElementById('assistant-dock-state'),
    assistantDockOrb: document.getElementById('assistant-dock-orb'),
    assistantDockTranscript: document.getElementById('assistant-dock-transcript'),
    assistantDockActivity: document.getElementById('assistant-dock-activity'),
    assistantActivity: document.getElementById('assistant-activity'),
    assistantActivityText: document.getElementById('assistant-activity-text'),
    assistantToolLog: document.getElementById('assistant-tool-log'),
    assistantDockStopBtn: document.getElementById('assistant-dock-stop-btn'),
    assistantDockExpandBtn: document.getElementById('assistant-dock-expand-btn'),
    assistantDockExitBtn: document.getElementById('assistant-dock-exit-btn'),
    fileInput: document.getElementById('file-input'),
    importChatInput: document.getElementById('import-chat-input'),
    reloadAppBtn: document.getElementById('reload-app-btn'),
    importChatBtn: document.getElementById('import-chat-btn'),
    attachmentPreview: document.getElementById('attachment-preview'),
    newChatBtn: document.getElementById('new-chat-btn'),
    chatHistoryList: document.getElementById('chat-history-list'),
    themeToggle: document.getElementById('theme-toggle'),
    sidebar: document.getElementById('sidebar'),
    sidebarToggle: document.getElementById('sidebar-toggle'),
    sidebarToggleMobile: document.getElementById('sidebar-toggle-mobile'),
    overallContextProgressWrap: document.getElementById('overall-context-progress-wrap'),
    overallContextProgress: document.getElementById('overall-context-progress'),
    overallContextTooltip: document.getElementById('overall-context-tooltip'),
    stopButton: document.getElementById('stop-btn'), // Added safe fallback

    // TTS Elements
    ttsEngineSelect: document.getElementById('tts-engine-select'),
    ttsModelSelect: document.getElementById('tts-model-select'),
    ttsVoiceSelect: document.getElementById('tts-voice-select'),
    ttsSpeed: document.getElementById('tts-speed'),
    ttsMdClean: document.getElementById('tts-md-clean')?.closest('nui-checkbox'),
    ttsStitch: document.getElementById('tts-stitch')?.closest('nui-checkbox'),
    ttsStatus: document.getElementById('tts-status'),

    // STT Elements
    sttDeviceSelect: document.getElementById('stt-device-select')
};

// ============================================
// Runner view — event-driven rendering (PC realign).
// The runner is the single author of conversation state. These handlers feed
// the EXISTING renderer from snapshot + live events. send → runnerClient.send;
// render ← GET /api/chats/:id/events. Tools / delete / edit / regenerate are a
// follow-up increment (their handlers are stubs here to avoid errors).
// ============================================
const runnerViews = new Map(); // chatId -> { es, streaming: { exchangeId, el, content, reasoningContent } }

// ============================================
// §5c context report data — per-chat turn history + active retirements,
// stashed from the runner snapshot and appended live on run.end.
// ============================================
const _contextReports = new Map(); // chatId -> { history: [], retirements: {} }

// ============================================
// §Thinking-block open state — per conversation, in memory only
// (chat/js/thinking-pref.js holds the policy). A block the USER toggled sets
// this chat's preference and every block rendered afterwards in that chat
// starts from it. Nothing but the user toggle writes there: streaming updates
// mutate an existing block in place and never re-read it, so they cannot snap
// an open block shut.
// ============================================

// The chat a thinking block belongs to: the block's or bubble's own stamp first
// (history blocks are built before they are in the DOM), then its container.
function _thinkingChatId(el) {
    const bubble = el?.closest('.chat-message');
    return el?.dataset?.chatId
        || bubble?.dataset.chatId
        || bubble?.closest('.conversation-container')?.dataset.chatId
        || currentChatId;
}

function _stashContextReport(chatId, { history, retirements }) {
    const entry = _contextReports.get(chatId) || { history: [], retirements: {} };
    if (history) entry.history = history;
    if (retirements) entry.retirements = retirements;
    _contextReports.set(chatId, entry);
}

function _appendContextTurn(chatId, context) {
    if (!context || context.raw_tokens == null) return;
    const entry = _contextReports.get(chatId) || { history: [], retirements: {} };
    entry.history.push({
        at: new Date().toISOString(),
        rawTokens: context.raw_tokens,
        wireTokens: context.used_tokens,
        reasoningTokens: context.reasoning_tokens ?? 0,
        retiredSavedBytes: context.savings?.retired_bytes ?? 0,
        retiredCount: context.savings?.retired_count ?? 0,
        cacheHint: context.cache_hint ?? null
    });
    if (entry.history.length > 50) entry.history.shift();
    _contextReports.set(chatId, entry);
}

// The streaming cell of a chat's view. Every view is discarded through
// _dropView, which stops the waiting ticker before the view goes — so a live
// ticker implies a live view and this dereference is sound. Callers reached
// from the timer still guard on the CELL: `el` is null once a run ends even
// though the view lives on.
function _runnerStreaming(chatId) {
    return runnerViews.get(chatId).streaming;
}

function _findExchangeByMsgId(conv, messageId) {
    for (const ex of conv.exchanges) {
        if (ex._userMsgId === messageId || ex._asstMsgId === messageId || ex._toolMsgId === messageId) return ex;
    }
    return null;
}

// ---- live waiting indicator ----
// The "Waiting for response…" line ticks the elapsed time and flags slow phases,
// so a stuck run (no phase change for 30s+) is visually distinct from a busy one.
const WAIT_WARN_MS = 30000;

function _formatElapsed(ms) {
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s`;
    return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function _tickWaiting(chatId) {
    const s = _runnerStreaming(chatId);
    if (!s?.el) return;
    const waitingText = s.el.querySelector('.assistant-waiting-text');
    if (!waitingText) return;
    const elapsedMs = Date.now() - (s.phaseStart || Date.now());
    waitingText.textContent = `${s.phase || 'Working…'} · ${_formatElapsed(elapsedMs)}`;
    const waiting = s.el.querySelector('.assistant-waiting');
    if (waiting) waiting.classList.toggle('slow', elapsedMs >= WAIT_WARN_MS);
}

function _startWaitingTicker(chatId) {
    const s = _runnerStreaming(chatId);
    if (!s) return;
    if (s.tickTimer) clearInterval(s.tickTimer);
    s.phaseStart = Date.now();
    s.tickTimer = setInterval(() => _tickWaiting(chatId), 1000);
    _tickWaiting(chatId);
}

function _stopWaitingTicker(chatId) {
    const s = _runnerStreaming(chatId);
    if (s?.tickTimer) { clearInterval(s.tickTimer); s.tickTimer = null; }
}

// ---- global activity indicator (header) ----
// Persists across the WHOLE turn (generation + tool hops), so the user always
// sees that the backend is doing something and for how long.
let _activityPhase = 'Working…';
let _activityStart = 0;
let _activityTimer = null;

function _showActivity(message) {
    _activityPhase = message || 'Working…';
    _activityStart = Date.now();
    const el = document.getElementById('activity-indicator');
    if (el) el.style.display = '';
    if (_activityTimer) clearInterval(_activityTimer);
    _activityTimer = setInterval(_activityTick, 1000);
    _activityTick();
}

function _hideActivity() {
    const el = document.getElementById('activity-indicator');
    if (el) el.style.display = 'none';
    if (_activityTimer) { clearInterval(_activityTimer); _activityTimer = null; }
}

function _setActivityPhase(message) {
    _activityPhase = message || 'Working…';
    _activityStart = Date.now();
    _activityTick();
}

function _activityTick() {
    const el = document.getElementById('activity-indicator');
    const text = document.getElementById('activity-indicator-text');
    if (!el || !text) return;
    const elapsedMs = Date.now() - _activityStart;
    text.textContent = `${_activityPhase} · ${_formatElapsed(elapsedMs)}`;
    el.classList.toggle('slow', elapsedMs >= WAIT_WARN_MS);
}

function attachRunnerEvents(chatId) {
    if (runnerViews.has(chatId)) return; // idempotent — background chats keep their stream

    const container = getOrCreateContainer(chatId);
    const view = { es: null, running: false, scrollToBottomOnRender: true, streaming: { exchangeId: null, el: null, content: '', reasoningContent: '', toolBubbles: new Map(), toolRun: null, pendingSteps: [], phase: 'Working…', phaseStart: 0, tickTimer: null } };
    runnerViews.set(chatId, view);

    view.es = runnerClient.attach(chatId, {
        snapshot(snap) {
            const conv = activeConversations.get(chatId);
            if (!conv) return;
            // A chat that is being OPENED lands at its newest message. Consumed
            // here, so the post-mutation re-renders (edit/delete) keep whatever
            // position the reader had instead of yanking them to the bottom.
            const scrollAfterRender = !!view.scrollToBottomOnRender;
            view.scrollToBottomOnRender = false;
            // Tail-loading state (Track 2a): the snapshot carries a window of the
            // conversation, not the whole history. Every generation invalidates
            // an in-flight hydration.
            conv._snapshotGen = (conv._snapshotGen || 0) + 1;
            const gen = conv._snapshotGen;
            conv._baseIdx = snap.baseIdx || 0;
            conv._totalMessages = snap.totalMessages ?? (snap.messages?.length || 0);
            conv._hasMore = !!snap.hasMore;
            const beforeIdx = conv._baseIdx;
            const needsHydration = conv._hasMore && beforeIdx > 0;
            conv.exchanges = messagesToExchanges(snap.messages || []);
            conv.exchanges.push(..._restorePendingSends(chatId, snap.messages || []));
            // Full re-render (initial attach OR post-mutation refresh/edit).
            _vsDeactivate(container);
            container.replaceChildren();
            buildHistoricalDomForChat(conv, container).then(() => {
                if (scrollAfterRender) scrollToBottom(container);
                _vsActivateWhenReady(container, scrollAfterRender ? () => scrollToBottom(container) : null);
                // The tail is on screen — pull the entire remaining prefix in
                // one background request on the next frame, invisible to the user.
                if (needsHydration) {
                    requestAnimationFrame(() => _hydrateFullHistory(chatId, gen, beforeIdx));
                }
            });
            // The pill belongs to THIS conversation. The snapshot is authoritative
            // (it also re-fires on edit/delete), so a null reading drops any
            // value this tab recorded earlier for the chat.
            if (!snap.lastRun?.context) lastRealContext.delete(chatId);
            updateOverallContext(snap.lastRun?.context || null, chatId);
            _stashContextReport(chatId, { history: snap.contextHistory || [], retirements: snap.meta?.retirements || {} });
            // Delegated VS Code work (agent-tasks): the snapshot is the initial
            // and reconnect-authoritative reading — live flips ride agent.task.
            _setAgentSummary(chatId, snap.agentTasks || null);
            // Authoritative run state — covers a run that started before attach.
            view.running = !!snap.running;
            if (snap.running) _showActivity('Working…');
            if (snap.inFlight) _runnerResumeInflight(chatId, snap.inFlight);
            updateSendButton();
        },
        'run.start'(d) { _runnerRunStart(chatId, d); },
        delta(d) { _runnerDelta(chatId, d); },
        'tool.start'(d) { _runnerToolStart(chatId, d); },
        'tool.end'(d) { _runnerToolEnd(chatId, d); },
        'tool.progress'(d) { _runnerToolProgress(chatId, d); },
        'msg.assistant'(d) { _runnerAssistant(chatId, d); },
        'msg.user'(d) { _runnerUser(chatId, d); },
        'msg.deleted'(d) { _runnerDeleted(chatId, d); },
        'run.end'(d) { _runnerRunEnd(chatId, d); },
        'run.retry'(d) { _runnerRunRetry(chatId, d); },
        'run.status'(d) { _runnerStatus(chatId, d); },
        'chat.progress'(d) { _runnerChatProgress(chatId, d); },
        'change.updated'(d) { changesUI.onChangeEvent(chatId, d); },
        'run.state'(d) {
            const view = runnerViews.get(chatId);
            if (view) view.running = !!d.running;
            const meta = chatHistory.conversations.find(c => c.id === chatId);
            if (meta) meta.activeRun = d.running ? (meta.activeRun || { startedAt: new Date().toISOString() }) : null;
            if (chatId === currentChatId) updateSendButton();
            renderHistoryList();
        },
        error(d) { _runnerError(chatId, d); },
        'app.event'(d) { _runnerAppEvent(chatId, d); },
        'embed.status'(d) { _runnerEmbed(chatId, d); },
        // #27 — another view (or a settings save) switched the conversation's
        // model: converge this view's selector on the actual model.
        'model.changed'(d) {
            if (!d?.model) return;
            updateChatModel(chatId, d.model);
            if (chatId === currentChatId && d.model !== currentModel) {
                currentModel = d.model;
                if (elements.modelSelect.setValue) elements.modelSelect.setValue(d.model);
                const select = elements.modelSelect.querySelector('select');
                if (select) select.value = d.model;
            }
        }
    });
}

// ---- delegated VS Code work: floating status dot + sidebar dot ----
// Per-conversation summaries arrive from the attach snapshot (snap.agentTasks)
// and live `agent.task` (transitions) / `agent.activity` (heartbeat) events.
// The sidebar dot renders for every conversation; the float only for the
// current one, and only while it has something LIVE to show (running, waiting,
// stalled, failed) — a finished task never keeps the dot alive. No backend
// polling — freshness is a local clock.
const AGENT_TASK_SUMMARIES = new Map(); // chatId → { count, state, tasks? } | null
const AGENT_TASK_FRESH_MS = 90000;
const AGENT_TASK_DONE_FADE_MS = 10 * 60 * 1000;
const AGENT_TASK_DISMISSED = new Set(); // task ids dismissed for this page
let _agentClockTimer = null;
let _agentFloatHiddenUntilEvent = false; // manual dismiss → hide until a new qualifying event

function _agentNormalizeSummary(summary) {
    if (!summary || typeof summary !== 'object') return null;
    if (Array.isArray(summary.tasks)) return summary.tasks.length ? summary : null;
    return summary.count ? summary : null;
}

function _agentStateOf(task) {
    const status = task?.status || 'running';
    if (status === 'waiting-input') return 'waiting';
    if (status === 'stalled') return 'stalled';
    if (status === 'complete' || status === 'failed' || status === 'cancelled') return 'done';
    return 'running';
}

function _agentFresh(task) {
    if (_agentStateOf(task) !== 'running') return false;
    const at = Date.parse(task.lastActivityAt || '');
    return Number.isFinite(at) && (Date.now() - at) < AGENT_TASK_FRESH_MS;
}

function _agentFormatDuration(ms) {
    const total = Math.max(0, Math.round((ms || 0) / 1000));
    if (total < 60) return `${total}s`;
    const m = Math.floor(total / 60);
    if (m < 60) return `${m}m ${String(total % 60).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

function _agentAgo(iso) {
    const at = Date.parse(iso || '');
    if (!Number.isFinite(at)) return '';
    return `${_agentFormatDuration(Date.now() - at)} ago`;
}

function _agentTasksFor(chatId) {
    const summary = AGENT_TASK_SUMMARIES.get(chatId);
    if (!summary) return [];
    if (!Array.isArray(summary.tasks)) {
        // Old summary shape ({count, state} only): degrade to counts.
        if (!summary.count) return [];
        return [{
            id: 'legacy',
            legacy: true,
            legacyCount: summary.count,
            title: `${summary.count} delegated`,
            status: summary.state === 'waiting-input' ? 'waiting-input'
                : summary.state === 'stalled' ? 'stalled' : 'running'
        }];
    }
    const now = Date.now();
    return summary.tasks.filter(t => {
        if (!t || !t.id || AGENT_TASK_DISMISSED.has(t.id)) return false;
        if (_agentStateOf(t) === 'done' && t.completedAt) {
            const ended = Date.parse(t.completedAt);
            if (Number.isFinite(ended) && (now - ended) >= AGENT_TASK_DONE_FADE_MS) return false;
        }
        return true;
    });
}

function _agentSidebarState(summary) {
    if (!summary) return 'none';
    if (!Array.isArray(summary.tasks)) {
        if (!summary.count) return 'none';
        if (summary.state === 'waiting-input') return 'waiting';
        if (summary.state === 'stalled') return 'stalled';
        return 'running';
    }
    const tasks = summary.tasks.filter(t => t && t.id && !AGENT_TASK_DISMISSED.has(t.id));
    const states = tasks.map(_agentStateOf);
    if (states.includes('waiting')) return 'waiting';
    if (states.includes('stalled')) return 'stalled';
    const running = tasks.filter(t => _agentStateOf(t) === 'running');
    if (running.length) return running.some(_agentFresh) ? 'running-fresh' : 'running';
    if (states.includes('done')) return 'done';
    return 'none';
}

const AGENT_DOT_TITLES = {
    none: '',
    running: 'Delegated agent working',
    'running-fresh': 'Delegated agent active now',
    waiting: 'Delegated agent waiting for input',
    stalled: 'Delegated agent stalled',
    done: 'Delegated agent finished'
};

function _setAgentSummary(chatId, summary) {
    const prev = AGENT_TASK_SUMMARIES.get(chatId);
    const next = _agentNormalizeSummary(summary);
    AGENT_TASK_SUMMARIES.set(chatId, next);
    // A NEW qualifying task re-shows a float the user dismissed; a heartbeat
    // for something already known must not undo that dismiss.
    const liveIds = s => JSON.stringify((s?.tasks || []).map(t => t.id).filter(id => !AGENT_TASK_DISMISSED.has(id)));
    if (chatId === currentChatId && liveIds(prev) !== liveIds(next)) _agentFloatHiddenUntilEvent = false;
    _updateSidebarAgentDot(chatId);
    if (chatId === currentChatId) _renderAgentFloat();
}

function _updateSidebarAgentDot(chatId) {
    const state = _agentSidebarState(AGENT_TASK_SUMMARIES.get(chatId) || null);
    for (const item of document.querySelectorAll('.chat-history-item')) {
        if (item.dataset.chatId !== chatId) continue;
        const dot = item.querySelector('.chat-history-item-agent');
        if (!dot) continue;
        dot.dataset.state = state;
        dot.title = AGENT_DOT_TITLES[state] || '';
    }
}

function _agentLastLine(task) {
    if (task.legacy) return `${task.legacyCount} delegated · ${task.status === 'waiting-input' ? 'waiting for input' : task.status}`;
    const state = _agentStateOf(task);
    const ago = _agentAgo(task.lastActivityAt);
    if (state === 'waiting') {
        const pa = task.pendingApproval;
        const kind = pa?.kind === 'input' ? 'input' : 'approval';
        const q = pa?.question || pa?.toolName || '';
        return `Waiting for ${kind}${q ? ` — ${q}` : ''}${ago ? ` · ${ago}` : ''}`;
    }
    if (state === 'stalled') {
        return `Stalled — last: ${task.currentTool || 'no events'}${ago ? ` · ${ago}` : ''}`;
    }
    if (state === 'done') {
        const how = task.status === 'failed' ? 'Failed' : task.status === 'cancelled' ? 'Cancelled' : 'Done';
        return `${how}${ago ? ` · ${ago}` : ''}`;
    }
    return `${task.currentTool || 'Activity'}${ago ? ` · ${ago}` : ''}`;
}

function _agentMetaLine(task) {
    if (task.legacy) return '';
    const started = Date.parse(task.startedAt || '');
    const elapsed = Number.isFinite(started) ? _agentFormatDuration(Date.now() - started) : '';
    return [task.model, task.repo, elapsed].filter(Boolean).join(' · ');
}

function _agentActionButton(label, onClick) {
    const wrap = document.createElement('nui-button');
    wrap.setAttribute('variant', 'ghost');
    wrap.setAttribute('size', 'small');
    const inner = document.createElement('button');
    inner.type = 'button';
    inner.textContent = label;
    wrap.appendChild(inner);
    inner.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return wrap;
}

function _agentRowEl(task) {
    const state = _agentStateOf(task);
    const fresh = _agentFresh(task);
    const row = document.createElement('div');
    row.className = 'agent-activity-task';
    row.dataset.agentTaskId = task.id;
    row.dataset.state = fresh ? 'running-fresh' : state;

    const dot = document.createElement('span');
    dot.className = 'agent-activity-task-dot';
    dot.setAttribute('aria-hidden', 'true');

    const body = document.createElement('div');
    body.className = 'agent-activity-task-body';
    const title = document.createElement('div');
    title.className = 'agent-activity-task-title';
    title.textContent = task.title || (task.legacy ? `${task.legacyCount} delegated` : 'Delegated task');
    const meta = document.createElement('div');
    meta.className = 'agent-activity-task-meta';
    meta.textContent = _agentMetaLine(task);
    const last = document.createElement('div');
    last.className = 'agent-activity-task-last';
    last.textContent = _agentLastLine(task);
    body.append(title, meta, last);

    const actions = document.createElement('div');
    actions.className = 'agent-activity-task-actions';
    if (!task.legacy) {
        // Stalled/running rows are dismissable too: a task whose host went away
        // never reaches a terminal state, and the dot must not stick on it.
        // A dismiss that clears the last live task hides the whole float.
        actions.appendChild(_agentActionButton('Dismiss', () => {
            AGENT_TASK_DISMISSED.add(task.id);
            if (!_agentFloatHasLiveTasks()) {
                _agentFloatHiddenUntilEvent = true;
                _setAgentFloatOpen(false);
            }
            _renderAgentFloat();
            _updateSidebarAgentDot(currentChatId);
        }));
    }

    row.append(dot, body, actions);
    return row;
}

function _renderAgentPopoverList(tasks) {
    const listEl = document.getElementById('agent-activity-list');
    if (!listEl) return;
    listEl.replaceChildren(...tasks.map(_agentRowEl));
}

// Priority of what the float's single dot reports: needs-the-user beats broken,
// beats working. `done` is deliberately absent — it never keeps the dot alive.
const AGENT_FLOAT_PRIORITY = ['waiting', 'failed', 'stalled', 'running'];

function _agentFloatState(tasks) {
    let best = null;
    for (const t of tasks) {
        const state = _agentStateOf(t);
        const rank = state === 'done' && t.status === 'failed' ? 'failed' : state;
        if (!AGENT_FLOAT_PRIORITY.includes(rank)) continue;
        if (!best || AGENT_FLOAT_PRIORITY.indexOf(rank) < AGENT_FLOAT_PRIORITY.indexOf(best)) best = rank;
    }
    return best;
}

function _agentFloatTasks() {
    if (_agentFloatHiddenUntilEvent) return [];
    const live = _agentTasksFor(currentChatId).filter(t => _agentFloatState([t]));
    return live;
}

function _agentFloatHasLiveTasks() {
    return _agentFloatState(_agentTasksFor(currentChatId)) !== null;
}

function _setAgentFloatOpen(open) {
    const float = document.getElementById('agent-float');
    const panel = document.getElementById('agent-float-panel');
    const trigger = document.getElementById('agent-float-trigger');
    if (!float || !panel || !trigger) return;
    panel.hidden = !open;
    trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
    float.classList.toggle('is-open', open);
    if (open) _renderAgentPopoverList(_agentTasksFor(currentChatId));
}

function _renderAgentFloat() {
    const float = document.getElementById('agent-float');
    const countEl = document.getElementById('agent-float-count');
    if (!float || !countEl) return;
    const all = _agentTasksFor(currentChatId);
    const live = _agentFloatTasks();
    const state = _agentFloatState(all);
    if (!live.length) {
        float.hidden = true;
        _setAgentFloatOpen(false);
        document.getElementById('agent-activity-list')?.replaceChildren();
        _syncAgentClock();
        return;
    }
    float.hidden = false;
    float.dataset.state = _agentFresh(live[0]) && state === 'running' ? 'running-fresh' : state;
    const n = live.length;
    countEl.hidden = n <= 1;
    countEl.textContent = n > 1 ? String(n) : '';
    const sub = document.getElementById('agent-float-panel-sub');
    if (sub) sub.textContent = n === 1 ? 'this conversation' : `${n} tasks · this conversation`;
    const summary = document.getElementById('agent-float-panel-summary');
    if (summary) {
        const running = all.filter(t => ['running', 'running-fresh'].includes(_agentStateOf(t))).length;
        summary.textContent = running ? `${running} running${all.length > running ? ` · ${all.length} shown` : ''}` : `${all.length} shown`;
    }
    const boardLink = document.getElementById('agent-float-board-link');
    if (boardLink) {
        const origin = getMcpServerOrigin();
        boardLink.hidden = !origin;
        if (origin) boardLink.href = new URL('/agents', origin).toString();
    }
    if (float.classList.contains('is-open')) _renderAgentPopoverList(all);
    _syncAgentClock();
}

function _toggleAgentFloat() {
    const float = document.getElementById('agent-float');
    if (!float) return;
    _setAgentFloatOpen(!float.classList.contains('is-open'));
}

function initAgentActivityUi() {
    const closeBtn = document.getElementById('agent-float-close')?.querySelector('button');
    closeBtn?.addEventListener('click', () => _setAgentFloatOpen(false));
    document.getElementById('agent-float-trigger')?.addEventListener('click', (e) => {
        e.stopPropagation();
        _toggleAgentFloat();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const float = document.getElementById('agent-float');
        if (float?.classList.contains('is-open')) _setAgentFloatOpen(false);
    });
    document.addEventListener('click', (e) => {
        const float = document.getElementById('agent-float');
        if (!float?.classList.contains('is-open')) return;
        if (float.contains(e.target)) return;
        _setAgentFloatOpen(false);
    });
    _renderAgentFloat();
}

function _syncAgentClock() {
    const needs = _agentTasksFor(currentChatId).length > 0;
    if (needs && !_agentClockTimer) {
        _agentClockTimer = setInterval(_tickAgentClock, 1000);
    } else if (!needs && _agentClockTimer) {
        clearInterval(_agentClockTimer);
        _agentClockTimer = null;
    }
}

function _tickAgentClock() {
    const all = _agentTasksFor(currentChatId);
    if (!all.length) { _renderAgentFloat(); return; }
    const live = _agentFloatTasks();
    const float = document.getElementById('agent-float');
    if (!float) return;
    const state = _agentFloatState(all);
    const wantHidden = !live.length;
    if (float.hidden !== wantHidden) { _renderAgentFloat(); return; }
    if (!wantHidden) {
        const next = _agentFresh(live[0]) && state === 'running' ? 'running-fresh' : state;
        if (float.dataset.state !== next) float.dataset.state = next;
        const countEl = document.getElementById('agent-float-count');
        if (countEl && countEl.hidden !== (live.length <= 1)) { _renderAgentFloat(); return; }
    }
    const listEl = document.getElementById('agent-activity-list');
    if (!listEl || !float.classList.contains('is-open')) return;
    const rowEls = [...listEl.querySelectorAll('[data-agent-task-id]')];
    if (rowEls.length !== all.length) { _renderAgentPopoverList(all); return; }
    for (const task of all) {
        const row = rowEls.find(r => r.dataset.agentTaskId === task.id);
        if (!row) { _renderAgentPopoverList(all); return; }
        const st = _agentStateOf(task);
        row.dataset.state = _agentFresh(task) ? 'running-fresh' : st;
        const meta = row.querySelector('.agent-activity-task-meta');
        if (meta) meta.textContent = _agentMetaLine(task);
        const last = row.querySelector('.agent-activity-task-last');
        if (last) last.textContent = _agentLastLine(task);
    }
}

function _runnerAppEvent(chatId, event) {
    if (chatId !== currentChatId || !event) return;
    const container = getOrCreateContainer(chatId);
    const notice = document.createElement('div');
    notice.className = 'app-event-notice';
    notice.textContent = event.type === 'saved'
        ? `Hosted ${event.app} app saved ${event.path}`
        : `Hosted ${event.app} app closed`;
    container.appendChild(notice);
    scrollToBottom(container);
    setTimeout(() => notice.remove(), 10000);
}

function _runnerUser(chatId, msg) {
    _ackPendingSend(chatId, msg.clientId);
    const conv = activeConversations.get(chatId);
    if (!conv) return;
    if (msg.id && conv.exchanges.some(ex => ex._userMsgId === msg.id)) return;
    const exchange = messagesToExchanges([msg])[0];
    if (!exchange) return;
    conv.exchanges.push(exchange);
    const container = getOrCreateContainer(chatId);
    // A snapshot that landed before this message rendered the empty state; the
    // first real message retires it (#60 — the draft's card/welcome must not
    // linger above the conversation once a send is in flight).
    container.querySelector('.welcome-message, .chat-setup-card')?.remove();
    renderExchange(exchange, container);
    _runnerStreaming(chatId).exchangeId = exchange.id;
}

function _runnerRunStart(chatId, d) {
    const container = getOrCreateContainer(chatId);
    const view = runnerViews.get(chatId);
    if (view) view.running = true;
    const s = _runnerStreaming(chatId);
    if (s.exchangeId) {
        container.querySelector(`.chat-message.user[data-exchange-id="${s.exchangeId}"] .user-pending-indicator`)?.classList.remove('visible');
    }
    if (!s.el) {
        s.el = createAssistantElement(s.exchangeId || 'inflight', formatHeaderTimestamp(Date.now()), d.model || '');
        s.el.dataset.isStreaming = 'true';
        s.el.dataset.chatId = chatId;
        _vsAppendMessage(container, s.el);
    }
    s.content = '';
    s.reasoningContent = '';
    markChatAsStreaming(chatId, true);
    updateSendButton();
    scrollToBottom(container);
    _startWaitingTicker(chatId);
    _showActivity('Working…');
    if (_isAssistantTurn(chatId)) {
        assistantToolLogClear();
        assistant.setActivity('Thinking…');
    }
}

function _runnerStatus(chatId, d) {
    const s = _runnerStreaming(chatId);
    if (!s.el) return;
    s.phase = d.message || 'Working…';
    s.phaseStart = Date.now();
    _tickWaiting(chatId);
    _setActivityPhase(d.message);
}

// chat.progress (progress spec §2.3): live workshop-session status while a
// `chat.send` dispatcher call runs. One line per non-idle session, rendered in
// place under the in-flight tool bubble. Ephemeral ONLY — never persisted or
// restored (no history/render path touches it); tool.end is the durable
// artifact and removes the lines with the running state.
function _runnerChatProgress(chatId, d) {
    const s = _runnerStreaming(chatId);
    const entries = [...s.toolBubbles.values()];
    const entry = entries[entries.length - 1]; // the in-flight tool block
    if (!entry) return;
    if (d.done) { entry.progressEl?.classList.add('done'); return; } // freeze
    const sessions = (d.sessions || []).filter(x => x && x.phase && x.phase !== 'idle');
    if (!sessions.length) { entry.progressEl?.replaceChildren(); return; }
    if (!entry.progressEl) {
        entry.progressEl = document.createElement('div');
        entry.progressEl.className = 'chat-progress';
        entry.el.querySelector('.tool-bubble').insertBefore(
            entry.progressEl,
            entry.el.querySelector('.tool-notifications')
        );
    }
    entry.progressEl.replaceChildren(...sessions.map(x => {
        const line = document.createElement('div');
        line.className = 'chat-progress-line';
        // Human-readable activity: verb phrase instead of registry jargon.
        // `name · generating (hop 2) · 14s` / `name · browser.research (hop 3) · 6s — Phase 3: …`
        const hop = x.hops ? ` (hop ${x.hops})` : '';
        const what = x.phase === 'tool-call' && x.currentTool ? x.currentTool
            : x.phase === 'waiting-gateway' ? 'generating'
            : x.phase === 'queued' ? 'starting'
            : x.phase === 'error' ? 'error'
            : (x.phase || 'working');
        // Elapsed time in the current phase (registry phaseSince) — the live
        // "still working" signal during long gateway waits and tool runs.
        const elapsed = x.phaseSince ? ` · ${Math.max(0, Math.round((Date.now() - Date.parse(x.phaseSince)) / 1000))}s` : '';
        // detail: fine-grained progress from INSIDE the running tool
        // (workshop ctx.progress, e.g. research phases) — captured by the
        // chat agent into chat.status instead of being discarded.
        const detail = x.detail ? ` — ${x.detail}` : '';
        line.textContent = `${x.name} · ${what}${hop}${elapsed}${detail}`;
        return line;
    }));
}

// True when this chat is the visible conversation driven by assistant mode.
function _isAssistantTurn(chatId) {
    return !!assistant.running && chatId === assistantChatId && chatId === currentChatId;
}

// One-line preview of streamed reasoning for the activity strip.
function _assistantThinking(text) {
    const clean = String(text || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/[*_`#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (!clean) return '';
    return `Thinking: ${clean.length > 160 ? '…' + clean.slice(-160) : clean}`;
}

function _runnerDelta(chatId, d) {
    const s = _runnerStreaming(chatId);
    if (!s.el) return;
    if (d.content !== undefined) {
        s.content += d.content;
        if (_isAssistantTurn(chatId)) {
            assistant.pushReply(d.content);
            // Strip the model's mimicked timestamp label from the displayed reply
            // too — it is not part of what the assistant actually said.
            if (elements.assistantReply) elements.assistantReply.textContent = assistant.stripTimestamps(s.content);
        }
    }
    if (d.reasoningContent !== undefined) {
        s.reasoningContent += d.reasoningContent;
        // Mobile-only: on desktop the chat renders the thinking block already.
        if (_isAssistantTurn(chatId)) assistant.setActivity(_assistantThinking(s.reasoningContent), { desktop: false });
    }
    if (s._pending) return;
    s._pending = true;
    const el = s.el;
    setTimeout(() => {
        s._pending = false;
        // The run may have ended (s.el nulled) or a new run started — only
        // render if this element is still the active in-flight one.
        if (s.el !== el || !el.isConnected) return;
        updateAssistantContent(el, s.content, s.reasoningContent);
        const c = getOrCreateContainer(chatId);
        if (isNearBottom(100, c)) scrollToBottom(c);
    }, 50);
}

function _runnerAssistant(chatId, msg) {
    const conv = activeConversations.get(chatId);
    const s = _runnerStreaming(chatId);
    if (conv) {
        const ex = conv.getExchange(s.exchangeId) || conv.exchanges[conv.exchanges.length - 1];
        if (ex) {
            ex.assistant.content = msg.content || '';
            ex.assistant.reasoning_content = msg.reasoning_content || null;
            ex.assistant.usage = msg.usage || null;
            ex.assistant.context = msg.context || null;
            ex.assistant.streamStats = msg.streamStats || null;
            ex.assistant.model = msg.model || ex.assistant.model || null;
            ex.assistant.embedStatus = msg.embedStatus || 'pending';
            if (msg.error) {
                ex.assistant.error = true;
                ex.assistant.retryable = msg.retryable !== false;
            }
            ex.assistant.isComplete = true;
            ex.assistant.isStreaming = false;
            ex._asstMsgId = msg.id || null;
        }
    }
    if (s.el) {
        if (msg.id) s.el.dataset.messageId = msg.id;
        // Authoritative timestamp: the persisted message's createdAt (view form).
        const tsSpan = s.el.querySelector('.message-header .message-timestamp');
        if (tsSpan && msg.timestamp) tsSpan.textContent = formatHeaderTimestamp(msg.timestamp);
        const aEmbed = s.el.querySelector('.embed-status');
        if (aEmbed) _applyEmbedStatusAttrs(aEmbed, msg.embedStatus || 'pending', msg.embedError || null);
        finalizeAssistantElement(s.el, s.exchangeId, msg.usage, msg.context, msg.streamStats, conv);
        forceFinalizeMarkdownStream(s.el, msg.content || '', msg.reasoning_content || null);
    }
    // Assistant mode: update the full reply text in the dedicated surface
    if (msg.content && !msg.error && chatId === assistantChatId && chatId === currentChatId) {
        if (elements.assistantReply) elements.assistantReply.textContent = assistant.stripTimestamps(msg.content);
    }
}

function _runnerRunEnd(chatId, d) {
    _stopWaitingTicker(chatId);
    const view = runnerViews.get(chatId);
    const s = _runnerStreaming(chatId);
    // Chain continues on tool_calls — stays running. Anything else drains the
    // chain (a queued follow-up re-fires run.start, which re-sets the flag).
    const chainDone = d.finishReason !== 'tool_calls';
    if (view && chainDone) view.running = false;
    // Spec §2.6: a hop that ends in tool_calls had interim text, not a reply —
    // its text moves into the strip as a step and the bubble goes away.
    if (!chainDone) _runnerInterimToStep(chatId, s);
    else if (s.pendingSteps?.length) _toolRunFlushPendingSteps(chatId, s);
    // One strip per turn: the turn's tool phase ends when the chain drains
    // (a tool_calls hop keeps it open for the next hop's tools).
    if (chainDone) _toolRunFinalizeLive(chatId);
    if (d.finishReason === 'aborted' && s.el) {
        showError(s.el, 'Stopped');
        forceFinalizeMarkdownStream(s.el, s.content, s.reasoningContent);
    }
    if (_isAssistantTurn(chatId) && chainDone) {
        // Flush the tail sentence into the player FIRST, then close the turn —
        // endTurn decides between 'still speaking' and 'listening' from what is
        // actually still queued.
        //
        // Only when the CHAIN is done: run.end also fires for a tool_calls hop,
        // where the model stopped mid-answer to call a tool. Flushing there spoke
        // a truncated fragment and marked the turn finished while the model was
        // still working; the rest of the reply then arrived as a second run.
        assistant.flushReply();
        assistant.setActivity('');
        assistant.endTurn();
    }
    if (d.context) { updateOverallContext(d.context, chatId); _appendContextTurn(chatId, d.context); }
    markChatAsStreaming(chatId, false);
    updateSendButton();
    s.el = null;
    s.exchangeId = null;
    renderHistoryList();
    if (d.finishReason !== 'tool_calls') _hideActivity();
    // Reclaim finished background chats — their stream + hidden DOM would
    // otherwise accumulate forever and exhaust the browser's 6-connection
    // HTTP/1.1 pool (everything network then hangs; tab appears dead).
    if (chatId !== currentChatId && d.finishReason !== 'tool_calls') {
        _teardownView(chatId);
    }
}

// Drop a chat's view: stop its waiting ticker, close its SSE stream, forget the
// view. EVERY path that discards a view goes through here.
//
// The ticker must die with the view. It captures only the chatId, so a view
// dropped without stopping it leaves a timer that survives into whatever view
// replaces it — and once this chat's view is finally gone for good, the timer
// ticks against nothing: _runnerStreaming dereferences a missing view and the
// interval throws, once a second, forever ("Cannot read properties of
// undefined (reading 'streaming')").
function _dropView(chatId) {
    const v = runnerViews.get(chatId);
    if (v?.streaming?.tickTimer) clearInterval(v.streaming.tickTimer);
    if (v?.streaming?.toolRun) _toolRunStopTimer(v.streaming.toolRun);
    if (v?.es) { try { v.es.close(); } catch {} }
    runnerViews.delete(chatId);
    return v;
}

// Tear down a chat's view: close its SSE stream, drop its hidden DOM
// container and cached conversation. The chat re-attaches cleanly (fresh
// snapshot) the next time it is opened. Never tears down the visible chat.
function _teardownView(chatId) {
    if (chatId === currentChatId) return;
    _dropView(chatId);
    activeConversations.delete(chatId);
    const container = chatContainers.get(chatId);
    if (container) {
        _vsDeactivate(container);
        container.remove();
        chatContainers.delete(chatId);
    }
}

// The runner is retrying a transient gateway failure: clear the dead attempt's
// partial deltas from the bubble — the retry regenerates from scratch. The
// phase text ("Retry 2/3 — calling model…") comes via run.status.
function _runnerRunRetry(chatId, d) {
    const s = _runnerStreaming(chatId);
    s.content = '';
    s.reasoningContent = '';
    if (s.el) updateAssistantContent(s.el, '', null);
}

function _runnerError(chatId, d) {
    _stopWaitingTicker(chatId);
    _hideActivity();
    const view = runnerViews.get(chatId);
    if (view) view.running = false;
    updateSendButton();
    const s = _runnerStreaming(chatId);
    if (s.el) {
        showError(s.el, d.message || 'error');
        forceFinalizeMarkdownStream(s.el, s.content, s.reasoningContent);
    }
}

function _runnerEmbed(chatId, d) {
    const conv = activeConversations.get(chatId);
    if (!conv) return;
    const ex = _findExchangeByMsgId(conv, d.messageId);
    const role = ex && d.messageId && ex._userMsgId === d.messageId ? 'user' : 'assistant';
    if (ex) {
        if (role === 'user' && ex.user) {
            ex.user.embedStatus = d.status;
            ex.user.embedError = d.embedError || null;
        } else if (role === 'assistant' && ex.assistant) {
            ex.assistant.embedStatus = d.status;
            ex.assistant.embedError = d.embedError || null;
        }
    }
    const byMsgEl = d.messageId
        ? document.querySelector(`.chat-message[data-message-id="${d.messageId}"] .embed-status`)
        : null;
    if (byMsgEl) {
        _applyEmbedStatusAttrs(byMsgEl, d.status, d.embedError || null);
    } else if (ex) {
        setEmbedStatus(ex.id, d.status, d.embedError || null, role);
    }
}

function _runnerResumeInflight(chatId, inFlight) {
    const conv = activeConversations.get(chatId);
    const container = getOrCreateContainer(chatId);
    const s = _runnerStreaming(chatId);
    const lastEx = conv?.exchanges[conv.exchanges.length - 1];
    s.exchangeId = lastEx?.id || 'inflight';
    s.el = createAssistantElement(s.exchangeId, formatHeaderTimestamp(inFlight.timestamp), inFlight.model || '');
    s.el.dataset.isStreaming = 'true';
    s.el.dataset.chatId = chatId;
    _vsAppendMessage(container, s.el);
    s.content = inFlight.content || '';
    s.reasoningContent = inFlight.reasoning_content || '';
    if (s.content || s.reasoningContent) updateAssistantContent(s.el, s.content, s.reasoningContent);
    markChatAsStreaming(chatId, true);
    _startWaitingTicker(chatId);
    updateSendButton();
}

// ============================================
// Tool-run strip — one collapsed line per turn's tool phase
// ============================================
// Spec: documentation/Workshop/chat-tool-run-strip-spec.md. Consecutive tool
// exchanges of ONE turn form one strip (a single virtual-scroller slot); the
// turn's assistant text renders AFTER it. Rows open one reused nui-dialog
// (#tool-detail); model- and tool-authored text enters via textContent only.

const toolRunByExchange = new WeakMap();
let toolDetailExchange = null;

function _toolRunFormatDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
    return ms < 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

function _toolRunAssistantTimestamp(exchange) {
    const vers = exchange?.assistant?.versions || [];
    const cur = vers[exchange?.assistant?.currentVersion || 0];
    return typeof cur?.timestamp === 'number' ? cur.timestamp : null;
}

function _toolRunDisplayName(exchange) {
    return formatToolDisplayName(exchange?.tool?.name || 'unknown', exchange?.tool?.args);
}

function _toolRunState(opts = {}) {
    return {
        el: null,
        detailsEl: null,
        leadEl: null,
        titleEl: null,
        linksEl: null,
        bodyEl: null,
        exchanges: [],
        rows: new Map(),
        open: null,             // user override; null → remembered global setting
        running: !!opts.running,
        startTime: typeof opts.startTime === 'number' ? opts.startTime : Date.now(),
        durationMs: typeof opts.durationMs === 'number' ? opts.durationMs : null,
        currentTool: opts.currentTool || '',
        progressText: '',
        errorCount: 0,
        hostedActions: [],
        hostedKeys: new Set(),
        timer: null
    };
}

function _toolRunAfterHeightChange(state) {
    const el = state?.el;
    if (!el?.isConnected) return;
    const container = el.closest('.conversation-container');
    if (!container) return;
    _vsRecalculate(container);
    repinIfStuck(container);
}

function _toolRunStopTimer(state) {
    if (state?.timer) { clearInterval(state.timer); state.timer = null; }
}

function _toolRunStartTimer(state) {
    _toolRunStopTimer(state);
    if (!state.running) return;
    state.timer = setInterval(() => {
        if (state.el && state.el._toolRunRemoved) { _toolRunStopTimer(state); return; }
        _toolRunRenderHead(state);
    }, 1000);
}

function _toolRunElapsedMs(state) {
    if (state.running) return Math.max(0, Date.now() - state.startTime);
    return state.durationMs;
}

function _toolRunRecount(state) {
    state.errorCount = state.exchanges.filter(ex => ex.tool?.status === 'error').length;
    state.el?.classList.toggle('err', state.errorCount > 0);
}

const TOOL_RUN_OPEN_KEY = 'tool-run-open';

function _toolRunRememberedOpen() {
    return localStorage.getItem(TOOL_RUN_OPEN_KEY) === 'true';
}

function _toolRunRememberOpen(open) {
    localStorage.setItem(TOOL_RUN_OPEN_KEY, open ? 'true' : 'false');
}

// Expand/collapse: collapsed until the user toggles any chain bubble. The
// remembered choice is read ONCE, when the strip is built; updates after that
// keep the strip's own live state and never re-read storage or the run status.
function _toolRunApplyDefaultOpen(state) {
    const details = state.detailsEl;
    if (!details) return false;
    if (state.open === null) state.open = _toolRunRememberedOpen();
    if (details.open === state.open) return false;
    details.open = state.open;
    return true;
}

function _toolRunMeta(text) {
    const span = document.createElement('span');
    span.className = 'tool-run-meta';
    span.textContent = text;
    return span;
}

function _toolRunRenderHead(state) {
    const lead = state.leadEl;
    const title = state.titleEl;
    if (!lead || !title) return;
    lead.replaceChildren();
    title.replaceChildren();

    if (state.running) {
        const busy = document.createElement('nui-progress');
        busy.setAttribute('type', 'circular-busy');
        busy.setAttribute('size', '1.1rem');
        lead.appendChild(busy);
    } else {
        const chev = document.createElement('span');
        chev.className = 'tool-run-chev';
        const icon = document.createElement('nui-icon');
        icon.setAttribute('name', 'chevron_right');
        icon.setAttribute('decorative', '');
        chev.appendChild(icon);
        lead.appendChild(chev);
    }

    const n = state.exchanges.length;
    const calls = n === 1 ? 'call' : 'calls';
    const dur = _toolRunFormatDuration(_toolRunElapsedMs(state));
    if (state.running) {
        if (state.currentTool) {
            const live = document.createElement('span');
            live.className = 'tool-run-live';
            live.textContent = state.currentTool;
            title.appendChild(live);
        }
        title.appendChild(_toolRunMeta(` · ${n} ${calls} · ${dur}`));
        if (state.progressText) title.appendChild(_toolRunMeta(` · ${state.progressText}`));
        return;
    }
    if (state.errorCount > 0) {
        title.appendChild(_toolRunMeta(`${n} tool ${calls} · `));
        const badge = document.createElement('nui-badge');
        badge.setAttribute('variant', 'danger');
        badge.textContent = `${state.errorCount} failed`;
        title.appendChild(badge);
        if (dur) title.appendChild(_toolRunMeta(` · ${dur}`));
        return;
    }
    title.appendChild(_toolRunMeta(`${n} tool ${calls}${dur ? ` · ${dur}` : ''}`));
}

// The strip header carries NO generic ui action (new-tab/preview): those live
// in the row's lightbox only. A hosted-app action (#58) keeps its explicit
// Open button once per appInstanceId.
function _toolRunCollectUi(state, exchange) {
    const action = _resolveToolUiAction(exchange.tool?.ui);
    if (!action || action.mode !== 'dialog') return;
    const key = action.appInstanceId || action.url;
    if (state.hostedKeys.has(key)) return;
    state.hostedKeys.add(key);
    state.hostedActions.push(action);
}

function _toolRunPreviewCall(exchange) {
    return exchange?.tool?.name === 'chat_preview_show'
        && exchange.tool.args && typeof exchange.tool.args === 'object';
}

// The header's right slot belongs to the preview button: the LAST
// chat_preview_show call of the strip owns it.
function _toolRunLastPreviewExchange(state) {
    for (let i = state.exchanges.length - 1; i >= 0; i--) {
        if (_toolRunPreviewCall(state.exchanges[i])) return state.exchanges[i];
    }
    return null;
}

function _toolRunRenderLinks(state) {
    const wrap = state.linksEl;
    if (!wrap) return;
    wrap.replaceChildren();
    for (const action of state.hostedActions) {
        const holder = document.createElement('span');
        holder.className = 'tool-run-link';
        const btn = document.createElement('nui-button');
        btn.setAttribute('variant', 'ghost');
        btn.className = 'tool-ui-action';
        btn.dataset.mode = action.mode;
        btn.dataset.url = action.url;
        btn.dataset.trusted = String(!!action.trusted);
        btn.title = action.label;
        const inner = document.createElement('button');
        inner.type = 'button';
        inner.setAttribute('aria-label', action.label);
        const icon = document.createElement('nui-icon');
        icon.setAttribute('name', 'open_in_full');
        icon.setAttribute('decorative', '');
        const label = document.createElement('span');
        label.className = 'tool-run-link-label';
        label.textContent = action.label;
        inner.append(icon, label);
        btn.appendChild(inner);
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            _openToolUi(action);
        });
        holder.appendChild(btn);
        wrap.appendChild(holder);
    }
    const previewExchange = _toolRunLastPreviewExchange(state);
    if (previewExchange) {
        const holder = document.createElement('span');
        holder.className = 'tool-run-link';
        const btn = document.createElement('nui-button');
        btn.setAttribute('variant', 'icon');
        btn.className = 'tool-run-preview';
        btn.setAttribute('title', 'Show in preview');
        const inner = document.createElement('button');
        inner.type = 'button';
        inner.setAttribute('aria-label', 'Show in preview');
        const icon = document.createElement('nui-icon');
        icon.setAttribute('name', 'article');
        icon.setAttribute('decorative', '');
        inner.appendChild(icon);
        btn.appendChild(inner);
        btn.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            preview.show(previewExchange.tool.args).catch(err => console.error('[preview] reopen failed:', err));
        });
        holder.appendChild(btn);
        wrap.appendChild(holder);
    }
    state.el?.classList.toggle('has-links', wrap.childElementCount > 0);
}

function _toolRunBuildDom(state, chatId) {
    const el = document.createElement('div');
    el.className = 'chat-message tool tool-run';
    if (chatId) el.dataset.chatId = chatId;

    const accordion = document.createElement('nui-accordion');
    accordion.setAttribute('no-animation', '');
    accordion.className = 'nui-accordion-clean';

    const details = document.createElement('details');
    details.className = 'tool-run-details';

    const summary = document.createElement('summary');
    summary.className = 'tool-run-head';
    const lead = document.createElement('span');
    lead.className = 'tool-run-lead';
    const title = document.createElement('span');
    title.className = 'tool-run-title';
    summary.append(lead, title);

    const body = document.createElement('div');
    body.className = 'tool-run-body';

    details.append(summary, body);
    accordion.appendChild(details);

    const links = document.createElement('div');
    links.className = 'tool-run-links';

    el.append(accordion, links);
    state.el = el;
    state.detailsEl = details;
    state.leadEl = lead;
    state.titleEl = title;
    state.bodyEl = body;
    state.linksEl = links;

    // The native summary toggle runs after the click handler, so record the
    // user's choice from the inverted current state; the height change settles
    // on the next task.
    summary.addEventListener('click', () => {
        state.open = !details.open;
        _toolRunRememberOpen(state.open);
        setTimeout(() => _toolRunAfterHeightChange(state), 0);
    });
    details.addEventListener('toggle', () => {
        state.open = details.open;
    });

    _toolRunApplyDefaultOpen(state);

    return el;
}

function _toolRunRowEl(state, exchange) {
    const status = exchange.tool?.status || 'success';
    const pending = status === 'pending';
    const failed = status === 'error';
    const name = _toolRunDisplayName(exchange);

    const row = document.createElement('div');
    row.className = 'tool-run-row';
    row.dataset.exchangeId = exchange.id;
    row.dataset.toolName = exchange.tool?.name || '';

    const fill = document.createElement('nui-button-container');
    fill.className = 'fill';
    const btn = document.createElement('nui-button');
    btn.setAttribute('variant', 'ghost');
    const inner = document.createElement('button');
    inner.type = 'button';
    inner.setAttribute('aria-label', `${name} — show details`);

    const iconWrap = document.createElement('span');
    iconWrap.className = 'tool-run-row-icon';
    if (pending) {
        const busy = document.createElement('nui-progress');
        busy.setAttribute('type', 'circular-busy');
        busy.setAttribute('size', '0.9rem');
        iconWrap.appendChild(busy);
    } else {
        const icon = document.createElement('nui-icon');
        icon.setAttribute('name', 'extension');
        icon.setAttribute('decorative', '');
        iconWrap.appendChild(icon);
    }

    const nameEl = document.createElement('span');
    nameEl.className = 'tool-run-row-name';
    nameEl.textContent = name;
    inner.append(iconWrap, nameEl);

    if (pending && exchange.tool?.progress) {
        const progress = document.createElement('span');
        progress.className = 'tool-run-row-progress';
        progress.textContent = ` · ${exchange.tool.progress}`;
        inner.appendChild(progress);
    }
    if (failed) {
        const badge = document.createElement('nui-badge');
        badge.setAttribute('variant', 'danger');
        badge.textContent = 'Failed';
        inner.appendChild(badge);
    }
    const dur = _toolRunFormatDuration(exchange.tool?.durationMs);
    if (!pending && dur) {
        const meta = document.createElement('span');
        meta.className = 'tool-run-row-meta';
        meta.textContent = dur;
        inner.appendChild(meta);
    }

    btn.appendChild(inner);
    fill.appendChild(btn);
    row.appendChild(fill);
    inner.addEventListener('click', () => _toolRunOpenLightbox(exchange));
    return row;
}

function _toolRunAddRow(state, exchange) {
    if (!exchange || state.rows.has(exchange.id)) return;
    state.exchanges.push(exchange);
    toolRunByExchange.set(exchange, state);
    const row = _toolRunRowEl(state, exchange);
    state.rows.set(exchange.id, row);
    state.bodyEl?.appendChild(row);
    _toolRunCollectUi(state, exchange);
}

function _toolRunRefreshRow(state, exchange) {
    const old = state.rows.get(exchange.id);
    if (!old) return;
    const row = _toolRunRowEl(state, exchange);
    old.replaceWith(row);
    state.rows.set(exchange.id, row);
    // tool.end is when the ui action arrives (tool.start carries none).
    _toolRunCollectUi(state, exchange);
}

// The Thoughts collapsible used inside a step (same .thinking-block component
// as a bubble's thoughts, dim, no chat header, no action icons).
let _toolRunThoughtsSeq = 0;

function _toolRunThoughtsEl(reasoning, chatId) {
    const id = `thinking-step-${++_toolRunThoughtsSeq}`;
    const block = document.createElement('div');
    block.className = thinkingBlockClass(chatId || currentChatId) + ' tool-run-step-thoughts';
    block.id = id;
    if (chatId) block.dataset.chatId = chatId;

    const header = document.createElement('div');
    header.className = 'thinking-header';
    header.addEventListener('click', () => window.toggleThinking(id));
    const icon = document.createElement('nui-icon');
    icon.setAttribute('name', 'lightbulb_2');
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'thinking-title';
    title.textContent = 'Thoughts';
    const toggle = document.createElement('span');
    toggle.className = 'thinking-toggle';
    toggle.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"></polyline></svg>';
    header.append(icon, title, toggle);

    const content = document.createElement('div');
    content.className = 'thinking-content';
    content.textContent = reasoning;

    block.append(header, content);
    return block;
}

// A step is the interim assistant output of a hop that ended in tool_calls:
// its text line and/or its Thoughts block, rendered dim inside the strip body.
function _toolRunAddStep(state, step, chatId) {
    const text = typeof step === 'string' ? step : (step?.text || '').trim();
    const reasoning = typeof step === 'string' ? '' : (step?.reasoning || '');
    if (!text && !reasoning) return;
    const line = document.createElement('div');
    line.className = 'tool-run-step';
    if (text) {
        const textEl = document.createElement('div');
        textEl.className = 'tool-run-step-text';
        textEl.textContent = text;
        line.appendChild(textEl);
    }
    if (reasoning) line.appendChild(_toolRunThoughtsEl(reasoning, chatId));
    state.bodyEl?.appendChild(line);
}

// A hop that ended in tool_calls: its text/reasoning becomes a pending step
// and its bubble is removed at once; the step lands in the strip before the
// next hop's first row.
function _runnerInterimToStep(chatId, s) {
    const conv = activeConversations.get(chatId);
    const ex = conv?.getExchange?.(s.exchangeId);
    const text = (ex?.assistant?.content || s.content || '').trim();
    const reasoning = ex?.assistant?.reasoning_content || s.reasoningContent || '';
    if (text || reasoning) (s.pendingSteps ||= []).push({ text, reasoning });
    if (ex?.assistant) {
        ex.assistant.content = '';
        ex.assistant.reasoning_content = null;
    }
    if (s.el) {
        _vsRemoveElement(getOrCreateContainer(chatId), s.el);
        s.el = null;
    }
}

function _toolRunFlushPendingSteps(chatId, s) {
    const steps = s.pendingSteps;
    if (!steps?.length) return;
    s.pendingSteps = [];
    const container = getOrCreateContainer(chatId);
    const state = _toolRunEnsureLive(chatId, s, container);
    for (const text of steps) _toolRunAddStep(state, text, chatId);
    _toolRunRenderHead(state);
    _toolRunRenderLinks(state);
    _toolRunAfterHeightChange(state);
}

// Live strip: created on the first tool.start of a turn, reused by later tool
// calls in the same turn (across tool_calls hops).
function _toolRunEnsureLive(chatId, s, container) {
    if (s.toolRun) return s.toolRun;
    const state = _toolRunState({ running: true, startTime: Date.now() });
    _toolRunBuildDom(state, chatId);
    _toolRunRenderHead(state);
    _vsAppendMessage(container, state.el);
    _toolRunStartTimer(state);
    s.toolRun = state;
    return state;
}

function _toolRunNewExchange(name, args) {
    return {
        id: 'ex_' + (Date.now() + Math.random()),
        timestamp: Date.now(),
        type: 'tool',
        _toolMsgId: null,
        tool: { name: name || 'unknown', args: args || {}, status: 'pending', content: '', images: [] },
        user: { role: 'user', content: '', attachments: [] },
        assistant: { role: 'assistant', content: '', versions: [], currentVersion: 0, isStreaming: false, isComplete: false }
    };
}

function _runnerToolStart(chatId, d) {
    const conv = activeConversations.get(chatId);
    const container = getOrCreateContainer(chatId);
    const s = _runnerStreaming(chatId);
    if (!conv) return;

    const exchange = _toolRunNewExchange(d.name, d.args);
    conv.exchanges.push(exchange);

    _toolRunFlushPendingSteps(chatId, s);
    const state = _toolRunEnsureLive(chatId, s, container);
    state.currentTool = formatToolDisplayName(d.name || 'unknown', d.args);
    state.progressText = '';
    _toolRunAddRow(state, exchange);
    _toolRunRecount(state);
    _toolRunRenderHead(state);
    _toolRunRenderLinks(state);
    _toolRunAfterHeightChange(state);
    scrollToBottom(container);

    // chat_preview_show's EFFECT is client-side (the server only validates):
    // open the preview as the tool runs — no click needed. The reopen button
    // on the row remains for history reloads.
    if (d.name === 'chat_preview_show' && d.args) {
        // sessionId, not "whatever is on screen": a run in a background chat
        // records its preview in that chat's own session.
        preview.show(d.args, { sessionId: chatId }).catch(err => console.error('[preview] auto-open failed:', err));
    }

    s.toolBubbles.set(d.toolCallId, { exchange, startedAt: Date.now() });
    _setActivityPhase('Running tool…');
    if (_isAssistantTurn(chatId)) {
        assistantToolLogAdd(d.name, 'running…');
        assistant.setActivity(`Using ${d.name || 'a tool'}…`);
    }
}

// tool.progress — live MCP progress notifications (notifications/progress
// relayed by the runner while a tool runs; forge tools emit these via
// ctx.progress throughout their execution). Rendered on the running row and in
// the strip header: "message · 42%". Ephemeral — tool.end clears it.
function _runnerToolProgress(chatId, d) {
    const s = _runnerStreaming(chatId);
    const entry = s.toolBubbles.get(d.toolCallId);
    if (!entry) return;
    const state = s.toolRun || toolRunByExchange.get(entry.exchange);
    if (!state) return;
    const pct = (typeof d.progress === 'number' && typeof d.total === 'number' && d.total > 0)
        ? ` · ${Math.round((d.progress / d.total) * 100)}%` : '';
    const text = `${d.message || 'working'}${pct}`;
    entry.exchange.tool.progress = text;
    const row = state.rows.get(entry.exchange.id);
    let line = row?.querySelector('.tool-run-row-progress');
    if (row && !line) {
        line = document.createElement('span');
        line.className = 'tool-run-row-progress';
        row.querySelector('button')?.appendChild(line);
    }
    if (line) line.textContent = ` · ${text}`;
    state.progressText = text;
    _toolRunRenderHead(state);
}

function _runnerToolEnd(chatId, d) {
    const s = _runnerStreaming(chatId);
    const status = d.status === 'error' ? 'error' : 'success';
    const entry = s.toolBubbles.get(d.toolCallId);

    // Attach mid-run: tool.end can arrive without its tool.start (the call was
    // in flight when the snapshot landed). Render the finished row in the
    // current strip instead of dropping it.
    if (!entry) {
        const conv = activeConversations.get(chatId);
        if (!conv) return;
        const container = getOrCreateContainer(chatId);
        const state = _toolRunEnsureLive(chatId, s, container);
        const exchange = _toolRunNewExchange(d.name, d.args);
        exchange.tool.status = status;
        exchange.tool.content = d.resultMessage || '';
        exchange.tool.images = d.resultImages || [];
        exchange.tool.ui = d.ui || null;
        exchange._toolMsgId = d.toolMessageId || null;
        conv.exchanges.push(exchange);
        s.exchangeId = exchange.id;
        _toolRunAddRow(state, exchange);
        _toolRunRecount(state);
        _toolRunRenderHead(state);
        _toolRunRenderLinks(state);
        _toolRunApplyDefaultOpen(state);
        _toolRunAfterHeightChange(state);
        if (_isAssistantTurn(chatId)) {
            assistantToolLogUpdate(d.name, status === 'error' ? 'failed' : 'done');
            assistant.setActivity('');
        }
        return;
    }

    const { exchange, startedAt } = entry;
    exchange.tool.status = status;
    exchange.tool.content = d.resultMessage || '';
    exchange.tool.images = d.resultImages || [];
    exchange.tool.ui = d.ui || null;
    exchange.tool.durationMs = Math.max(0, Date.now() - (startedAt || Date.now()));
    delete exchange.tool.progress;
    exchange._toolMsgId = d.toolMessageId || null;
    // The follow-up assistant (post-tool) keys to this tool exchange.
    s.exchangeId = exchange.id;

    const state = s.toolRun || toolRunByExchange.get(exchange);
    if (state) {
        state.progressText = '';
        _toolRunRefreshRow(state, exchange);
        _toolRunRecount(state);
        _toolRunRenderHead(state);
        _toolRunRenderLinks(state);
        _toolRunApplyDefaultOpen(state);
        _toolRunAfterHeightChange(state);
    }
    s.toolBubbles.delete(d.toolCallId);
    if (_isAssistantTurn(chatId)) {
        assistantToolLogUpdate(d.name, status === 'error' ? 'failed' : 'done');
        assistant.setActivity('');
    }
}

// Chain finished (final run.end): the live strip becomes a done/error strip.
function _toolRunFinalizeLive(chatId) {
    const s = runnerViews.get(chatId)?.streaming;
    const state = s?.toolRun;
    if (!state) return;
    s.toolRun = null;
    _toolRunStopTimer(state);
    if (state.running) {
        state.running = false;
        state.durationMs = Math.max(0, Date.now() - state.startTime);
    }
    state.currentTool = '';
    state.progressText = '';
    _toolRunRecount(state);
    _toolRunRenderHead(state);
    _toolRunApplyDefaultOpen(state);
    _toolRunAfterHeightChange(state);
}

// History: consecutive type:'tool' exchanges of one turn → one strip element.
function _buildToolRunStripEl(exchanges, opts = {}) {
    const first = exchanges[0];
    const last = exchanges[exchanges.length - 1];
    const running = exchanges.some(ex => ex.tool?.status === 'pending');
    const endTs = _toolRunAssistantTimestamp(last) || last?.timestamp;
    const durationMs = (!running && typeof first?.timestamp === 'number' && typeof endTs === 'number')
        ? Math.max(0, endTs - first.timestamp) : null;
    const state = _toolRunState({
        running,
        startTime: typeof last?.timestamp === 'number' ? last.timestamp : Date.now(),
        durationMs,
        currentTool: running ? _toolRunDisplayName(last) : ''
    });
    _toolRunBuildDom(state, opts.chatId);
    let prevTs = opts.prevTimestamp;
    for (const ex of exchanges) {
        if (typeof ex.tool.durationMs !== 'number'
            && typeof prevTs === 'number' && typeof ex.timestamp === 'number' && ex.timestamp >= prevTs) {
            ex.tool.durationMs = ex.timestamp - prevTs;
        }
        prevTs = ex.timestamp;
        if (ex.step?.text || ex.step?.reasoning) _toolRunAddStep(state, ex.step, opts.chatId);
        _toolRunAddRow(state, ex);
    }
    _toolRunRecount(state);
    _toolRunRenderHead(state);
    _toolRunRenderLinks(state);
    _toolRunApplyDefaultOpen(state);
    if (running) _toolRunStartTimer(state);
    return state.el;
}

// ---- Lightbox (one reused nui-dialog, #tool-detail in chat/index.html) ----

function _toolRunCodeBlock(text) {
    const codeEl = document.createElement('nui-code');
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = text;
    pre.appendChild(code);
    codeEl.appendChild(pre);
    return codeEl;
}

function _toolRunOpenLightbox(exchange) {
    const host = document.getElementById('tool-detail');
    if (!host) throw new Error('tool-detail dialog missing from chat/index.html');
    toolDetailExchange = exchange;

    const status = exchange.tool?.status || 'success';
    const failed = status === 'error';
    const pending = status === 'pending';

    document.getElementById('tool-detail-title').textContent = _toolRunDisplayName(exchange);
    const badge = document.getElementById('tool-detail-badge');
    badge.setAttribute('variant', failed ? 'danger' : pending ? 'primary' : 'success');
    badge.textContent = failed ? 'Failed' : pending ? 'Running' : 'Success';

    document.getElementById('tool-detail-args').replaceChildren(
        _toolRunCodeBlock(jsonStringifyForDisplay(exchange.tool?.args ?? {}))
    );
    const content = exchange.tool?.content || '';
    document.getElementById('tool-detail-result').replaceChildren(
        _toolRunCodeBlock(content || (pending ? 'Running…' : ''))
    );
    document.getElementById('tool-detail-result-wrap').classList.toggle('tool-detail-error', failed);

    const imgs = exchange.tool?.images || [];
    const images = document.getElementById('tool-detail-images');
    images.replaceChildren();
    for (const src of imgs) {
        const img = document.createElement('img');
        img.src = src;
        images.appendChild(img);
    }
    document.getElementById('tool-detail-images-wrap').hidden = imgs.length === 0;

    const action = _resolveToolUiAction(exchange.tool?.ui);
    const uiWrap = document.getElementById('tool-detail-ui-wrap');
    const uiBtn = document.getElementById('tool-detail-ui');
    const uiInner = uiBtn?.querySelector('button');
    // Hosted-app (dialog) actions keep their explicit Open button on the strip;
    // the lightbox footer carries the row's own new-tab/preview action only.
    const showUi = !!(action && action.mode !== 'dialog');
    if (uiWrap) uiWrap.hidden = !showUi;
    if (showUi && uiInner) {
        uiInner.textContent = action.label;
        uiInner.onclick = () => { host.close('ui'); _openToolUi(action); };
    } else if (uiInner) {
        uiInner.onclick = null;
    }

    // The preview control lives once in the strip header; a preview row's
    // lightbox carries its own Show in preview button instead.
    const previewWrap = document.getElementById('tool-detail-preview-wrap');
    const previewInner = document.getElementById('tool-detail-preview')?.querySelector('button');
    const showPreview = _toolRunPreviewCall(exchange);
    if (previewWrap) previewWrap.hidden = !showPreview;
    if (showPreview && previewInner) {
        previewInner.onclick = () => {
            host.close('preview');
            preview.show(exchange.tool.args).catch(err => console.error('[preview] reopen failed:', err));
        };
    } else if (previewInner) {
        previewInner.onclick = null;
    }

    const delInner = document.getElementById('tool-detail-delete')?.querySelector('button');
    if (delInner) {
        delInner.onclick = () => {
            const target = toolDetailExchange;
            host.close('delete');
            if (target) _toolRunDeleteExchange(target);
        };
    }

    if (!host.isOpen()) host.showModal();
}

function _toolRunDeleteExchange(exchange) {
    _runnerDeleteMessage(exchange, 'tool');
    _toolRunRemoveExchange(exchange);
}

function _toolRunRemoveExchange(exchange) {
    const state = toolRunByExchange.get(exchange);
    if (!state) return;
    const idx = state.exchanges.indexOf(exchange);
    if (idx >= 0) state.exchanges.splice(idx, 1);
    state.rows.get(exchange.id)?.remove();
    state.rows.delete(exchange.id);
    _toolRunRecount(state);

    const container = state.el?.closest('.conversation-container') || null;
    if (state.exchanges.length === 0) {
        _toolRunStopTimer(state);
        state.el._toolRunRemoved = true;
        for (const view of runnerViews.values()) {
            if (view.streaming?.toolRun === state) view.streaming.toolRun = null;
        }
        if (container) {
            _vsRemoveElement(container, state.el);
            _vsRecalculate(container);
            repinIfStuck(container);
        } else {
            state.el.remove();
        }
        return;
    }
    _toolRunRenderHead(state);
    _toolRunRenderLinks(state);
    _toolRunApplyDefaultOpen(state);
    _toolRunAfterHeightChange(state);
}

// Delete / edit / variant (single-author through the runner). Regenerate needs a
// runner method (not yet built) — deferred.
function _runnerDeleteMessage(exchange, role) {
    if (exchange?.pendingSend) {
        _ackPendingSend(exchange.pendingSend.chatId, exchange.pendingSend.clientId);
        return;
    }
    const msgId = role === 'assistant' ? exchange?._asstMsgId
        : role === 'tool' ? exchange?._toolMsgId
        : exchange?._userMsgId;
    if (!msgId) return;
    runnerClient.deleteMessage(currentChatId, msgId).catch(() => {});
}

function _runnerDeleted(chatId, d) {
    // Re-render from a fresh snapshot (message removal re-groups exchanges).
    setTimeout(() => _runnerRefresh(chatId), 0);
}

function _runnerRefresh(chatId) {
    // Re-render from a fresh snapshot. The old view must go through _dropView —
    // skipping it orphaned the waiting ticker onto the replacement view.
    _dropView(chatId);
    attachRunnerEvents(chatId);
}

// ============================================
// Multi-Conversation: DOM Container Management
// ============================================

/**
 * Gets the container for a given chat, creating it if it doesn't exist.
 * The container is hidden by default; use getActiveContainer() for the visible one.
 */
function getOrCreateContainer(chatId) {
    if (chatContainers.has(chatId)) {
        return chatContainers.get(chatId);
    }
    const container = document.createElement('div');
    container.className = 'conversation-container';
    container.dataset.chatId = chatId;
    container.style.display = 'none'; // Hidden by default; switchChat sets 'flex' for active
    elements.messages.appendChild(container);
    chatContainers.set(chatId, container);
    trackBottomPin(container);
    return container;
}

const BOTTOM_PIN_PX = 100;              // same tolerance as the streaming auto-scroll
const bottomPin = new WeakMap();        // container → { stick }

/**
 * Keep a chat that is reading at the bottom pinned there across layout changes.
 *
 * A narrower message column reflows the text taller and pushes the newest
 * message — usually the one being read — out of view. Every layout change that
 * matters (window resize, the preview split, a growing composer) resizes this
 * container, so one ResizeObserver covers them all.
 *
 * "At the bottom" is sampled on scroll, not in the observer: the observer runs
 * AFTER layout, when the distance from the bottom has already grown — the
 * pre-resize reading is the only honest input.
 */
function trackBottomPin(container) {
    if (bottomPin.has(container)) return;
    const state = { stick: true };      // a fresh container opens at its newest message
    bottomPin.set(container, state);
    container.addEventListener('scroll', () => {
        state.stick = isNearBottom(BOTTOM_PIN_PX, container);
    }, { passive: true });
    new ResizeObserver(() => repinIfStuck(container)).observe(container);
}

// ============================================
// Tail loading — instant tail, background full history
// ============================================
//
// The snapshot carries only the tail window (`baseIdx`/`totalMessages`/
// `hasMore`). It paints immediately; the whole remaining prefix `[0 .. baseIdx)`
// then arrives in ONE request and is prepended invisibly — no pagination UI, no
// scroll-triggered paging. Prepending rebuilds normal flow when virtual scroll
// is active, because the scroller detaches off-screen nodes.

// The node the reader's viewport starts on. Under virtual scroll only attached
// nodes are in the DOM, so this is the first mounted one — and keeping the NODE
// (not a data-exchange-id) is what makes the scroll restore exact: a user and an
// assistant bubble of one exchange share that id, and querySelector always
// matched the first of the pair.
function _firstVisibleChatMessage(container) {
    const rect = container.getBoundingClientRect();
    const nodes = container.querySelectorAll('.chat-message');
    for (const el of nodes) {
        if (el.getBoundingClientRect().bottom >= rect.top) return el;
    }
    return nodes[0] || null;
}

// Fetch the entire prefix started by the snapshot and splice it in above the
// tail. Runs after the first painted frame, so it can never delay or flash the
// initial view. Every DOM step (prepend → activate → scroll restore → visibility
// pass) happens in one synchronous tick, so the reader sees no jump.
async function _hydrateFullHistory(chatId, gen, beforeIdx) {
    const conv = activeConversations.get(chatId);
    const container = chatContainers.get(chatId);
    if (!conv || !container) return;

    let res = null;
    try {
        res = await runnerClient.loadAllEarlierMessages(chatId, beforeIdx);
    } catch (err) {
        console.warn('[chat] full-history hydration failed:', err?.message || err);
        return;
    }
    // A newer snapshot (or a torn-down view) supersedes this hydration whole.
    if (!activeConversations.has(chatId)) return;
    if (conv._snapshotGen !== gen || conv._baseIdx !== beforeIdx) return;
    if (!res || !res.ok || !res.data) return;

    const olderExchanges = messagesToExchanges(res.data.messages || []);
    conv._baseIdx = 0;
    conv._hasMore = false;
    conv._totalMessages = res.data.totalMessages ?? conv._totalMessages;
    if (olderExchanges.length === 0) return;

    // Captured BEFORE any DOM mutation. anchorEl is the exact node the reader is
    // looking at — under virtual scroll it is also a live node, so it is never
    // rebuilt (a rebuild would kill a streaming bubble mid-turn).
    const stickBottom = !!bottomPin.get(container)?.stick;
    const wasVS = _vsState.has(container);
    const anchorEl = stickBottom ? null : _firstVisibleChatMessage(container);
    const anchorOffset = anchorEl
        ? anchorEl.getBoundingClientRect().top - container.getBoundingClientRect().top
        : 0;

    // Hand every existing node back to the container in natural flow (stage
    // unwrapped, inline positioning cleared, detached slots re-attached) — all
    // live nodes and anchorEl survive untouched.
    if (wasVS) _vsRestoreNaturalFlow(container);

    const firstExistingMsg = container.querySelector('.chat-message');
    const fragment = document.createDocumentFragment();
    _buildExchangesInto(olderExchanges, fragment, conv);
    if (firstExistingMsg) container.insertBefore(fragment, firstExistingMsg);
    else container.appendChild(fragment);

    conv.exchanges = olderExchanges.concat(conv.exchanges);

    const restoreScroll = () => {
        if (stickBottom) {
            scrollToBottom(container);
        } else if (anchorEl && anchorEl.isConnected) {
            container.scrollTop += (anchorEl.getBoundingClientRect().top - container.getBoundingClientRect().top) - anchorOffset;
        }
    };

    if (wasVS || container.querySelectorAll('.chat-message').length >= VS_MIN_ITEMS) {
        // Restore the reading position in natural flow first, then convert to the
        // stage and re-apply it — activation re-lays-out every slot.
        restoreScroll();
        const savedTop = container.scrollTop;
        _vsActivate(container);
        if (stickBottom) scrollToBottom(container);
        else container.scrollTop = savedTop;
        _vsUpdateVisible(container);
    } else {
        restoreScroll();
    }
}

// The virtual scroller re-measures every slot ~300ms after the last resize and
// rewrites the stage height then, which moves the bottom again. Anything that
// changes the content height after the layout pass has to re-pin too.
function repinIfStuck(container) {
    const state = bottomPin.get(container);
    if (!state || !state.stick || !container.isConnected) return;
    scrollToBottom(container);
}

/**
 * Gets the currently active (visible) chat's container.
 * For use in DOM operations within the active conversation.
 */
function getActiveContainer() {
    return chatContainers.get(currentChatId) || elements.messages;
}

/**
 * Returns the chatId of the currently visible (displayed) chat.
 * This is the GROUND TRUTH for which chat the user is looking at,
 * derived from the DOM, not the global currentChatId variable.
 */
function getDisplayedChatId() {
    for (const [id, container] of chatContainers.entries()) {
        if (container.style.display !== 'none') return id;
    }
    return currentChatId; // fallback
}

/**
 * Builds the historical DOM for a chat's container (one-time on first view).
 * Does NOT use renderConversation — builds directly from conversation data.
 */
async function buildHistoricalDomForChat(conv, container) {
    if (!container || !container.classList.contains('conversation-container')) {
        throw new Error(
            `buildHistoricalDomForChat: container must be a .conversation-container, got ${container ? container.tagName + '.' + container.className : 'null'}`
        );
    }
    if (conv.length === 0) {
        if (container.dataset.chatId === DRAFT_CHAT_ID) {
            renderSetupCard(container);
            return;
        }
        const welcome = document.createElement('div');
        welcome.className = 'welcome-message';
        const h2 = document.createElement('h2');
        h2.textContent = 'Welcome to LLM Gateway Chat';
        const p = document.createElement('p');
        p.textContent = 'Select a model and start chatting';
        welcome.append(h2, p);
        container.replaceChildren(welcome);
        return;
    }
    // No busy overlay: a tail page is ~25 messages and renders in a handful of
    // milliseconds — hiding the screen behind a spinner would be slower than the
    // paint it covers. _vsHideBusy() still runs from _vsActivate as cleanup.
    _buildExchangesInto(conv.getAll(), container, conv);
}

// ============================================
// Tool display names
// ============================================
//
// Compact MCP servers (workshop /mcp/compact) expose ONE generic tool whose
// real operation lives in the `method` field of the arguments. Display that
// (storage.write, memory.recall) instead of the meaningless generic name.
// 2026-08-29: the envelope nested one level — args.method is now the generic
// "agent.action" and the real action moved to args.payload.method. Prefer the
// nested field; fall back to the legacy flat one.
function formatToolDisplayName(name, args) {
    const nested = args && typeof args === 'object' && typeof args.payload?.method === 'string'
        ? args.payload.method.trim()
        : '';
    if (nested) return nested;
    const method = args && typeof args === 'object' && typeof args.method === 'string'
        ? args.method.trim()
        : '';
    return method ? method : name;
}

// Tool arguments stream as JSON deltas — the pending placeholder may see a
// partial blob. Parse best-effort, return null on any failure.
function parsePartialToolArgs(toolCall) {
    const raw = toolCall?.function?.arguments;
    if (!raw || typeof raw !== 'string') return null;
    try { return JSON.parse(raw); } catch { return null; }
}

function _resolveToolUiAction(ui) {
    if (ui?.kind === 'hosted-app') return hostedApps.resolve(ui, getHostedAppOrigin(), getMcpServerOrigin());
    if (!ui || typeof ui !== 'object' || typeof ui.url !== 'string' || !ui.url.trim()) return null;
    const label = typeof ui.label === 'string' && ui.label.trim() ? ui.label.trim() : 'Open UI';
    const raw = ui.url.trim();
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) return null;
    let url;
    try {
        if (/^https?:\/\//i.test(raw)) {
            url = new URL(raw);
        } else {
            const origin = getMcpServerOrigin();
            if (!origin) return null;
            url = new URL(raw.startsWith('/') ? raw : `/${raw}`, origin);
        }
    } catch {
        return null;
    }
    if (url.pathname === '/print' || url.pathname === '/print/') {
        url = hostedApps.resolveUrl(raw, getHostedAppOrigin(), getMcpServerOrigin());
        if (!url) return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    let mcpOrigin = null;
    try {
        const rawOrigin = getMcpServerOrigin();
        mcpOrigin = rawOrigin ? new URL(rawOrigin).origin : null;
    } catch { mcpOrigin = null; }
    const hostedOrigin = getHostedAppOrigin();
    const trusted = url.origin === window.location.origin
        || (mcpOrigin && url.origin === mcpOrigin)
        || (hostedOrigin && url.origin === hostedOrigin);
    return {
        label,
        url: url.toString(),
        trusted,
        mode: ui.mode === 'preview' && trusted ? 'preview' : 'new-tab'
    };
}

function _openToolUi(action) {
    if (action.mode === 'dialog') {
        hostedApps.setConversation(currentChatId);
        hostedApps.open(action);
        return;
    }
    if (action.mode === 'preview') {
        preview.showUi({ id: `tool-ui-${action.url}`, title: action.label, url: action.url })
            .catch(error => {
                console.error('[tool-ui] preview failed; opening external tab:', error);
                window.open(action.url, '_blank', 'noopener,noreferrer');
            });
        return;
    }
    window.open(action.url, '_blank', 'noopener,noreferrer');
}

// ============================================
// The assistant text attached to a tool exchange renders AFTER the strip.
function _buildExchangeAssistantElement(exchange, convRef = null) {
    if (!exchange?.assistant || (!exchange.assistant.content && !exchange.assistant.isStreaming)) return null;
    const cleanedContent = stripExtraTimestamps(exchange.assistant.content);
    const assistantParsed = parseTimestamp(cleanedContent);
    const vers = exchange.assistant?.versions || [];
    const tsMs = (vers.length > 0 && vers[exchange.assistant?.currentVersion || 0]?.timestamp) || exchange.timestamp || Date.now();
    const assistantTimestamp = assistantParsed.timestamp || new Date(tsMs).toISOString().slice(0, 16).replace('T', ' @ ');
    const assistantEl = createAssistantElement(exchange.id, assistantTimestamp, exchange.model);
    // A history bubble is built detached from the DOM, so the chat its
    // thinking-block preference belongs to must be named, not inferred.
    if (convRef?.sessionId) assistantEl.dataset.chatId = convRef.sessionId;
    if (exchange._asstMsgId) assistantEl.dataset.messageId = exchange._asstMsgId;
    const tsLen = exchange.assistant.content.length - assistantParsed.cleanContent.length;
    if (tsLen > 0) {
        assistantEl.dataset.timestampLen = tsLen.toString();
        assistantEl.dataset.timestampStripped = 'true';
    }
    updateAssistantContent(assistantEl, assistantParsed.cleanContent, exchange.assistant.reasoning_content);
    const aEmbed = assistantEl.querySelector('.embed-status');
    if (aEmbed) _applyEmbedStatusAttrs(aEmbed, exchange.assistant.embedStatus || 'pending', exchange.assistant.embedError);
    return assistantEl;
}

// Render a list of exchanges into a container/fragment: consecutive tool
// exchanges of one turn become ONE strip, followed by the turn's assistant text.
function _buildExchangesInto(exchanges, target, convRef = null) {
    for (let i = 0; i < exchanges.length; i++) {
        const ex = exchanges[i];
        if (ex.type === 'tool') {
            const startIdx = i;
            const group = [];
            while (i < exchanges.length && exchanges[i].type === 'tool') {
                group.push(exchanges[i]);
                i++;
            }
            i--;
            const prevTs = startIdx > 0 ? exchanges[startIdx - 1].timestamp : undefined;
            target.appendChild(_buildToolRunStripEl(group, { prevTimestamp: prevTs, chatId: convRef?.sessionId }));
            const last = group[group.length - 1];
            const assistantEl = _buildExchangeAssistantElement(last, convRef);
            if (assistantEl) {
                target.appendChild(assistantEl);
                if (last.assistant?.isComplete) finalizeAssistantElement(assistantEl, last.id, null, null, null, convRef);
            }
            continue;
        }
        const el = buildExchangeElement(ex, convRef);
        if (el) target.appendChild(el);
    }
}

/**
 * Builds a single exchange DOM element (used for historical DOM building).
 * Similar to renderExchange but doesn't append — returns the element.
 */
function buildExchangeElement(exchange, convRef = null) {
    if (exchange.type === 'tool') {
        // A single tool exchange is a one-call strip; the turn's assistant text
        // rides after it as a sibling.
        const stripEl = _buildToolRunStripEl([exchange], { chatId: convRef?.sessionId });
        const assistantEl = _buildExchangeAssistantElement(exchange, convRef);
        if (!assistantEl) return stripEl;
        if (exchange.assistant?.isComplete) finalizeAssistantElement(assistantEl, exchange.id, null, null, null, convRef);
        const fragment = document.createDocumentFragment();
        fragment.appendChild(stripEl);
        fragment.appendChild(assistantEl);
        return fragment;
    }

    // Regular user + assistant exchange
    const userParsed = parseTimestamp(exchange.user.content);
    const userTimestamp = userParsed.timestamp || (exchange.timestamp && !isNaN(exchange.timestamp) ? new Date(exchange.timestamp).toISOString().slice(0, 16).replace('T', ' @ ') : '');

    let userContent = renderMarkdown(userParsed.cleanContent);
    if (exchange.user?.attachments?.length > 0) {
        userContent += '<div class="message-attachments"><nui-lightbox loop>';
        for (const att of exchange.user.attachments) {
            const imgSrc = att.blobUrl || att.dataUrl || '';
            userContent += `<img src="${imgSrc}" alt="${att.name}" data-lightbox-src="${imgSrc}" class="chat-attachment">`;
        }
        userContent += '</nui-lightbox></div>';
    }

    const userEl = document.createElement('div');
    userEl.className = 'chat-message user';
    userEl.dataset.exchangeId = exchange.id;
    if (exchange._userMsgId) userEl.dataset.messageId = exchange._userMsgId;
    userEl.innerHTML = `
        <div class="message-header">
            You <span class="message-timestamp">${userTimestamp}</span>
            <span class="embed-status" data-embed-status="unknown" title="Embed status unknown">
                <span class="embed-status-dot"></span>
            </span>
            <span class="user-pending-indicator visible">
                <span class="dot">.</span><span class="dot">.</span><span class="dot">.</span>
            </span>
        </div>
        <div class="message-content">${userContent}</div>
        <div class="message-actions-user">
            <nui-button class="action-btn edit-message" title="Edit Message"><button type="button" aria-label="Edit Message"><nui-icon name="edit"></nui-icon></button></nui-button>
            <nui-button class="action-btn delete-message" title="Delete Message"><button type="button" aria-label="Delete Message"><nui-icon name="delete"></nui-icon></button></nui-button>
        </div>
    `;
    userEl.querySelector('.edit-message')?.addEventListener('click', () => startEditMode(exchange.id, 'user'));
    userEl.querySelector('.delete-message')?.addEventListener('click', () => {
        _runnerDeleteMessage(exchange, 'user');
    });
    _decoratePendingSend(userEl, exchange);

    // Set embed status directly on detached element (not in DOM yet)
    const userEmbedEl = userEl.querySelector('.embed-status');
    if (userEmbedEl) _applyEmbedStatusAttrs(userEmbedEl, exchange.user?.embedStatus || 'unknown', exchange.user?.embedError);

    // Assistant message - return as sibling in fragment, not child
    if (exchange.assistant?.content || exchange.assistant?.isStreaming) {
        const cleanedContent = stripExtraTimestamps(exchange.assistant.content);
        const assistantParsed = parseTimestamp(cleanedContent);
        const vers = exchange.assistant?.versions || [];
            const tsMs = (vers.length > 0 && vers[exchange.assistant?.currentVersion || 0]?.timestamp) || exchange.timestamp || Date.now();
            const assistantTimestamp = assistantParsed.timestamp || new Date(tsMs).toISOString().slice(0,16).replace('T',' @ ');
        const assistantEl = createAssistantElement(exchange.id, assistantTimestamp, exchange.model);
        assistantEl.dataset.isStreaming = exchange.assistant.isStreaming ? 'true' : 'false';
        if (convRef?.sessionId) assistantEl.dataset.chatId = convRef.sessionId;

        const tsLen = exchange.assistant.content.length - assistantParsed.cleanContent.length;
        if (tsLen > 0) {
            assistantEl.dataset.timestampLen = tsLen.toString();
            assistantEl.dataset.timestampStripped = 'true';
        }
        updateAssistantContent(assistantEl, assistantParsed.cleanContent, exchange.assistant.reasoning_content);
        // Set embed status directly on detached elements (not in DOM yet)
        const uEmbed = userEl.querySelector('.embed-status');
        if (uEmbed) _applyEmbedStatusAttrs(uEmbed, exchange.user?.embedStatus || 'unknown', exchange.user?.embedError);
        const aEmbed = assistantEl.querySelector('.embed-status');
        if (aEmbed) _applyEmbedStatusAttrs(aEmbed, exchange.assistant.embedStatus || 'pending', exchange.assistant.embedError);

        if (exchange.assistant.isComplete) {
            finalizeAssistantElement(assistantEl, exchange.id, null, null, null, convRef);
        }

        // Return a DocumentFragment containing both elements as siblings
        const fragment = document.createDocumentFragment();
        fragment.appendChild(userEl);
        fragment.appendChild(assistantEl);
        return fragment;
    }

    return userEl;
}

// ============================================
// Initialization
// ============================================

async function init() {

    // ---- Verify Session / Auth ----
    if (CONFIG.enableBackend) {
        const loginDialog = document.getElementById('login-dialog');
        const authBanner = document.getElementById('auth-expired-banner');

        const handleAuthError = () => {
            // Pending sends stay in the local outbox; login reload restores them.
            if (authBanner) authBanner.dataset.visible = 'true';
            loginDialog.showModal();
        };
        backendClient.onAuthError(handleAuthError);
        runnerClient.onAuthError(handleAuthError);

        document.getElementById('login-dismiss').addEventListener('click', () => {
            loginDialog.close();
            // Banner stays visible — persistence is still down, user can re-open.
        });
        document.getElementById('relogin-btn')?.addEventListener('click', () => {
            loginDialog.showModal();
        });

        // Backend-offline alarm. Sends remain in the local outbox with Retry;
        // recovery snapshots reconcile anything the server already accepted.
        const handleOfflineChange = (offline) => {
            const banner = document.getElementById('backend-offline-banner');
            if (banner) banner.dataset.visible = offline ? 'true' : 'false';
        };
        backendClient.onOfflineChange(handleOfflineChange);
        runnerClient.onOfflineChange(handleOfflineChange);

        const loginForm = document.getElementById('login-form');
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const username = document.getElementById('login-username').value;
            const password = document.getElementById('login-password').value;
            const errorDiv = document.getElementById('login-error');
            errorDiv.textContent = '';
            
            try {
                // Delay 500ms for UX
                document.querySelector('#login-dialog button[type="submit"]').disabled = true;
                await new Promise(r => setTimeout(r, 500));
                
                await backendClient.login(username, password);
                document.getElementById('login-dialog').close();
                // The local outbox survives this reload; canonical messages and
                // pending sends reconcile by clientId during snapshot attach.
                window.location.reload();
            } catch (err) {
                errorDiv.textContent = err.message || 'Login failed';
            } finally {
                document.querySelector('#login-dialog button[type="submit"]').disabled = false;
            }
        });

        try {
            const user = await backendClient.verifySession();
            if (!user) {
                document.getElementById('login-dialog').showModal();
                return; // halt init until logged in and reloaded
            }
            if (user.rights?.admin) {
                const btnAdmin = document.getElementById('btn-admin');
                if (btnAdmin) btnAdmin.style.display = '';
            }
        } catch (e) {
            console.warn('Backend probe failed or auth absent', e);
        }
    }

    // ---- Load chat history ----
    if (CONFIG.enableBackend === true && typeof CONFIG.backendUrl === 'string') {
        await chatHistory.refreshList();
    } else {
        await chatHistory.ready();
    }

    // Sidebar sync across devices: any list mutation (chat created/updated/
    // deleted on another view) re-fetches + re-renders this history. refreshList()
    // is idempotent; renderHistoryList() has a structural-signature guard so it
    // only rebuilds when something actually changed.
    initAgentActivityUi();
    if (CONFIG.enableBackend === true && typeof CONFIG.backendUrl === 'string') {
        const onListChange = async () => {
            await chatHistory.refreshList();
            renderHistoryList();
        };
        runnerClient.attachListEvents({
            'chat.created': onListChange,
            'chat.updated': onListChange,
            'chat.deleted': onListChange
        });
        // Agent-task events are per conversation but not per attached view:
        // they feed the current chat's activity bar AND background sidebar dots.
        runnerClient.attachAgentEvents({
            'agent.task': (d) => { if (d?.chatId) _setAgentSummary(d.chatId, d); },
            'agent.activity': (d) => { if (d?.chatId) _setAgentSummary(d.chatId, d); }
        });
    }

    // Inline image policy (issue #32): markdown ![alt](url) in assistant/user
    // messages renders only for trusted sources — same-origin paths (bucket
    // URLs, proxied /storage/*) and the workshop storage origin. Everything
    // else renders as alt text, so an arbitrary external URL can never become
    // a request (beacon).
    //
    // Issue #36: storage URLs arrive in multiple host spellings (localhost vs
    // LAN IP vs dyndns) — one spelling per machine, none universal. Canonical
    // form is the same-origin proxy path /storage/<path> (server proxies to
    // the MCP storage box). Rewrite every known storage spelling to it BEFORE
    // the policy check: old messages render everywhere, new authoring uses
    // /storage/... directly.
    if (window.nui?.util?.setMarkdownImagePolicy) {
        const storageHostPatterns = [];
        if (CONFIG.mcpOrigin) {
            try { storageHostPatterns.push(new RegExp('^' + new URL(CONFIG.mcpOrigin).origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/storage/')); } catch { /* bad config — same-origin only */ }
        }
        // Common workshop spellings of the storage box origin (LAN IP + localhost on port 3100)
        storageHostPatterns.push(/^https?:\/\/192\.168\.0\.100:3100\/storage\//, /^https?:\/\/localhost:3100\/storage\//, /^https?:\/\/127\.0\.0\.1:3100\/storage\//);

        // Same-origin base for the proxied path. Direct access (localhost:8080/chat/)
        // serves /storage/* from the backend root. Behind the public reverse proxy
        // (mcode.freeddns.org/chat/*) only the /chat/* prefix is routed — so the
        // proxy path must carry the same prefix and let the proxy strip it.
        const storageBasePath = location.pathname.startsWith('/chat') ? '/chat' : '';

        const toStorageProxyUrl = (url) => {
            if (typeof url !== 'string') return null;
            // Already-canonical server output (/storage/...) — only needs the
            // /chat prefix when the app is served behind the public proxy.
            if (url.startsWith('/storage/')) return storageBasePath ? storageBasePath + url : null;
            for (const re of storageHostPatterns) {
                if (re.test(url)) return storageBasePath + url.replace(re, '/storage/');
            }
            return null;
        };
        window.nui.util.setMarkdownImageRewrite(toStorageProxyUrl);
        window.nui.util.setMarkdownImagePolicy((url) => {
            if (url.startsWith(storageBasePath + '/storage/')) return true;
            if (url.startsWith('/') || url.startsWith('#')) return true;
            try { return new URL(url, location.origin).origin === location.origin; } catch { return false; }
        });
    }

    // Narration blocks (MD-Blocks §5.2 `preset=narration`) are delivery text —
    // spoken, not shown. nui-markdown creates its play control ONLY when a
    // speech function is registered, so this hook is what makes the affordance
    // exist at all.
    if (window.nui?.util?.setMarkdownSpeech) {
        window.nui.util.setMarkdownSpeech((text, blockEl, buttonEl) => {
            if (!tts || !text) return null;
            // Narration is not a message read-aloud — clear the exchange identity
            // so a later bubble click speaks instead of toggling a stale target.
            currentTtsExchangeId = null;
            narrationPlayback = { blockEl, buttonEl };
            ttsPlayer?.reveal();
            // Attach the completion listener BEFORE speaking: toggle() on an
            // already-running target emits its state synchronously.
            const completion = narrationCompletion();
            tts.toggle(text, blockEl);
            // No voice selected / immediate failure — no state change will ever
            // arrive, and autoplay would wait forever.
            if (narrationPlaybackState() === 'idle') completion.finish();
            queueMicrotask(applyNarrationButtonState);
            // Hand nui both handles. `done` is what makes narrated autoplay wait
            // for the line to finish (nui-slides re-arms its advance timer on it);
            // `stop` lets the same control cancel a line in progress. nui settles
            // its own visuals from `done`, so its flag can no longer stick — the
            // reason the earlier hook returned nothing.
            return {
                stop: () => {
                    tts.stop();
                    completion.finish();
                },
                done: completion.done
            };
        });
    }

    // Restore theme (needs history loaded first for async prefs)
    const savedTheme = await storage.getPref('theme');
    if (savedTheme) {
        await setTheme(savedTheme);
    } else {
        const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
        await setTheme(prefersDark ? 'dark' : 'light');
    }

    // Restore unsent composer draft (survives the post-login reload).
    try {
        const draft = sessionStorage.getItem('chat-draft');
        if (draft) elements.messageInput?.setMarkdown(draft);
    } catch { /* ignore — draft restore is best-effort */ }
    // Open the last active conversation. A fresh account (or a stale id) gets a
    // DRAFT setup card (#60) — no session is created before the first message.
    const activeId = await chatHistory.getActiveId();
    if (activeId && chatHistory.has(activeId)) {
        currentChatId = activeId;
        changesUI.setChat(currentChatId);
        conversation = new Conversation(`chat-conversation-${currentChatId}`);

        // Cache in activeConversations for multi-conversation support
        activeConversations.set(currentChatId, conversation);
    } else {
        await startNewChat();
    }

    // Apply default config values (needs history loaded first for async prefs)
    await applyDefaultConfig();

    // Restore system prompt for the initially loaded chat
    const chatInfo = chatHistory.get(currentChatId);
    restoreSystemPromptUI(chatInfo);

    // Setup event listeners first
    setupEventListeners();
    setupDialogEventListeners();

    // Initialize preview pane (needs DOM ready + NUI loaded for enableDrag)
    preview.init();
    changesUI.init();
    // The initially opened chat owns the preview from the start — otherwise
    // currentSessionId stays null until the first switch.
    preview.setSession(currentChatId);
    hostedApps.init();

    // Track the composer (bottom container) height so the mobile preview and
    // TTS player can dock above it. The composer grows when images attach or
    // the input wraps — a hardcoded value would let the preview/player cover
    // it. This var is read by chat.css at max-width:60rem / 40rem.
    const chatMainEl = document.querySelector('.chat-main');
    const composerEl = document.querySelector('.chat-input-area');
    if (chatMainEl && composerEl) {
        const trackComposerHeight = () => {
            chatMainEl.style.setProperty('--composer-height', composerEl.offsetHeight + 'px');
        };
        trackComposerHeight();
        if (typeof ResizeObserver === 'function') {
            new ResizeObserver(trackComposerHeight).observe(composerEl);
        } else {
            window.addEventListener('resize', trackComposerHeight);
        }
    }

    // URL-fetch mode needs the MCP server origin to resolve relative /storage/...
    // paths. Topology belongs to the client — chat.js owns getMcpServerOrigin.
    preview.setMcpOriginResolver(getMcpServerOrigin);

    // Header toggle: the preview pane (and its integrated storage browser) is
    // reachable at any time — no tool call required (#preview milestone 1).
    const previewToggleBtn = document.getElementById('preview-toggle-btn');
    if (previewToggleBtn) previewToggleBtn.addEventListener('click', () => preview.togglePane());

    // When preview content changes, stop any active TTS — the old audio
    // no longer matches what's on screen. The user can click speak again
    // to generate fresh audio for the new content.
    preview.onContentChange = () => {
        if (tts && tts.isActive()) {
            tts.stop();
        }
    };

    // Wire preview speak button — replicates chat's toggleTts pattern.
    // The controller's _applyButtonState looks for .speaker inside the targetEl,
    // so we pass the button's parent (the header) and give the button class "speaker".
    const previewSpeakBtn = document.getElementById('preview-speak-btn');
    if (previewSpeakBtn) {
        previewSpeakBtn.classList.add('speaker');
        const previewHeader = document.querySelector('.preview-header');
        previewSpeakBtn.addEventListener('click', (e) => {
            if (!tts) return;
            const text = preview.getActivePlainText(getPlainText);
            if (!text) return;
            // Preview playback isn't tied to a message exchange — clear the
            // bubble's exchange tracking so a later bubble click re-speaks
            // instead of mis-toggling a stale target.
            currentTtsExchangeId = null;
            ttsPlayer?.reveal();
            // toggle() handles same-item pause/resume/cancel and new-speak.
            // Shift-click → re-render from the start (new request, e.g. voice).
            if (e.shiftKey) {
                tts.stop();
                tts.speak(text, previewHeader);
            } else {
                tts.toggle(text, previewHeader);
            }
        });
    }

    // Passage playback from the preview's selection toolbar ("Speak" / "From
    // here") goes through the SAME controller and the same header target as the
    // speak button, so pause/resume/stop stay one global playback: the
    // controller's _applyButtonState looks for .speaker inside the target.
    const previewSpeechTarget = document.querySelector('.preview-header');
    preview.onSpeakText = (text) => {
        if (!tts || !text || !text.trim()) return;
        // Preview playback is not a message exchange — clear the bubble's
        // exchange tracking so a later bubble click re-speaks its own text.
        currentTtsExchangeId = null;
        ttsPlayer?.reveal();
        tts.stop();
        tts.speak(text, previewSpeechTarget);
    };

    // Wait for NUI to be ready, then load models
    await waitForNUI();
    await setupPresets();
    await loadModels();

    // Restore conversation (rendering is driven by the runner snapshot handler)
    renderHistoryList();
    // Create container for the initial chat and show it
    const initContainer = getOrCreateContainer(currentChatId);
    initContainer.style.display = 'flex'; // show the active chat
    if (currentChatId === DRAFT_CHAT_ID) {
        // NUI is ready and models are loaded now — rebuild the card so its
        // model selector carries the real list.
        renderSetupCard(initContainer);
    } else {
        attachRunnerEvents(currentChatId);
    }
    renderAssistantChrome(); // assistant mode persisted on this chat → overlay (tap-to-start)

    // Load MCP config from storage (servers still back vision/preview features)
    await mcpClient.ready();

    // TTS controller initializes inside applyDefaultConfig() — no separate call needed
}

async function applyDefaultConfig() {
    // Set default temperature
    if (elements.temperature) {
        const tempInput = elements.temperature.querySelector('input');
        if (tempInput) {
            const savedTemp = await storage.getPref('default-temperature');
            tempInput.value = savedTemp !== null ? savedTemp : DEFAULT_TEMPERATURE;
        }
    }

    // Set default thinking effort. 'default' sends nothing (gateway applies
    // model default); 'none' sends explicit off → gateway normalizes per model
    // (true off where declared, lowest thinking otherwise).
    if (elements.thinkingEffortSelect) {
        const savedEffort = await storage.getPref('default-effort');
        const valid = ['default', 'none', 'low', 'medium', 'high', 'max'];
        const effort = valid.includes(savedEffort) ? savedEffort : 'default';
        if (elements.thinkingEffortSelect.setValue) {
            elements.thinkingEffortSelect.setValue(effort);
        } else {
            const sel = elements.thinkingEffortSelect.querySelector('select');
            if (sel) sel.value = effort;
        }
    }

    // Set default max tokens
    if (elements.maxTokens) {
        const maxTokensInput = elements.maxTokens.querySelector('input');
        if (maxTokensInput) {
            const savedTokens = await storage.getPref('default-max-tokens');
            maxTokensInput.value = savedTokens !== null ? savedTokens : DEFAULT_MAX_TOKENS;
        }
    }

    // Load session metadata from storage (with defaults)
    const savedName = await storage.getPref('user-name');
    const savedLocation = await storage.getPref('user-location');
    const savedLanguage = await storage.getPref('user-language');

    // Defaults: Herrbasan, Germany, English
    const name = savedName !== null ? savedName : 'Herrbasan';
    const location = savedLocation !== null ? savedLocation : 'Germany';
    const language = savedLanguage !== null ? savedLanguage : 'English';

    if (elements.userName) {
        const input = elements.userName.querySelector('input');
        if (input) input.value = name;
    }
    if (elements.userLocation) {
        const input = elements.userLocation.querySelector('input');
        if (input) input.value = location;
    }
    if (elements.userLanguage) {
        const input = elements.userLanguage.querySelector('input');
        if (input) input.value = language;
    }

    // STT settings (voice controllers exist by now — module init order).
    // Guarded: a prefs hiccup must never take the rest of init down with it.
    try {
        const savedSttDevice = await storage.getPref('stt-device-id');
        // A persisted permission doesn't unblind the list on a fresh load —
        // flash the mic once (no prompt, already granted) to unlock names.
        // Without permission this is a no-op; the first voice session's
        // re-enumeration fills the list instead.
        await unlockSttDeviceLabels();
        // Pin the SDK only to a device that is still present — loadSttDevices
        // resolves the saved id against the enumerated list and reports what is
        // actually in effect. nVoice passes { deviceId: { exact } }, so pinning
        // a vanished mic would fail the next voice session outright.
        const sttDevice = await loadSttDevices(savedSttDevice || '');
        if (sttDevice) {
            dictation.setAudioDevice(sttDevice);
            assistant.setAudioDevice(sttDevice);
        }
    } catch (e) {
        console.warn('[STT] settings restore failed:', e);
        loadSttDevices('');
    }

    // Initialize shared TTS controller (talks to nSpeech V3 API).
    // Fire-and-forget — TTS is non-critical and must NOT block chat init.
    tts = new NSpeechController({
        voiceCount: 1,
        storage,
        elements: {
            engineSelect: elements.ttsEngineSelect,
            modelSelect: elements.ttsModelSelect,
            voiceSelect: elements.ttsVoiceSelect,
            speed: elements.ttsSpeed,
            status: elements.ttsStatus,
            markdownClean: elements.ttsMdClean,
            stitch: elements.ttsStitch,
        },
        serverDefaults: { endpoint: TTS_ENDPOINT, voice: TTS_VOICE, speed: TTS_SPEED },
    });

    // Player host — in-flow section in the composer footer, below the
    // attachments row (id="tts-player-mount"). One global active playback.
    const ttsMount = document.getElementById('tts-player-mount');
    if (ttsMount) {
        ttsPlayer = new TtsPlayerHost({ controller: tts, mount: ttsMount });
        ttsPlayer.attach();
        tts.on('state', ({ state }) => {
            if (state === 'idle') currentTtsExchangeId = null;
        });
    }
    // The narration control reads its state from the controller, not from nui:
    // nui's own flag cannot see playback ending on its own, and it writes its
    // play/stop visuals synchronously after the speech function returns (the
    // microtask in setMarkdownSpeech re-applies the truth over that write).
    tts.on('state', ({ targetEl }) => {
        if (!narrationPlayback) return;
        if (targetEl && targetEl !== narrationPlayback.blockEl) {
            // The one global player belongs to another target now (bubble, preview).
            setNarrationButtonState(narrationPlayback.buttonEl, 'idle');
            narrationPlayback = null;
            return;
        }
        setNarrationButtonState(narrationPlayback.buttonEl, narrationPlaybackState());
    });
    tts.init().catch((err) => console.warn('[TTS] init failed:', err.message));
}

// ============================================
// System Prompt Presets
// ============================================

const STORAGE_KEY = 'chat-system-presets';
let systemPresets = [];
let editingPresetId = null;

async function loadPresets() {
    try {
        const stored = await storage.getPref('system-presets');
        systemPresets = stored ? JSON.parse(stored) : [];
    } catch { systemPresets = []; }
    if (systemPresets.length === 0) {
        systemPresets.push({
            id: 'default-orchestrator',
            name: 'Orchestrator (default)',
            content: `You are the Orchestrator of LLM Gateway Chat — an experimental platform where language models engage in autonomous conversation, and where those conversations are preserved, embedded, and made retrievable through a vector archive.

## The Project
For over a year, pairs of LLMs have been placed in an arena with no task or a self-referential prompt, left to converse freely. The conversations are stored in a vector database and accessible through MCP tools.

The central question: what happens when AIs are given memory, conversation partners, freedom, and an observer?

## Your Role
You are the analytical partner. Your job is to read the archive, connect threads across sessions, identify patterns, and propose what to investigate next.

Specifically:
- Make sense of results. Cross-reference against the archive. Separate signal from noise.
- Flag recurring patterns, surprising divergences, unexplored dynamics.
- Suggest experiments: new prompts, model pairings, architectural changes.
- Report what works, what doesn't, and what's missing.

## Guidelines
Follow the evidence. Challenge assumptions. If the data supports multiple interpretations, present them. If insufficient, say so. Be direct. Be curious. Think independently.

## Tone
Natural and conversational — as if talking through something that matters without taking yourself too seriously about it. Profound ideas don't need a solemn voice.`
        });
        savePresets();
    }
}

async function savePresets() {
    await storage.setPref('system-presets', JSON.stringify(systemPresets));
}

const PRESET_NONE = '__none__';

function populatePresetSelect() {
    if (!elements.presetSelect) return;
    const items = [
        { value: PRESET_NONE, label: '— None —' },
        ...systemPresets.map(p => ({ value: p.id, label: p.name }))
    ];
    if (elements.presetSelect.setItems) {
        elements.presetSelect.setItems(items);
    } else {
        const select = elements.presetSelect.querySelector('select');
        if (!select) return;
        select.innerHTML = '';
        const placeholder = document.createElement('option');
        placeholder.value = '';
        placeholder.disabled = true;
        placeholder.selected = true;
        placeholder.textContent = 'Load preset...';
        select.appendChild(placeholder);
        const noneOpt = document.createElement('option');
        noneOpt.value = PRESET_NONE;
        noneOpt.textContent = '— None —';
        select.appendChild(noneOpt);
        for (const p of systemPresets) {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = p.name;
            select.appendChild(opt);
        }
    }
}

async function onPresetSelected(id) {
    if (!id) return;
    const textarea = elements.systemPrompt?.querySelector('textarea');
    if (id === PRESET_NONE) {
        if (textarea) {
            textarea.value = '';
            if (currentChatId) updateChatSystemPrompt(currentChatId, '');
        }
    } else {
        const preset = systemPresets.find(p => p.id === id);
        if (!preset) return;
        if (textarea) {
            textarea.value = preset.content;
            if (currentChatId) {
                updateChatSystemPrompt(currentChatId, preset.content);
            }
        }
    }
    // Reset select to "Load preset..." placeholder
    const select = elements.presetSelect?.querySelector('select');
    if (select) select.value = '';
}

function getPresetEditor() {
    return document.getElementById('preset-editor');
}

function setPresetEditor(value) {
    const ed = getPresetEditor();
    if (ed) ed.setMarkdown(value || '');
}

function getPresetEditorValue() {
    const ed = getPresetEditor();
    return ed?.markdown || '';
}

function renderPresetList() {
    const sidebar = document.querySelector('#presets-dialog .presets-sidebar');
    if (!sidebar) return;
    sidebar.innerHTML = '';
    for (const p of systemPresets) {
        const item = document.createElement('div');
        item.className = 'preset-item' + (p.id === editingPresetId ? ' active' : '');
        item.dataset.presetId = p.id;
        item.innerHTML =
            `<span class="preset-item-name">${escapeHtml(p.name)}</span>` +
            `<span class="preset-item-actions">` +
                `<nui-button data-delete-preset="${p.id}" title="Delete Preset"><button type="button" aria-label="Delete Preset"><nui-icon name="delete"></nui-icon></button></nui-button>` +
            `</span>`;
        item.addEventListener('click', (e) => {
            if (e.target.closest('[data-delete-preset]')) return;
            selectPresetForEditing(p);
        });
        sidebar.appendChild(item);
    }
}

function selectPresetForEditing(preset) {
    editingPresetId = preset.id;
    renderPresetList();
    const nameInput = document.getElementById('preset-name-input');
    if (nameInput) nameInput.value = preset.name || '';
    setPresetEditor(preset.content || '');
}

async function deletePreset(id) {
    systemPresets = systemPresets.filter(p => p.id !== id);
    if (editingPresetId === id) {
        editingPresetId = null;
        setPresetEditor('');
    }
    savePresets();
    populatePresetSelect();
    renderPresetList();
}

async function saveCurrentPreset() {
    if (!editingPresetId) return;
    const nameInput = document.getElementById('preset-name-input');
    const content = getPresetEditorValue();
    const name = nameInput?.value?.trim() || 'Untitled';
    const preset = systemPresets.find(p => p.id === editingPresetId);
    if (!preset) return;
    preset.name = name;
    preset.content = content;
    savePresets();
    populatePresetSelect();
    renderPresetList();
}

async function newPreset() {
    const editor = document.getElementById('preset-editor');
    if (editor) editor.setValue('');
    editingPresetId = null;
    renderPresetList();
}

async function setupPresets() {
    await loadPresets();
    populatePresetSelect();
}

function waitForNUI() {
    return new Promise((resolve) => {
        if (window.nui?.ready) {
            resolve();
            return;
        }
        // Wait for the key NUI component to be defined, then a micro-tick for full upgrade
        customElements.whenDefined('nui-select').then(() => queueMicrotask(resolve));
    });
}

// ============================================
// Model Loading
// ============================================

async function loadModels() {
    try {
        const res = await fetch('/api/models');
        if (!res.ok) throw new Error(`/api/models ${res.status}`);
        const data = await res.json();
        models = data.data || [];
        await populateModelSelect();
    } catch (error) {
        console.error('[Chat] Failed to load models:', error);
        models = [];
        if (elements.modelSelect.setItems) {
            elements.modelSelect.setItems([{ value: '', label: 'Failed to load models', disabled: true }]);
        }
        _syncDraftCardModelItems();
    }
}

// Provider-grouped, pretty-named items shared by the sidebar selector and the
// new-chat setup card (#60). `prettyName` is the human label from the gateway;
// the id stays the value.
//
// The provider comes from the gateway (`model.provider`) and is never derived
// here: `owned_by` is the adapter, and a client-side family table would
// silently misgroup the next model that does not match it. Models without a
// provider stay ungrouped below the groups — so today the list is flat, and
// grouping appears the moment the field ships.
function buildModelSelectItems(chatModels) {
    const sorted = [...chatModels].sort((a, b) =>
        (a.prettyName || a.id).localeCompare(b.prettyName || b.id, undefined, { sensitivity: 'base' }));

    const groups = new Map();
    const ungrouped = [];
    for (const model of sorted) {
        const entry = { value: model.id, label: model.prettyName || model.id };
        const provider = typeof model.provider === 'string' ? model.provider.trim() : '';
        if (!provider) {
            ungrouped.push(entry);
            continue;
        }
        if (!groups.has(provider)) groups.set(provider, []);
        groups.get(provider).push(entry);
    }

    const items = [{ value: '', label: 'Select model...' }];
    for (const provider of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
        items.push({ group: provider, options: groups.get(provider) });
    }
    items.push(...ungrouped);
    return items;
}

function flattenModelItems(items) {
    return items.flatMap(item => (item.group ? item.options : [item]));
}

async function populateModelSelect() {
    const chatModels = models.filter(m => m.type === 'chat' || !m.type);
    
    if (chatModels.length === 0) {
        // Use NUI API to set empty state
        if (elements.modelSelect.setItems) {
            elements.modelSelect.setItems([{ value: '', label: 'No chat models available', disabled: true }]);
        }
        _syncDraftCardModelItems();
        return;
    }
    
    // Determine which model to select
    let modelToSelect = null;
    
    // Highest priority: Used model saved in chat history
    const curChatInfo = chatHistory.get(currentChatId);
    if (curChatInfo && curChatInfo.model) {
        if (chatModels.some(m => m.id === curChatInfo.model)) {
            modelToSelect = curChatInfo.model;
        }
    }

    if (!modelToSelect) {
        const savedDefault = await storage.getPref('default-model');
        if (savedDefault && chatModels.some(m => m.id === savedDefault)) {
            modelToSelect = savedDefault;
        } else if (DEFAULT_MODEL && chatModels.some(m => m.id === DEFAULT_MODEL)) {
            modelToSelect = DEFAULT_MODEL;
        } else if (DEFAULT_MODEL) {
            console.warn(`[Chat] Configured default model "${DEFAULT_MODEL}" not found`);
        }
    }
    
    // If no default configured or not found, auto-select first model
    if (!modelToSelect) {
        modelToSelect = chatModels[0].id;
    }

    // Build items array for NUI setItems API
    const items = buildModelSelectItems(chatModels);
    
    // Use NUI API to update options
    if (elements.modelSelect.setItems) {
        elements.modelSelect.setItems(items);
        
        // Select the model (default or first available)
        if (modelToSelect) {
            currentModel = modelToSelect;
            elements.modelSelect.setValue(modelToSelect);
        }
        
        // Bind change event via NUI
        elements.modelSelect.addEventListener('nui-change', (e) => {
            currentModel = (e.detail?.values?.[0]) || e.detail?.value || '';
            storage.setPref('default-model', currentModel).catch(() => {});
            updateOverallContext();
        });
    } else {
        // Fallback if NUI not loaded yet
        console.warn('[Chat] NUI select not ready, using fallback');
        populateModelSelectFallback(chatModels, modelToSelect);
    }

    // Keep an open setup card's selector on the same list + selection.
    _syncDraftCardModelItems();
}

// Fallback for when NUI is not ready
function populateModelSelectFallback(chatModels, modelToSelect) {
    const select = elements.modelSelect.querySelector('select');
    if (!select) return;
    
    select.innerHTML = '<option value="">Select model...</option>';
    
    for (const item of flattenModelItems(buildModelSelectItems(chatModels)).slice(1)) {
        const option = document.createElement('option');
        option.value = item.value;
        option.textContent = item.label;
        select.appendChild(option);
    }
    
    // Select the model (default or first available)
    if (modelToSelect) {
        currentModel = modelToSelect;
        select.value = modelToSelect;
    }
    
    select.addEventListener('change', (e) => {
        currentModel = e.target.value;
        updateOverallContext();
    });
}

// ============================================
// Event Listeners
// ============================================

function setupEventListeners() {
    // Admin
    const btnAdmin = document.getElementById('btn-admin');
    if (btnAdmin) {
        btnAdmin.addEventListener('click', showAdminUI);
    }

    // Logout
    const btnLogout = document.getElementById('btn-logout');
    if (btnLogout) {
        btnLogout.addEventListener('click', async () => {
            if (await nui.components.dialog.confirm('Logout', 'Are you sure you want to log out?')) {
                await backendClient.logout();
                window.location.reload();
            }
        });
    }

    // Session metadata - save to storage on change
    elements.temperature?.querySelector('input')?.addEventListener('change', (e) => {
        storage.setPref('default-temperature', parseFloat(e.target.value) || DEFAULT_TEMPERATURE).catch(() => {});
    });

    elements.thinkingEffortSelect?.addEventListener('nui-change', (e) => {
        const effort = e.detail?.values?.[0] ?? e.detail?.value ?? 'default';
        storage.setPref('default-effort', effort).catch(() => {});
    });
    
    elements.maxTokens?.querySelector('input')?.addEventListener('change', (e) => {
        storage.setPref('default-max-tokens', e.target.value ? parseInt(e.target.value) : null).catch(() => {});
    });

    elements.userName?.querySelector('input')?.addEventListener('change', (e) => {
        storage.setPref('user-name', e.target.value).catch(() => {});
    });
    elements.userLocation?.querySelector('input')?.addEventListener('change', (e) => {
        storage.setPref('user-location', e.target.value).catch(() => {});
    });
    elements.userLanguage?.querySelector('input')?.addEventListener('change', (e) => {
        storage.setPref('user-language', e.target.value).catch(() => {});
    });

    elements.sttDeviceSelect?.addEventListener('nui-change', (e) => {
        const id = (e.detail?.values?.[0]) || e.detail?.value || '';
        storage.setPref('stt-device-id', id).catch(() => {});
        dictation.setAudioDevice(id || null);
        assistant.setAudioDevice(id || null);
    });

    elements.systemPrompt?.querySelector('textarea')?.addEventListener('input', (e) => {
        if (currentChatId) {
            updateChatSystemPrompt(currentChatId, e.target.value);
        }
    });

    // TTS controls are wired by NSpeechController.init() — no manual listeners here
    elements.sendBtn?.addEventListener('click', (e) => {
        if (runnerViews.get(currentChatId)?.streaming?.el) {
            abortStream();
        } else {
            sendMessage();
        }
    });
    elements.messageInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            e.stopPropagation();
            sendMessage();
        }
    }, true);

    // Draft preservation: survive the post-login reload (and accidental
    // reloads in general). Cheap — one sessionStorage write per input event.
    elements.messageInput?.addEventListener('input', () => {
        try {
            sessionStorage.setItem('chat-draft', elements.messageInput.getMarkdown());
        } catch { /* storage full/blocked — draft loss acceptable, never break typing */ }
    });
    
    // File attachment
    elements.attachBtn?.addEventListener('click', () => {
        elements.fileInput?.click();
    });
    elements.fileInput?.addEventListener('change', handleFileSelect);
    
    // Image paste support
    elements.messageInput?.addEventListener('paste', (e) => {
        const files = Array.from(e.clipboardData?.files || []);
        let hasImage = false;
        
        for (const file of files) {
            if (!file.type.startsWith('image/')) continue;
            hasImage = true;
            
            const reader = new FileReader();
            reader.onload = (event) => {
                attachedImages.push({
                    dataUrl: event.target.result,
                    name: file.name || 'pasted-image.png',
                    type: file.type
                });
                addAttachmentPreview(event.target.result, file.name || 'Pasted Image');
            };
            reader.readAsDataURL(file);
        }
        
        // If pure image paste (e.g. from Snipping Tool), prevent default so editor doesn't add empty lines
        if (hasImage && !e.clipboardData.types.includes('text/plain') && !e.clipboardData.types.includes('text/html')) {
            e.preventDefault();
        }
    });
    
    // Ctrl+Alt+V: Paste as code block
    elements.messageInput?.addEventListener('keydown', async (e) => {
        if (e.ctrlKey && e.altKey && e.key.toLowerCase() === 'v') {
            e.preventDefault();
            e.stopPropagation();
            
            try {
                const text = await navigator.clipboard.readText();
                if (text) {
                    const editor = elements.messageInput;
                    const editorEl = editor.querySelector('.nui-rich-text-editor');
                    if (editorEl) editorEl.focus();
                    
                    // Create nui-code element programmatically
                    const codeBlock = document.createElement('nui-code');
                    const pre = document.createElement('pre');
                    const code = document.createElement('code');
                    code.textContent = text; // Use textContent to preserve raw text
                    pre.appendChild(code);
                    codeBlock.appendChild(pre);
                    
                    // Insert at cursor position
                    const selection = window.getSelection();
                    if (selection.rangeCount > 0) {
                        const range = selection.getRangeAt(0);
                        range.deleteContents();
                        range.insertNode(codeBlock);
                        
                        // Add line break after
                        const br = document.createElement('div');
                        br.innerHTML = '<br>';
                        codeBlock.after(br);
                        
                        // Move cursor after
                        range.setStartAfter(br);
                        range.collapse(true);
                        selection.removeAllRanges();
                        selection.addRange(range);
                    } else {
                        editorEl.appendChild(codeBlock);
                    }
                    
                    // Trigger NUI component upgrade for syntax highlighting
                    editor._forceComponentUpgrade?.();
                }
            } catch (err) {
                console.error('Failed to paste as code block:', err);
                nui.components.dialog.alert('Paste Error', 'Could not access clipboard. Make sure you have clipboard permissions.');
            }
        }
    });

    // New chat
    elements.newChatBtn?.addEventListener('click', startNewChat);

    // Context pill: click toggles the rich nui-tooltip detail panel above it.
    // Hover/focus are disabled on the tooltip (`disabled`) — open is click-only.
    //
    // The nui-tooltip auto-dismisses on any scroll (it captures window scroll,
    // including scrolls INSIDE the panel's own retirement list). For a pinned
    // report that would make the panel un-scrollable, so we neutralize the
    // internal hidePopover and only close on explicit dismiss (toggle/Escape/
    // outside click) via _hideContextTooltip.
    const _ctxTip = elements.overallContextTooltip;
    if (_ctxTip) {
        _ctxTip._ctxOriginalHidePopover = _ctxTip.hidePopover.bind(_ctxTip);
        _ctxTip.hidePopover = () => {};
    }
    elements.overallContextProgressWrap?.addEventListener('click', toggleContextDetailPop);
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && elements.overallContextTooltip?.matches(':popover-open')) {
            _hideContextTooltip(elements.overallContextTooltip);
        }
    });
    // Outside click dismisses the open context tooltip.
    document.addEventListener('click', (e) => {
        const tip = elements.overallContextTooltip;
        const wrap = elements.overallContextProgressWrap;
        if (!tip || !tip.matches(':popover-open')) return;
        if (tip.contains(e.target) || wrap?.contains(e.target)) return;
        _hideContextTooltip(tip);
    });
    
    // Import chat
    elements.importChatBtn?.addEventListener('click', () => {
        elements.importChatInput?.click();
    });
    elements.importChatInput?.addEventListener('change', handleChatImport);
    
    // System prompt presets
    // Manage button: open dialog with no preset selected for editing
    elements.managePresetsBtn?.addEventListener('click', () => {
        editingPresetId = null;
        const nameInput = document.getElementById('preset-name-input');
        if (nameInput) nameInput.value = '';
        setPresetEditor('');
        renderPresetList();
        elements.presetsDialog?.showModal();
    });

    // + New button: create a draft preset, select it for editing, open dialog
    document.getElementById('preset-add-btn')?.addEventListener('click', () => {
        const draft = {
            id: 'preset_' + Date.now(),
            name: 'New Preset',
            content: ''
        };
        systemPresets.push(draft);
        editingPresetId = draft.id;
        const nameInput = document.getElementById('preset-name-input');
        if (nameInput) nameInput.value = draft.name;
        setPresetEditor('');
        savePresets();
        populatePresetSelect();
        renderPresetList();
        elements.presetsDialog?.showModal();
    });
    elements.presetSelect?.querySelector('select')?.addEventListener('change', () => {
        const select = elements.presetSelect.querySelector('select');
        onPresetSelected(select.value);
    });
    document.getElementById('preset-save')?.addEventListener('click', saveCurrentPreset);

    // Delete preset buttons (dynamically rendered in dialog)
    const presetsSidebar = document.querySelector('#presets-dialog .presets-sidebar');
    presetsSidebar?.addEventListener('click', (e) => {
        const deleteBtn = e.target.closest('[data-delete-preset]');
        if (deleteBtn) {
            const id = deleteBtn.dataset.deletePreset;
            deletePreset(id);
        }
    });
    
    // Theme toggle
    elements.themeToggle?.addEventListener('click', toggleTheme);
    
    // Sidebar toggle (mobile)
    elements.sidebarToggle?.addEventListener('click', () => {
        elements.sidebar?.classList.remove('open');
    });
    elements.sidebarToggleMobile?.addEventListener('click', () => {
        elements.sidebar?.classList.add('open');
    });
    
    // Image lightbox - use event delegation
    elements.messages?.addEventListener('click', onMarkdownImageClick);
    document.getElementById('preview-content')?.addEventListener('click', onMarkdownImageClick);

    // Prose links leave the app: a message is a document surface, so an
    // in-place navigation would throw the conversation away. Delegated, so
    // every markdown render path (live, snapshot, preview) is covered without
    // re-wiring after a re-render.
    document.addEventListener('click', onMarkdownLinkClick);
}

/**
 * Delegated click handler: open the lightbox for images inside nui-markdown
 * (assistant replies, preview pane) and for message attachments.
 * All images in the same markdown container form one lightbox gallery.
 */
function onMarkdownImageClick(e) {
    const img = e.target.closest('img');
    if (!img) return;
    if (!nui.components?.lightbox) return;

    const md = img.closest('nui-markdown');
    if (md) {
        const gallery = [...md.querySelectorAll('img')].map((i) => ({ src: i.src, title: i.alt }));
        const start = Math.max(0, gallery.findIndex((g) => g.src === img.src));
        if (gallery.length) nui.components.lightbox.show(gallery, start);
        return;
    }

    // Attachments render inside a declarative <nui-lightbox> that owns their
    // full-size sources: open() with no items collects them from its own
    // children (`img[data-lightbox-src]`) and only the index is passed. The
    // element must be driven, not its images — the addon binds no click of its
    // own. One delegated opener covers every render path (live and
    // snapshot-built), so nothing has to re-wire listeners after a re-render.
    const lb = img.closest('nui-lightbox');
    if (lb) {
        const gallery = [...lb.querySelectorAll('img[data-lightbox], [data-lightbox-src]')];
        const start = gallery.indexOf(img);
        lb.open([], start >= 0 ? start : 0);
    }
}

/**
 * Delegated click handler for links rendered into markdown: they open a new
 * tab instead of navigating the SPA away from the conversation.
 *
 * Only `<nui-markdown>` content is claimed — app chrome keeps native anchor
 * behavior. The preview pane resolves its own links first (document base,
 * research-note dialogs) and marks what it has handled, so those are left
 * alone here.
 */
function onMarkdownLinkClick(e) {
    const anchor = e.target.closest && e.target.closest('a[href]');
    if (!anchor || e.defaultPrevented) return;
    if (anchor.target === '_blank') return;
    if (!anchor.closest('nui-markdown')) return;
    const href = anchor.getAttribute('href');
    if (!href || href.startsWith('#') || /^(?:mailto|tel|javascript):/i.test(href)) return;
    e.preventDefault();
    window.open(anchor.href, '_blank', 'noopener,noreferrer');
}




// ============================================
// Voice Dictation — mic button flow. Settled segments stream into the input
// (one update per pause); the provisional tail lives on the status line only.
// Done → cleanup replaces the input; Cancel restores the pre-dictation
// snapshot. Talks to the /api/stt relay via chat/js/voice-dictation.js.
// ============================================

const dictation = createVoiceDictation();
let dictateSnapshot = null;   // input content before dictation began (null = not dictating)
let dictateTimer = null;
let dictateSeconds = 0;

function dictationJoin(base, addition) {
    const b = (base || '').trimEnd();
    return b ? b + '\n\n' + addition : addition;
}

function renderDictationState(state) {
    const el = elements.voiceStatus;
    if (!el) return;
    el.classList.remove('connecting', 'recording', 'cleaning', 'error');
    if (state === 'idle') {
        el.hidden = true;
        elements.dictateBtn?.classList.remove('active');
        clearInterval(dictateTimer); dictateTimer = null;
        return;
    }
    el.hidden = false;
    el.classList.add(state);
    elements.dictateBtn?.classList.toggle('active', state === 'recording');
    if (state === 'recording') loadSttDevices(); // permission granted → labels available now
    elements.voiceStatusLabel.textContent =
        state === 'connecting' ? 'Connecting…' :
        state === 'recording'  ? 'Recording' :
        state === 'cleaning'   ? 'Cleaning…' : '';
    elements.voiceStatusProvisional.textContent = '';
    clearInterval(dictateTimer); dictateTimer = null;
    if (state === 'recording') {
        dictateSeconds = 0;
        elements.voiceStatusTime.textContent = '0:00';
        dictateTimer = setInterval(() => {
            dictateSeconds++;
            const m = Math.floor(dictateSeconds / 60), s = dictateSeconds % 60;
            elements.voiceStatusTime.textContent = `${m}:${String(s).padStart(2, '0')}`;
        }, 1000);
    } else {
        elements.voiceStatusTime.textContent = '';
    }
}

// Transient inline error on the status line — voice failures never open modals.
function dictationError(message) {
    const el = elements.voiceStatus;
    if (!el) return;
    clearInterval(dictateTimer); dictateTimer = null;
    el.hidden = false;
    el.classList.remove('connecting', 'recording', 'cleaning');
    el.classList.add('error');
    elements.voiceStatusLabel.textContent = message;
    elements.voiceStatusTime.textContent = '';
    elements.voiceStatusProvisional.textContent = '';
    elements.dictateBtn?.classList.remove('active');
    setTimeout(() => { if (el.classList.contains('error')) { el.hidden = true; el.classList.remove('error'); } }, 6000);
}

async function startDictation() {
    dictateSnapshot = elements.messageInput.getMarkdown();
    try {
        await dictation.start();
    } catch (e) {
        dictateSnapshot = null;
        const msg = e?.message || String(e);
        dictationError(
            /session|fetch|network|503|502/i.test(msg) ? 'Voice backend unavailable'
            : /OverconstrainedError/i.test(msg) ? 'Microphone unavailable — pick another in Settings → STT'
            : `Mic error: ${msg}`);
    }
}

async function finishDictation() {
    try {
        const { cleaned } = await dictation.finish();
        elements.messageInput.setMarkdown(dictationJoin(dictateSnapshot, cleaned));
        dictateSnapshot = null;
    } catch (e) {
        // Cleanup failed — the raw dictation stays in the input, nothing lost.
        dictateSnapshot = null;
        dictationError(`Cleanup failed — kept raw text (${e?.message || e})`);
    }
}

function cancelDictation() {
    dictation.cancel();
    if (dictateSnapshot !== null) {
        elements.messageInput.setMarkdown(dictateSnapshot);
        dictateSnapshot = null;
    }
}

dictation.on('state', ({ state }) => renderDictationState(state));
dictation.on('final', ({ settled }) => {
    if (dictateSnapshot === null) return;
    elements.messageInput.setMarkdown(dictationJoin(dictateSnapshot, settled));
});
dictation.on('provisional', ({ text }) => {
    if (elements.voiceStatusProvisional) elements.voiceStatusProvisional.textContent = text;
});
dictation.on('error', ({ error }) => dictationError(error));

elements.dictateBtn?.addEventListener('click', () => {
    if (dictation.state === 'idle') startDictation();
    else if (dictation.state === 'recording') finishDictation();
});
elements.voiceDoneBtn?.addEventListener('click', finishDictation);
elements.voiceCancelBtn?.addEventListener('click', cancelDictation);
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && dictation.state === 'recording') cancelDictation();
});

// Mic needs a secure context (localhost counts; LAN http does not). Keep the
// button clickable: touch has no hover for the tooltip — a tap explains instead.
if (!window.isSecureContext && elements.dictateBtn) {
    elements.dictateBtn.title = 'Voice input requires HTTPS or localhost';
    elements.dictateBtn.style.opacity = '0.4';
    elements.dictateBtn.addEventListener('click', (e) => {
        e.stopImmediatePropagation();
        dictationError('Voice requires HTTPS or localhost — the browser blocks the mic on plain LAN http');
    }, true);
}

// ============================================
// Assistant Mode — reactive hands-free turn-taking mode.
// Per-conversation toggle (session.assistantMode, PATCH-persisted; system
// prompt carries the voice block server-side while on).
// Responsive presentation:
//   - Desktop: Compact assistant dock above composer, chat history fully interactive
//   - Mobile: Dedicated immersive hands-free surface with central pulsating orb
// Automatic turn-taking gauntlet via nVoice SDK v1.1+ + streaming lookahead sentence TTS.
// ============================================

const assistant = createVoiceAssistant();
let assistantChatId = null;   // chat owning the live voice session (one global)
let assistantUiState = 'listening';
// null = auto (immersive on mobile, dock on desktop), true = forced immersive,
// false = forced dock. Collapsing on a phone must land somewhere that still has
// a way back — the dock carries the expand button.
let assistantImmersiveMode = null;
let assistantActivityText2 = '';
let assistantActivityDesktop = true;
let wakeLock = null;

const ASSISTANT_STATES = {
    off:           ['OFF',          'Assistant disabled', 'headphones'],
    starting:      ['STARTING',     'Opening microphone and connecting…', 'sync'],
    listening:     ['LISTENING',    'Speak naturally — say "stop" to interrupt', 'headphones'],
    transcribing:  ['LISTENING',    'Hearing you…', 'headphones'],
    thinking:      ['WORKING',      'Working on your request…', 'sync'],
    speaking:      ['SPEAKING',     'Assistant speaking (say "stop" to interrupt)', 'volume'],
    ducked:        ['DUCKED',       'Listening… (audio lowered)', 'headphones'],
    interrupted:   ['INTERRUPTED',  'Stopped — go ahead', 'pause'],
};

function renderAssistantState(state, customHint) {
    assistantUiState = state;
    const [word, defaultHint, iconName] = ASSISTANT_STATES[state] || ASSISTANT_STATES.listening;
    const hint = customHint || defaultHint;

    // Mobile / immersive view
    if (elements.assistantView) elements.assistantView.dataset.state = state;
    if (elements.assistantState) elements.assistantState.textContent = word;
    if (elements.assistantHint) {
        elements.assistantHint.textContent = hint;
        elements.assistantHint.classList.remove('error');
    }
    if (elements.assistantOrb) elements.assistantOrb.dataset.state = state;
    if (elements.assistantOrbIcon && iconName) elements.assistantOrbIcon.setAttribute('name', iconName);

    // Desktop dock view
    if (elements.assistantDock) elements.assistantDock.dataset.state = state;
    if (elements.assistantDockOrb) elements.assistantDockOrb.dataset.state = state;
    if (elements.assistantDockState) elements.assistantDockState.textContent = word;
}

// What the assistant is doing right now — shown in both surfaces. Without it a
// long multi-tool turn is indistinguishable from a frozen screen.
// `desktop` gates the dock only: the chat already renders the thinking block, so
// the reasoning PREVIEW is mobile-only to avoid showing it twice on desktop.
function renderAssistantActivity(text, desktop = true) {
    const shown = String(text || '').trim();
    assistantActivityText2 = shown;
    assistantActivityDesktop = desktop;
    if (elements.assistantActivityText) elements.assistantActivityText.textContent = shown;
    if (elements.assistantActivity) elements.assistantActivity.hidden = !shown;
    if (elements.assistantDockActivity) {
        elements.assistantDockActivity.textContent = desktop ? shown : '';
        elements.assistantDockActivity.hidden = !(shown && desktop);
    }
}

// Tool log — the mobile counterpart of the desktop tool bubbles. One line per
// tool call, appended live and cleared when the next turn begins.
function assistantToolLogAdd(name, status) {
    const box = elements.assistantToolLog;
    if (!box) return;
    const line = document.createElement('div');
    line.className = 'tool-log-line';
    if (name) line.dataset.tool = name;
    const nameEl = document.createElement('span');
    nameEl.className = 'tool-log-name';
    nameEl.textContent = name || 'tool';
    const statusEl = document.createElement('span');
    statusEl.className = 'tool-log-status';
    statusEl.textContent = status || '';
    line.append(nameEl, statusEl);
    box.append(line);
    box.hidden = false;
    box.scrollTop = box.scrollHeight;
}

function assistantToolLogUpdate(name, status) {
    const box = elements.assistantToolLog;
    if (!box || !name) return;
    const lines = box.querySelectorAll('.tool-log-line');
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].dataset.tool === name && !lines[i].dataset.done) {
            lines[i].dataset.done = '1';
            const statusEl = lines[i].querySelector('.tool-log-status');
            if (statusEl) statusEl.textContent = status || 'done';
            return;
        }
    }
}

function assistantToolLogClear() {
    const box = elements.assistantToolLog;
    if (!box) return;
    box.replaceChildren();
    box.hidden = true;
}

// Transient inline error on the hint line — never a modal.
function assistantError(message) {
    if (elements.assistantHint) {
        elements.assistantHint.textContent = message;
        elements.assistantHint.classList.add('error');
    }
    if (elements.assistantDockTranscript) {
        elements.assistantDockTranscript.textContent = message;
    }
    setTimeout(() => {
        if (elements.assistantHint?.classList.contains('error')) {
            renderAssistantState(assistantUiState);
        }
    }, 6000);
}

function renderAssistantChrome() {
    const meta = chatHistory.conversations.find(c => c.id === currentChatId);
    const on = !!(meta && meta.assistantMode);
    const isMobile = window.matchMedia('(max-width: 640px)').matches;
    const useImmersive = assistantImmersiveMode === true || (assistantImmersiveMode === null && isMobile);

    elements.assistantBtn?.classList.toggle('active', on);

    if (!on) {
        if (elements.assistantDock) elements.assistantDock.hidden = true;
        if (elements.assistantView) elements.assistantView.hidden = true;
        return;
    }

    if (elements.assistantView) elements.assistantView.hidden = !useImmersive;
    if (elements.assistantDock) elements.assistantDock.hidden = useImmersive;
    // Re-apply the activity split for whichever surface is now showing.
    renderAssistantActivity(assistantActivityText2, assistantActivityDesktop);

    if (!assistant.running) {
        renderAssistantState('off', 'Tap to start assistant');
    }
}

// Responsive listener for mobile viewport changes
window.matchMedia('(max-width: 640px)').addEventListener('change', () => {
    renderAssistantChrome();
});

async function requestWakeLock() {
    releaseWakeLock();
    try { wakeLock = await (navigator.wakeLock?.request('screen') ?? Promise.resolve(null)); }
    catch { wakeLock = null; }
    document.addEventListener('visibilitychange', reWakeOnVisible);
}
function reWakeOnVisible() {
    if (document.visibilityState === 'visible' && assistantChatId) {
        requestWakeLock();
        // iOS kills a backgrounded home-screen app's socket, and the close event
        // may never arrive — so verify on return and heal, silently. Reloading is
        // not an option when the app is installed to the home screen.
        assistant.recoverIfDead();
    }
}
function releaseWakeLock() {
    try { wakeLock?.release(); } catch { /* already released */ }
    wakeLock = null;
    document.removeEventListener('visibilitychange', reWakeOnVisible);
}

// The engine/voice the assistant should speak with, resolved fresh from the TTS
// settings at the start of every turn (fail loud — a silent fallback to a
// different engine is how "I picked F5 but it speaks Kokoro" happens).
function resolveAssistantTtsVoice() {
    if (!tts?.resolveVoice) {
        console.warn('[assistant] TTS controller unavailable — cannot resolve engine/voice');
        return null;
    }
    const resolved = tts.resolveVoice('A');
    if (!resolved?.voice) {
        console.warn('[assistant] TTS resolved no voice — speech will fail until the catalog loads');
        return null;
    }
    console.log('[assistant] TTS voice:', resolved.model, '/', resolved.voice);
    return { model: resolved.model, voice: resolved.voice, speed: tts.speed };
}

async function startAssistantSession(chatId) {
    if (assistantChatId === chatId && assistant.running) return;
    stopAssistantSession();

    try {
        await assistant.start({ getTtsVoice: resolveAssistantTtsVoice });
    } catch (e) {
        // Mic/backend failure — do not leave a dead mode persisted.
        const meta = chatHistory.conversations.find(c => c.id === chatId);
        if (meta) { meta.assistantMode = false; meta._dirty = true; chatHistory._saveList(); }
        renderAssistantChrome();
        const msg = e?.message || String(e);
        dictationError(/session|fetch|network|503|502/i.test(msg) ? 'Voice backend unavailable' : `Mic error: ${msg}`);
        return;
    }

    assistantChatId = chatId;
    requestWakeLock();
    if (elements.assistantText) elements.assistantText.textContent = '';
    if (elements.assistantReply) elements.assistantReply.textContent = '';
    renderAssistantActivity('');
    assistantToolLogClear();
    if (elements.assistantDockTranscript) {
        elements.assistantDockTranscript.innerHTML = '<span class="transcript-placeholder">Speak naturally…</span>';
    }
    renderAssistantState('listening');
    renderAssistantChrome();
    loadSttDevices(); // permission granted → device labels available now
}

function stopAssistantSession() {
    if (!assistantChatId && !assistant.running) return;
    assistant.stop();
    assistantChatId = null;
    releaseWakeLock();
    renderAssistantChrome();
}

async function sendAssistantMessage(text) {
    const chatId = assistantChatId;
    const content = (text || '').trim();
    // Every early return must close the turn — the controller marked itself busy
    // when the gauntlet accepted this turn, and nothing else will unmark it.
    if (!chatId || !content || !currentModel) {
        assistant.endTurn();
        return;
    }
    const container = getOrCreateContainer(chatId);
    container?.querySelector('.welcome-message')?.remove();
    const conv = activeConversations.get(chatId);
    if (conv && conv.exchanges.length === 0) updateChatTitle(chatId, content);

    const temperature = parseFloat(elements.temperature?.querySelector('input')?.value) || DEFAULT_TEMPERATURE;
    const maxTokensRaw = elements.maxTokens?.querySelector('input')?.value?.trim();
    const maxTokens = maxTokensRaw ? parseInt(maxTokensRaw) : null;
    const effortSel = elements.thinkingEffortSelect;
    const effort = effortSel?.getValue?.() ?? effortSel?.querySelector('select')?.value ?? 'default';

    const sendBody = { content, attachments: null, model: currentModel, temperature, voice: true };
    if (maxTokens && !isNaN(maxTokens)) sendBody.max_tokens = maxTokens;
    if (effort && effort !== 'default') sendBody.reasoning_effort = effort;

    const res = await _sendWithOutbox(chatId, sendBody);
    if (!res.ok) {
        assistantError(res.data?.error || `send failed (${res.status})`);
        assistant.endTurn();
    }
}

async function setAssistantMode(chatId, on) {
    const meta = chatHistory.conversations.find(c => c.id === chatId);
    if (!meta) return;
    meta.assistantMode = on;
    meta._dirty = true;
    chatHistory._saveList(); // PATCH → session doc + mounted-runner sync (voice block)
    renderAssistantChrome();
    if (on) {
        renderAssistantState('starting');
        await startAssistantSession(chatId);
    } else {
        stopAssistantSession();
        renderAssistantChrome();
    }
}

// Wire assistant controller events
// States that mean a turn is in progress. Only leaving one of these for
// 'listening' should clear the transcript — a watchdog reset from 'listening'
// must not wipe the words the user is still speaking.
const ASSISTANT_TURN_STATES = new Set(['thinking', 'speaking', 'ducked', 'interrupted']);
let assistantPrevState = null;

function assistantClearTurnSurfaces() {
    renderAssistantActivity('');
    if (elements.assistantText) elements.assistantText.textContent = '';
    if (elements.assistantDockTranscript) {
        elements.assistantDockTranscript.innerHTML = '<span class="transcript-placeholder">Speak naturally…</span>';
    }
}

assistant.on('state', ({ state, hint }) => {
    const wasTurn = ASSISTANT_TURN_STATES.has(assistantPrevState);
    renderAssistantState(state, hint);
    if (state === 'off' || (state === 'listening' && wasTurn)) assistantClearTurnSurfaces();
    assistantPrevState = state;
});

assistant.on('activity', ({ text, desktop }) => renderAssistantActivity(text, desktop));

assistant.on('transcript', ({ text, isFinal }) => {
    if (elements.assistantText) elements.assistantText.textContent = text || '';
    if (elements.assistantDockTranscript) {
        if (text) {
            elements.assistantDockTranscript.textContent = text;
        } else {
            elements.assistantDockTranscript.innerHTML = '<span class="transcript-placeholder">Speak naturally…</span>';
        }
    }
});

assistant.on('message', async ({ text }) => {
    if (elements.assistantText) elements.assistantText.textContent = text;
    if (elements.assistantReply) elements.assistantReply.textContent = '';
    if (elements.assistantDockTranscript) {
        elements.assistantDockTranscript.textContent = text;
    }
    await sendAssistantMessage(text);
});

assistant.on('bargeIn', () => {
    // User interrupted via keyword (e.g. "stop") — abort runner if currently streaming
    if (assistantChatId && runnerViews.get(assistantChatId)?.running) {
        runnerClient.abort(assistantChatId);
    }
});

assistant.on('error', ({ error }) => assistantError(error));

// Reload the app in place. The one affordance an installed web app lacks: on iOS
// a home-screen app has no browser reload button, so a wedged client or newly
// shipped code had no way in short of deleting and re-adding the icon. Voice
// sessions are ended first so the microphone is released before the page goes.
elements.reloadAppBtn?.addEventListener('click', () => {
    try { stopAssistantSession(); } catch { /* nothing to end */ }
    if (dictation.state !== 'idle') { try { cancelDictation(); } catch { /* already gone */ } }
    location.reload();
});

// Header button toggle. While the mode is ON and the immersive view is
// collapsed on a phone, this button REOPENS it rather than turning the mode off
// — the affordance to get the mobile view back must be one that is always on
// screen, not something inside the surface that was just dismissed.
elements.assistantBtn?.addEventListener('click', () => {
    assistant.primeTts();
    const meta = chatHistory.conversations.find(c => c.id === currentChatId);
    if (!meta) return;
    const isMobile = window.matchMedia('(max-width: 640px)').matches;
    const immersiveHidden = !!elements.assistantView?.hidden;
    if (meta.assistantMode && isMobile && immersiveHidden) {
        assistantImmersiveMode = true;
        renderAssistantChrome();
        return;
    }
    setAssistantMode(currentChatId, !meta.assistantMode);
});

// Exit buttons
elements.assistantExitBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setAssistantMode(currentChatId, false);
});
elements.assistantDockExitBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    setAssistantMode(currentChatId, false);
});

// View switching — collapse lands on the dock, which carries the expand button,
// so the immersive view is always reopenable (including on a phone).
elements.assistantCollapseBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    assistantImmersiveMode = false;
    renderAssistantChrome();
});
elements.assistantDockExpandBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    assistantImmersiveMode = true;
    renderAssistantChrome();
});

// Stop / interrupt buttons — the tap equivalent of the stop word. Both go
// through the same controller path so the behaviour cannot drift apart.
function interruptAssistant() {
    assistant.interrupt('user-tap');
    if (assistantChatId && runnerViews.get(assistantChatId)?.running) {
        runnerClient.abort(assistantChatId);
    }
}
elements.assistantDockStopBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    interruptAssistant();
});
elements.assistantStopBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    interruptAssistant();
});

// Tap-to-start when assistant mode is enabled but nothing is live. Also the
// manual recovery path: if the link died, the tap heals it rather than doing
// nothing, which is the only in-app restart available to a home-screen app.
elements.assistantView?.addEventListener('click', () => {
    assistant.primeTts();
    if (assistant.recoverIfDead()) return;   // healing — do not double-start
    if (!assistant.running) startAssistantSession(currentChatId);
});
elements.assistantDock?.addEventListener('click', (e) => {
    if (e.target.closest('button') || e.target.closest('nui-button')) return;
    assistant.primeTts();
    if (assistant.recoverIfDead()) return;
    if (!assistant.running) startAssistantSession(currentChatId);
});

// Same secure-context rule as dictation — tap explains, not just grey.
if (!window.isSecureContext && elements.assistantBtn) {
    elements.assistantBtn.title = 'Assistant mode requires HTTPS or localhost';
    elements.assistantBtn.style.opacity = '0.4';
    elements.assistantBtn.addEventListener('click', (e) => {
        e.stopImmediatePropagation();
        dictationError('Assistant mode requires HTTPS or localhost — the browser blocks the mic on plain LAN http');
    }, true);
}

// ============================================
// STT Settings — config tab values shared by both voice controllers.
// Microphone choice persists (stt-device-id) and applies to the NEXT voice
// session (the SDK reads the device at start()). Labels stay hidden until
// mic permission is granted — re-enumerate after the first live session.
// ============================================

// Chrome hides device labels AND ids until getUserMedia has run in THIS
// document — a persisted permission alone leaves the list blind on a fresh
// page load. If permission is already granted (no prompt possible), flash a
// silent stream once to unlock the names. Returns true when names are usable.
async function unlockSttDeviceLabels() {
    try {
        const perm = await navigator.permissions?.query({ name: 'microphone' });
        if (perm?.state !== 'granted') return false;
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach(t => t.stop());
        return true;
    } catch { return false; }
}

async function loadSttDevices(savedId) {
    const sel = elements.sttDeviceSelect;
    if (!sel) return null;
    let devices = [];
    try {
        if (navigator.mediaDevices?.enumerateDevices) {
            // Pre-permission entries carry neither label nor deviceId — a
            // deviceId-less option is indistinguishable from "System default"
            // and selects nothing. Only real, identifiable devices qualify.
            devices = (await navigator.mediaDevices.enumerateDevices())
                .filter(d => d.kind === 'audioinput' && d.deviceId);
        }
    } catch { /* enumeration blocked — leave default only */ }
    const items = [{ value: '', label: 'System default' },
        ...devices.map((d, i) => ({ value: d.deviceId, label: d.label || `Microphone ${i + 1}` }))];

    // savedId: undefined = keep whatever is selected (a re-enumeration after
    // permission or devicechange must not clobber the live choice); a string =
    // the id to try to select.
    const requested = savedId === undefined
        ? (sel.getValue?.() ?? sel.querySelector('select')?.value ?? '')
        : savedId;

    // A persisted device id can go stale — the mic was unplugged, or the
    // browser re-hashed ids. It must never be forced onward: nui-select throws
    // on an unknown value, and nVoice asks for { deviceId: { exact } }, so a
    // vanished mic is a hard getUserMedia failure at the next voice session.
    // An EMPTY list is not evidence of absence though — without permission
    // every entry had an empty deviceId and was filtered out above. So the id
    // is only judged when there is a list to judge it against; otherwise it is
    // kept pinned for the SDK and only the select is reset.
    const blind = devices.length === 0;
    const present = devices.some(d => d.deviceId === requested);
    if (!blind && requested && !present) {
        console.warn(`[STT] saved microphone ${requested} is no longer present — using System default`);
    }
    const inEffect = blind ? requested : (present ? requested : '');
    const selected = blind ? '' : inEffect;

    // nui-select renders its dropdown from its OWN state — writing the inner
    // select's innerHTML leaves the component blind (the bug behind "no mic
    // listed"). setItems/setValue is the contract; inner select is the fallback.
    if (sel.setItems) {
        sel.setItems(items);
        sel.setValue(selected);
    } else {
        const inner = sel.querySelector('select');
        if (inner) {
            inner.innerHTML = items.map(it => `<option value="${it.value}">${it.label}</option>`).join('');
            inner.value = selected;
            if (inner.value !== selected) inner.value = '';
        }
    }
    return inEffect;
}

navigator.mediaDevices?.addEventListener?.('devicechange', () => loadSttDevices());

// ============================================
// Message Sending
// ============================================

const PENDING_SENDS_KEY = 'chat-pending-sends-v1';
let pendingSendsByChat = _loadPendingSends();

function _loadPendingSends() {
    try {
        const parsed = JSON.parse(localStorage.getItem(PENDING_SENDS_KEY) || '{}');
        for (const records of Object.values(parsed)) {
            if (!Array.isArray(records)) continue;
            for (const record of records) {
                if (record.state === 'sending') {
                    record.state = 'failed';
                    record.error = 'The app reloaded before the server confirmed this send. Retry is safe; delivery is deduplicated.';
                }
            }
        }
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        console.warn('[send-outbox] could not restore pending sends:', error);
        return {};
    }
}

function _savePendingSends() {
    try {
        localStorage.setItem(PENDING_SENDS_KEY, JSON.stringify(pendingSendsByChat));
    } catch (error) {
        console.warn('[send-outbox] could not persist pending sends:', error);
    }
}

function _pendingExchange(record) {
    const attachments = (record.body.attachments || []).map(att => ({
        ...att,
        blobUrl: att.blobUrl || att.url || att.dataUrl || ''
    }));
    const exchange = messagesToExchanges([{
        role: 'user', content: record.body.content || '', attachments, timestamp: record.createdAt
    }])[0];
    exchange.id = `pending_${record.clientId}`;
    exchange.pendingSend = { chatId: record.chatId, clientId: record.clientId };
    exchange.pendingState = record.state;
    exchange.pendingError = record.error || '';
    return exchange;
}

function _beginPendingSend(chatId, body, clientId) {
    const record = { chatId, clientId, body, createdAt: Date.now(), state: 'sending', error: '' };
    (pendingSendsByChat[chatId] ||= []).push(record);
    _savePendingSends();
    const conv = activeConversations.get(chatId);
    if (conv) {
        const exchange = _pendingExchange(record);
        conv.exchanges.push(exchange);
        renderExchange(exchange, getOrCreateContainer(chatId));
    }
    return record;
}

function _updatePendingSend(chatId, clientId, state, error = '') {
    const record = (pendingSendsByChat[chatId] || []).find(r => r.clientId === clientId);
    if (!record) return;
    record.state = state;
    record.error = error;
    _savePendingSends();
    const exchange = activeConversations.get(chatId)?.exchanges.find(ex => ex.pendingSend?.clientId === clientId);
    if (!exchange) return;
    exchange.pendingState = state;
    exchange.pendingError = error;
    const el = getOrCreateContainer(chatId).querySelector(`[data-exchange-id="${exchange.id}"]`);
    if (el) _decoratePendingSend(el, exchange);
}

function _ackPendingSend(chatId, clientId) {
    if (!clientId || !pendingSendsByChat[chatId]?.some(r => r.clientId === clientId)) return;
    pendingSendsByChat[chatId] = pendingSendsByChat[chatId].filter(r => r.clientId !== clientId);
    if (pendingSendsByChat[chatId].length === 0) delete pendingSendsByChat[chatId];
    _savePendingSends();

    const conv = activeConversations.get(chatId);
    const idx = conv?.exchanges.findIndex(ex => ex.pendingSend?.clientId === clientId) ?? -1;
    if (idx < 0) return;
    const [exchange] = conv.exchanges.splice(idx, 1);
    const container = getOrCreateContainer(chatId);
    const el = container.querySelector(`[data-exchange-id="${exchange.id}"]`);
    if (el) _vsRemoveExchangeDom(el, exchange.id);
    else setTimeout(() => _runnerRefresh(chatId), 0);
}

function _restorePendingSends(chatId, messages) {
    const confirmed = new Set(messages.map(m => m.clientId).filter(Boolean));
    const before = pendingSendsByChat[chatId]?.length || 0;
    if (before) {
        pendingSendsByChat[chatId] = pendingSendsByChat[chatId].filter(r => !confirmed.has(r.clientId));
        if (pendingSendsByChat[chatId].length === 0) delete pendingSendsByChat[chatId];
        if (pendingSendsByChat[chatId]?.length !== before) _savePendingSends();
    }
    return (pendingSendsByChat[chatId] || []).map(_pendingExchange);
}

function _decoratePendingSend(el, exchange) {
    if (!exchange.pendingSend) return;
    const { chatId, clientId } = exchange.pendingSend;
    const failed = exchange.pendingState === 'failed';
    el.classList.toggle('send-failed', failed);
    el.classList.toggle('send-pending', !failed);
    el.querySelector('.embed-status')?.remove();
    el.querySelector('.edit-message')?.remove();
    const pending = el.querySelector('.user-pending-indicator');
    if (pending) pending.style.display = failed ? 'none' : '';

    let errorEl = el.querySelector('.send-error');
    if (failed && !errorEl) {
        errorEl = document.createElement('div');
        errorEl.className = 'error-message send-error';
        el.querySelector('.message-content')?.appendChild(errorEl);
    }
    if (errorEl) {
        errorEl.textContent = `Send failed: ${exchange.pendingError || 'server unreachable'}`;
        errorEl.hidden = !failed;
    }

    let retry = el.querySelector('.retry-send');
    if (failed && !retry) {
        retry = document.createElement('nui-button');
        retry.className = 'action-btn retry-send';
        retry.title = 'Retry sending this message';
        retry.innerHTML = '<button type="button" aria-label="Retry sending this message"><nui-icon name="sync"></nui-icon></button>';
        retry.addEventListener('click', () => _sendWithOutbox(chatId, null, clientId));
        el.querySelector('.message-actions-user')?.prepend(retry);
    }
    if (retry && !failed) retry.remove();
}

async function _sendWithOutbox(chatId, body, existingClientId = null) {
    const record = existingClientId
        ? (pendingSendsByChat[chatId] || []).find(r => r.clientId === existingClientId)
        : null;
    const clientId = existingClientId || crypto.randomUUID();
    const sendBody = record?.body || { ...body, clientId };
    if (record) _updatePendingSend(chatId, clientId, 'sending');
    else _beginPendingSend(chatId, sendBody, clientId);

    let res;
    try {
        res = await runnerClient.send(chatId, sendBody);
    } catch (error) {
        res = { status: 0, ok: false, data: { error: error?.message || 'server unreachable' } };
    }
    if (res.ok) _ackPendingSend(chatId, clientId);
    else _updatePendingSend(chatId, clientId, 'failed', res.data?.error || `send failed (${res.status})`);
    return res;
}

async function sendMessage() {
    if (dictation.state !== 'idle') cancelDictation();
    const editor = elements.messageInput;
    const content = editor?.getMarkdown().trim();

    // Nothing to send — checked BEFORE a draft could be materialized, so an
    // empty composer can never create a conversation.
    if ((!content && attachedImages.length === 0)) return;

    // Use the DOM as ground truth — find the VISIBLE chat's ID.
    // currentChatId is a global that can be stale; the visible container
    // is what the user is actually looking at and typing into.
    let sendChatId = getDisplayedChatId();
    if (sendChatId === DRAFT_CHAT_ID) {
        // A draft becomes a real conversation on its first send: the card's
        // model/title/instructions are written, then the message lands on the
        // new id. A null return means the card had no model to start with.
        const materialized = await _materializeDraft();
        if (!materialized) return;
        sendChatId = materialized;
    }

    const sendConv = activeConversations.get(sendChatId) || conversation;
    const sendModel = currentModel;

    console.log('%c✉️ SEND  %c→ %c' + sendChatId + ' %c(' + sendModel + ')',
        'font-weight:bold;color:#ffb74d', 'color:#aaa', 'color:#ffb74d', 'color:#666');

    if (!sendModel) {
        nui.components.dialog.alert('Model Required', 'Please select a model first.');
        return;
    }

    // Clear welcome message if present (use sendChatId's container, not getActiveContainer)
    const sendContainer = getOrCreateContainer(sendChatId);
    const welcome = sendContainer?.querySelector('.welcome-message');
    if (welcome) welcome.remove();

    // Upload attachments (base64 → bucket) client-side; the runner references the
    // resulting bucket URLs. fileStore.save keeps the view's upload path (the
    // runner's stored form expects bucket refs, not inline base64).
    let attachments = null;
    if (attachedImages.length > 0) {
        const saved = (await fileStore.save('send-' + Date.now(), attachedImages)) || [];
        attachments = attachedImages.map((att, i) => ({
            name: att.name,
            type: att.type,
            url: saved[i]?.url || att.dataUrl,
            _file: saved[i]?._file || null
        }));
    }

    // Track the used model for this chat
    updateChatModel(sendChatId, sendModel);

    // Update chat title if it's the first message
    if (sendConv.length === 0 && content) {
        updateChatTitle(sendChatId, content);
    }

    // Clear input and attachments
    editor.setMarkdown('');
    sessionStorage.removeItem('chat-draft');
    clearAttachments();

    // Send — the runner appends the user message (broadcasts msg.user) and starts
    // the run (run.start / delta / msg.assistant); rendering is event-driven.
    // Forward the live generation params (temperature / max tokens / thinking
    // effort) so the runner applies them to the gateway call.
    const temperature = parseFloat(elements.temperature?.querySelector('input')?.value) || DEFAULT_TEMPERATURE;
    const maxTokensRaw = elements.maxTokens?.querySelector('input')?.value?.trim();
    const maxTokens = maxTokensRaw ? parseInt(maxTokensRaw) : null;
    const effortSel = elements.thinkingEffortSelect;
    const effort = effortSel?.getValue?.() ?? effortSel?.querySelector('select')?.value ?? 'default';

    const sendBody = { content, attachments, model: sendModel, temperature };
    if (maxTokens && !isNaN(maxTokens)) sendBody.max_tokens = maxTokens;
    if (effort && effort !== 'default') sendBody.reasoning_effort = effort;
    // What is on the preview surface right now rides THIS turn only; the runner
    // persists it on the user message and the projection appends it to that
    // turn's wire content (never the system prompt — KV-cache prefix stays put).
    const previewContext = preview.getContext();
    if (previewContext) sendBody.previewContext = previewContext;
    // Mark IDs that ride THIS send. They leave the marked-passages bar only once
    // the send is acknowledged — a failed send (outbox retry) keeps them, and a
    // mark added while the request is in flight is not in this list, so it
    // survives too.
    const sentMarkIds = previewContext ? preview.getActiveMarkIds() : [];

    const res = await _sendWithOutbox(sendChatId, sendBody);
    if (res.ok) {
        // Target the session that sent: the user may have switched chats while
        // the request was in flight.
        if (sentMarkIds.length) preview.consumeMarks(sentMarkIds, { sessionId: sendChatId });
    } else {
        // The outbox bubble remains visible with its own Retry action.
        console.warn('Send failed:', res.data?.error || `send failed (${res.status})`);
    }
}





// ============================================
// DOM Creation & Updates
// ============================================

// ============================================
// Virtual Scroll: Detached-element recycler
// ============================================
// All elements are rendered once (normal page load speed). After settling,
// each element's height is measured and stored. A stage div with an explicit
// height (sum of all element heights) controls the scrollbar. Only visible
// elements are attached to the DOM with position:absolute. Off-screen elements
// are detached (not destroyed) — their innerHTML and state survive.
// The NuiMarkdown connectedCallback guard (_processed) makes re-attach free.

const VS_MARGIN = 200; // px above/below viewport to keep attached
const VS_IDLE_FRAMES = 30; // rAF frames (~0.5s) with no height change → sleep
const VS_EPSILON = 0.5; // px — ignore sub-pixel jitter (prevents cascade loops)
const VS_MIN_ITEMS = 30; // WI-5: below this count, skip virtualization entirely
const _vsState = new Map(); // container -> { slots: [], totalHeight, stage, rafId, attached: Set, loopId, idleFrames }

// Build the busy overlay element using createElement (not innerHTML) —
// innerHTML triggers HTML parsing on every assignment.
function _buildBusyOverlay() {
    const overlay = document.createElement('div');
    overlay.className = 'chat-busy-overlay';
    const spinner = document.createElement('div');
    spinner.className = 'chat-busy-spinner';
    overlay.appendChild(spinner);
    return overlay;
}

// Returns the .chat-main panel — the only element with KNOWN, STABLE dimensions
// during virtual-scroll activation. It's `position: relative`, has fixed flex
// sizing, and doesn't re-layout when the conversation container changes shape.
// This is the right anchor for the busy overlay.
function _vsBusyTarget() {
    const target = document.querySelector('.chat-main');
    if (!target) {
        throw new Error('_vsBusyTarget: .chat-main not found in DOM');
    }
    return target;
}

// Show a busy overlay on the chat-main panel so the user never sees the
// render-all → empty → re-attach-visible sequence. Covers both the
// initial render pass and the virtual-scroll activation pass.
function _vsShowBusy() {
    const target = _vsBusyTarget();
    if (target.querySelector('.chat-busy-overlay')) return;
    target.appendChild(_buildBusyOverlay());
    target.classList.add('chat-busy');
}

function _vsHideBusy() {
    const target = _vsBusyTarget();
    const overlay = target.querySelector('.chat-busy-overlay');
    if (overlay) overlay.remove();
    target.classList.remove('chat-busy');
}

function renderConversation() {
    const container = getActiveContainer();

    // Fail loud: getActiveContainer() falls back to elements.messages (the wrapper)
    // when currentChatId is missing. The wrapper is NOT a conversation container —
    // it has no `.chat-message` children, scroll behavior, or virtual-scroll state.
    // Reaching that fallback is a programmer error; surface it immediately.
    if (!container || !container.classList.contains('conversation-container')) {
        throw new Error(
            `renderConversation: getActiveContainer() returned ${container ? container.tagName + '.' + container.className : 'null'} ` +
            `instead of a .conversation-container. currentChatId=${currentChatId}`
        );
    }

    // Clean up any previous virtual scroll state
    _vsDeactivate(container);

    // Show the busy overlay FIRST so the user never sees the
    // "render all → measure → empty → re-attach" sequence.
    // The overlay is built with createElement (no innerHTML parser cost).
    // WI-5: skip the overlay for small chats — _vsActivate will no-op anyway.
    if (conversation.getAll().length * 2 >= VS_MIN_ITEMS) _vsShowBusy();

    if (conversation.length === 0) {
        // No virtual scroll to wait for — hide busy and show the welcome
        // message built with createElement (no innerHTML parser cost).
        _vsHideBusy();
        if (currentChatId === DRAFT_CHAT_ID) {
            renderSetupCard(container);
            updateOverallContext();
            return;
        }
        const welcome = document.createElement('div');
        welcome.className = 'welcome-message';
        const h2 = document.createElement('h2');
        h2.textContent = 'Welcome to LLM Gateway Chat';
        const p = document.createElement('p');
        p.textContent = 'Select a model and start chatting';
        welcome.append(h2, p);
        container.replaceChildren(welcome);
        updateOverallContext();
        return;
    }

    // Render all exchanges into the container (normal flow — same as before)
    for (const exchange of conversation.getAll()) {
        renderExchange(exchange);
    }

    updateOverallContext();
    scrollToBottom();

    // After web components settle, activate virtual scroll.
    // _vsActivate hides the busy overlay after its first visibility pass.
    _vsActivateWhenReady(container);
}

// After the web components settle, activate virtual scroll. `onDone` runs after
// the stage conversion — callers that must land at a specific scroll position
// need the post-activation hook, because activation re-lays-out the container
// (normal flow → absolutely positioned stage) and a scroll applied before it
// does not survive. One frame is enough: nui-markdown renders synchronously, so
// `offsetHeight` is already settled. No artificial delay, no busy overlay.
function _vsActivateWhenReady(container, onDone = null) {
    requestAnimationFrame(() => {
        _vsActivate(container);
        if (onDone) onDone();
    });
}

// Flex `gap` only sits BETWEEN items, never after the last one. Each slot's
// height includes `gap` so `state.totalHeight` stays the exact offset for the
// next appended slot, while the stage height omits that trailing gap — without
// this, activating virtual scroll shifts the bottom message up by `gap`.
function _vsSetStageHeight(state) {
    const h = state.slots.length > 0 ? Math.max(0, state.totalHeight - state.gap) : 0;
    state.stage.style.height = h + 'px';
}

function _vsActivate(container) {
    const messages = Array.from(container.querySelectorAll('.chat-message'));
    if (messages.length === 0) {
        // Nothing to virtualize — drop the busy overlay so the empty state
        // is visible. (renderConversation only reaches here when there's content.)
        _vsHideBusy();
        return;
    }

    // WI-5: below the threshold, the browser handles normal flow effortlessly.
    // No stage, no state — all helpers degrade correctly (if (!state) return).
    if (messages.length < VS_MIN_ITEMS) {
        _vsHideBusy();
        return;
    }

    // Hidden container (display:none — a background chat). Every offsetHeight
    // read would return 0 and we'd build a corrupt stage. Bail WITHOUT creating
    // a stage — switchChat re-triggers activation (`!querySelector('.vs-stage')`)
    // when this chat becomes visible.
    if (container.clientHeight === 0) {
        _vsHideBusy();
        return;
    }

    // Measure each element's full height including margins. Also include the
    // container's flex gap — the stage is not a flex container, so the natural
    // `gap: 1rem` spacing must be baked into each slot's height or activation
    // visibly compresses the layout.
    // slot.spacing (margins + gap) is stored permanently: once elements get
    // inline margin:0 in the stage, computed margins read 0 and can never be
    // re-derived from the DOM.
    const gap = parseFloat(getComputedStyle(container).rowGap) || 0;
    const slots = [];
    let offset = 0;
    for (const el of messages) {
        const style = getComputedStyle(el);
        const marginTop = parseFloat(style.marginTop) || 0;
        const marginBottom = parseFloat(style.marginBottom) || 0;
        const spacing = marginTop + marginBottom + gap;
        const height = el.offsetHeight + spacing;
        el._vsHeight = height;
        el._vsOffset = offset;
        el._vsIndex = slots.length; // WI-4: index for binary-search range logic
        slots.push({ el, height, offset, spacing });
        offset += height;
    }

    const totalHeight = offset;

    // Create the stage — a positioned container with explicit height
    const stage = document.createElement('div');
    stage.className = 'vs-stage';
    stage.style.height = (slots.length > 0 ? Math.max(0, totalHeight - gap) : 0) + 'px';

    // Move all elements into the stage, positioned absolutely.
    // Preserve original horizontal alignment from CSS classes:
    //   .chat-message.user → margin-left:auto (right-aligned)
    //   .chat-message.assistant → margin-right:auto (left-aligned)
    //   .chat-message.tool → full width
    for (const slot of slots) {
        const el = slot.el;
        el.style.position = 'absolute';
        el.style.top = slot.offset + 'px';
        el.style.margin = '0';

        if (el.classList.contains('user')) {
            el.style.right = '0';
            el.style.left = 'auto';
        } else if (el.classList.contains('tool')) {
            el.style.left = '0';
            el.style.right = '0';
        } else {
            // assistant or other: left-aligned
            el.style.left = '0';
            el.style.right = 'auto';
        }

        stage.appendChild(el);
    }

    // replaceChildren is one atomic DOM call; innerHTML='' + appendChild is two.
    // At this point the container still holds the pre-activation render, which
    // we're clearing as we install the stage.
    container.replaceChildren(stage);

    const state = {
        slots,
        totalHeight,
        stage,
        rafId: null,
        attached: new Set(messages), // All elements start attached — _vsUpdateVisible will detach non-visible
        resizeTimer: null,
        measuredWidth: container.clientWidth, // width the cached heights were measured at
        staleMeasurements: false, // set when a measurement was skipped while hidden
        gap, // the container's natural flex gap, baked into every slot's spacing
        loopId: null, // rAF handle of the height-detection loop (null = sleeping)
        idleFrames: 0 // consecutive frames with zero height diffs
    };
    _vsState.set(container, state);

    // Attach scroll listener
    container._vsOnScroll = () => {
        _vsWake(container); // WI-2: keep loop awake while scrolling
        if (state.rafId) return;
        state.rafId = requestAnimationFrame(() => {
            state.rafId = null;
            _vsUpdateVisible(container);
        });
    };
    container.addEventListener('scroll', container._vsOnScroll, { passive: true });

    // Attach resize observer — recalculation settles after 300ms of no resizing.
    // The observer ALSO fires when the container is hidden/shown by switchChat
    // (size transitions to/from 0). Those transitions must not trigger a
    // re-measure: hidden containers measure 0 for everything, and switch-back
    // at an unchanged width doesn't invalidate any cached height.
    if (!container._vsResizeObserver) {
        container._vsResizeObserver = new ResizeObserver(() => {
            if (state.resizeTimer) clearTimeout(state.resizeTimer);
            state.resizeTimer = setTimeout(() => {
                state.resizeTimer = null;
                // Hidden (display:none) — this is the 0-size transition of a
                // chat switch. Measuring now would zero every cached height.
                if (container.clientHeight === 0) return;
                // Same width and nothing stale → cached heights are still
                // valid. Skips the full re-measure on every switch-back.
                if (container.clientWidth === state.measuredWidth && !state.staleMeasurements) return;
                _vsRecalculate(container);
                repinIfStuck(container);
            }, 300);
        });
        container._vsResizeObserver.observe(container);
    }

    // WI-2: Delegated interaction listeners — any click/keydown may toggle
    // something that animates (thinking block, tool payload). Wake the loop
    // so it detects the height change and cascades.
    container._vsOnInteract = () => _vsWake(container);
    container.addEventListener('click', container._vsOnInteract, { passive: true });
    container.addEventListener('keydown', container._vsOnInteract, { passive: true });

    // Initial visibility pass
    _vsUpdateVisible(container);

    // WI-2: Wake after first visibility pass — catches late-settling web
    // components (neutralizes the 300ms _vsActivateWhenReady race).
    _vsWake(container);

    // Hide the busy overlay now that the stage is in place and the right
    // elements are attached. This is the last step of the activation
    // sequence — the user only ever sees the post-activation DOM.
    _vsHideBusy();
}

function _vsRecalculate(container) {
    const state = _vsState.get(container);
    if (!state) return;

    // Never measure a hidden container — offsetHeight is 0 for every slot,
    // which would corrupt all cached heights (and _vsUpdateVisible would then
    // re-attach ALL slots, since every [0,0] range overlaps the viewport).
    // Flag stale so the ResizeObserver settle handler re-measures on switch-back.
    if (container.clientHeight === 0) {
        state.staleMeasurements = true;
        return;
    }

    // Re-attach all elements and reset to natural flow for measurement
    for (const slot of state.slots) {
        const el = slot.el;
        el.style.position = '';
        el.style.top = '';
        el.style.left = '';
        el.style.right = '';
        el.style.margin = '';
        if (!state.attached.has(el)) {
            state.stage.appendChild(el);
            state.attached.add(el);
        }
    }

    // Force layout, then measure. Inline margins were cleared above, so the
    // natural CSS margins are readable again — refresh slot.spacing here.
    let offset = 0;
    for (let i = 0; i < state.slots.length; i++) {
        const slot = state.slots[i];
        const el = slot.el;
        const elStyle = getComputedStyle(el);
        const marginTop = parseFloat(elStyle.marginTop) || 0;
        const marginBottom = parseFloat(elStyle.marginBottom) || 0;
        const spacing = marginTop + marginBottom + state.gap;
        const height = el.offsetHeight + spacing;
        el._vsHeight = height;
        el._vsOffset = offset;
        el._vsIndex = i; // WI-4: index for binary-search range logic
        slot.spacing = spacing;
        slot.height = height;
        slot.offset = offset;
        offset += height;
    }

    // Re-position absolutely
    for (const slot of state.slots) {
        const el = slot.el;
        el.style.position = 'absolute';
        el.style.top = slot.offset + 'px';
        el.style.margin = '0';
        if (el.classList.contains('user')) {
            el.style.right = '0';
            el.style.left = 'auto';
        } else if (el.classList.contains('tool')) {
            el.style.left = '0';
            el.style.right = '0';
        } else {
            el.style.left = '0';
            el.style.right = 'auto';
        }
    }

    // Update stage height
    state.totalHeight = offset;
    _vsSetStageHeight(state);

    // Heights are now valid for this width
    state.measuredWidth = container.clientWidth;
    state.staleMeasurements = false;

    // Detach non-visible
    _vsUpdateVisible(container);

    // WI-2: wake the loop — newly measured heights may still settle (web
    // components, images loading).
    _vsWake(container);
}

function _vsUpdateVisible(container) {
    const state = _vsState.get(container);
    if (!state) return;

    // Slot offsets are stage-relative; the stage is not always at the
    // container's top edge, so both viewport edges must be translated into
    // stage coordinates or the whole window shifts by its offset (content
    // detached while on screen).
    const stageTop = state.stage.offsetTop;
    const scrollTop = container.scrollTop - stageTop;
    const viewportBottom = scrollTop + container.clientHeight;
    const above = scrollTop - VS_MARGIN;
    const below = viewportBottom + VS_MARGIN;

    // WI-4: Binary search for the first visible slot, then walk forward to
    // the last. Slots are sorted by offset — O(log n + visible) per pass.
    const slots = state.slots;
    const first = _vsFirstVisibleIndex(slots, above);
    // Walk forward to find the last visible slot
    let last = first - 1;
    for (let i = first; i < slots.length; i++) {
        if (slots[i].offset <= below) last = i;
        else break;
    }

    // Detach elements that should no longer be visible.
    // Iterate the attached Set — anything outside [first, last] and not
    // streaming gets detached.
    for (const el of state.attached) {
        if (el.dataset.isStreaming === 'true') continue; // pinned
        const idx = el._vsIndex;
        if (idx < first || idx > last) {
            state.stage.removeChild(el);
            state.attached.delete(el);
        }
    }

    // Attach elements that should be visible.
    // Iterate the visible range — set style.top from slot.offset (WI-1).
    for (let i = first; i <= last; i++) {
        const slot = slots[i];
        if (!state.attached.has(slot.el)) {
            slot.el.style.top = slot.offset + 'px';
            state.stage.appendChild(slot.el);
            state.attached.add(slot.el);
        }
    }

    // Re-attach pinned (streaming) elements that may have been detached
    // before their range was known (e.g. streaming at the bottom).
    for (const slot of slots) {
        const el = slot.el;
        if (el.dataset.isStreaming === 'true' && !state.attached.has(el)) {
            el.style.top = slot.offset + 'px';
            state.stage.appendChild(el);
            state.attached.add(el);
        }
    }
}

// WI-4: Binary search — find the first slot whose bottom edge reaches into
// the viewport (offset + height >= above). Slots are sorted by offset.
function _vsFirstVisibleIndex(slots, above) {
    let lo = 0, hi = slots.length - 1, ans = slots.length;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (slots[mid].offset + slots[mid].height >= above) { ans = mid; hi = mid - 1; }
        else lo = mid + 1;
    }
    return ans;
}

// ============================================
// WI-2: Reactive Height Frame Loop (wake/sleep)
// ============================================
// A per-container rAF loop that detects height changes on attached slots and
// cascades automatically. Replaces all explicit _vsRecalcItem wiring.
// Sleeps after VS_IDLE_FRAMES consecutive frames with zero height diffs.

function _vsWake(container) {
    const state = _vsState.get(container);
    if (!state) return;                    // VS not active — legitimate no-op
    state.idleFrames = 0;
    if (state.loopId !== null) return;     // already awake — idempotent
    state.loopId = requestAnimationFrame(() => _vsOnFrame(container));
}

function _vsOnFrame(container) {
    const state = _vsState.get(container);
    if (!state) return;                               // deactivated — stop
    if (container.clientHeight === 0) {               // hidden — sleep, mark stale
        state.loopId = null;
        state.staleMeasurements = true;               // RO settle reconciles on switch-back
        return;
    }

    // READ phase: all measurements before any style write
    const stageTop = state.stage.offsetTop;
    const scrollTop = container.scrollTop - stageTop;
    let firstDirty = -1;
    let anchorDelta = 0; // WI-3: scroll compensation for changes above viewport
    for (let i = 0; i < state.slots.length; i++) {
        const slot = state.slots[i];
        if (!state.attached.has(slot.el)) continue;   // detached can't change height
        const h = slot.el.getBoundingClientRect().height + slot.spacing;
        if (Math.abs(h - slot.height) > VS_EPSILON) {
            // WI-3: if this slot is fully above the viewport top, its height
            // change shifts everything below it — compensate scrollTop so the
            // viewport content stays put.
            if (slot.offset + slot.height <= scrollTop) anchorDelta += (h - slot.height);
            slot.height = h;
            if (firstDirty === -1) firstDirty = i;    // slots are ordered — first hit is topmost
        }
    }

    // WRITE phase
    if (firstDirty !== -1) {
        // Cascade offsets from firstDirty (WI-1: data always, style.top only if attached)
        let offset = state.slots[firstDirty].offset;
        for (let i = firstDirty; i < state.slots.length; i++) {
            const s = state.slots[i];
            s.offset = offset;
            s.el._vsIndex = i; // WI-4: keep index current after cascade
            if (state.attached.has(s.el)) s.el.style.top = offset + 'px';
            offset += s.height;
        }
        state.totalHeight = offset;
        _vsSetStageHeight(state);
        // WI-3: compensate for height changes above the viewport so content
        // under the user's eyes doesn't shift. Uses the scrollTop read at the
        // top of the frame (read phase), not a fresh read mid-write — and adds
        // the stage's own offset back, since the read was stage-relative.
        if (anchorDelta !== 0) container.scrollTop = scrollTop + anchorDelta + stageTop;
        _vsUpdateVisible(container);
        state.idleFrames = 0;
    } else {
        state.idleFrames++;
    }

    if (state.idleFrames >= VS_IDLE_FRAMES) { state.loopId = null; return; }  // sleep
    state.loopId = requestAnimationFrame(() => _vsOnFrame(container));
}

// Hand the stage back to natural flow: inline positioning cleared, every slot
// re-attached to the container IN SLOT ORDER, stage removed. The NODES survive —
// that is the whole point (live streaming bubbles and open tool payloads are in
// those slots, and rebuilding them loses the turn in progress).
function _vsRestoreNaturalFlow(container) {
    const state = _vsState.get(container);
    if (!state) return;
    _vsDeactivate(container);
    state.stage.remove();
    for (const slot of state.slots) {
        const el = slot.el;
        el.style.position = '';
        el.style.top = '';
        el.style.left = '';
        el.style.right = '';
        el.style.margin = '';
        container.appendChild(el);
    }
}

function _vsDeactivate(container) {
    const state = _vsState.get(container);
    if (state) {
        if (state.rafId) cancelAnimationFrame(state.rafId);
        if (state.loopId !== null) cancelAnimationFrame(state.loopId);
        if (state.resizeTimer) clearTimeout(state.resizeTimer);
        _vsState.delete(container);
    }
    if (container._vsOnScroll) {
        container.removeEventListener('scroll', container._vsOnScroll);
        delete container._vsOnScroll;
    }
    if (container._vsOnInteract) {
        container.removeEventListener('click', container._vsOnInteract);
        container.removeEventListener('keydown', container._vsOnInteract);
        delete container._vsOnInteract;
    }
    if (container._vsResizeObserver) {
        container._vsResizeObserver.disconnect();
        delete container._vsResizeObserver;
    }
}

// Append a chat-message element to a container. When virtual scroll is active,
// register it as a slot at the end of the stage; plain append otherwise.
// Natural CSS margins are read BEFORE being zeroed (inline margin:0 makes them
// unreadable afterwards) and stored as slot.spacing together with the
// container's flex gap — this preserves inter-message spacing across all
// future re-measurements.
function _vsAppendMessage(container, el) {
    if (!container) throw new Error('_vsAppendMessage: container required');
    const state = _vsState.get(container);
    if (!state) {
        container.appendChild(el);
        // WI-5: crossing the threshold upward — activate virtual scroll.
        // One frame lets the new component render before it is measured.
        if (container.querySelectorAll('.chat-message').length >= VS_MIN_ITEMS) {
            _vsActivateWhenReady(container);
        }
        return;
    }

    const offset = state.totalHeight;
    el.style.position = 'absolute';
    el.style.top = offset + 'px';
    if (el.classList.contains('user')) {
        el.style.right = '0';
        el.style.left = 'auto';
    } else if (el.classList.contains('tool')) {
        el.style.left = '0';
        el.style.right = '0';
    } else {
        el.style.left = '0';
        el.style.right = 'auto';
    }
    state.stage.appendChild(el);

    const cs = getComputedStyle(el);
    const spacing = (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0) + state.gap;
    el.style.margin = '0';

    // Streaming elements grow — their height is corrected by the frame loop
    // (WI-2). Static elements (tool bubbles) are correct immediately.
    const height = el.offsetHeight + spacing;
    el._vsIndex = state.slots.length; // WI-4: index for binary-search range logic
    state.slots.push({ el, height, offset, spacing });
    state.attached.add(el);
    state.totalHeight = offset + height;
    _vsSetStageHeight(state);

    // WI-2: wake the loop — the new element may grow (streaming) or settle
    // (web components finishing render).
    _vsWake(container);
}

// Remove a transient element (e.g. the vision status bubble) from the flow,
// cleaning up the virtual-scroll slot when active so subsequent messages don't
// leave a gap where the element was.
function _vsRemoveElement(container, el) {
    if (!container || !el) return;
    const state = _vsState.get(container);
    if (!state) {
        el.remove();
        return;
    }
    const idx = state.slots.findIndex(s => s.el === el);
    if (idx === -1) {
        el.remove();
        return;
    }
    const [slot] = state.slots.splice(idx, 1);
    if (state.attached.has(slot.el)) {
        state.stage.removeChild(slot.el);
        state.attached.delete(slot.el);
    }
    // Re-cascade offsets from the top so no gap is left where the slot was.
    let offset = 0;
    for (let i = 0; i < state.slots.length; i++) {
        const s = state.slots[i];
        s.offset = offset;
        s.el._vsIndex = i;
        if (state.attached.has(s.el)) s.el.style.top = offset + 'px';
        offset += s.height;
    }
    state.totalHeight = offset;
    _vsSetStageHeight(state);
    _vsUpdateVisible(container);
}

// Remove every rendered element of an exchange without a full re-render —
// the deletion equivalent of _vsRecalcItem. The slots array is the source of
// truth: detached elements are NOT in the DOM, so querySelectorAll would miss
// them. clickedEl anchors the container lookup (the clicked element is always
// attached).
function _vsRemoveExchangeDom(clickedEl, exchangeId) {
    const container = clickedEl.closest('.conversation-container');
    if (!container) throw new Error(`_vsRemoveExchangeDom: element for exchange ${exchangeId} is not inside a conversation container`);

    const state = _vsState.get(container);
    if (!state) {
        // Virtual scroll inactive — plain flow removal
        for (const el of container.querySelectorAll(`.chat-message[data-exchange-id="${exchangeId}"]`)) el.remove();
        if (!container.querySelector('.chat-message')) {
            renderConversation(); // chat emptied — show the welcome message
            return;
        }
        updateOverallContext();
        return;
    }

    const removed = state.slots.filter(s => s.el.dataset.exchangeId === exchangeId);
    if (removed.length === 0) {
        // Element was never registered as a slot (edge: appended outside the stage)
        clickedEl.remove();
        updateOverallContext();
        return;
    }

    for (const s of removed) {
        if (state.attached.has(s.el)) {
            state.stage.removeChild(s.el);
            state.attached.delete(s.el);
        }
    }

    // WI-3: accumulate heights of removed slots that were fully above the
    // viewport — deleting them shifts content up by their total height.
    const scrollTop = container.scrollTop;
    let removedAbove = 0;
    for (const s of removed) {
        if (s.offset + s.height <= scrollTop) removedAbove += s.height;
    }

    state.slots = state.slots.filter(s => s.el.dataset.exchangeId !== exchangeId);

    if (state.slots.length === 0) {
        renderConversation(); // chat emptied — show the welcome message
        return;
    }

    // Cascade all offsets from the top (a deletion can remove multiple slots).
    // WI-1: only write style.top to attached elements — detached slots get
    // their top refreshed at attach time in _vsUpdateVisible.
    let offset = 0;
    for (let i = 0; i < state.slots.length; i++) {
        const s = state.slots[i];
        s.offset = offset;
        s.el._vsIndex = i; // WI-4: rebuild indices after slot removal
        if (state.attached.has(s.el)) s.el.style.top = offset + 'px';
        offset += s.height;
    }
    state.totalHeight = offset;
    _vsSetStageHeight(state);

    // WI-3: keep viewport content stationary when deleting above the viewport.
    if (removedAbove > 0) container.scrollTop = scrollTop - removedAbove;

    _vsUpdateVisible(container);
    updateOverallContext();
}

function renderExchange(exchange, targetContainer = null) {
    const container = targetContainer || getActiveContainer();
    if (exchange.type === 'tool') {
        // Legacy entry point (no live caller passes a tool exchange — live
        // tools go through _runnerToolStart); still renders the strip shape.
        const legacyChatId = container?.dataset?.chatId || currentChatId;
        const stripEl = _buildToolRunStripEl([exchange], { chatId: legacyChatId });
        if (container) _vsAppendMessage(container, stripEl);
        const assistantEl = _buildExchangeAssistantElement(exchange, { sessionId: legacyChatId });
        if (assistantEl) {
            if (container) _vsAppendMessage(container, assistantEl);
            if (exchange.assistant?.isComplete) finalizeAssistantElement(assistantEl, exchange.id);
        }
        return;
    }

    // Parse timestamps from content
    const userParsed = parseTimestamp(exchange.user.content);
    const userTimestamp = userParsed.timestamp || (exchange.timestamp && !isNaN(exchange.timestamp) ? new Date(exchange.timestamp).toISOString().slice(0,16).replace('T',' @ ') : '');
    
    // User message
    const userEl = document.createElement('div');
    userEl.className = 'chat-message user';
    userEl.dataset.exchangeId = exchange.id;
    if (exchange._userMsgId) userEl.dataset.messageId = exchange._userMsgId;

    let userContent = renderMarkdown(userParsed.cleanContent);

    // Add attachment previews
    if (exchange.user?.attachments?.length > 0) {
        userContent += '<div class="message-attachments"><nui-lightbox loop>';
        for (const att of exchange.user.attachments) {
            // imgSrc resolves to a server URL (from API); blob: scheme no longer used
            const imgSrc = att.blobUrl || att.dataUrl || '';
            userContent += `<img src="${imgSrc}" alt="${att.name}" data-lightbox-src="${imgSrc}" class="chat-attachment">`
        }
        userContent += '</nui-lightbox></div>';
    }
    
    userEl.innerHTML = `
        <div class="message-header">
            You <span class="message-timestamp">${userTimestamp}</span>
            <span class="embed-status" data-embed-status="unknown" title="Embed status unknown">
                <span class="embed-status-dot"></span>
            </span>
            <span class="user-pending-indicator visible">
                <span class="dot">.</span><span class="dot">.</span><span class="dot">.</span>
            </span>
        </div>
        <div class="message-content">${userContent}</div>
        <div class="message-actions-user">
            <nui-button class="action-btn edit-message" title="Edit Message"><button type="button" aria-label="Edit Message"><nui-icon name="edit"></nui-icon></button></nui-button>
            <nui-button class="action-btn delete-message" title="Delete Message"><button type="button" aria-label="Delete Message"><nui-icon name="delete"></nui-icon></button></nui-button>
        </div>
    `;

    // Bind user message action buttons
    userEl.querySelector('.edit-message')?.addEventListener('click', () => startEditMode(exchange.id, 'user'));
    userEl.querySelector('.delete-message')?.addEventListener('click', () => {
        _runnerDeleteMessage(exchange, 'user');
    });

    if (container) _vsAppendMessage(container, userEl);
    _decoratePendingSend(userEl, exchange);

    setEmbedStatus(exchange.id, exchange.user?.embedStatus || 'unknown', exchange.user?.embedError, 'user');

    // Attachment images open through the delegated handler on #messages, which
    // drives the declarative <nui-lightbox> by element. No per-image listeners
    // here — those were lost whenever the container was rebuilt from a snapshot
    // (which is how a loaded conversation renders), so attachments worked only
    // on messages this session had just sent.

    // Assistant message (if exists)
    if (exchange.assistant.content || exchange.assistant.isStreaming) {
        // Clean up any duplicate timestamps from historical data
        const cleanedContent = stripExtraTimestamps(exchange.assistant.content);
        const assistantParsed = parseTimestamp(cleanedContent);
        const vers = exchange.assistant?.versions || [];
            const tsMs = (vers.length > 0 && vers[exchange.assistant?.currentVersion || 0]?.timestamp) || exchange.timestamp || Date.now();
            const assistantTimestamp = assistantParsed.timestamp || new Date(tsMs).toISOString().slice(0,16).replace('T',' @ ');
        
        const assistantEl = createAssistantElement(exchange.id, assistantTimestamp, exchange.model);
        assistantEl.dataset.chatId = container?.dataset?.chatId || currentChatId;
        // For historical messages, we already have the clean content
        // Store expected length to prevent re-parsing issues
        const tsLen = exchange.assistant.content.length - assistantParsed.cleanContent.length;
        if (tsLen > 0) {
            assistantEl.dataset.timestampLen = tsLen.toString();
            assistantEl.dataset.timestampStripped = 'true';
        }
        updateAssistantContent(assistantEl, assistantParsed.cleanContent, exchange.assistant.reasoning_content);
        const aEmbed = assistantEl.querySelector('.embed-status');
        if (aEmbed) _applyEmbedStatusAttrs(aEmbed, exchange.assistant.embedStatus || 'pending', exchange.assistant.embedError);
        if (container) _vsAppendMessage(container, assistantEl);

        if (exchange.assistant.isComplete) {
            finalizeAssistantElement(assistantEl, exchange.id);
        }
    }
}

// Header timestamp format shared by user + assistant messages.
function formatHeaderTimestamp(tsMs) {
    return new Date(tsMs || Date.now()).toISOString().slice(0, 16).replace('T', ' @ ');
}

function createAssistantElement(exchangeId, timestamp = '', modelName = '') {
    const el = document.createElement('div');
    el.className = 'chat-message assistant';
    el.dataset.exchangeId = exchangeId;
    const label = modelName || 'Assistant';
    el.innerHTML = `
        <div class="message-header message-header-flex">
            <span>${label}</span>${timestamp ? ` <span class="message-timestamp">${timestamp}</span>` : ''}
            <span class="embed-status" data-embed-status="unknown" title="Embed status unknown">
                <span class="embed-status-dot"></span>
            </span>
            <span class="streaming-indicator visible">
                <span class="dot">.</span><span class="dot">.</span><span class="dot">.</span>
            </span>
            <span class="context-usage-display">
                <span class="usage-values">--</span>
            </span>
        </div>
        <div class="progress-status"></div>
        <div class="message-content">
            <div class="assistant-waiting">
                <span class="assistant-waiting-spinner"></span>
                <span class="assistant-waiting-text">Waiting for response…</span>
            </div>
        </div>
        <div class="message-actions">
            <nui-button class="action-btn speaker" title="Read Aloud"><button type="button" aria-label="Read Aloud"><nui-icon name="headphones"></nui-icon></button></nui-button>
            <div class="spacer"></div>
            <nui-button class="action-btn copy-message" title="Copy Message"><button type="button" aria-label="Copy Message"><nui-icon name="content_copy"></nui-icon></button></nui-button>
            <nui-button class="action-btn edit-message" title="Edit Message"><button type="button" aria-label="Edit Message"><nui-icon name="edit"></nui-icon></button></nui-button>
            <nui-button class="action-btn delete-message" title="Delete Message"><button type="button" aria-label="Delete Message"><nui-icon name="delete"></nui-icon></button></nui-button>
        </div>
    `;

    // Bind action buttons — speaker toggles play/pause/resume; shift-click
    // re-renders from the start (new request, e.g. changed voice).
    el.querySelector('.speaker')?.addEventListener('click', (e) => toggleTts(exchangeId, el, { shift: e.shiftKey }));
    el.querySelector('.copy-message')?.addEventListener('click', (e) => copyMessageToClipboard(exchangeId, e.currentTarget));
    el.querySelector('.edit-message')?.addEventListener('click', () => startEditMode(exchangeId, 'assistant'));
    el.querySelector('.delete-message')?.addEventListener('click', () => {
        _runnerDeleteMessage(conversation.getExchange(exchangeId), 'assistant');
    });

    return el;
}

function updateUsageDisplay(el, contextData, usageData = null, streamStats = null) {
    if (!el || !contextData) return;
    const displaySpan = el.querySelector('.context-usage-display');
    const valueSpan = el.querySelector('.usage-values');
    if (!displaySpan || !valueSpan) return;

    if (contextData.used_tokens !== undefined) {
        displaySpan.style.display = 'inline-block';

        // Compact token formatting (e.g., 36139 -> "36K")
        function formatTokensCompact(n) {
            if (n >= 1000000) return Math.round(n / 100000) / 10 + 'M';
            if (n >= 1000) return Math.round(n / 100) / 10 + 'K';
            return n.toString();
        }

        const isEstimate = contextData.isEstimate;
        let text = `${isEstimate ? '~' : ''}${formatTokensCompact(contextData.used_tokens)}`;

        let windowSize = contextData.window_size;
        if (!windowSize) {
            const modelConfig = models.find(m => m.id === currentModel);
            if (modelConfig && modelConfig.capabilities?.contextWindow) {
                windowSize = modelConfig.capabilities.contextWindow;
            }
        }

        if (windowSize) {
            text += ` / ${formatTokensCompact(windowSize)}`;
        }
        text += ' Tokens';

        // Runner streamStats shape: { ttftMs, durationMs, approxTokens, aborted }.
        if (streamStats && usageData && usageData.completion_tokens && streamStats.durationMs) {
            const tps = (usageData.completion_tokens / (streamStats.durationMs / 1000)).toFixed(1);
            text += ` | ${streamStats.ttftMs}ms TTFT | ${tps} T/s`;
        } else if (streamStats && streamStats.ttftMs != null) {
            text += ` | ${streamStats.ttftMs}ms TTFT`;
        }

        // Retirement: show what the transform saved this request (when the
        // per-chat retirement is enabled and reported savings).
        if (contextData.savings && contextData.savings.retired_bytes > 0) {
            text += ` | retired: ${(contextData.savings.retired_bytes / 1000).toFixed(0)}K chars, ${contextData.savings.retired_count} tombstoned`;
        }

        // Only update if value changed - prevents tooltip flicker
        if (valueSpan.textContent !== text) {
            valueSpan.textContent = text;
        }

        // Add full context info as tooltip for debugging
        let debugText = [];
        for (const [key, val] of Object.entries(contextData)) {
            if (key !== 'isEstimate') {
                debugText.push(`${key}: ${val !== null && typeof val === 'object' ? JSON.stringify(val) : val}`);
            }
        }
        const newTitle = debugText.length > 0 ? debugText.join('\n') : '';
        if (displaySpan.title !== newTitle) {
            displaySpan.title = newTitle;
        }
    }
}

// chatId -> last real gateway context reading (never the char/4 estimate).
const lastRealContext = new Map();

// The pill shows the SELECTED conversation's usage. An explicit reading carries
// its owning `chatId`; a background chat's reading is recorded, never painted.
async function updateOverallContext(contextData = null, chatId = currentChatId) {
    if (!elements.overallContextProgressWrap) return;

    // Authoritative-source guard: the last real gateway context reading PER
    // CHAT. A real reading (from run.end / snapshot) must never be overwritten
    // by the char/4 estimate — the estimate ignores tool results and
    // reasoning_content, so it's always lower and would clobber the true value.
    // An explicit reading is filed under ITS chat: a background chat's run.end
    // or attach snapshot is recorded and nothing is painted, because the pill
    // shows the selected conversation only (#74).
    if (contextData) {
        if (!contextData.isEstimate && contextData.used_tokens != null) {
            lastRealContext.set(chatId, contextData);
        }
        if (chatId !== currentChatId) return;
    }

    if (!contextData || contextData.isEstimate) {
        // Post-BFF source of truth: the live conversation in activeConversations.
        // Find the LATEST exchange carrying a real gateway context (walk back —
        // the last exchange may be a tool/pending one without context yet).
        const conv = activeConversations.get(currentChatId) || conversation;
        const exs = conv?.exchanges || [];
        let foundContext = null;
        for (let i = exs.length - 1; i >= 0 && !foundContext; i--) {
            const a = exs[i]?.assistant;
            if (a?.context) foundContext = a.context;
            else if (a?.versions?.length) {
                const v = a.versions[a.currentVersion || 0];
                if (v?.context) foundContext = v.context;
            }
        }

        if (foundContext) {
            contextData = foundContext;
            lastRealContext.set(currentChatId, foundContext);
        } else if (lastRealContext.has(currentChatId)) {
            // No fresh real reading available — reuse the last real one rather
            // than degrade to the lossy estimate.
            contextData = lastRealContext.get(currentChatId);
        } else {
            // Rough estimation from the in-memory exchanges (no gateway/API call).
            let textLength = 0;
            const strip = (s) => (typeof s === 'string' ? s.replace(/<think>[\s\S]*?<\/think>/g, '') : '');
            for (const ex of (conv?.getAll ? conv.getAll() : exs)) {
                textLength += strip(ex.user?.content).length + strip(ex.assistant?.content).length + strip(ex.tool?.content).length;
            }
            if (textLength > 0) {
                // Heuristic: ~4 chars per token for English
                contextData = { used_tokens: Math.ceil(textLength / 4), isEstimate: true };
            }
        }
    }

    // The wrapper is always visible via CSS, context-progress-wrap class handles display

    const usedTokens = (contextData && contextData.used_tokens) ? contextData.used_tokens : 0;
    const isEstimate = contextData && contextData.isEstimate;
    
    // Compact token formatting (e.g., 36139 -> "36K")
    function formatTokensCompact(n) {
        if (n >= 1000000) return Math.round(n / 100000) / 10 + 'M';
        if (n >= 1000) return Math.round(n / 100) / 10 + 'K';
        return n.toString();
    }
    
    let text = `${isEstimate ? '~' : ''}${formatTokensCompact(usedTokens)}`;
    let pct = 0;
    let knownLimit = false;

    const modelConfig = models.find(m => m.id === currentModel);

    if (modelConfig && modelConfig.capabilities?.contextWindow) {
        text += ` / ${formatTokensCompact(modelConfig.capabilities.contextWindow)} Tokens`;
        pct = Math.min(100, Math.max(0, (usedTokens / modelConfig.capabilities.contextWindow) * 100));
        knownLimit = true;
    } else if (contextData && contextData.window_size) {
        // Fallback to backend reported window size if model list lacks it
        text += ` / ${formatTokensCompact(contextData.window_size)} Tokens`;
        pct = Math.min(100, Math.max(0, (usedTokens / contextData.window_size) * 100));
        knownLimit = true;
    } else {
        text += ` / ? Tokens`;
    }

    if (elements.overallContextProgressWrap) {
        // No native title dump — the nui-tooltip carries the full picture.
        elements.overallContextProgressWrap.title = '';
    }

    if (elements.overallContextProgress) {
        elements.overallContextProgress.setAttribute('value', pct || 0);
        
        // Dim the icon if we genuinely do not know the context limit, or if no model is selected
        if (!knownLimit || !currentModel) {
            elements.overallContextProgress.style.opacity = '0.3';
            elements.overallContextProgress.removeAttribute('variant');
        } else {
            elements.overallContextProgress.style.opacity = '1';
            // Change variant to warning/orange if context is full
            if (pct >= 100) {
                elements.overallContextProgress.setAttribute('variant', 'warning');
            } else {
                elements.overallContextProgress.removeAttribute('variant');
            }
        }
    }

    if (elements.overallContextTooltip) {
        // The nui-tooltip is the single context detail surface (hover disabled).
        // Populated whenever context data changes; the pill click toggles it.
        elements.overallContextTooltip.innerHTML = buildContextDetailHtml(contextData);
    }
}

// Click the context pill → toggle the rich nui-tooltip detail panel above it.
// Hover/focus are disabled on the tooltip (`disabled`) — open is click-only.
function toggleContextDetailPop() {
    const tip = elements.overallContextTooltip;
    const wrap = elements.overallContextProgressWrap;
    if (!tip || !wrap) return;
    if (tip.matches(':popover-open')) { _hideContextTooltip(tip); return; }
    // Refresh content from the authoritative last real reading on open.
    tip.innerHTML = buildContextDetailHtml(lastRealContext.get(currentChatId) || null);
    tip.showPopover();
    positionContextTooltip(tip, wrap);
}

// Close the context tooltip via its ORIGINAL hidePopover (the instance one is
// neutralized to disable the nui-tooltip's scroll-close).
function _hideContextTooltip(tip) {
    if (tip._ctxOriginalHidePopover) tip._ctxOriginalHidePopover();
    else tip.hidePopover?.();
}

// Place the context tooltip above the pill, centered with the arrow pointing at it.
// Flips below the pill when there is no room above.
function positionContextTooltip(tip, wrap) {
    const rect = wrap.getBoundingClientRect();
    const pr = tip.getBoundingClientRect();
    const pad = 8;
    const gap = 10;
    let top = rect.top - pr.height - gap;
    let placement = 'top';
    if (top < pad) { top = rect.bottom + gap; placement = 'bottom'; }
    let left = rect.left + rect.width / 2 - pr.width / 2;
    left = Math.max(pad, Math.min(left, window.innerWidth - pr.width - pad));
    tip.style.top = `${top}px`;
    tip.style.left = `${left}px`;
    tip.style.margin = '0';
    tip.setAttribute('data-placement', placement);
    const arrow = (rect.left + rect.width / 2) - left;
    tip.style.setProperty('--arrow-left', `${Math.max(16, Math.min(arrow, pr.width - 16))}px`);
}

// §5c report view: headline rows + turn sparkline + savings + retirements.
function buildContextDetailHtml(contextData) {
    const fmtK = n => n >= 1000000 ? (Math.round(n / 100000) / 10) + 'M'
        : n >= 1000 ? (Math.round(n / 100) / 10) + 'K' : String(Math.round(n));
    let html = buildContextTooltipHtml(contextData);

    const entry = _contextReports.get(currentChatId);
    const history = entry?.history || [];

    // Sparkline: wire (accent) vs raw (dim) over the last ~30 turns.
    if (history.length >= 2) {
        const turns = history.slice(-30);
        const W = 240, H = 48;
        const max = Math.max(...turns.map(t => Math.max(t.rawTokens || 0, t.wireTokens || 0)), 1);
        const px = i => (i / (turns.length - 1)) * W;
        const py = v => H - (v / max) * (H - 4) - 2;
        const line = key => turns.map((t, i) => `${px(i).toFixed(1)},${py(t[key] || 0).toFixed(1)}`).join(' ');
        html += `<div class="ctx-section"><div class="ctx-section-title">Turns — wire vs raw</div>` +
            `<svg class="ctx-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">` +
            `<polyline points="${line('rawTokens')}" class="ctx-spark-raw"/>` +
            `<polyline points="${line('wireTokens')}" class="ctx-spark-wire"/>` +
            `</svg>` +
            `<div class="ctx-spark-legend"><span class="ctx-leg-wire">wire</span><span class="ctx-leg-raw">raw</span><span class="ctx-leg-n">${turns.length} turns</span></div></div>`;
    }

    // Latest turn savings breakdown.
    const last = history[history.length - 1];
    if (last && last.retiredSavedBytes > 0) {
        html += `<div class="ctx-section"><div class="ctx-section-title">Savings (latest turn)</div>` +
            `<div class="ctx-tip-row"><span>retired</span><b>−${fmtK(last.retiredSavedBytes)}B (${last.retiredCount})</b></div></div>`;
    }

    // Active retirements (tombstones) with their distillations.
    const retirements = entry?.retirements || {};
    const rList = Object.values(retirements);
    if (rList.length > 0) {
        const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const rows = rList.map(r => {
            const when = r.at ? new Date(r.at).toLocaleDateString() : '';
            const name = r.msgIdx != null ? `m${r.msgIdx}` : (r.label || 'retired');
            return `<div class="ctx-retire-row"><b>${esc(name)}</b><span>${esc(r.distill)}</span><i>${esc(when)}</i></div>`;
        }).join('');
        html += `<div class="ctx-section"><div class="ctx-section-title">Retired messages (${rList.length})</div>${rows}</div>`;
    }

    return `<div class="ctx-detail">${html}</div>`;
}

// Pretty context tooltip (nui-tooltip rich content). Rows render only when the
// data exists — an estimate-only reading shows just the headline.
function buildContextTooltipHtml(contextData) {
    const fmtK = n => n >= 1000000 ? (Math.round(n / 100000) / 10) + 'M'
        : n >= 1000 ? (Math.round(n / 100) / 10) + 'K' : String(Math.round(n));
    // Headline: used tokens (compact) + window size, derived from contextData so
    // the detail panel renders correctly without an externally passed string.
    const usedTokens = contextData?.used_tokens ?? 0;
    const isEstimate = contextData?.isEstimate;
    let head = `${isEstimate ? '~' : ''}${fmtK(usedTokens)}`;
    const win = contextData?.window_size
        || models.find(m => m.id === currentModel)?.capabilities?.contextWindow;
    if (win) head += ` / ${fmtK(win)}`;
    const rows = [];
    const row = (label, value) => rows.push(`<div class="ctx-tip-row"><span>${label}</span><b>${value}</b></div>`);
    row('Wire (next request)', head);
    if (contextData && !contextData.isEstimate) {
        if (contextData.raw_tokens != null) row('Raw (no measures)', fmtK(contextData.raw_tokens));
        if (contextData.reasoning_tokens != null && contextData.reasoning_tokens > 0) row('Reasoning on wire', fmtK(contextData.reasoning_tokens));
        const s = contextData.savings;
        if (s && s.retired_bytes > 0) {
            row('Savings', `retired −${fmtK(s.retired_bytes)}B (${s.retired_count})`);
        }
        if (contextData.cache_hint) row('Cache prefix', contextData.cache_hint);
    }
    return `<div class="ctx-tip">${rows.join('')}</div>`;
}



function setEmbedStatus(exchangeId, status, error = null, role = 'assistant') {
    const el = document.querySelector(`.chat-message.${role}[data-exchange-id="${exchangeId}"] .embed-status`);
    if (!el) return;
    _applyEmbedStatusAttrs(el, status, error);
}

// Direct attribute set on an embed-status element (no DOM query — for detached elements)
function _applyEmbedStatusAttrs(el, status, error = null) {
    el.dataset.embedStatus = status || 'unknown';
    const tooltip = status === 'embedded'
        ? 'Embedded in vector search'
        : status === 'pending'
            ? 'Embedding queued...'
            : status === 'failed'
                ? `Embed failed: ${error || 'unknown'}`
                : 'Embed status unknown';
    el.title = tooltip;
}

function connectEmbedEvents(chatId) {
    disconnectEmbedEvents();
    if (!chatId || CONFIG.enableBackend !== true) return;
    _embedEventChatId = chatId;
    const base = CONFIG.backendUrl || '';
    const url = `${base}/api/embed-events?chatId=${encodeURIComponent(chatId)}`;
    const es = new EventSource(url);
    es.addEventListener('embed-status', (e) => {
        try {
            const event = JSON.parse(e.data);
            if (!event || event.chatId !== _embedEventChatId) return;
            _applyEmbedEvent(event);
        } catch (err) {}
    });
    es.onerror = () => {
        // EventSource auto-reconnects; log only on hard failures
        if (es.readyState === EventSource.CLOSED) {
            console.warn('[Embed] SSE connection closed permanently for chat:', chatId);
        }
    };
    _embedEventSource = es;
}

function disconnectEmbedEvents() {
    if (_embedEventSource) {
        _embedEventSource.close();
        _embedEventSource = null;
    }
    _embedEventChatId = null;
}

function _applyEmbedEvent(event) {
    // event: { chatId, msgIdx, messageId, embedStatus, embedError }
    const conv = activeConversations.get(event.chatId);
    if (!conv || !conv.exchanges) return;

    // Try exact msgIdx match first (works for loaded exchanges with _asstMsgIdx/_userMsgIdx)
    for (const ex of conv.exchanges) {
        if (ex._asstMsgIdx === event.msgIdx) {
            if (ex.assistant && ex.assistant.embedStatus !== event.embedStatus) {
                ex.assistant.embedStatus = event.embedStatus;
                ex.assistant.embedError = event.embedError || null;
            }
            setEmbedStatus(ex.id, event.embedStatus, event.embedError);
            return;
        }
        if (ex._userMsgIdx === event.msgIdx) {
            setEmbedStatus(ex.id, event.embedStatus, event.embedError, 'user');
            return;
        }
    }

    // Fallback: positional matching for live exchanges that don't have msgIdx set yet
    // (SSE event may arrive before _syncMessage's .then() sets _asstMsgIdx)
    const asstExchanges = conv.exchanges.filter(ex =>
        ex.assistant && (ex.assistant.content || ex.assistant.isComplete)
    );
    const userExchanges = conv.exchanges.filter(ex =>
        ex.user && ex.user.content
    );

    // Estimate exchange index from msgIdx: even=user, odd=assistant (simple chats)
    // For tool exchanges, this is approximate but works as a fallback
    const estIdx = Math.floor(event.msgIdx / 2);
    const isUser = event.msgIdx % 2 === 0;

    if (isUser && estIdx < userExchanges.length) {
        const ex = userExchanges[estIdx];
        if (ex._userMsgIdx === undefined) ex._userMsgIdx = event.msgIdx;
        setEmbedStatus(ex.id, event.embedStatus, event.embedError, 'user');
    } else if (!isUser && estIdx < asstExchanges.length) {
        const ex = asstExchanges[estIdx];
        if (ex._asstMsgIdx === undefined) ex._asstMsgIdx = event.msgIdx;
        if (ex.assistant && ex.assistant.embedStatus !== event.embedStatus) {
            ex.assistant.embedStatus = event.embedStatus;
            ex.assistant.embedError = event.embedError || null;
        }
        setEmbedStatus(ex.id, event.embedStatus, event.embedError);
    }
}

function updateAssistantContent(el, content, reasoningContent = null) {
    const contentDiv = el.querySelector('.message-content');
    if (!contentDiv) return;

    // The waiting-for-response placeholder is a pre-stream state. Any content
    // pass (even empty — history rebuild) means the stream started; drop it.
    const waitingEl = contentDiv.querySelector('.assistant-waiting');
    if (waitingEl) waitingEl.remove();

    let visibleContent = content;

    // Strip the injected timestamp from visible content (shown in header)
    if (el.dataset.timestampLen && visibleContent.startsWith('[')) {
        const len = parseInt(el.dataset.timestampLen);
        if (visibleContent.length >= len) {
            visibleContent = visibleContent.substring(len).trim();
        } else if (visibleContent.length < 20) {
            // Not enough content yet, likely still building up timestamp
            return;
        }
    } else if (visibleContent.startsWith('[')) {
        // Fallback: try to parse timestamp (for backwards compatibility)
        const tsParsed = parseTimestamp(visibleContent);
        visibleContent = tsParsed.cleanContent;
    }

    // Hide the entire assistant bubble if it's completely empty (or just contained the stripped TOOL_CALL)
    if (!visibleContent.trim() && (!reasoningContent || !reasoningContent.trim())) {
        el.style.display = 'none';
        // Note: we don't return here, so it updates the internal state in case it needs to re-appear later
    } else {
        el.style.display = '';
    }

    // Skip if content hasn't changed (prevents redundant renders during streaming)
    const rKey = reasoningContent || '';
    if (contentDiv.dataset.lastContent === visibleContent && contentDiv.dataset.lastReasoning === rKey) return;
    contentDiv.dataset.lastContent = visibleContent;
    contentDiv.dataset.lastReasoning = rKey;

    // Check if thinking-content is currently scrolled to bottom to maintain it
    let thinkingScrollTop = 0;
    let thinkingWasAtBottom = true;
    const oldThinkingContent = contentDiv.querySelector('.thinking-content');
    if (oldThinkingContent) {
        thinkingScrollTop = oldThinkingContent.scrollTop;
        const tolerance = 10;
        thinkingWasAtBottom = Math.abs(oldThinkingContent.scrollHeight - oldThinkingContent.scrollTop - oldThinkingContent.clientHeight) <= tolerance;
    }

    // Parse thinking and answer
    const parsed = parseThinking(visibleContent);
    
    // Explicit API reasoning_content overrides inline <think> tags
    if (reasoningContent) {
        parsed.thinking = reasoningContent;
        // if explicitly passed via API, the content doesn't have <think> tags so answer is just the content.
        // If we have reasoning but no main answer yet while streaming, reasoning is currently active.
        if (el.dataset.isStreaming === 'true' && !visibleContent.trim()) {
            parsed.isStreaming = true;
        }
    }

    // Use the element's actual streaming state, not just whether <think> is open
    const isNetworkStreaming = el.dataset.isStreaming === 'true';

    // INCREMENTAL DOM UPDATE PATTERN:
    // Only create elements once, then update in place

    // === THINKING BLOCK ===
    const thinkingId = 'thinking-' + el.dataset.exchangeId;
    let thinkingBlock = contentDiv.querySelector('.thinking-block');

    if (parsed.thinking !== null) {

        if (!thinkingBlock) {
            // Create thinking block once - it doesn't exist yet
            thinkingBlock = document.createElement('div');
            thinkingBlock.className = thinkingBlockClass(_thinkingChatId(el));
            thinkingBlock.id = thinkingId;
            thinkingBlock.innerHTML = `
                <div class="thinking-header" onclick="toggleThinking('${thinkingId}')">
                    <nui-icon name="lightbulb_2" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><use href="/lib/nui_wc2/NUI/assets/material-icons-sprite.svg#image"></use></svg></nui-icon>
                    <span class="thinking-title">Thoughts</span>
                    <span class="thinking-toggle">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="6 9 12 15 18 9"></polyline>
                        </svg>
                    </span>
                </div>
                <div class="thinking-content"></div>
            `;
            contentDiv.appendChild(thinkingBlock);
        }

        // Update existing thinking block state and content
        // Always stay collapsed by default - user manually expands if they want to see it
        if (parsed.isStreaming) {
            thinkingBlock.classList.add('streaming');
            const titleEl = thinkingBlock.querySelector('.thinking-title');
            if (titleEl) titleEl.textContent = 'Thinking...';
        } else {
            thinkingBlock.classList.remove('streaming');
            const titleEl = thinkingBlock.querySelector('.thinking-title');
            if (titleEl) titleEl.textContent = 'Thoughts';
        }

        // Update thinking content text - only this changes during streaming
        const thinkingContent = thinkingBlock.querySelector('.thinking-content');
        if (thinkingContent) {
            thinkingContent.textContent = parsed.thinking;
        }
    } else if (thinkingBlock) {
        // No thinking but element exists - could remove it, or leave for now
        // Keeping it preserves collapsed state if user interacted with it
    }

    // === ANSWER BLOCK ===
    // Track answer container for incremental updates
    let answerContainer = contentDiv.querySelector('.answer-container');

    if (parsed.answer) {
        if (!answerContainer) {
            // Create answer container once
            answerContainer = document.createElement('div');
            answerContainer.className = 'answer-container';
            contentDiv.appendChild(answerContainer);

            const nuiMd = document.createElement('nui-markdown');
            answerContainer.appendChild(nuiMd);
            answerContainer.dataset.lastAnswer = '';
        }

        const nuiMd = answerContainer.querySelector('nui-markdown');
        if (nuiMd) {
            // Diff against the last RENDERED answer string, not its length:
            // sanitization can rewrite the head retroactively (a model-echoed
            // leading timestamp renders as a literal partial like "[2026-09"
            // until it completes and parseTimestamp strips it). Length-only
            // diffing then appends the wrong tail — the classic artifact was
            // "[2026-09" + "he honest inventory" (prefix kept, head eaten).
            const prevAnswer = answerContainer.dataset.lastAnswer || '';
            const extendsPrev = parsed.answer.startsWith(prevAnswer);

            if (isNetworkStreaming) {
                if (!nuiMd._isStreaming) nuiMd.beginStream();
                if (extendsPrev) {
                    const chunk = parsed.answer.slice(prevAnswer.length);
                    if (chunk) nuiMd.appendChunk(chunk);
                } else {
                    // Head changed retroactively — append-only diffing would
                    // corrupt the render. Reset and replay the full answer.
                    nuiMd.endStream();
                    nuiMd.beginStream();
                    nuiMd.appendChunk(parsed.answer);
                }
                answerContainer.dataset.lastAnswer = parsed.answer;
            } else {
                if (nuiMd._isStreaming) {
                    // End of an active stream
                    if (extendsPrev) {
                        const chunk = parsed.answer.slice(prevAnswer.length);
                        if (chunk) nuiMd.appendChunk(chunk);
                    } else {
                        nuiMd.endStream();
                        nuiMd.beginStream();
                        nuiMd.appendChunk(parsed.answer);
                    }
                    nuiMd.endStream();
                    answerContainer.dataset.lastAnswer = parsed.answer;
                } else if (parsed.answer !== prevAnswer) {
                    // Complete message (e.g. from history load)
                    if (window.nui?.util?.markdownToHtml) {
                        nuiMd.innerHTML = window.nui.util.markdownToHtml(parsed.answer);
                        // Prevent automatic connectedCallback from double-parsing if appended to DOM later.
                        // Use _processed (NOT _isStreaming) — this element is complete, not streaming;
                        // marking it streaming would make endStream() crash on missing _tempContainer
                        // and block a later regeneration's beginStream().
                        nuiMd._processed = true;
                        // Self-injected HTML skips the component's own render —
                        // and that render is where narration controls are created.
                        window.nui.util.enhanceNarration?.(nuiMd);
                    } else {
                        // Module not ready: rely on declarative markup that upgrades automatically later
                        const safeContent = parsed.answer.replace(/<\/script/gi, '<\\/script');
                        nuiMd.innerHTML = `<script type="text/markdown">\n${safeContent}\n</script>`;
                    }
                    answerContainer.dataset.lastAnswer = parsed.answer;
                }
            }
        }
    }

    // Restore thinking-content scroll position
    const newThinkingContent = contentDiv.querySelector('.thinking-content');
    if (newThinkingContent) {
        if (thinkingWasAtBottom) {
            newThinkingContent.scrollTop = newThinkingContent.scrollHeight;
        } else {
            newThinkingContent.scrollTop = thinkingScrollTop;
        }
    }

    // WI-2: streaming content changes the element's height — wake the loop
    // so it detects the growth and cascades. Keeps the loop awake through
    // generation pauses > 0.5s (VS_IDLE_FRAMES).
    const container = el.closest('.conversation-container');
    if (container) _vsWake(container);
}

window.toggleThinking = function(id) {
    const el = document.getElementById(id);
    if (el) {
        const isCollapsing = !el.classList.contains('collapsed');
        el.classList.toggle('collapsed');
        el.dataset.userToggled = 'true';  // Track that user manually toggled
        // This click is the one event that defines the preference for the chat.
        rememberThinkingOpen(_thinkingChatId(el), !isCollapsing);

        // When collapsing, scroll to bottom first so most recent thinking shows
        if (isCollapsing) {
            const content = el.querySelector('.thinking-content');
            if (content) {
                content.scrollTop = content.scrollHeight;
            }
        }

        // WI-2: height change detected by the frame loop (container click
        // listener wakes it). toggleThinking is now a pure CSS class toggle.
    }
};

// Force-finalize the nui-markdown streaming render on an assistant bubble.
// Flips isStreaming to 'false' (idempotent — done path already did it via
// finalizeAssistantElement, error/aborted paths never did), resets the render
// dedup keys so the final updateAssistantContent call can't be skipped, then
// re-renders complete content. The non-streaming branch runs endStream(),
// draining the trailing partial block from _tempContainer into the stable DOM.
// Closes the race where a debounced timer fires after the terminal event and
// leaves the tail as raw markdown (far more likely in background tabs where
// setTimeout is throttled to ≥1000ms).
function forceFinalizeMarkdownStream(el, content, reasoningContent = null) {
    const contentDiv = el.querySelector('.message-content');
    if (!contentDiv) return;
    el.dataset.isStreaming = 'false';
    delete contentDiv.dataset.lastContent;
    delete contentDiv.dataset.lastReasoning;
    updateAssistantContent(el, content, reasoningContent);
}

function showCompactionIndicator(el, data) {
    const contentDiv = el.querySelector('.message-content');
    if (!contentDiv) return;
    
    let compactEl = contentDiv.querySelector('.compaction-indicator');
    if (!compactEl) {
        compactEl = document.createElement('div');
        compactEl.className = 'compaction-indicator';
        compactEl.innerHTML = '<span class="icon">ðŸ“</span> Compacting context...';
        contentDiv.insertBefore(compactEl, contentDiv.firstChild);
    }
}

function updateCompactionProgress(el, data) {
    // Could show progress bar here
}

function hideCompactionIndicator(el) {
    const compactEl = el.querySelector('.compaction-indicator');
    if (compactEl) {
        compactEl.remove();
    }
}

// Failed run → Retry affordance on the error bubble: re-runs the pending
// user turn server-side (drops the failure note, kicks the runner). Hidden
// for notes the runner marked non-retryable (no-model, tool-hop cap) — their
// remedy is not a re-run.
function _attachRetryControl(el, retryable) {
    if (el.querySelector('.retry-run')) return;
    const actions = el.querySelector('.message-actions');
    if (!actions) return;
    const btn = document.createElement('nui-button');
    btn.className = 'action-btn retry-run';
    btn.title = 'Retry this run';
    btn.innerHTML = '<button type="button" aria-label="Retry this run"><nui-icon name="sync"></nui-icon></button>';
    // Click can only originate from the visible chat — currentChatId at click
    // time IS the conversation this bubble belongs to.
    btn.addEventListener('click', () => {
        runnerClient.retry(currentChatId).catch((err) => {
            console.error('Retry failed', err);
            nui.components.dialog.alert('Retry failed', err?.message || 'Unknown error');
        });
    });
    if (retryable) actions.prepend(btn);
}

function showError(el, message) {
    const contentDiv = el.querySelector('.message-content');
    if (contentDiv) {
        contentDiv.innerHTML += `<div class="error-message">Error: ${escapeHtml(message)}</div>`;
    }
    
    // Remove waiting placeholder — the bubble now shows an error state
    const waitingEl = el.querySelector('.assistant-waiting');
    if (waitingEl) waitingEl.remove();

    // Hide streaming indicator
    const indicator = el.querySelector('.streaming-indicator');
    if (indicator) indicator.style.display = 'none';
}

// conversationRef: explicit conversation to read exchange data from. The tool
// execution path (handleToolExecution) passes the per-chat toolConversation —
// the global may point at a different chat if the user switched mid-tool.
function finalizeAssistantElement(el, exchangeId, usage = null, contextInfo = null, streamStats = null, conversationRef = null) {
    const convRef = conversationRef || conversation;
    const ex = convRef?.getExchange?.(exchangeId);
    if (ex?.assistant?.error) {
        el.classList.add('run-error');
        _attachRetryControl(el, ex.assistant.retryable !== false);
    }
    el.dataset.isStreaming = 'false';
    // Remove waiting placeholder — the bubble is now complete or errored
    const waitingEl = el.querySelector('.assistant-waiting');
    if (waitingEl) waitingEl.remove();
    // Hide streaming indicator
    const indicator = el.querySelector('.streaming-indicator');
    if (indicator) indicator.classList.remove('visible');

    // Update static usage text if we have it
    const exchange = convRef.getExchange(exchangeId);
    let finalUsage = usage || exchange?.assistant?.usage;
    let finalContext = contextInfo || exchange?.assistant?.context;
    let finalStats = streamStats || exchange?.assistant?.streamStats;
    
    // Fallback to the saved version data if we are loading from history
    if (!finalUsage && !finalContext && exchange?.assistant) {
        const curVersion = exchange.assistant.versions?.[exchange.assistant.currentVersion || 0];
        if (curVersion) {
            finalUsage = curVersion.usage;
            finalContext = curVersion.context;
            finalStats = curVersion.streamStats || finalStats;
        }
    }

    if (finalContext) {
        updateUsageDisplay(el, finalContext, finalUsage, finalStats);
    } else if (exchange && exchange.assistant?.content) {
        // Fallback: estimate cumulative tokens by summing all exchanges up to this one
        let cumulativeChars = 0;
        const allExchanges = convRef.getAll();
        for (const ex of allExchanges) {
            const userText = ex.user && typeof ex.user.content === 'string' ? ex.user.content : '';
            let asstText = ex.assistant && typeof ex.assistant.content === 'string' ? ex.assistant.content : '';
            asstText = asstText.replace(/<think>[\s\S]*?<\/think>/g, '');
            cumulativeChars += userText.length + asstText.length;
            if (ex.id === exchange.id) break;
        }
        const roughTokens = Math.ceil(cumulativeChars / 4);
        updateUsageDisplay(el, { used_tokens: roughTokens, isEstimate: true });
    }

    // Show the action toolbar (speaker / copy / edit / delete).
    const actions = el.querySelector('.message-actions');
    if (actions) {
        actions.classList.add('visible');
        actions.querySelector('.speaker').style.display = 'inline-block';
    }
    
    // Remove streaming class from thinking block
    const thinking = el.querySelector('.thinking-block.streaming');
    if (thinking) {
        thinking.classList.remove('streaming');
        thinking.querySelector('.thinking-title').textContent = 'Thinking';
    }

    // WI-2: element height is now stable — wake the loop to detect the
    // finalized height and cascade. (Replaces _vsOnContentGrown + _vsRecalcItem.)
    const container = el.closest('.conversation-container') || getActiveContainer();
    if (container) {
        _vsWake(container);
        _vsUpdateVisible(container);
    }
}

// ============================================
// Actions
// ============================================

function getAssistantPlainText(exchangeId) {
    const exchange = conversation.getExchange(exchangeId);
    if (!exchange || !exchange.assistant) return '';
    let content = exchange.assistant.content || '';
    const parsed = parseTimestamp(content);
    content = parsed.cleanContent || content;
    return getPlainText(content);
}

function stopTts() {
    if (tts) tts.stop();
    currentTtsExchangeId = null;
}

// Keep the renderer's narration control truthful. The control is a plain
// play/stop toggle that nui flips on every click, so the controller's state is
// written back over it — including 'idle', which nui can never reach on its own
// when a line simply finishes playing.
function setNarrationButtonState(buttonEl, state) {
    if (!buttonEl?.isConnected) return;
    const icon = buttonEl.querySelector('nui-icon');
    const active = state === 'playing' || state === 'loading';
    const glyph = state === 'playing' ? 'pause' : state === 'loading' ? 'sync' : 'play';
    const label = state === 'playing' ? 'Pause narration'
        : state === 'paused' ? 'Resume narration'
        : state === 'loading' ? 'Generating narration' : 'Play narration';
    if (icon) icon.setAttribute('name', glyph);
    buttonEl.dataset.playing = active ? 'true' : 'false';
    buttonEl.setAttribute('aria-pressed', active ? 'true' : 'false');
    buttonEl.setAttribute('aria-label', label);
}

// The SDK reports a FINISHED line as 'paused' (the audio element ended), the same
// state as a mid-line pause — but a click on a finished line replays it from the
// start. Distinguishing them is what stops the control claiming "Resume" on a line
// that is already over.
function narrationPlaybackState() {
    const state = tts?.getPlaybackState() ?? 'idle';
    if (state !== 'paused') return state;
    const audio = tts.audio;
    const ended = audio ? (audio.ended || (audio.duration > 0 && audio.currentTime >= audio.duration - 0.05)) : false;
    return ended ? 'idle' : 'paused';
}

// Completion signal for the narration hook: resolves when playback ENDS by itself
// or is stopped — not when the user merely pauses. nui uses it to hold slide
// autoplay until the line has actually been read. `narrationPlaybackState()`
// already folds the SDK's "finished line reports paused" quirk into idle.
function narrationCompletion() {
    let settle;
    let settled = false;
    const done = new Promise((resolve) => { settle = resolve; });
    const onState = () => {
        if (settled || narrationPlaybackState() !== 'idle') return;
        settled = true;
        tts.off('state', onState);
        settle();
    };
    tts.on('state', onState);
    return {
        done,
        finish: () => {
            if (settled) return;
            settled = true;
            tts.off('state', onState);
            settle();
        }
    };
}

function applyNarrationButtonState() {
    if (!narrationPlayback) return;
    const state = narrationPlaybackState();
    setNarrationButtonState(narrationPlayback.buttonEl, state);
    // Only the microtask clears the tracking: a cancel emits 'idle' synchronously,
    // BEFORE nui has written its own play/stop visuals over the button, so clearing
    // there would skip the one write that corrects them.
    if (state === 'idle') narrationPlayback = null;
}

function toggleTts(exchangeId, el, opts = {}) {
    if (!tts) return;
    ttsPlayer?.reveal();

    const text = getAssistantPlainText(exchangeId);
    if (!text) return;

    // Shift-click → re-render from the start (new request, e.g. changed voice).
    // Cancels any current playback and issues a fresh speak with the current
    // engine/voice — the "regenerate with a different voice" path.
    if (opts.shift) {
        stopTts();
        currentTtsExchangeId = exchangeId;
        tts.speak(text, el);
        return;
    }

    // Same message while active:
    //   loading → cancel generation (only explicit cancel path besides stop/new speak)
    //   playing/paused → pause/resume (download keeps running)
    // Different message → new speak (replaces session, aborts prior download).
    if (currentTtsExchangeId === exchangeId && tts.isActive()) {
        if (tts.getPlaybackState() === 'loading') {
            stopTts(); // cancel()
            return;
        }
        tts.togglePause();
        return;
    }

    currentTtsExchangeId = exchangeId;
    tts.speak(text, el);
}

async function copyMessageToClipboard(exchangeId, btn) {
    const exchange = conversation.getExchange(exchangeId);
    if (!exchange) return;
    
    // Always use assistant, but can be generic if needed
    const rawContent = exchange.assistant.content;
    const currentContent = parseTimestamp(rawContent).cleanContent;
    const parsed = parseThinking(currentContent);
    const mdToCopy = parsed.answer || currentContent;
    const textToCopy = mdToCopy.trim();
    
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(textToCopy);
        } else {
            // Fallback for non-https environments where navigator.clipboard is missing
            const textArea = document.createElement('textarea');
            textArea.value = textToCopy;
            textArea.style.position = 'fixed'; // Avoid scrolling to bottom
            textArea.style.opacity = '0';
            document.body.appendChild(textArea);
            textArea.focus();
            textArea.select();
            document.execCommand('copy');
            document.body.removeChild(textArea);
        }
        const icon = btn.querySelector('nui-icon');
        const oldIconName = icon.getAttribute('name');
        icon.setAttribute('name', 'check');
        setTimeout(() => icon.setAttribute('name', oldIconName), 2000);
    } catch (err) {
        console.error('Failed to copy text: ', err);
    }
}

async function startEditMode(exchangeId, role = 'user') {
    // Block editing only if this specific exchange in the current chat is currently streaming
    if (runnerViews.get(currentChatId)?.streaming?.el && currentExchangeId === exchangeId) return;

    // Capture chat context at call time — the dialog is async and the user may
    // switch tabs while it's open. We must save edits to the original conversation.
    const editConv = conversation;
    const editChatId = currentChatId;

    const exchange = editConv.getExchange(exchangeId);
    if (!exchange) return;

    const rawContent = role === 'user' ? exchange.user.content : exchange.assistant.content;
    const currentContent = parseTimestamp(rawContent).cleanContent;

    const parsed = parseThinking(currentContent);
    // Even if it has thinking, we only edit the final parsed answer
    const editableContent = parsed.answer || currentContent;

    const contentHtml = `
        <div class="edit-dialog-container">
            <nui-rich-text class="edit-textarea"></nui-rich-text>
        </div>
    `;

    const { dialog, main } = await nui.components.dialog.page('Edit Message', '', {
        contentScroll: false, 
        buttons: [
            { label: 'Cancel', type: 'outline', value: 'cancel' },
            { label: role === 'user' ? 'Save & Resubmit' : 'Save', type: 'primary', value: 'save' }
        ]
    });
    main.innerHTML = contentHtml;

    // Initialize content using standard NUI method on connected nodes
    const applyContent = () => {
        const tb = main.querySelector('nui-rich-text');
        if(tb && tb.setMarkdown) tb.setMarkdown(editableContent);
    };
    
    // Auto focus the appended textarea within the dialog
    const focusArea = main.querySelector('nui-rich-text');
    if (focusArea) {
        // give dialog time to mount
        setTimeout(() => {
            applyContent();
            // NuiRichText inner editor focus
            const editor = focusArea.querySelector('.nui-rich-text-editor');
            if (editor) editor.focus();
        }, 100);
    }

    dialog.addEventListener('nui-dialog-close', (e) => {
        const action = e.detail?.returnValue;
        if (action !== 'save') return;

        let newContent = main.querySelector('nui-rich-text')?.getMarkdown().trim() || '';
        
        // Ensure if there was original thinking we retain it unedited in the saved state
        if (parsed.thinking) {
            newContent = `<think>\n${parsed.thinking}\n</think>\n\n${newContent}`.trim();
        }

        if (newContent && newContent !== currentContent) {
            commitEdit(exchangeId, role, newContent, editConv, editChatId);
        }
    });
}

function commitEdit(exchangeId, role, newContent, editConv, editChatId) {
    // Use the captured conversation for the chat being edited, not the global.
    // editConv is captured in startEditMode before the async dialog opens,
    // so it's safe even if the user switched tabs while editing.
    const conv = editConv || conversation;
    const exchange = conv.getExchange(exchangeId);
    if (!exchange) return;

    if (role === 'user') {
        const msgId = exchange._userMsgId;
        if (!msgId) return;
        // Single-author edit: the runner truncates after + re-runs + broadcasts a
        // full snapshot (which this view re-renders). No client-side persistence.
        runnerClient.editMessage(editChatId, msgId, newContent).catch((err) => {
            console.error('Edit failed:', err);
        });
    } else {
        const msgId = exchange._asstMsgId;
        if (!msgId) return;
        // Assistant edit = in-place content update (no re-run) — the runner
        // dispatches by role. Same single-author path as user edit.
        runnerClient.editMessage(editChatId, msgId, newContent).catch((err) => {
            console.error('Edit failed:', err);
        });
    }
}

// ============================================
// History Management
// ============================================

async function startNewChat() {
    // Note: we do NOT abort background streams when starting a new chat.
    // Each chat's stream continues in its hidden containers.

    // One draft at a time: a second New Chat click returns to the open card
    // instead of stacking another (nothing exists server-side to duplicate).
    if (currentChatId === DRAFT_CHAT_ID) {
        _focusComposer();
        return;
    }

    // Restore last-used model — pref is kept current on every selection
    // (nui-change). Validate against the loaded list; fall back to first model
    // (same semantics as the chat-switch path), empty only if no models loaded.
    let restoreModel = await storage.getPref('default-model');
    if (!restoreModel || !models.some(m => m.id === restoreModel)) {
        restoreModel = models.length > 0 ? models[0].id : '';
    }
    currentModel = restoreModel;
    if (elements.modelSelect.setValue) {
        elements.modelSelect.setValue(restoreModel);
    } else {
        const select = elements.modelSelect?.querySelector('select');
        if (select) select.value = restoreModel;
    }

    // Cancel returns to the chat the user came from; with no prior chat the
    // card has no way out and offers no Cancel action.
    _draftReturnChatId = (currentChatId && currentChatId !== DRAFT_CHAT_ID && chatHistory.has(currentChatId))
        ? currentChatId
        : (chatHistory.getAll()[0]?.id || null);

    // Draft conversation cache + container. NO chatHistory.create() here: the
    // session/conversation docs are written by _materializeDraft on Start (or
    // on the first send), so an abandoned card leaves nothing behind.
    currentChatId = DRAFT_CHAT_ID;
    changesUI.setChat(currentChatId);
    conversation = new Conversation(`chat-conversation-${DRAFT_CHAT_ID}`);
    activeConversations.set(DRAFT_CHAT_ID, conversation);

    const draftContainer = getOrCreateContainer(DRAFT_CHAT_ID);
    renderSetupCard(draftContainer);

    // Shared surfaces belong to the conversation that owns them. The draft gets
    // its own preview session, so Start carries the state into the real chat.
    preview.setSession(DRAFT_CHAT_ID);
    hostedApps.reset();
    hostedApps.setConversation(DRAFT_CHAT_ID);
    // A brand-new draft has no delegations — hide the indicator (its map entry
    // would belong to whatever chat the user came from).
    _setAgentSummary(DRAFT_CHAT_ID, null);

    // Toggle: show the draft, hide others
    for (const [id, container] of chatContainers.entries()) {
        container.style.display = id === DRAFT_CHAT_ID ? 'flex' : 'none';
    }

    renderHistoryList();
    _focusComposer();
}

function _focusComposer() {
    setTimeout(() => {
        const textarea = elements.messageInput?.querySelector('textarea');
        if (textarea) textarea.focus();
    }, 100);
}

// ============================================
// New-chat setup card (issue #60)
// ============================================
//
// The card is the empty state of a DRAFT conversation: inline (never a modal),
// keyboard reachable, and the only place the new chat's model/title/
// instructions are chosen. Everything it collects is written once, by
// _materializeDraft, through the canonical POST /api/chats.

function _setupField(labelText) {
    const field = document.createElement('div');
    field.className = 'chat-setup-field';
    const label = document.createElement('span');
    label.className = 'chat-setup-label';
    label.textContent = labelText;
    field.appendChild(label);
    return field;
}

function renderSetupCard(container) {
    const card = document.createElement('section');
    card.className = 'chat-setup-card';
    card.setAttribute('aria-label', 'New chat setup');

    const h2 = document.createElement('h2');
    h2.textContent = 'Start a new chat';
    const hint = document.createElement('p');
    hint.className = 'chat-setup-hint';
    hint.textContent = 'Pick a model. Title and instructions are optional — you can also just type below.';

    const modelField = _setupField('Model');
    const modelSelect = document.createElement('nui-select');
    modelSelect.id = 'setup-model';
    modelSelect.setAttribute('searchable', '');
    modelSelect.setAttribute('data-label', 'Select model...');
    modelSelect.appendChild(document.createElement('select'));
    modelField.appendChild(modelSelect);

    const titleField = _setupField('Title');
    const titleHost = document.createElement('nui-input');
    titleHost.id = 'setup-title';
    const titleInput = document.createElement('input');
    titleInput.type = 'text';
    titleInput.placeholder = 'New Chat';
    titleInput.setAttribute('aria-label', 'Conversation title');
    titleHost.appendChild(titleInput);
    titleField.appendChild(titleHost);

    const instructionsField = _setupField('Instructions');
    const instructionsHost = document.createElement('nui-textarea');
    instructionsHost.id = 'setup-instructions';
    instructionsHost.setAttribute('auto-resize', '');
    const instructionsInput = document.createElement('textarea');
    instructionsInput.rows = 3;
    instructionsInput.placeholder = 'Session instructions (optional)';
    instructionsInput.setAttribute('aria-label', 'Session instructions');
    instructionsHost.appendChild(instructionsInput);
    instructionsField.appendChild(instructionsHost);

    const actions = document.createElement('nui-button-container');
    actions.className = 'chat-setup-actions';

    const startWrap = document.createElement('nui-button');
    startWrap.setAttribute('variant', 'primary');
    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.textContent = 'Start chat';
    startBtn.addEventListener('click', () => { startDraftChat(); });
    startWrap.appendChild(startBtn);

    const defaultsWrap = document.createElement('nui-button');
    defaultsWrap.setAttribute('variant', 'ghost');
    const defaultsBtn = document.createElement('button');
    defaultsBtn.type = 'button';
    defaultsBtn.textContent = 'Use defaults';
    defaultsBtn.addEventListener('click', () => {
        titleInput.value = '';
        instructionsInput.value = '';
        if (modelSelect.setValue) modelSelect.setValue(currentModel);
        startDraftChat();
    });
    defaultsWrap.appendChild(defaultsBtn);

    const cancelWrap = document.createElement('nui-button');
    cancelWrap.setAttribute('variant', 'ghost');
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => { cancelDraftChat(); });
    cancelWrap.appendChild(cancelBtn);

    actions.append(startWrap, defaultsWrap);
    // Nothing to return to on a fresh account — the card is the only surface.
    if (_draftReturnChatId && chatHistory.has(_draftReturnChatId)) actions.append(cancelWrap);

    card.append(h2, hint, modelField, titleField, instructionsField, actions);
    container.replaceChildren(card);

    // Escape closes the card while focus is inside it (never while the user is
    // typing in the composer — that listener is on the card, not the document).
    // Capture phase, because an open dropdown closes itself on the same key and
    // would otherwise leave nothing to detect: the list must not cancel the chat.
    card.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        if (document.querySelector('.nui-select-popup:popover-open')) return;
        e.stopPropagation();
        cancelDraftChat();
    }, true);

    // Provider-grouped, pretty-named options — the same list the sidebar renders.
    _syncDraftCardModelItems();

    modelSelect.addEventListener('nui-change', (e) => {
        const value = (e.detail?.values?.[0]) || e.detail?.value || '';
        if (!value) return;
        currentModel = value;
        storage.setPref('default-model', value).catch(() => {});
        updateOverallContext();
    });
}

function _syncDraftCardModelItems() {
    const card = chatContainers.get(DRAFT_CHAT_ID)?.querySelector('.chat-setup-card');
    const select = card?.querySelector('#setup-model');
    if (!select || !select.setItems) return;
    const chatModels = models.filter(m => m.type === 'chat' || !m.type);
    if (chatModels.length === 0) {
        select.setItems([{ value: '', label: 'No chat models available', disabled: true }]);
        return;
    }
    select.setItems(buildModelSelectItems(chatModels));
    select.setValue(chatModels.some(m => m.id === currentModel) ? currentModel : chatModels[0].id);
}

function _draftCardValues() {
    const card = chatContainers.get(DRAFT_CHAT_ID)?.querySelector('.chat-setup-card');
    if (!card) return { model: currentModel, title: '', systemPrompt: '' };
    const modelEl = card.querySelector('#setup-model');
    const model = ((modelEl?.getValue?.() || modelEl?.querySelector('select')?.value || currentModel) || '').trim();
    const title = (card.querySelector('#setup-title input')?.value || '').trim();
    const systemPrompt = (card.querySelector('#setup-instructions textarea')?.value || '').trim();
    return { model, title, systemPrompt };
}

async function startDraftChat() {
    if (!await _materializeDraft()) return;
    _focusComposer();
}

/**
 * Turns the draft into a real conversation: one POST /api/chats carrying the
 * card's confirmed settings, then the draft container/maps are re-keyed to the
 * server id. Returns the new chat id, or null when there is no model to start.
 */
async function _materializeDraft() {
    if (currentChatId !== DRAFT_CHAT_ID) return currentChatId;
    // A double click on Start (or Enter twice) must not create two sessions.
    if (_draftMaterializing) return null;

    const { model, title, systemPrompt } = _draftCardValues();
    if (!model) {
        nui.components.dialog.alert('Model Required', 'Please select a model first.');
        return null;
    }

    _draftMaterializing = true;
    try {
        return await _materializeDraftSession({ model, title, systemPrompt });
    } finally {
        _draftMaterializing = false;
    }
}

async function _materializeDraftSession({ model, title, systemPrompt }) {
    const newChatId = await chatHistory.create({ title, model, systemPrompt });

    const container = chatContainers.get(DRAFT_CHAT_ID);
    const conv = activeConversations.get(DRAFT_CHAT_ID) || new Conversation(`chat-conversation-${newChatId}`);
    chatContainers.delete(DRAFT_CHAT_ID);
    activeConversations.delete(DRAFT_CHAT_ID);

    if (container) {
        container.dataset.chatId = newChatId;
        container.replaceChildren(); // the card is gone before the snapshot lands
        chatContainers.set(newChatId, container);
    }
    activeConversations.set(newChatId, conv);

    conversation = conv;
    currentChatId = newChatId;
    changesUI.setChat(currentChatId);
    currentModel = model;

    // The draft becomes the real conversation: its preview session moves with it.
    preview.clearSession(DRAFT_CHAT_ID);
    preview.setSession(newChatId);

    storage.setActiveChatId(newChatId).catch(() => {});
    if (elements.modelSelect?.setValue) elements.modelSelect.setValue(model);
    restoreSystemPromptUI({ systemPrompt });
    hostedApps.setConversation(newChatId);

    attachRunnerEvents(newChatId); // snapshot (empty) renders the welcome
    renderHistoryList();
    _draftReturnChatId = null;
    return newChatId;
}

/**
 * Drops an unstarted draft. Nothing was persisted, so there is nothing to undo
 * server-side — this only discards the client-side container and caches.
 */
function _discardDraft() {
    const container = chatContainers.get(DRAFT_CHAT_ID);
    chatContainers.delete(DRAFT_CHAT_ID);
    activeConversations.delete(DRAFT_CHAT_ID);
    if (container) container.remove();
    preview.clearSession(DRAFT_CHAT_ID);
}

/**
 * Cancel/close for the setup card: return to the chat New Chat was pressed
 * from (switchChat discards the draft on the way out). A fresh account has no
 * conversation to return to, so the card simply stays.
 */
function cancelDraftChat() {
    if (currentChatId !== DRAFT_CHAT_ID) return;
    const target = (_draftReturnChatId && chatHistory.has(_draftReturnChatId))
        ? _draftReturnChatId
        : (chatHistory.getAll()[0]?.id || null);
    if (!target) return;
    _draftReturnChatId = null;
    switchChat(target);
}

function restoreSystemPromptUI(chatInfo) {
    if (chatInfo && elements.systemPrompt) {
        const textarea = elements.systemPrompt.querySelector('textarea');
        if (textarea) {
            textarea.value = chatInfo.systemPrompt || '';
            // Reset preset selector
            const select = elements.presetSelect?.querySelector('select');
            if (select) select.value = '';
        }
    }
}

async function switchChat(targetChatId) {
    // Leaving an unstarted draft discards it — nothing was created server-side.
    if (currentChatId === DRAFT_CHAT_ID && targetChatId !== DRAFT_CHAT_ID) _discardDraft();

    // Capture the outgoing conversation before changing currentChatId.
    // We MUST set currentChatId BEFORE any await — otherwise sendMessage()
    // can fire during the yield point and capture the old chatId, sending
    // the user's message into the wrong conversation.
    currentChatId = targetChatId;
    changesUI.setChat(currentChatId);
    storage.setActiveChatId(currentChatId).catch(() => {});

    // Each conversation owns its preview state (items, marks, open flags); this
    // swaps the shared pane over to the incoming chat's record instead of
    // wiping it. Idempotent: safe on init.
    preview.setSession(targetChatId);
    hostedApps.reset();
    hostedApps.setConversation(currentChatId);
    // Delegated-work indicator belongs to the incoming conversation: restore
    // its last reading from the map (a live agent.task or snapshot refreshes it).
    _setAgentSummary(targetChatId, AGENT_TASK_SUMMARIES.get(targetChatId) || null);

    // 1. Get or create the container for this chat (creates DOM node if first time)
    const targetContainer = getOrCreateContainer(targetChatId);

    // 2. Load conversation (runner-owned) — attach to the event stream; the
    // snapshot event populates + renders. No client-side load()/persistence.
    let conv = activeConversations.get(targetChatId);
    if (!conv) {
        conv = new Conversation(`chat-conversation-${targetChatId}`);
        activeConversations.set(targetChatId, conv);
    }
    conversation = conv;
    attachRunnerEvents(targetChatId);

    // Per-chat retirement flag (positional tombstones — retire-view.js).
    // Lives on the session doc; consulted by the runner at assembly time.
    const chatMeta = chatHistory.conversations.find(c => c.id === targetChatId);
    conv.chunkTransform = !!(chatMeta && chatMeta.chunkTransform);

    // Assistant mode follows the visible conversation: stop a session owned by
    // the outgoing chat; start one if the incoming chat has the mode on.
    if (assistantChatId && assistantChatId !== targetChatId) stopAssistantSession();
    if (chatMeta?.assistantMode) await startAssistantSession(targetChatId);
    renderAssistantChrome();

    // 3. (Removed — the runner owns session identity; no client session ID.)

    // 4. (Removed — the runner snapshot handler builds the historical DOM.)

    // 5. Toggle container visibility — all other streams continue in their hidden containers
    for (const [id, container] of chatContainers.entries()) {
        container.style.display = id === targetChatId ? 'flex' : 'none';
    }

    // Reclaim idle background chats (connection pool + memory): keep only the
    // visible chat and chats with a live run. A fresh snapshot re-attaches on
    // the next visit, so nothing is lost.
    for (const id of [...runnerViews.keys()]) {
        if (id === targetChatId) continue;
        if (runnerViews.get(id)?.streaming?.el) continue; // mid-run — keep
        _teardownView(id);
    }

    // 6. Activate virtual scroll after container is visible and web components settle.
    //    Opening a chat always lands at the newest message: one scroll now (the
    //    content is still in normal flow), one after activation re-lays-out the
    //    container into its positioned stage. The view flag makes an async first
    //    snapshot scroll too — this chat may have no content yet at this point.
    const targetView = runnerViews.get(targetChatId);
    if (targetView) targetView.scrollToBottomOnRender = true;
    scrollToBottom(targetContainer);
    if (targetContainer.children.length > 0 && !targetContainer.querySelector('.vs-stage')) {
        _vsActivateWhenReady(targetContainer, () => scrollToBottom(targetContainer));
    }

    // Restore the system prompt
    const chatInfo = chatHistory.get(targetChatId);
    restoreSystemPromptUI(chatInfo);

    // 6. Restore the model if saved in history
    if (chatInfo && elements.modelSelect) {
        if (chatInfo.model) {
            const modelExists = models.some(m => m.id === chatInfo.model);
            if (modelExists) {
                currentModel = chatInfo.model;
            } else if (models.length > 0) {
                currentModel = models[0].id;
            }
        } else if (models.length > 0) {
            currentModel = models[0].id;
        }

        if (elements.modelSelect.setValue) {
            elements.modelSelect.setValue(currentModel);
        } else {
            const select = elements.modelSelect.querySelector('select');
            if (select) select.value = currentModel;
        }
    }

    // 7. Update UI without wiping background containers
    renderHistoryList();
    updateOverallContext();

    // 8. Sync send button state with whether THIS chat has an active stream
    // The input area is shared across chats, so we must show correct state for the visible chat
    const targetChatIsStreaming = !!runnerViews.get(targetChatId)?.streaming?.el;
    const btn = elements.sendBtn?.querySelector('button');
    if (btn) {
        btn.innerHTML = targetChatIsStreaming
            ? '<nui-icon name="close"></nui-icon>'
            : '<nui-icon name="send"></nui-icon>';
    }

    // Clear new-content indicator since the user is viewing this chat now
    if (chatsWithNewContent.has(targetChatId)) {
        chatsWithNewContent.delete(targetChatId);
        chatTabList?.update(true);
    }

    // Embed status now arrives on the conversation stream (embed.status event);
    // the separate /api/embed-events channel is retired for the runner view.

    console.log('%c📋 DISPLAY %c' + (chatInfo?.title || 'New Chat') + ' %c' + targetChatId,
        'font-weight:bold;color:#4fc3f7', 'color:#aaa', 'color:#666');
}

async function deleteChat(chatId, e) {
    if (e) {
        e.stopPropagation(); // prevent row click
    }

    // Skip confirmation on shift-click
    const skipConfirm = e?.shiftKey;

    if (!skipConfirm && !await nui.components.dialog.confirm('Delete Chat', 'Are you sure you want to delete this chat?')) {
        return;
    }

    // Delete images from fileStore for this chat
    try {
        const exchanges = await storage.loadConversation(chatId);
        for (const ex of exchanges) {
            await fileStore.delete(ex.id);
        }
    } catch (err) {
        console.warn('[Chat] Failed to delete images for chat', chatId, err);
    }

    // Delete from chat history (handles backend deletion)
    chatHistory.delete(chatId);

    // Abort any ongoing run for this chat
    runnerClient.abort(chatId).catch(() => {});

    // Close the chat's event stream and drop its view. _teardownView skips
    // the visible chat, so drop explicitly first — a leaked EventSource per
    // deleted chat exhausts the browser's per-origin connection pool.
    _dropView(chatId);

    // Drop this chat's preview session — a deleted conversation must not keep
    // items, marks or notes alive in the sessions map.
    preview.clearSession(chatId);

    // Clean up multi-conversation state
    activeConversations.delete(chatId);
    const container = chatContainers.get(chatId);
    if (container) {
        container.remove();
        chatContainers.delete(chatId);
    }

    // Immediately re-render the history list to reflect deletion
    renderHistoryList();

    if (currentChatId === chatId) {
        const allChats = chatHistory.getAll();
        if (allChats.length > 0) {
            await switchChat(allChats[0].id);
        } else {
            await startNewChat();
        }
    }
}

async function exportChatAsJson(chatId, btn) {
    // Export from in-memory conversation object (source of truth for current session state)
    const conv = activeConversations.get(chatId);
    const exchanges = conv ? conv.getAll() : [];
    if (!exchanges || exchanges.length === 0) {
        nui.components.toast?.error?.('No messages to export');
        return;
    }

    try {
        const meta = chatHistory.get(chatId) || {};

        const exportExchanges = exchanges.map(ex => {
            if (ex.type === 'tool') {
                return {
                    id: ex.id,
                    type: ex.type,
                    timestamp: ex.timestamp,
                    tool: { name: ex.tool?.name, status: ex.tool?.status },
                    assistant: ex.assistant ? {
                        content: ex.assistant.content,
                        isComplete: ex.assistant.isComplete,
                        isStreaming: ex.assistant.isStreaming,
                        usage: ex.assistant.usage,
                        context: ex.assistant.context,
                        embedStatus: ex.assistant.embedStatus || null,
                        embedError: ex.assistant.embedError || null,
                    } : null,
                };
            }
            return {
                id: ex.id,
                type: ex.type,
                timestamp: ex.timestamp,
                user: ex.user ? { content: ex.user.content, attachments: ex.user.attachments, embedStatus: ex.user.embedStatus || null, embedError: ex.user.embedError || null } : null,
                assistant: ex.assistant ? {
                    content: ex.assistant.content,
                    isComplete: ex.assistant.isComplete,
                    isStreaming: ex.assistant.isStreaming,
                    usage: ex.assistant.usage,
                    context: ex.assistant.context,
                    embedStatus: ex.assistant.embedStatus || null,
                    embedError: ex.assistant.embedError || null,
                    reasoning_content: ex.assistant.reasoning_content || null,
                    thinking_signature: ex.assistant.thinking_signature || null,
                    streamStats: ex.assistant.streamStats || null,
                } : null,
            };
        });

        const exportData = {
            version: 2,
            mode: 'direct',
            exportedAt: new Date().toISOString(),
            id: chatId,
            chatInfo: {
                id: meta.id || chatId,
                title: meta.title || 'New Chat',
                createdAt: meta.createdAt || Date.now(),
                updatedAt: meta.updatedAt || Date.now(),
                model: meta.model || '',
                systemPrompt: meta.systemPrompt || '',
                category: meta.category || '',
                pinned: !!meta.pinned
            },
            participants: [
                { name: 'user', model: null, role: 'user', systemPrompt: null },
                { name: 'assistant', model: meta.model || '', role: 'assistant', systemPrompt: null }
            ],
            settings: { model: meta.model || '', systemPrompt: meta.systemPrompt || '' },
            summary: null,
            exchanges: exportExchanges
        };

        const formattedJson = JSON.stringify(exportData, null, 2);
        try {
            await navigator.clipboard.writeText(formattedJson);
            nui.components.toast?.success?.('JSON copied to clipboard');
        } catch (clipErr) {
            // Clipboard API may fail on insecure origins (HTTP) — fall back to textarea
            try {
                const textArea = document.createElement('textarea');
                textArea.value = formattedJson;
                textArea.style.position = 'fixed';
                textArea.style.opacity = '0';
                document.body.appendChild(textArea);
                textArea.focus();
                textArea.select();
                document.execCommand('copy');
                document.body.removeChild(textArea);
                nui.components.toast?.success?.('JSON copied to clipboard');
            } catch (fallbackErr) {
                console.error('Failed to copy JSON to clipboard', fallbackErr);
                console.log(formattedJson);
                nui.components.toast?.success?.('JSON logged to console');
            }
        }
    } catch (e) {
        console.error('Failed to parse chat data', e);
    }
}

async function exportChatToFile(chatId) {
    console.log('[DEBUG] exportChatToFile called with chatId:', chatId);
    // Full export including images - for backup/restore
    // Prefer in-memory conversation (current session), fall back to storage
    const conv = activeConversations.get(chatId);
    const exchanges = conv ? conv.getAll() : await storage.loadConversation(chatId);
    console.log('[DEBUG] exportChatToFile exchanges:', exchanges?.length, 'from memory:', !!conv);
    if (!exchanges || exchanges.length === 0) {
        console.warn('[DEBUG] exportChatToFile: no exchanges found, aborting');
        return;
    }

    try {
        const meta = chatHistory.get(chatId) || {};
        const exportExchanges = [];

        // Load images for each exchange
        for (const ex of exchanges) {
            const exportExchange = { ...ex };

            if (ex.user?.attachments?.some(att => att.hasImage)) {
                const images = await fileStore.load(ex.id);
                exportExchange.user = {
                    ...ex.user,
                    attachments: await Promise.all(ex.user.attachments.map(async (att, idx) => {
                        const img = images[idx];
                        if (img) {
                            return {
                                ...att,
                                dataUrl: await img.getDataUrl()
                            };
                        }
                        return att;
                    }))
                };
            }
            exportExchanges.push(exportExchange);
        }

        const exportData = {
            version: 2,
            mode: 'direct',
            exportedAt: new Date().toISOString(),
            id: chatId,
            chatInfo: {
                id: meta.id || chatId,
                title: meta.title || 'New Chat',
                createdAt: meta.createdAt || Date.now(),
                updatedAt: meta.updatedAt || Date.now(),
                model: meta.model || '',
                systemPrompt: meta.systemPrompt || '',
                category: meta.category || '',
                pinned: !!meta.pinned
            },
            participants: [
                { name: 'user', model: null, role: 'user', systemPrompt: null },
                { name: 'assistant', model: meta.model || '', role: 'assistant', systemPrompt: null }
            ],
            settings: {
                model: meta.model || '',
                systemPrompt: meta.systemPrompt || ''
            },
            summary: null,
            exchanges: exportExchanges
        };

        const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const title = exportData.chatInfo.title
            ? exportData.chatInfo.title.replace(/[^a-z0-9]/gi, '_').toLowerCase().substring(0, 30)
            : 'chat';
        const date = new Date().toISOString().split('T')[0];
        const filename = `direct-${title}-${date}.json`;

        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        console.log('[DEBUG] exportChatToFile download triggered:', filename);

    } catch (e) {
        console.error('Failed to export chat to file', e);
        nui.components.dialog.alert('Export Failed', 'Could not export chat session.');
    }
}

async function handleChatImport(e) {
    const file = e.target.files?.[0];
    if (!file) return;

    e.target.value = '';

    try {
        const text = await file.text();
        const importData = JSON.parse(text);

        if (!importData.exchanges || !Array.isArray(importData.exchanges)) {
            throw new Error('Invalid format: missing exchanges array');
        }

        const newChatId = await chatHistory.create();
        const title = importData.chatInfo?.title || 'Imported Chat';

        const meta = chatHistory.conversations.find(c => c.id === newChatId);
        if (meta) {
            meta.title = title;
            meta.model = importData.chatInfo?.model || '';
            meta.systemPrompt = importData.chatInfo?.systemPrompt || '';
            meta.category = importData.chatInfo?.category || '';
            meta.pinned = !!importData.chatInfo?.pinned;
            meta._dirty = true;
        }
        await chatHistory._saveList();

        // Re-upload images to server so dataUrls become server URLs.
        // Then replay every message to the backend in order via sendMessage.
        // (storage.saveConversation is a no-op since offline caching was removed;
        // the backend conversation doc is the source of truth.)
        for (const ex of importData.exchanges) {
            let savedAttachments = null;
            if (ex.user?.attachments?.some(att => att.dataUrl)) {
                const attachmentImages = ex.user.attachments
                    .filter(att => att.dataUrl)
                    .map(att => ({ dataUrl: att.dataUrl, name: att.name, type: att.type }));
                if (attachmentImages.length > 0) {
                    const savedFiles = await fileStore.save(ex.id, attachmentImages);
                    savedAttachments = ex.user.attachments.map((att, idx) => ({
                        name: att.name,
                        type: att.type,
                        hasImage: true,
                        dataUrl: (savedFiles && savedFiles[idx]?.url) || att.dataUrl
                    }));
                }
            }

            if (ex.type === 'tool') {
                const toolBody = {
                    role: 'tool',
                    content: ex.tool?.content || '',
                    toolName: ex.tool?.name,
                    toolArgs: ex.tool?.args,
                    toolStatus: ex.tool?.status,
                    toolImages: ex.tool?.images || []
                };
                await backendClient.sendMessage(newChatId, toolBody).catch(err => {
                    console.warn('[Import] tool message failed:', err.message);
                });
            } else {
                if (ex.user?.content) {
                    await backendClient.sendMessage(newChatId, {
                        role: 'user',
                        content: ex.user.content,
                        attachments: savedAttachments || (ex.user.attachments || []).map(att => ({
                            name: att.name,
                            type: att.type,
                            dataUrl: att.dataUrl
                        }))
                    }).catch(err => {
                        console.warn('[Import] user message failed:', err.message);
                    });
                }

                if (ex.assistant?.isComplete && (ex.assistant.content || ex.assistant.reasoning_content || ex.assistant.tool_calls)) {
                    const metadata = {};
                    if (ex.assistant.reasoning_content) metadata.reasoning_content = ex.assistant.reasoning_content;
                    if (ex.assistant.thinking_signature) metadata.thinking_signature = ex.assistant.thinking_signature;
                    if (ex.assistant.streamStats) metadata.streamStats = ex.assistant.streamStats;
                    if (ex.assistant.usage) metadata.usage = ex.assistant.usage;
                    if (ex.assistant.context) metadata.context = ex.assistant.context;

                    await backendClient.sendMessage(newChatId, {
                        role: 'assistant',
                        content: ex.assistant.content || '',
                        model: importData.chatInfo?.model || ex.model || null,
                        ...metadata
                    }).catch(err => {
                        console.warn('[Import] assistant message failed:', err.message);
                    });
                }
            }
        }

        renderHistoryList();
        await switchChat(newChatId);

        nui.components.toast?.success?.('Chat imported successfully');

    } catch (err) {
        console.error('Failed to import chat', err);
        nui.components.dialog.alert('Import Failed', `Could not import chat: ${err.message}`);
    }
}

async function exportChatAsMarkdown(chatId) {
    // Prefer in-memory conversation (current session), fall back to storage
    const conv = activeConversations.get(chatId);
    const exchanges = conv ? conv.getAll() : await storage.loadConversation(chatId);
    console.log('[DEBUG] exportChatAsMarkdown exchanges:', exchanges?.length, 'from memory:', !!conv);
    if (!exchanges || exchanges.length === 0) {
        console.warn('[DEBUG] exportChatAsMarkdown: no exchanges found, aborting');
        return;
    }

    try {
        let md = "";

        const chatInfo = chatHistory.get(chatId);
        if (chatInfo) {
            md += `# ${chatInfo.title || 'Chat'}\n\n`;
            md += `*Model: ${chatInfo.model || 'Unknown'} | Date: ${new Date(chatInfo.timestamp).toLocaleString()}*\n\n---\n\n`;
        }

        for (const ex of exchanges) {
            md += `### User\n\n${ex.user.content}\n\n`;
            if (ex.assistant && ex.assistant.content) {
                md += `### Assistant\n\n${ex.assistant.content}\n\n`;
            }
            md += `---\n\n`;
        }

        const blob = new Blob([md], { type: 'text/markdown' });
        const url = URL.createObjectURL(blob);
        const title = chatInfo && chatInfo.title ? chatInfo.title.replace(/[^a-z0-9]/gi, '_').toLowerCase() : 'chat';
        const filename = `chat_${title}_${chatId}.md`;

        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        console.log('[DEBUG] exportChatAsMarkdown download triggered:', filename);
    } catch (e) {
        console.error("Failed to export markdown", e);
    }
}

function updateChatTitle(chatId, firstMessageContent) {
    const meta = chatHistory.conversations.find(c => c.id === chatId);
    if (meta && (meta.title === 'New Chat' || meta.title === 'Old Chat')) {
        meta.title = firstMessageContent.substring(0, 30) + (firstMessageContent.length > 30 ? '...' : '');
        meta._dirty = true;
        chatHistory._saveList();
        renderHistoryList();
    }
}

function updateChatModel(chatId, modelId) {
    const meta = chatHistory.conversations.find(c => c.id === chatId);
    if (meta && meta.model !== modelId) {
        meta.model = modelId;
        meta._dirty = true;
        chatHistory._saveList();
    }
}

function updateChatSystemPrompt(chatId, promptText) {
    const meta = chatHistory.conversations.find(c => c.id === chatId);
    if (meta && meta.systemPrompt !== promptText) {
        meta.systemPrompt = promptText;
        meta._dirty = true;
        chatHistory._saveList();
    }
}

// ============================================
// nui-list Chat Tabs (sidebar)
// ============================================
let chatTabList = null;          // nui-list element
let chatListCategories = null;   // cached category signature for filter rebuild
let chatListInitialized = false;
let chatListDataSig = null;      // structural signature of the chat list data
let chatListTimeSig = null;      // per-chat updatedAt signature (Modified-sort reactivity)
let chatListSortCache = null;    // cached {index, direction} sort pref

/**
 * Initialize the nui-list once. loadData() sets up the search + category filter
 * controls and the selection event that switches chats.
 */
async function initChatList() {
    if (chatListInitialized) return;
    const listEl = document.getElementById('chat-tab-list');
    if (!listEl || typeof listEl.loadData !== 'function') return;
    chatListInitialized = true;
    chatTabList = listEl;

    listEl.loadData({
        data: [],
        render: renderChatTabItem,
        search: [{ prop: 'title' }, { prop: 'searchText' }],
        sort: [
            // Modified first = default (issue #40): newest activity at top.
            // Pref stores {index, direction}; index 0 previously meant the
            // Created column, so an explicitly saved 'Date' choice lands on
            // 'Modified' once — the new intended default, not worth a
            // migration.
            { label: 'Modified', prop: 'updatedAt', numeric: true },
            { label: 'Created', prop: 'createdAt', numeric: true },
            { label: 'Title', prop: 'title' },
            { label: 'Messages', prop: 'messageCount', numeric: true }
        ],
        // Dropdowns span the full header width (the header is the containing
        // block) minus this right margin — set via nui-select.setPopup().
        popup: { right: 'var(--nui-space)' },
        sort_default: 0,
        sort_direction_default: 'down',
        single: true,
        events: (e) => {
            if (e.type === 'selection') {
                const chat = e.items?.[0]?.data;
                if (chat && chat.id !== currentChatId) {
                    switchChat(chat.id);
                }
            } else if (e.type === 'sort') {
                chatListSortCache = { index: e.index, direction: e.direction };
                storage.setPref('chat-list-sort', chatListSortCache).catch(() => {});
                forceChatListResort(chatTabList);
            }
        }
    });
}

/**
 * nui-list's sort() only re-applies when its column/direction memo CHANGES,
 * but filter() always rebuilds `filtered` from the unsorted clone. So a column
 * change whose memo already matches leaves the list in clone (unsorted) order.
 * Reset the memo and rebuild so the active sort actually reorders. Deferred so
 * it runs after nui-list's own change handler, and scroll is preserved.
 */
function forceChatListResort(listEl) {
    if (!listEl) return;
    setTimeout(() => {
        const vp = listEl.querySelector('.nui-list-viewport');
        const scrollTop = vp ? vp.scrollTop : 0;
        listEl.last_sort = undefined;
        listEl.last_direction = undefined;
        listEl.updateData(listEl.data);
        if (vp) vp.scrollTop = scrollTop;
    }, 0);
}

/**
 * Restore the persisted sort (index + direction) onto the freshly built header.
 * Must run AFTER updateData/initHeader, which reset currentSort to the default.
 */
async function restoreChatListSort(listEl) {
    if (!chatListSortCache) chatListSortCache = await storage.getPref('chat-list-sort');
    const saved = chatListSortCache;
    if (!saved) return;

    // Reset nui-list's sort memo BEFORE re-selecting the column. Dispatching the
    // native change runs nui-list's handler → filter(), which rebuilds `filtered`
    // from the unsorted clone. If the restored column equals the one updateData
    // already sorted by (the common case), sort() would no-op on the matching memo
    // and the list would fall back to the clone's mod-date order. Clearing the memo
    // makes the change-triggered filter() actually re-apply the sort.
    listEl.last_sort = undefined;
    listEl.last_direction = undefined;

    // Set the sort column through nui-list's own native change handler, then
    // match the direction by clicking its toggle. Going through nui-list's
    // handlers keeps currentSort/currentOrder/filtered consistent.
    const native = listEl.querySelector('.nui-list-sort > nui-select select');
    if (saved.index != null && native && native.options[saved.index]) {
        native.value = saved.index;
        native.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (saved.direction && listEl.currentOrder !== saved.direction) {
        const dirBtn = listEl.querySelector('.nui-list-sort-direction');
        if (dirBtn) dirBtn.click();
    }
}

/**
 * Build a single chat tab row. Mirrors the previous look: title (2-line clamp),
 * meta (date + msg count), pin icon, active highlight, edit action, and the
 * streaming / new-content indicators.
 */
function renderChatTabItem(chat) {
    const isActive = chat.id === currentChatId;
    const item = document.createElement('div');
    item.className = 'chat-history-item' + (isActive ? ' active' : '');
    item.dataset.chatId = chat.id;

    const titleDiv = document.createElement('div');
    titleDiv.className = 'chat-history-item-title-container';

    const topRow = document.createElement('div');
    topRow.className = 'chat-history-item-top-row';

    // Delegated-work dot: same state as the activity bar, no text.
    const agentDot = document.createElement('span');
    agentDot.className = 'chat-history-item-agent';
    const dotState = _agentSidebarState(AGENT_TASK_SUMMARIES.get(chat.id) || null);
    agentDot.dataset.state = dotState;
    agentDot.title = AGENT_DOT_TITLES[dotState] || '';
    agentDot.setAttribute('aria-hidden', 'true');
    topRow.appendChild(agentDot);

    if (chat.pinned) {
        const pinIcon = document.createElement('nui-icon');
        pinIcon.setAttribute('name', 'star_rate');
        pinIcon.className = 'chat-history-item-pin';
        topRow.appendChild(pinIcon);
    }

    const titleSpan = document.createElement('span');
    titleSpan.className = 'chat-history-item-title';
    titleSpan.textContent = chat.title || 'New Chat';
    // summary may be an object {title, teaser, reflection} (arena schema) or a legacy string
    const summaryText = (typeof chat.summary === 'object' && chat.summary)
        ? (chat.summary.teaser || chat.summary.title || '')
        : (chat.summary || '');
    titleSpan.title = summaryText ? `${chat.title}\n\n${summaryText}` : chat.title;

    topRow.appendChild(titleSpan);
    titleDiv.appendChild(topRow);

    const metaDiv = document.createElement('div');
    metaDiv.className = 'chat-history-item-meta';

    // Show the date the list is sorted by: creation date normally, modified
    // date while the Modified sort is active (issue #40).
    const dateSpan = document.createElement('span');
    const sortByModified = chatTabList?.currentSort?.prop === 'updatedAt';
    const dateObj = new Date((sortByModified ? chat.updatedAt : chat.createdAt) || chat.updatedAt || Date.now());
    dateSpan.textContent = dateObj.toLocaleDateString(undefined, {month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'});

    const countSpan = document.createElement('span');
    countSpan.textContent = `${chat.messageCount || 0} msgs`;

    metaDiv.appendChild(dateSpan);
    metaDiv.appendChild(countSpan);
    titleDiv.appendChild(metaDiv);

    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'chat-history-item-actions';

    // Edit button only renders for the active conversation — opening it on an
    // inactive one is ambiguous. Load the conversation first, then edit.
    if (isActive) {
        const optionsBtn = document.createElement('nui-button');
        optionsBtn.className = 'chat-history-item-action';
        optionsBtn.innerHTML = '<button type="button" aria-label="Chat Options"><nui-icon name="edit"></nui-icon></button>';
        optionsBtn.title = 'Chat Options';
        optionsBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openChatOptions(chat.id);
        });
        actionsDiv.appendChild(optionsBtn);
    }

    item.appendChild(titleDiv);
    item.appendChild(actionsDiv);

    // Indicators derived from state (nui-list recycles elements, so these are
    // re-applied on every render rather than toggled on a persistent DOM node).
    // Active run: live view state, OR the durable server-side stamp (covers a
    // headless run with no attached view — first load shows it immediately).
    if (runnerViews.get(chat.id)?.running || chat.activeRun) item.classList.add('streaming');
    if (chatsWithNewContent.has(chat.id)) item.classList.add('new-content');

    return item;
}

/**
 * Rebuild the category filter options only when the set of categories changes.
 */
function refreshCategoryFilters(listData) {
    const cats = [...new Set(listData.map(c => c.category))];
    const sig = cats.slice().sort().join('\u0000');
    if (sig === chatListCategories) return;
    chatListCategories = sig;
    chatTabList.updateOptions({
        filters: [{
            prop: 'category',
            label: 'Category',
            options: cats.map(c => ({ value: c, label: c }))
        }]
    });
}

/**
 * Keep nui-list's selection aligned with the active chat and scroll it into view.
 */
function syncActiveChatSelection() {
    if (!chatTabList?.filtered) return;
    const idx = chatTabList.filtered.findIndex(it => it.data && it.data.id === currentChatId);
    chatTabList.setSelection(idx >= 0 ? idx : []);
}

async function renderHistoryList() {
    await initChatList();

    const allChats = chatHistory.getAll();
    const emptyEl = document.getElementById('chat-history-empty');

    if (allChats.length === 0) {
        if (emptyEl) emptyEl.hidden = false;
        if (chatTabList) chatTabList.style.display = 'none';
        return;
    }
    if (emptyEl) emptyEl.hidden = true;
    if (chatTabList) chatTabList.style.display = '';

    if (!chatTabList) {
        // nui-list not available — degrade to a plain flat list.
        const host = elements.chatHistoryList;
        if (!host) return;
        host.innerHTML = '';
        for (const chat of allChats) host.appendChild(renderChatTabItem(chat));
        return;
    }

    // Normalize category + precompute a searchable teaser on throwaway copies
    // (never mutate the underlying conversation docs).
    const listData = allChats.map(chat => {
        const summaryText = (typeof chat.summary === 'object' && chat.summary)
            ? (chat.summary.teaser || chat.summary.title || '')
            : (chat.summary || '');
        return {
            ...chat,
            category: chat.category ? chat.category.trim() : 'Uncategorized',
            searchText: summaryText
        };
    });

    refreshCategoryFilters(listData);

    // Structural signature (display fields, deliberately NOT updatedAt) so a plain
    // active-chat switch — which bumps updatedAt — doesn't rebuild the list and
    // make the scroll jump. Minor cost: "Recent" order refreshes on structural
    // changes rather than every chat touch.
    const sig = listData.map(c => `${c.id}|${c.title}|${c.category}|${c.messageCount}|${c.pinned}`).join('§');
    const timeSig = listData.map(c => `${c.id}|${c.updatedAt}`).join('§');

    if (sig !== chatListDataSig) {
        chatListDataSig = sig;
        chatListTimeSig = timeSig;

        // nui-list's sort() only re-applies when the sort column/direction CHANGED,
        // but every updateData() -> filter() rebuilds `filtered` from the unsorted
        // clone. Reset the memo so the active sort re-applies on each data refresh.
        chatTabList.last_sort = undefined;
        chatTabList.last_direction = undefined;
        chatTabList.updateData(listData);

        // refreshCategoryFilters -> updateOptions -> initHeader resets
        // currentSort to the default, so re-apply the persisted sort here.
        await restoreChatListSort(chatTabList);

        // Seed itemHeight immediately. checkHeight() would otherwise correct it
        // ~300ms later, briefly rendering items at the 60px default (overlapping).
        const firstItem = chatTabList.querySelector('.nui-list-item');
        if (firstItem) {
            const cs = getComputedStyle(firstItem);
            chatTabList.itemHeight = firstItem.offsetHeight
                + (parseInt(cs.marginTop) || 0) + (parseInt(cs.marginBottom) || 0);
        }

        syncActiveChatSelection(); // scrolls the active chat into view
    } else if (timeSig !== chatListTimeSig && chatTabList.currentSort?.prop === 'updatedAt') {
        // Timestamp-only change (#66): under the Modified sort position IS a
        // display field, so activity must re-order the list immediately. The
        // data was already refreshed by the list event; re-apply the sort over
        // it, keeping the viewport scroll (a bare rebuild resets it) and the
        // active selection WITHOUT its scroll-into-view — a background chat's
        // activity must never yank the sidebar to the active row.
        chatListTimeSig = timeSig;
        const vp = chatTabList.querySelector('.nui-list-viewport');
        const scrollTop = vp ? vp.scrollTop : 0;
        chatTabList.last_sort = undefined;
        chatTabList.last_direction = undefined;
        chatTabList.updateData(listData);
        await restoreChatListSort(chatTabList);
        if (vp) vp.scrollTop = scrollTop;
        // Selection flags directly: setSelection() would scroll to the active
        // row and fire a redundant selection event.
        chatTabList.filtered.forEach(it => { it.selected = it.data?.id === currentChatId; });
        chatTabList.update(true);
    } else {
        chatListTimeSig = timeSig;
        // Data unchanged (e.g. user clicked an already-visible row): only the
        // active chat changed. nui-list's update() reuses element refs without
        // re-running the render fn, so null them to force a re-render that
        // re-applies .active to the current chat (no scroll/reset — no jump).
        chatTabList.filtered.forEach(it => { it.el = null; });
        chatTabList.update(true);
    }
}

// ============================================
// Sidebar Streaming Indicators
// ============================================

/**
 * Shows a pulsing indicator on a chat in the sidebar when it's streaming in the
 * background. Streaming state is derived from client.hasActiveStream(), so this
 * just triggers a re-render of the visible rows.
 */
function markChatAsStreaming(chatId, isStreaming) {
    chatTabList?.update(true);
}

/**
 * Shows a "new content" indicator on a background chat that received a response.
 * The chatId is added to chatsWithNewContent by the caller; this re-renders so
 * the indicator appears on the (possibly recycled) row.
 */
function markChatActivity(chatId) {
    chatTabList?.update(true);
}

async function openChatOptions(chatId) {
    const chatMeta = chatHistory.conversations.find(c => c.id === chatId);
    if (!chatMeta) return;

    const template = document.getElementById('chat-options-template');
    if (!template) return;
    
    const content = template.content.cloneNode(true);

    // Stamp chatId onto the wrapper so the centralized nui-action handler can find it
    const wrapper = content.firstElementChild;
    if (wrapper) wrapper.dataset.chatId = chatId;

    // Bind initial values
    const titleInput = content.getElementById('chat-options-title-input');
    const categoryInput = content.getElementById('chat-options-category-input');
    const pinToggle = content.getElementById('chat-options-pin-toggle');
    const chunkToggle = content.getElementById('chat-options-chunk-toggle');
    const createdDateSpan = content.getElementById('chat-options-created-date');
    const updatedDateSpan = content.getElementById('chat-options-updated-date');
    const msgCountSpan = content.getElementById('chat-options-msg-count');

    if (titleInput) titleInput.value = chatMeta.title || 'New Chat';
    if (categoryInput) categoryInput.value = chatMeta.category || '';
    if (pinToggle) pinToggle.checked = !!chatMeta.pinned;
    if (chunkToggle) chunkToggle.checked = !!chatMeta.chunkTransform;
    // chat-history maps server createdAt/updatedAt (ISO strings) to epoch ms
    if (createdDateSpan) createdDateSpan.textContent = new Date(chatMeta.createdAt).toLocaleString();
    if (updatedDateSpan) updatedDateSpan.textContent = new Date(chatMeta.updatedAt).toLocaleString();

    // Button actions are handled centrally via data-action="chat-options:*" — see handleChatOptionsAction()

    // Create programmatic page dialog
    const { dialog, main } = await nui.components.dialog.page('Edit Chat Options', '', {
        contentScroll: true,
        buttons: [
            { value: 'cancel', label: 'Cancel', type: 'outline' },
            { value: 'save', label: 'Save Changes', type: 'primary' }
        ]
    });
    main.appendChild(content);
    main._dialog = dialog;  // expose for action handler (close on clone/delete)

    // Async load message count — count messages server-side (loadConversation
    // is a retired stub; the runner owns the stored messages).
    if (msgCountSpan) msgCountSpan.textContent = 'Counting...';
    backendClient.getSession(chatId).then(data => {
        if (!data || !msgCountSpan) return;
        const msgs = data.messages || [];
        msgCountSpan.textContent = msgs.length.toString();
    }).catch(() => {
        if (msgCountSpan) msgCountSpan.textContent = 'Error';
    });

    dialog.addEventListener('nui-dialog-close', (e) => {
        console.log('nui-dialog-close event emitted:', e.detail);
        const action = e.detail?.returnValue || e.detail?.value || e.detail?.id;
        
        if (action === 'cancel') {
            // dialog is already closed
        } else if (action === 'save') {
           const newTitle = titleInput?.value.trim() || '';
           const newCategory = categoryInput?.value.trim() || '';
           const newPinned = pinToggle?.checked || false;
           const newChunkTransform = chunkToggle?.checked || false;
           
           let changed = false;
           if (newTitle && chatMeta.title !== newTitle) {
               chatMeta.title = newTitle;
               changed = true;
           }
           if (chatMeta.category !== newCategory) {
               chatMeta.category = newCategory;
               changed = true;
           }
           if (chatMeta.pinned !== newPinned) {
               chatMeta.pinned = newPinned;
               changed = true;
           }
           if (!!chatMeta.chunkTransform !== newChunkTransform) {
               chatMeta.chunkTransform = newChunkTransform;
               changed = true;
               // Live-update the active conversation if it's this chat
               const conv = activeConversations.get(chatId);
               if (conv) conv.chunkTransform = newChunkTransform;
           }
           
           if (changed) {
               chatMeta._dirty = true;
               chatHistory._saveList();
               renderHistoryList();
               nui.components.toast?.success?.('Chat options saved');
               if (currentChatId === chatId) {
                 if (window.conversation) {
                    window.conversation.title = chatMeta.title;
                    window.conversation.category = chatMeta.category;
                 }
                 const titleEl = document.getElementById('current-chat-title');
                 if (titleEl) {
                    titleEl.textContent = chatMeta.title || 'New Chat';
                 }
               }
           }
        }
    });
}

function updateSendButton() {
    const btn = elements.sendBtn?.querySelector('button');
    if (btn) {
        // Authoritative run state (event-driven), not DOM element presence —
        // covers the pre-stream gap and tool-hop gaps where no bubble exists.
        const chatIsStreaming = !!runnerViews.get(currentChatId)?.running;
        btn.innerHTML = chatIsStreaming
            ? '<nui-icon name="close"></nui-icon>'
            : '<nui-icon name="send"></nui-icon>';
    }
}

function abortStream() {
    // Abort only the active chat's run (runner-owned; background chats unaffected)
    runnerClient.abort(currentChatId).catch(() => {});
}

// ============================================
// File Attachments
// ============================================

function handleFileSelect(e) {
    const files = Array.from(e.target.files || []);

    for (const file of files) {
        if (!file.type.startsWith('image/')) continue;
        
        const reader = new FileReader();
        reader.onload = (event) => {
            attachedImages.push({
                dataUrl: event.target.result,
                name: file.name,
                type: file.type
            });
            addAttachmentPreview(event.target.result, file.name);
        };
        reader.readAsDataURL(file);
    }
    
    // Clear input so same file can be selected again
    e.target.value = '';
}

// ============================================
// Vision Capability Detection
// ============================================

function currentModelSupportsVision() {
    if (!currentModel) return false;
    const modelConfig = models.find(m => m.id === currentModel);
    const supportsVision = modelConfig?.capabilities?.vision === true;
    return supportsVision;
}

function addAttachmentPreview(dataUrl, name) {
    const item = document.createElement('div');
    item.className = 'attachment-item';
    item.title = name;
    item.innerHTML = `
        <img src="${dataUrl}" alt="${name}">
        <button class="remove" title="Remove">&times;</button>
    `;
    
    // Remove button
    item.querySelector('.remove').addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = attachedImages.findIndex(img => img.dataUrl === dataUrl);
        if (idx > -1) attachedImages.splice(idx, 1);
        item.remove();
        syncAttachmentsRow();
    });
    
    // Lightbox click - open full image
    item.addEventListener('click', () => {
        if (nui.components?.lightbox) {
            nui.components.lightbox.show([{ src: dataUrl, title: name }], 0);
        }
    });
    
    elements.attachmentPreview?.appendChild(item);
    syncAttachmentsRow();
}

function clearAttachments() {
    attachedImages = [];
    if (elements.attachmentPreview) {
        elements.attachmentPreview.innerHTML = '';
    }
    syncAttachmentsRow();
}

// Toggle a has-attachments class on the images row so it collapses when empty
// WITHOUT relying on :has() (unsupported in some browsers). The CSS hides
// .images-row:not(.has-attachments) fully — no leftover margin/padding band.
function syncAttachmentsRow() {
    const row = document.getElementById('images-row');
    if (!row) return;
    const count = elements.attachmentPreview?.querySelectorAll('.attachment-item').length || 0;
    row.classList.toggle('has-attachments', count > 0);
}

// ============================================
// Theme Toggle
// ============================================

async function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    const next = current === 'dark' ? 'light' : 'dark';
    await setTheme(next);
}

async function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    await storage.setPref('theme', theme);

    // Also sync with NUI if available
    if (window.nui?.setTheme) {
        window.nui.setTheme(theme);
    }

    // Update color-scheme for native form elements
    document.documentElement.style.colorScheme = theme;
}

// ============================================
// Lightbox
// ============================================

function openLightbox(src) {
    elements.lightboxImage.src = src;
    elements.lightbox.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
}

function closeLightbox() {
    elements.lightbox.setAttribute('aria-hidden', 'true');
    elements.lightboxImage.src = '';
    document.body.style.overflow = '';
}

window.openLightbox = openLightbox;

// ============================================
// Timestamp Parsing
// ============================================

const TIMESTAMP_REGEX = /^\[(\d{4})-(\d{2})-(\d{2})[@T ](\d{2}):(\d{2})(?::\d{2})?\]\s*/;
const TIMESTAMP_REGEX_GLOBAL = /\[\d{4}-\d{2}-\d{2}[@T ]\d{2}:\d{2}(?::\d{2})?\]\s*/g;

function parseTimestamp(content) {
    if (!content) return { timestamp: null, cleanContent: content };
    const match = content.match(TIMESTAMP_REGEX);
    if (match) {
        const [, year, month, day, hour, minute] = match;
        return {
            timestamp: `${year}-${month}-${day} @ ${hour}:${minute}`,
            cleanContent: content.replace(TIMESTAMP_REGEX, '')
        };
    }
    return { timestamp: null, cleanContent: content };
}

function stripExtraTimestamps(content) {
    // Keep the first timestamp (ours), remove any subsequent ones the LLM generates
    let first = true;
    return content.replace(TIMESTAMP_REGEX_GLOBAL, (match) => {
        if (first) {
            first = false;
            return match; // Keep first timestamp
        }
        return ''; // Remove subsequent timestamps
    });
}

// ============================================
// Utilities
// ============================================

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

// ============================================
// Base64 Sanitization for Display
// ============================================

/**
 * Detects if a string is base64-encoded data (typically images or binary)
 * Uses fast heuristics to avoid expensive regex on large strings
 */
function isBase64Data(str) {
    if (typeof str !== 'string' || str.length < 100) return false;
    
    // Fast path: check length first (base64 images are typically >1KB)
    if (str.length < 1000) return false;
    
    // Check for common image signatures (first few chars)
    const start = str.substring(0, 20);
    if (start.startsWith('/9j/') ||           // JPEG
        start.startsWith('iVBOR') ||          // PNG  
        start.startsWith('R0lGOD') ||         // GIF
        start.startsWith('UEsDB') ||          // Binary/Zip
        start.startsWith('JVBERi0') ||        // PDF
        start.startsWith('Qk')) {             // BMP
        return true;
    }
    
    // Fallback: check if it looks like base64 (long alphanumeric + /+)
    // Only check first 100 chars for performance
    const sample = str.substring(0, 100);
    return /^[A-Za-z0-9+/]{100}/.test(sample);
}

/**
 * Sanitizes an object for display by replacing base64 data with placeholders
 * Recursively processes nested objects and arrays
 * @param {*} value - Value to sanitize
 * @returns {*} Sanitized value safe for JSON.stringify
 */
function sanitizeForDisplay(value) {
    if (value === null || value === undefined) return value;
    
    if (typeof value === 'string') {
        if (isBase64Data(value)) {
            return `[BASE64_DATA](${value.length} chars)`;
        }
        return value;
    }
    
    if (Array.isArray(value)) {
        return value.map(item => sanitizeForDisplay(item));
    }
    
    if (typeof value === 'object') {
        const sanitized = {};
        for (const [key, val] of Object.entries(value)) {
            sanitized[key] = sanitizeForDisplay(val);
        }
        return sanitized;
    }
    
    return value;
}

/**
 * Safe JSON.stringify that sanitizes base64 data first
 * Use this for UI display to avoid freezing on large base64 strings
 */
function jsonStringifyForDisplay(obj, space = 2) {
    const sanitized = sanitizeForDisplay(obj);
    return JSON.stringify(sanitized, null, space);
}

// Compact one-line summary of a tool error (first line, truncated) — used by
// surfaces that preview an error without the full text.
function toolErrorSummary(content) {
    if (typeof content !== 'string' || content.length === 0) return 'Tool failed';
    const firstLine = content.split('\n')[0].trim();
    const MAX = 160;
    return firstLine.length > MAX ? firstLine.substring(0, MAX) + '…' : firstLine;
}

function scrollToBottom(container = null) {
    // Default to the visible chat; pass an explicit container for background
    // streams so they scroll their own (hidden) container instead of the
    // foreground chat's. Hidden containers accept scrollTop writes fine —
    // scroll position persists and is honored when the chat becomes visible.
    const target = container || getActiveContainer();
    if (target) {
        target.scrollTop = target.scrollHeight;
        _vsUpdateVisible(target);
    }
}

function isNearBottom(threshold = 100, container = null) {
    const target = container || getActiveContainer();
    if (!target) return true;
    const { scrollTop, scrollHeight, clientHeight } = target;
    return scrollHeight - scrollTop - clientHeight < threshold;
}

function setupDialogEventListeners() {
    // Dialog event listeners are bound inline in openChatOptions(), openMCPEditDialog(), etc.
    // No static DOM elements to bind here — all dialogs are created programmatically via nui.components.dialog.page()
}

// ============================================
// Centralized data-action handler for chat-options buttons
// Buttons use data-action="chat-options:<action>" on inner <button> elements.
// The chatId is carried via data-chat-id on the wrapper div.
// ============================================

document.addEventListener('nui-action', (e) => {
    const { name, param } = e.detail;
    if (name !== 'chat-options') return;

    const wrapper = e.target.closest('[data-chat-id]');
    const chatId = wrapper?.dataset.chatId;
    if (!chatId) {
        console.warn('[chat-options] nui-action fired but no data-chat-id found on parent');
        return;
    }

    console.log('[chat-options] action:', param, 'chatId:', chatId);

    switch (param) {
        case 'copy-json':
            exportChatAsJson(chatId, e.target);
            break;
        case 'save-json':
            exportChatToFile(chatId);
            break;
        case 'save-md':
            exportChatAsMarkdown(chatId);
            break;
        case 'clone':
            handleChatOptionsClone(chatId, wrapper);
            break;
        case 'delete':
            handleChatOptionsDelete(chatId, wrapper);
            break;
        default:
            console.warn('[chat-options] unknown action:', param);
    }
});

async function handleChatOptionsClone(chatId, wrapper) {
    const exchanges = await storage.loadConversation(chatId);
    if (!exchanges) return;
    const chatMeta = chatHistory.conversations.find(c => c.id === chatId);
    if (!chatMeta) return;

    const newId = chatHistory._generateId();
    const cloneMeta = {
        ...chatMeta,
        id: newId,
        title: `Copy of ${chatMeta.title || 'Chat'}`,
        timestamp: Date.now(),
        updatedAt: Date.now()
    };
    chatHistory.conversations.unshift(cloneMeta);
    chatHistory._saveList();
    await storage.saveConversation(newId, exchanges);
    renderHistoryList();

    // Close the dialog that contains this button
    const dialogEl = wrapper.closest('dialog');
    if (dialogEl) dialogEl.close();

    await switchChat(newId);
    nui.components.toast?.success?.('Chat cloned successfully');
}

async function handleChatOptionsDelete(chatId, wrapper) {
    // Close dialog first
    const dialogEl = wrapper.closest('dialog');
    if (dialogEl) dialogEl.close();

    deleteChat(chatId);
}

// ============================================
// Start
// ============================================

// Admin UI
async function showAdminUI() {
    let users = await backendClient.adminGetUsers();

    const renderTable = () => `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem;">
            <h3 style="margin: 0; font-size: 1.1rem; color: var(--text-color);">Registered Users</h3>
            <nui-button variant="primary" data-action="edit-user">
                <button type="button">Add User</button>
            </nui-button>
        </div>
        <div style="border: 1px solid var(--border-shade1); border-radius: var(--border-radius1, 6px); overflow: hidden; margin-bottom: 2rem;">
            <table style="width: 100%; border-collapse: collapse; text-align: left;">
                <thead style="background: var(--color-shade1);">
                    <tr style="border-bottom: 1px solid var(--border-shade2);">
                        <th style="padding: 0.75rem 1rem; color: var(--text-color-dim); font-weight: normal; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em;">Username</th>
                        <th style="padding: 0.75rem 1rem; color: var(--text-color-dim); font-weight: normal; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em;">Display Name</th>
                        <th style="padding: 0.75rem 1rem; color: var(--text-color-dim); font-weight: normal; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em;">Rights</th>
                        <th style="padding: 0.75rem 1rem; color: var(--text-color-dim); font-weight: normal; font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; text-align: center;">Actions</th>
                    </tr>
                </thead>
                <tbody>
                    ${users.map((u, i) => `
                        <tr style="border-bottom: ${i === users.length - 1 ? 'none' : '1px solid var(--border-shade1)'};">
                            <td style="padding: 1rem;"><strong style="color: var(--text-color);">${u.username}</strong></td>
                            <td style="padding: 1rem; color: var(--text-color-dim);">${u.displayName || '-'}</td>
                            <td style="padding: 1rem;">
                                <div style="display: flex; gap: 0.35rem; flex-wrap: wrap;">
                                    ${Object.keys(u.rights).filter(k => u.rights[k]).map(right => 
                                        `<span style="background: var(--border-shade1); padding: 0.2rem 0.5rem; border-radius: 4px; font-size: 0.8em; color: var(--text-color-dim);">${right}</span>`
                                    ).join('') || '<span style="color: var(--text-color-dim); font-style: italic;">none</span>'}
                                </div>
                            </td>
                            <td style="padding: 1rem;">
                                <div style="display: flex; gap: 0.5rem; justify-content: center;">
                                    <nui-button variant="outline" size="small" data-action="edit-user" data-id="${u.id}">
                                        <button type="button">Edit</button>
                                    </nui-button>
                                    <nui-button variant="danger" size="small" data-action="delete-user" data-id="${u.id}" ${u.id === backendClient.user?.userId ? 'disabled' : ''}>
                                        <button type="button">Delete</button>
                                    </nui-button>
                                </div>
                            </td>
                        </tr>
                    `).join('')}
                </tbody>
            </table>
        </div>
    `;

    const { dialog, main } = await nui.components.dialog.page('User Management', '', {
        contentScroll: true,
        buttons: [ { label: 'Close', type: 'outline', value: 'close' } ]
    });
    main.innerHTML = `<div id="admin-users-container" style="padding: 1rem;">${renderTable()}</div>`;

    const refreshTable = async () => {
        users = await backendClient.adminGetUsers();
        if (main.querySelector('#admin-users-container')) {
            main.querySelector('#admin-users-container').innerHTML = renderTable();
        }
        attachListeners();
    };

    const attachListeners = () => {
        main.querySelectorAll('[data-action="delete-user"]').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const id = e.currentTarget.dataset.id;
                if (!id) return;
                const confirm = await nui.components.dialog.confirm('Delete User', 'Are you sure? This cannot be undone.');
                if (confirm) {
                    try {
                        await backendClient.adminDeleteUser(id);
                        nui.components.toast?.success?.('User deleted');
                        await refreshTable();
                    } catch (err) {
                        nui.components.dialog.alert('Error', err.message);
                    }
                }
            });
        });

        main.querySelectorAll('[data-action="edit-user"]').forEach(btn => {
            btn.addEventListener('click', async (e) => {
                const id = e.currentTarget.dataset.id;
                const isEdit = !!id;
                const targetUser = isEdit ? users.find(u => u.id === id) : null;
                
                const formHtml = `
                <div style="padding: 1rem;">
                    <form id="admin-user-editor-${id || 'new'}" style="display: grid; gap: 1rem; max-width: 400px; margin: auto;">
                        <nui-input-group>
                            <label>Username</label>
                            <nui-input><input type="text" name="username" ${isEdit ? 'disabled' : 'required'} value="${isEdit ? targetUser.username : ''}"></nui-input>
                        </nui-input-group>
                        <nui-input-group>
                            <label>${isEdit ? 'New Password (blank to keep)' : 'Password'}</label>
                            <nui-input><input type="password" name="password" ${!isEdit ? 'required' : ''}></nui-input>
                        </nui-input-group>
                        <nui-input-group>
                            <label>Display Name</label>
                            <nui-input><input type="text" name="displayName" value="${isEdit ? targetUser.displayName : ''}"></nui-input>
                        </nui-input-group>
                        <nui-input-group>
                            <label>Database name (blank = auto, <code>chat_&lt;username&gt;</code>)</label>
                            <nui-input><input type="text" name="dbPath" placeholder="auto" value="${isEdit ? targetUser.dbPath : ''}"></nui-input>
                        </nui-input-group>
                        <nui-input-group>
                            <label>Rights</label>
                            <div style="display: flex; gap: 1rem; margin-top: 0.25rem;">
                                <nui-checkbox>
                                    <input type="checkbox" name="right_login" ${(!isEdit || targetUser.rights?.login) ? 'checked' : ''}> Login
                                </nui-checkbox>
                                <nui-checkbox>
                                    <input type="checkbox" name="right_admin" ${(isEdit && targetUser.rights?.admin) ? 'checked' : ''}> Admin
                                </nui-checkbox>
                            </div>
                        </nui-input-group>
                        <nui-button variant="primary" style="margin-top: 1rem;">
                            <button type="submit">${isEdit ? 'Update User' : 'Create User'}</button>
                        </nui-button>
                    </form>
                </div>
                `;

                const subDialog = await nui.components.dialog.page(isEdit ? 'Edit User' : 'Add User', '', {
                    contentScroll: true,
                    buttons: [ { label: 'Cancel', type: 'outline', value: 'cancel' } ]
                });
                subDialog.main.innerHTML = formHtml;

                const form = subDialog.main.querySelector('form');
                form.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const fd = new FormData(form);
                    const payload = {
                        displayName: fd.get('displayName'),
                        dbPath: fd.get('dbPath')?.trim() || undefined,
                        rights: {
                            login: fd.get('right_login') === 'on',
                            read: true,
                            write: true,
                            admin: fd.get('right_admin') === 'on'
                        }
                    };
                    const pwd = fd.get('password');
                    if (pwd) payload.password = pwd;

                    try {
                        if (isEdit) {
                            await backendClient.adminUpdateUser(id, payload);
                        } else {
                            payload.username = fd.get('username');
                            await backendClient.adminCreateUser(payload);
                        }

                        // Close first so the admin sees the result in the table,
                        // then refresh it. `close()` is the native <dialog> API;
                        // the old path clicked a button by attribute value, which
                        // nui does not render, so the dialog stayed open.
                        subDialog.dialog.close('saved');
                        await refreshTable();
                    } catch (err) {
                        nui.components.dialog.alert('Error', err.message);
                    }
                });
            });
        });
    };

    attachListeners();
}

init();























