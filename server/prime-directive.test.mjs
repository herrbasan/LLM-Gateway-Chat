// Per-user prime directive lookup (server/prime-directive.js).
// A chat user with documentation/Workshop/Agents_Prime_Chat/<username>.md
// gets that prompt; everyone else gets the default file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPromptResolver, stripFrontmatter } = require('./prime-directive.js');

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'prime-directive-'));
    const ownerDir = join(root, 'documentation', 'Workshop', 'Agents_Prime_Chat');
    mkdirSync(ownerDir, { recursive: true });
    const r = createPromptResolver({ storagePath: root });
    return {
        root, ownerDir, r,
        cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
}

test('a user without a prompt file gets the default directive', () => {
    const f = fixture();
    try {
        assert.equal(f.r.pathFor({ username: 'wife' }), f.r.defaultPath);
        assert.equal(f.r.pathFor(null), f.r.defaultPath);
        assert.equal(f.r.pathFor({}), f.r.defaultPath);
    } finally { f.cleanup(); }
});

test('a user with a prompt file gets exactly that file (name is case-insensitive and trimmed)', () => {
    const f = fixture();
    try {
        writeFileSync(join(f.ownerDir, 'wife.md'), '---\ntitle: x\n---\nHer own prompt.', 'utf8');
        assert.equal(f.r.pathFor({ username: ' Wife ' }), join(f.ownerDir, 'wife.md'));
        assert.equal(f.r.pathFor({ username: 'herrbasan' }), f.r.defaultPath, 'the owner is untouched');
    } finally { f.cleanup(); }
});

test('a path-shaped username can never leave the prompt directory', () => {
    const f = fixture();
    try {
        for (const bad of ['../Agents_Prime_Chat', '..\\..\\secret', 'a/b', 'wife.md', '.hidden', '']) {
            assert.equal(f.r.pathFor({ username: bad }), f.r.defaultPath, `username ${JSON.stringify(bad)}`);
        }
    } finally { f.cleanup(); }
});

test('frontmatter is stripped and body-only files pass through', () => {
    assert.equal(stripFrontmatter('---\nversion: 1\n---\nBody.'), 'Body.');
    assert.equal(stripFrontmatter('Body only.'), 'Body only.');
});
