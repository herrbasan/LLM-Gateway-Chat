// ============================================
// Change demo feature switch — disabled by default.
//
// The M1 Change overlay is an opt-in admin demo. Unless the server-generated
// CHAT_CONFIG explicitly sets changeDemoEnabled: true, no entry card, Change
// card, top indicator, or sidebar badge may render anywhere.
// ============================================

export function isChangeDemoEnabled(config) {
    const resolved = config !== undefined
        ? config
        : (typeof window !== 'undefined' ? window.CHAT_CONFIG : null);
    return resolved?.changeDemoEnabled === true;
}

export function shouldShowChangeUi({ enabled = false, allowed = false, chatId = null } = {}) {
    if (enabled !== true || allowed !== true) return false;
    return typeof chatId === 'string' && chatId.length > 0 && chatId !== '__draft';
}

export function changeDemoVisibility({ config, allowed = false, chatId = null } = {}) {
    const enabled = isChangeDemoEnabled(config);
    const visible = shouldShowChangeUi({ enabled, allowed, chatId });
    return {
        enabled,
        card: visible,
        indicator: visible,
        sidebarBadge: enabled && allowed === true
    };
}
