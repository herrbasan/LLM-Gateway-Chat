'use strict';
// Per-user prime directive lookup. Pure: no server boot, no logger — the
// backend reads the file fresh on every send, so this only decides WHICH file.
//
//   documentation/Workshop/Agents_Prime_Chat.md              default (the owner)
//   documentation/Workshop/Agents_Prime_Chat/<username>.md   that user's prompt
//
// A user with no file gets the default, so adding a user changes nothing until
// someone authors their prompt. The file IS the switch — no config, no DB field.
const path = require('path');
const fs = require('fs');

const USERNAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

function createPromptResolver({ storagePath }) {
    if (!storagePath) throw new Error('createPromptResolver: storagePath is required');
    const directiveDir = path.join(storagePath, 'documentation', 'Workshop');
    const defaultPath = path.join(directiveDir, 'Agents_Prime_Chat.md');
    const ownerDir = path.join(directiveDir, 'Agents_Prime_Chat');

    function pathFor(user) {
        const raw = typeof user?.username === 'string' ? user.username.trim().toLowerCase() : '';
        // Only a plain name may name a file: anything path-shaped resolves
        // to the default instead of escaping the prompt directory.
        if (!USERNAME_RE.test(raw)) return defaultPath;
        const own = path.join(ownerDir, `${raw}.md`);
        return fs.existsSync(own) ? own : defaultPath;
    }

    return { defaultPath, ownerDir, pathFor };
}

function stripFrontmatter(md) {
    if (md.startsWith('---')) {
        const second = md.indexOf('---', 3);
        if (second !== -1) md = md.slice(second + 3).trimStart();
    }
    return md;
}

module.exports = { createPromptResolver, stripFrontmatter };
