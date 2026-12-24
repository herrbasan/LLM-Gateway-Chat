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

const DRAFT_CHAT_ID = '__draft';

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
    }

    init() {
        if (this.el) return;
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
        this._render();
        if (this._validChat()) this.load();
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
        if (!this.el) return;
        if (!this._validChat()) {
            this._render();
            return;
        }
        this.load();
    }

    onChangeEvent(chatId, change) {
        if (!this.el || !chatId || chatId !== this.chatId) return;
        if (!change || typeof change !== 'object') return;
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
        if (!this._validChat()) return;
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
        this.diagnostics = null;
        this.diagnosticsOpen = false;
        this._render();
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

    async _create() {
        const request = this.requestDraft.trim();
        if (!request || this.busy || !this._validChat()) return;
        this._setBusy(true);
        const res = await api('POST', '/api/changes', { request, conversationId: this.chatId });
        this.busy = false;
        if (!res.ok) {
            this.error = res.data?.error || `Could not start the change (${res.status})`;
            this._render();
            return;
        }
        this.change = res.data.change;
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
        if (res.data?.change) this.change = res.data.change;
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
        if (res.data?.change) this.change = res.data.change;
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
        if (!this._validChat()) {
            el.hidden = true;
            el.replaceChildren();
            return;
        }
        el.hidden = false;
        const change = this.change;
        const busy = this.busy ? ' disabled' : '';
        const parts = [];

        if (!change) {
            parts.push(`
                <div class="change-header">
                    <span class="change-title">Demo app change</span>
                    <span class="change-badge">No change yet</span>
                </div>
                <p class="change-intent">Describe one change to the demo web app. It builds in an isolated staging copy and waits for your approval before going live.</p>
                <div class="change-row">
                    <nui-input><input type="text" data-change-input="request" placeholder="e.g. Change the demo heading to &quot;Hello from M1&quot;" value="${esc(this.requestDraft)}"${busy}></nui-input>
                    <nui-button variant="primary"><button type="button" data-change-action="create"${busy}>Start Change</button></nui-button>
                </div>
                ${this.error ? `<p class="change-error" role="alert">${esc(this.error)}</p>` : ''}
            `);
            el.innerHTML = parts.join('');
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
        const refusal = this.refusal || null;
        const diagnosticsCount = this.diagnostics ? this.diagnostics.length : change.diagnosticsCount || 0;
        const diagnosticsBody = this.diagnosticsOpen
            ? `<pre class="change-diagnostics-body">${esc(JSON.stringify(this.diagnostics || [], null, 2))}</pre>`
            : '';

        el.innerHTML = `
            <div class="change-header">
                <span class="change-title">Demo app change · revision ${esc(change.revision)}</span>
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
            ${attention && !refusal ? `<p class="change-attention" role="status">${esc(attention)}</p>` : ''}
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
    }
}

export const changesUI = new ChangesUI();
