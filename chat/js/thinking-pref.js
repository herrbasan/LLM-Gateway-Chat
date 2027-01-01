// ============================================
// Thinking-block open preference — per conversation, in memory only.
// Collapsed by default. A real user toggle records the chat's preference and
// every block created afterwards in that chat starts from it. A reload starts
// collapsed again; nothing is persisted. Pure: no DOM, no state outside this
// module, so Node unit tests can import it directly.
// ============================================

const openByChat = new Map(); // chatId -> true (open) | false (collapsed)

export function thinkingBlockClass(chatId) {
    return openByChat.get(chatId) === true ? 'thinking-block' : 'thinking-block collapsed';
}

export function rememberThinkingOpen(chatId, open) {
    openByChat.set(chatId, open === true);
}
