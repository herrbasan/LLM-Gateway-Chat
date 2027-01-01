import test from 'node:test';
import assert from 'node:assert/strict';

import { thinkingBlockClass, rememberThinkingOpen } from '../chat/js/thinking-pref.js';

test('collapsed by default, per conversation', () => {
    assert.equal(thinkingBlockClass('chat-a'), 'thinking-block collapsed');
    assert.equal(thinkingBlockClass('chat-b'), 'thinking-block collapsed');
});

test('a user toggle sets the next block class for that chat only', () => {
    rememberThinkingOpen('chat-a', true);
    assert.equal(thinkingBlockClass('chat-a'), 'thinking-block');
    assert.equal(thinkingBlockClass('chat-b'), 'thinking-block collapsed');

    rememberThinkingOpen('chat-a', false);
    assert.equal(thinkingBlockClass('chat-a'), 'thinking-block collapsed');
});

test('missing chat id defaults to collapsed', () => {
    assert.equal(thinkingBlockClass(undefined), 'thinking-block collapsed');
});
