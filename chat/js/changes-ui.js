// ============================================
// changes-ui.js — the M1 Change card.
//
// One card at the top of the chat pane, bound to the current conversation
// through the server Change API (/api/changes). It shows human milestones,
// the worker's REPORTED result separately from the backend's VERIFIED result,
// the deterministic changed-file scope + check summary, and the Apply / Revert
// controls. Raw traces live behind Diagnostics only. Live updates ride the
// existing runner SSE through the `change.updated` event.
//
// No routine tool bubbles: this surface never appends messages to the thread.
// ============================================
import { preview } from './preview.js';
import { isChangeDemoEnabled, shouldShowChangeUi } from './changes-feature.js';

const DRAFT_CHAT_ID = '__draft';
const DEMO_REQUEST = 'Change the demo heading to "Hello from the website-change example"';

const MILESTONE_ORDER = ['understanding', 'building', 'checking', 'ready-to-apply', 'applied', 'reverted'];

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

async function api(method, path, body = null) {
    const opts = {
        method,
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin'
    };
    if (body !== null) opts.body = JSON.stringify(body);
    let res;
    try {
        res = await fetch(path, opts);
    } catch (err) {
        return { ok: false, status: 0, data: { error: `Network error: ${err.message}` } };
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty/non-json body */ }
    return { ok: res.ok, status: res.status, data };
}

function ensureStylesheet() {
    if (document.querySelector('link[data-changes-css]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('../css/changes.css', import.meta.url).href;
    link.dataset.changesCss = '1';
    document.head.appendChild(link);
}

class ChangesUI {
    constructor() {
        this.chatId = null;
        this.change = null;
        this.refusal = null;
        this.error = null;
        this.busy = false;
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this.previewShown = false;
        this.requestDraft = '';
        this.refineDraft = '';
        this.loadSeq = 0;
        this.el = null;
        this.wired = false;
        this.attentionByConversation = new Map();
        this.sidebarObserver = null;
        this.allowed = false;
        this.sessionChecked = false;
        this.enabled = false;
    }

    _hideAll() {
        const el = this.el || document.getElementById('change-card');
        if (el) {
            el.hidden = true;
            el.replaceChildren();
        }
        const indicator = document.getElementById('agent-task-indicator');
        if (indicator?.dataset.changeAttention === '1') {
            delete indicator.dataset.changeAttention;
            delete indicator.dataset.changeAction;
            indicator.textContent = '';
            indicator.hidden = true;
            indicator.title = '';
            indicator.removeAttribute('role');
            indicator.removeAttribute('tabindex');
        }
        for (const item of document.querySelectorAll('.chat-history-item[data-chat-id]')) {
            item.querySelector('.change-sidebar-badge')?.remove();
            item.classList.remove('has-change-attention');
        }
    }

    // The example is an admin/demo surface: ordinary users never see it.
    async _initSession() {
        this.sessionChecked = true;
        try {
            const res = await fetch('/api/auth/session', { credentials: 'same-origin' });
            const data = res.ok ? await res.json() : null;
            this.allowed = data?.rights?.admin === true;
        } catch {
            this.allowed = false;
        }
        this._render();
        if (!this.allowed) {
            this._renderIndicator(null);
            return;
        }
        this._refreshAllAttention();
        if (this._validChat()) this.load();
    }

    init() {
        if (this.el) return;
        this.enabled = isChangeDemoEnabled();
        if (!this.enabled) {
            this._hideAll();
            return;
        }
        ensureStylesheet();
        const pane = document.querySelector('.chat-pane');
        if (!pane) return;
        const el = document.createElement('section');
        el.id = 'change-card';
        el.setAttribute('aria-live', 'polite');
        el.hidden = true;
        const messages = pane.querySelector('#messages');
        if (messages) pane.insertBefore(el, messages);
        else pane.appendChild(el);
        this.el = el;
        this._wire();
        this._wireIndicator();
        this._watchIndicator();
        this._watchSidebar();
        this._render();
        this._initSession();
    }

    setChat(chatId) {
        if (this.chatId === chatId) return;
        this.chatId = chatId || null;
        this.change = null;
        this.refusal = null;
        this.error = null;
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this.previewShown = false;
        this.requestDraft = '';
        this.refineDraft = '';
        if (!this.enabled) {
            this._hideAll();
            return;
        }
        if (!this.el) return;
        if (!this.allowed || !this._validChat()) {
            this._render();
            this._renderIndicator(null);
            return;
        }
        this.load();
    }

    onChangeEvent(chatId, change) {
        if (!this.enabled || !this.el || !this.allowed || !change || typeof change !== 'object') return;
        if (change.conversationId) {
            if (change.attention) this.attentionByConversation.set(change.conversationId, change.attention);
            else this.attentionByConversation.delete(change.conversationId);
            this._renderSidebarBadges();
        }
        if (!chatId || chatId !== this.chatId) return;
        if (this.change && change.id !== this.change.id) return;
        this.change = change;
        this.refusal = null;
        this.error = null;
        this._render();
    }

    _validChat() {
        return typeof this.chatId === 'string' && this.chatId.length > 0 && this.chatId !== DRAFT_CHAT_ID;
    }

    async load() {
        if (!this.enabled || !this.allowed || !this._validChat()) return;
        const seq = ++this.loadSeq;
        const chatId = this.chatId;
        this.error = null;
        this._render();
        const res = await api('GET', `/api/changes?conversationId=${encodeURIComponent(chatId)}`);
        if (seq !== this.loadSeq || chatId !== this.chatId) return;
        if (!res.ok) {
            this.error = res.data?.error || `Could not load the change (${res.status})`;
            this._render();
            return;
        }
        const changes = Array.isArray(res.data.changes) ? res.data.changes : [];
        this.change = changes[0] || null;
        if (this.change) {
            if (this.change.attention) this.attentionByConversation.set(chatId, this.change.attention);
            else this.attentionByConversation.delete(chatId);
        }
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this._render();
        this._refreshAllAttention();
    }

    // Attention is server state: reload/restart restores it from durable
    // Change docs, and the sidebar badges follow the same map.
    async _refreshAllAttention() {
        const res = await api('GET', '/api/changes');
        if (!res.ok) return;
        const list = Array.isArray(res.data.changes) ? res.data.changes : [];
        const next = new Map();
        for (const change of list) {
            if (change.attention && change.conversationId) next.set(change.conversationId, change.attention);
        }
        this.attentionByConversation = next;
        this._renderSidebarBadges();
    }

    _watchSidebar() {
        if (this.sidebarObserver) return;
        const list = document.getElementById('chat-history-list');
        if (!list) return;
        this.sidebarObserver = new MutationObserver(() => this._renderSidebarBadges());
        this.sidebarObserver.observe(list, { childList: true, subtree: true });
    }

    _renderSidebarBadges() {
        if (this._badgeRendering) return;
        this._badgeRendering = true;
        this.sidebarObserver?.disconnect();
        try {
            const items = document.querySelectorAll('.chat-history-item[data-chat-id]');
            if (!this.enabled || !this.allowed) {
                for (const item of items) {
                    item.querySelector('.change-sidebar-badge')?.remove();
                    item.classList.remove('has-change-attention');
                }
                return;
            }
            for (const item of items) {
                const attention = this.attentionByConversation.get(item.dataset.chatId);
                let badge = item.querySelector('.change-sidebar-badge');
                if (!attention) {
                    if (badge) badge.remove();
                    item.classList.remove('has-change-attention');
                    continue;
                }
                item.classList.add('has-change-attention');
                if (!badge) {
                    badge = document.createElement('span');
                    badge.className = 'change-sidebar-badge';
                    const host = item.querySelector('.chat-history-item-top-row') || item;
                    host.appendChild(badge);
                }
                const text = attention.label || 'Needs attention';
                if (badge.textContent !== text) badge.textContent = text;
                badge.title = attention.message || attention.label || 'Needs attention';
            }
        } finally {
            this._badgeRendering = false;
            const list = document.getElementById('chat-history-list');
            if (this.sidebarObserver && list) {
                this.sidebarObserver.observe(list, { childList: true, subtree: true });
            }
        }
    }

    _wireIndicator() {
        const indicator = document.getElementById('agent-task-indicator');
        if (!indicator) return;
        indicator.addEventListener('click', () => {
            if (indicator.dataset.changeAttention === '1') this._routeToCard();
        });
        indicator.addEventListener('keydown', (event) => {
            if (indicator.dataset.changeAttention !== '1') return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                this._routeToCard();
            }
        });
    }

    _watchIndicator() {
        if (this.indicatorObserver) return;
        const indicator = document.getElementById('agent-task-indicator');
        if (!indicator) return;
        this.indicatorObserver = new MutationObserver(() => {
            if (this._indicatorRendering) return;
            const attention = this._validChat() ? this.change?.attention : null;
            if (!attention) return;
            if (indicator.hidden || indicator.dataset.changeAttention !== '1') {
                this._renderIndicator(this.change);
            }
        });
        this.indicatorObserver.observe(indicator, { attributes: true, attributeFilter: ['hidden', 'data-change-attention'], childList: true });
    }

    _renderIndicator(change) {
        const indicator = document.getElementById('agent-task-indicator');
        if (!indicator) return;
        if (!this.enabled) return;
        if (this._indicatorRendering) return;
        this._indicatorRendering = true;
        this.indicatorObserver?.disconnect();
        try {
            const attention = change?.attention || null;
            if (!shouldShowChangeUi({ enabled: this.enabled, allowed: this.allowed, chatId: this.chatId }) || !attention) {
                if (indicator.dataset.changeAttention === '1') {
                    delete indicator.dataset.changeAttention;
                    delete indicator.dataset.changeAction;
                    indicator.textContent = '';
                    indicator.hidden = true;
                    indicator.title = '';
                    indicator.removeAttribute('role');
                    indicator.removeAttribute('tabindex');
                }
                return;
            }
            const actionLabel = attention.action?.label || attention.nextAction || '';
            indicator.dataset.changeAttention = '1';
            indicator.dataset.changeAction = attention.action?.kind || '';
            const text = `Change · ${attention.label || 'Decision needed'} — ${attention.message || ''}`.trim();
            if (indicator.textContent !== text) indicator.textContent = text;
            indicator.title = `${attention.message || attention.label || ''}${actionLabel ? ` Next: ${actionLabel}.` : ''} Select to open the Change card.`;
            indicator.setAttribute('role', 'button');
            indicator.tabIndex = 0;
            indicator.setAttribute('aria-label', indicator.title);
            indicator.hidden = false;
        } finally {
            this._indicatorRendering = false;
            if (this.indicatorObserver) {
                this.indicatorObserver.observe(indicator, { attributes: true, attributeFilter: ['hidden', 'data-change-attention'], childList: true });
            }
        }
    }

    _routeToCard() {
        const card = this.el;
        if (!card) return;
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        card.classList.remove('change-card-flash');
        void card.offsetWidth;
        card.classList.add('change-card-flash');
        setTimeout(() => card.classList.remove('change-card-flash'), 1400);
        const actionKind = this.change?.attention?.action?.kind;
        const target = actionKind === 'apply'
            ? card.querySelector('[data-change-action="apply"]')
            : actionKind === 'preview'
                ? card.querySelector('[data-change-action="preview"]')
                : actionKind === 'refine'
                    ? (card.querySelector('[data-change-input="refine"]') || card.querySelector('[data-change-action="refine"]'))
                    : card.querySelector('[data-change-action="apply"], [data-change-action="refine"], [data-change-action="preview"]');
        const focusable = target?.matches?.('input,button') ? target : target?.querySelector?.('input,button');
        focusable?.focus?.({ preventScroll: true });
    }

    _wire() {
        if (this.wired) return;
        this.wired = true;
        const el = this.el;
        el.addEventListener('click', (event) => {
            const trigger = event.target.closest?.('[data-change-action]');
            if (!trigger || !el.contains(trigger) || trigger.disabled) return;
            const action = trigger.dataset.changeAction;
            if (action === 'create') this._create();
            else if (action === 'refine') this._refine();
            else if (action === 'apply') this._apply();
            else if (action === 'revert') this._revert();
            else if (action === 'preview') this._openPreview(false);
            else if (action === 'live') this._openPreview(true);
            else if (action === 'diagnostics') this._toggleDiagnostics();
        });
        el.addEventListener('input', (event) => {
            const role = event.target?.dataset?.changeInput;
            if (role === 'request') this.requestDraft = event.target.value;
            else if (role === 'refine') this.refineDraft = event.target.value;
        });
        el.addEventListener('keydown', (event) => {
            if (event.key !== 'Enter') return;
            const role = event.target?.dataset?.changeInput;
            if (!role || event.isComposing) return;
            event.preventDefault();
            if (role === 'request') this._create();
            else if (role === 'refine') this._refine();
        });
    }

    _setBusy(value) {
        this.busy = value;
        this._render();
    }

    _syncAttention(change) {
        if (!change?.conversationId) return;
        if (change.attention) this.attentionByConversation.set(change.conversationId, change.attention);
        else this.attentionByConversation.delete(change.conversationId);
    }

    async _create() {
        const request = this.requestDraft.trim() || DEMO_REQUEST;
        if (this.busy || !this._validChat()) return;
        this._setBusy(true);
        const res = await api('POST', '/api/changes', { request, conversationId: this.chatId });
        this.busy = false;
        if (!res.ok) {
            this.error = res.data?.error || `Could not start the change (${res.status})`;
            this._render();
            return;
        }
        this.change = res.data.change;
        this._syncAttention(this.change);
        this.requestDraft = '';
        this.refusal = null;
        this.error = null;
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this._render();
        if (this.previewShown) this._openPreview(false);
    }

    async _refine() {
        const request = this.refineDraft.trim();
        if (!request || this.busy || !this.change) return;
        this._setBusy(true);
        const res = await api('POST', `/api/changes/${encodeURIComponent(this.change.id)}/refine`, { request });
        this.busy = false;
        if (!res.ok) {
            this.error = res.data?.error || `Could not refine the change (${res.status})`;
            this._render();
            return;
        }
        this.change = res.data.change;
        this._syncAttention(this.change);
        this.refineDraft = '';
        this.refusal = null;
        this.error = null;
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this._render();
        if (this.previewShown) this._openPreview(false);
    }

    async _apply() {
        if (this.busy || !this.change) return;
        this._setBusy(true);
        const res = await api('POST', `/api/changes/${encodeURIComponent(this.change.id)}/apply`, { by: 'user' });
        this.busy = false;
        if (res.data?.change) {
            this.change = res.data.change;
            this._syncAttention(this.change);
        }
        if (res.ok && res.data?.applied) {
            this.refusal = null;
            this.error = null;
        } else {
            this.refusal = res.data?.reason || res.data?.error || 'Apply was blocked.';
        }
        this._render();
    }

    async _revert() {
        if (this.busy || !this.change) return;
        this._setBusy(true);
        const res = await api('POST', `/api/changes/${encodeURIComponent(this.change.id)}/revert`, { by: 'user' });
        this.busy = false;
        if (res.data?.change) {
            this.change = res.data.change;
            this._syncAttention(this.change);
        }
        if (res.ok && res.data?.reverted) {
            this.refusal = null;
            this.error = null;
        } else {
            this.refusal = res.data?.reason || res.data?.error || 'Revert was not possible.';
        }
        this._render();
    }

    async _toggleDiagnostics() {
        if (!this.change) return;
        if (this.diagnosticsOpen) {
            this.diagnosticsOpen = false;
            this._render();
            return;
        }
        if (!this.diagnostics) {
            const id = this.change.id;
            const res = await api('GET', `/api/changes/${encodeURIComponent(id)}?diagnostics=1`);
            if (!res.ok) {
                this.error = res.data?.error || `Could not load diagnostics (${res.status})`;
                this._render();
                return;
            }
            if (this.change?.id !== id) return;
            this.diagnostics = res.data.change?.diagnostics || [];
        }
        this.diagnosticsOpen = true;
        this._render();
    }

    _openPreview(live) {
        const change = this.change;
        if (!change) return;
        const url = live ? `${change.preview.liveUrl}?rev=${change.revision}` : `${change.preview.url}?rev=${change.revision}`;
        const title = live ? 'Live demo' : `Staging preview — revision ${change.revision}`;
        preview.showUi({
            id: live ? `change-live-${change.id}` : `change-staging-${change.id}`,
            title,
            url
        }, { sessionId: this.chatId });
        if (!live) this.previewShown = true;
    }

    _render() {
        const el = this.el;
        if (!el) return;
        if (!shouldShowChangeUi({ enabled: this.enabled, allowed: this.allowed, chatId: this.chatId })) {
            el.hidden = true;
            el.replaceChildren();
            this._renderIndicator(null);
            return;
        }
        el.hidden = false;
        const change = this.change;
        const busy = this.busy ? ' disabled' : '';
        const parts = [];

        if (!change) {
            parts.push(`
                <div class="change-header">
                    <span class="change-title">Try the website-change example</span>
                </div>
                <p class="change-intent">This example changes a small demonstration website so you can try the idea safely. Open the preview to see the result, apply it if you like it, and undo it whenever you want. Your conversations and the rest of the app are left untouched.</p>
                <div class="change-row">
                    <nui-button variant="primary"><button type="button" data-change-action="create"${busy}>Try the website-change example</button></nui-button>
                </div>
                ${this.error ? `<p class="change-error" role="alert">${esc(this.error)}</p>` : ''}
            `);
            el.innerHTML = parts.join('');
            this._renderIndicator(null);
            return;
        }

        const milestoneKey = change.milestone?.key || change.state;
        const milestoneLabel = change.milestone?.label || change.stateLabel || change.state;
        const reached = new Set((change.milestones || []).map((m) => m.key));
        const trailKeys = MILESTONE_ORDER.filter((key) => reached.has(key) || key === milestoneKey);
        if (!trailKeys.includes(milestoneKey)) trailKeys.push(milestoneKey);
        const milestonesHtml = trailKeys.map((key) => {
            const entry = [...(change.milestones || [])].reverse().find((m) => m.key === key);
            const label = entry?.label || (key === milestoneKey ? milestoneLabel : key);
            const current = key === milestoneKey ? ' class="current"' : '';
            return `<li${current} title="${esc(entry?.detail || label)}">${esc(label)}</li>`;
        }).join('');

        const reported = change.reported;
        const reportedText = reported
            ? `${reported.summary} (reported ${reported.outcome}, revision ${reported.revision})`
            : 'Nothing reported yet.';
        let verifiedText = 'Not verified yet.';
        if (change.verified) {
            verifiedText = change.verified.ok
                ? `Verified — ${change.verified.summary}`
                : `Not verified — ${change.verified.summary}`;
        }
        if (change.state === 'reverted' && change.revert?.verified?.ok) {
            verifiedText = 'Verified — the live demo was restored to the previous version.';
        } else if (change.apply?.verified?.ok) {
            verifiedText = 'Verified live — the live demo check passed after promotion.';
        }

        const scope = change.scope;
        let scopeHtml = '<span>Scope has not been checked yet.</span>';
        if (scope) {
            const fileItems = (scope.changed || []).map((entry) => {
                const outside = (scope.outOfScope || []).includes(entry.path);
                return `<li class="${outside ? 'out-of-scope' : ''}" title="${esc(entry.status)}">${esc(entry.path)}${outside ? ' — outside scope' : ''}</li>`;
            }).join('');
            scopeHtml = `<span>${esc(scope.summary)}</span>${fileItems ? `<ul class="change-changed-list">${fileItems}</ul>` : ''}`;
        }
        const check = Array.isArray(change.checks) ? change.checks[0] : null;
        const checkText = check
            ? `${check.ok ? 'Passed' : 'Failed'} — ${check.label}${check.ok ? '' : `. ${check.reason}`}`
            : 'No backend check yet.';

        const canApply = change.state === 'ready-to-apply' || change.state === 'blocked';
        const canRevert = change.state === 'applied';
        const canRefine = change.state === 'ready-to-apply' || change.state === 'blocked';
        const attention = change.attention?.message || null;
        const attentionLabel = change.attention?.label || 'Decision needed';
        const attentionAction = change.attention?.action?.label || change.attention?.nextAction || null;
        const refusal = this.refusal || null;
        const diagnosticsCount = this.diagnostics ? this.diagnostics.length : change.diagnosticsCount || 0;
        const diagnosticsBody = this.diagnosticsOpen
            ? `<pre class="change-diagnostics-body">${esc(JSON.stringify(this.diagnostics || [], null, 2))}</pre>`
            : '';

        el.innerHTML = `
            <div class="change-header">
                <span class="change-title">Website-change example · revision ${esc(change.revision)}</span>
                <span class="change-badge" data-state="${esc(change.state)}">${esc(milestoneLabel)}</span>
            </div>
            <p class="change-intent">${esc(change.intent)}</p>
            <ol class="change-milestones">${milestonesHtml}</ol>
            <div class="change-facts">
                <div class="change-fact">
                    <span class="change-fact-label">Worker reported</span>
                    <span class="change-reported">${esc(reportedText)}</span>
                </div>
                <div class="change-fact">
                    <span class="change-fact-label">Backend verified</span>
                    <span class="change-verified" data-ok="${change.verified?.ok === true ? 'true' : 'false'}">${esc(verifiedText)}</span>
                </div>
                <div class="change-fact">
                    <span class="change-fact-label">Changed files</span>
                    <div class="change-scope">${scopeHtml}</div>
                </div>
                <div class="change-fact">
                    <span class="change-fact-label">Backend check</span>
                    <span class="change-check" data-ok="${check?.ok === true ? 'true' : 'false'}">${esc(checkText)}</span>
                </div>
            </div>
            ${attention && !refusal ? `<p class="change-attention" role="status" data-decision="${esc(change.attention?.decision || change.attention?.kind || '')}" data-kind="${esc(change.attention?.kind || '')}"><strong>${esc(attentionLabel)}</strong> — ${esc(attention)}${attentionAction ? ` <span class="change-decision-action">Next: ${esc(attentionAction)}.</span>` : ''}</p>` : ''}
            ${refusal ? `<p class="change-refusal" role="alert">${esc(refusal)}</p>` : ''}
            <div class="change-row">
                <nui-button><button type="button" data-change-action="preview"${busy}>Open staging preview</button></nui-button>
                ${canApply ? `<nui-button variant="primary"><button type="button" data-change-action="apply"${busy}>${change.state === 'blocked' ? 'Try Apply again' : 'Apply Change'}</button></nui-button>` : ''}
                ${canRevert ? `<nui-button><button type="button" data-change-action="revert"${busy}>Revert</button></nui-button>` : ''}
                ${change.state === 'applied' ? `<nui-button><button type="button" data-change-action="live"${busy}>Open live demo</button></nui-button>` : ''}
                <nui-button><button type="button" data-change-action="diagnostics"${busy}>${this.diagnosticsOpen ? 'Hide' : 'Show'} Diagnostics (${diagnosticsCount})</button></nui-button>
            </div>
            ${canRefine ? `
            <div class="change-row">
                <nui-input><input type="text" data-change-input="refine" placeholder="Ask for a refinement to this same change" value="${esc(this.refineDraft)}"${busy}></nui-input>
                <nui-button><button type="button" data-change-action="refine"${busy}>Refine this Change</button></nui-button>
            </div>` : ''}
            ${diagnosticsBody}
            ${this.error ? `<p class="change-error" role="alert">${esc(this.error)}</p>` : ''}
        `;
        this._renderIndicator(change);
        this._renderSidebarBadges();
    }
}

export const changesUI = new ChangesUI();
