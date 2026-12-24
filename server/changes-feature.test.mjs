// Focused tests for the disabled-by-default M1 Change demo feature switch.
//   node --test server/changes-feature.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
    isChangeDemoEnabled,
    shouldShowChangeUi,
    changeDemoVisibility
} from '../chat/js/changes-feature.js';

test('Change demo switch is disabled by default for missing/partial config', () => {
    assert.equal(isChangeDemoEnabled(undefined), false);
    assert.equal(isChangeDemoEnabled(null), false);
    assert.equal(isChangeDemoEnabled({}), false);
    assert.equal(isChangeDemoEnabled({ changeDemoEnabled: false }), false);
    assert.equal(isChangeDemoEnabled({ changeDemoEnabled: 'true' }), false, 'only an explicit boolean true enables it');
    assert.equal(isChangeDemoEnabled({ changeDemoEnabled: true }), true);
});

test('open and applied Changes produce no card, indicator, or sidebar badge while the switch is off', () => {
    const existingChanges = [
        { id: 'chg_open', state: 'ready-to-apply', attention: { kind: 'preview-ready' } },
        { id: 'chg_blocked', state: 'blocked', attention: { kind: 'check-failed' } },
        { id: 'chg_applied', state: 'applied', attention: null }
    ];
    for (const change of existingChanges) {
        const vis = changeDemoVisibility({
            config: { changeDemoEnabled: false },
            allowed: true,
            chatId: 'chat_demo',
            change
        });
        assert.equal(vis.enabled, false, `${change.state}: switch off`);
        assert.equal(vis.card, false, `${change.state}: Change card hidden`);
        assert.equal(vis.indicator, false, `${change.state}: top indicator hidden`);
        assert.equal(vis.sidebarBadge, false, `${change.state}: sidebar badge hidden`);
        assert.equal(shouldShowChangeUi({ enabled: false, allowed: true, chatId: 'chat_demo' }), false);
    }
});

test('real chat config turns the Change demo off', () => {
    const cfg = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
    assert.equal(cfg.changeDemoEnabled, false, 'server/config.json must keep the Switch off');
});

test('when explicitly enabled it still stays admin-only and hidden on the unstarted draft', () => {
    const enabled = { changeDemoEnabled: true };
    assert.equal(changeDemoVisibility({ config: enabled, allowed: true, chatId: 'chat_demo' }).card, true);
    assert.equal(changeDemoVisibility({ config: enabled, allowed: false, chatId: 'chat_demo' }).card, false);
    assert.equal(changeDemoVisibility({ config: enabled, allowed: true, chatId: '__draft' }).card, false);
    assert.equal(changeDemoVisibility({ config: enabled, allowed: false, chatId: 'chat_demo' }).sidebarBadge, false);
});

test('the UI module reads the feature switch', () => {
    const ui = fs.readFileSync(new URL('../chat/js/changes-ui.js', import.meta.url), 'utf8');
    assert.match(ui, /from '\.\/changes-feature\.js'/);
    assert.match(ui, /isChangeDemoEnabled\(\)/);
    assert.match(ui, /shouldShowChangeUi\(/);
});
