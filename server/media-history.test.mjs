import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildApiMessages, INLINE_IMAGE_MAX_BYTES } = require('./api-view');
const mcpPool = require('./mcp-pool');
const runner = require('./runner');

const OPTS = { systemPrompt: '', publicOrigin: 'http://localhost:8080' };

mcpPool.getForUser = async () => ({ getStorageOrigin: () => null });
runner.init({
    gatewayUrl: 'http://127.0.0.1:1',
    gatewayKey: null,
    publicOrigin: 'http://localhost:8080',
    embedMessageAsync: async () => {},
    log: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
    getInstructions: async () => '',
    idleMs: 60_000
});

test('PDF attachments stay textual references and never enter image parts', () => {
    const { messages, mediaStats } = buildApiMessages([
        {
            role: 'user', content: 'Inspect this document',
            attachments: [{ name: 'large.pdf', type: 'application/pdf', _file: 'images:document.pdf' }]
        }
    ], {
        ...OPTS,
        readImageBytes: () => { throw new Error('PDF bytes must not be read for inlining'); }
    });
    assert.equal(typeof messages[0].content, 'string');
    assert.match(messages[0].content, /large\.pdf/);
    assert.match(messages[0].content, /document\.pdf/);
    assert.doesNotMatch(messages[0].content, /base64/);
    assert.deepEqual(mediaStats, { omittedAttachments: 1, omittedToolImages: 0 });
});

test('oversized legacy tool images are omitted with a model-visible note', () => {
    const { messages, mediaStats } = buildApiMessages([
        { role: 'user', content: 'Render this' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_render', type: 'function', function: { name: 'print.render', arguments: '{}' } }] },
        {
            role: 'tool', tool_call_id: 'call_render', toolName: 'print.render', toolStatus: 'success', content: 'Rendered page 1',
            toolImages: ['/api/buckets/images/page.png']
        }
    ], { ...OPTS, readImageBytes: () => Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 1) });
    assert.equal(typeof messages[2].content, 'string');
    assert.match(messages[2].content, /Rendered page 1/);
    assert.match(messages[2].content, /1 tool image\(s\) omitted/);
    assert.equal(mediaStats.omittedToolImages, 1);
    assert.doesNotMatch(JSON.stringify(messages), /image_url/);
});

test('ordinary tool images remain available during their active run', () => {
    const { messages, mediaStats } = buildApiMessages([
        { role: 'user', content: 'Render this' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_render', type: 'function', function: { name: 'print.render', arguments: '{}' } }] },
        {
            role: 'tool', tool_call_id: 'call_render', toolName: 'print.render', toolStatus: 'success', content: 'Rendered page 1',
            toolImages: ['/api/buckets/images/page.png']
        }
    ], { ...OPTS, readImageBytes: () => Buffer.from([1, 2, 3]) });
    const parts = messages[2].content;
    assert.equal(parts[0].text, 'Rendered page 1');
    assert.equal(parts[1].type, 'image_url');
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
    assert.deepEqual(mediaStats, { omittedAttachments: 0, omittedToolImages: 0 });
});

function makeDb(docs, storedFiles, fileReads) {
    const db = {
        async findAll(field, value) { return docs.filter(doc => doc[field] === value); },
        async query({ filter = {}, limit = 1000, fields = null } = {}) {
            return {
                results: docs
                    .filter(doc => Object.entries(filter).every(([field, value]) => doc[field] === value))
                    .slice(0, limit)
                    .map(doc => fields ? Object.fromEntries(fields.map(field => [field, doc[field]])) : doc)
            };
        },
        async peek(id, { fields = null, arraySlices = [] } = {}) {
            const doc = docs.find(candidate => candidate._id === id);
            const out = { _id: doc._id };
            for (const field of fields || []) if (doc[field] !== undefined) out[field] = doc[field];
            const ranges = {};
            for (const spec of arraySlices) {
                const array = doc[spec.path] || [];
                out[spec.path] = array.slice(spec.offset, spec.offset + spec.limit);
                ranges[spec.path] = {
                    offset: spec.offset,
                    returned: out[spec.path].length,
                    total: array.length,
                    has_more: spec.offset + spec.limit < array.length,
                    next_offset: spec.offset + spec.limit
                };
            }
            return { id, seq: 0, doc: out, ranges };
        },
        async get(id) { return docs.find(doc => doc._id === id); },
        async getFile(bucket, filename) {
            fileReads.push(`${bucket}:${filename}`);
            return { buffer: Buffer.from([1, 2, 3]) };
        },
        async set(id, field, value) {
            const doc = docs.find(candidate => candidate._id === id);
            doc[field] = value;
        },
        async storeFile(bucket, buffer, filename) {
            storedFiles.push({ bucket, buffer, filename });
            return { hash: `image_${storedFiles.length}`, ext: filename.split('.').pop() };
        }
    };
    return { db };
}

async function mount(chatId, messages) {
    const now = '2026-01-01T00:00:00.000Z';
    const docs = [
        { _id: `sess_${chatId}`, _type: 'session', id: chatId, userId: 'media-user', model: 'media-test', createdAt: now, updatedAt: now },
        { _id: `conv_${chatId}`, _type: 'conversation', id: chatId, userId: 'media-user', messageCount: messages.length, messages }
    ];
    const storedFiles = [];
    const fileReads = [];
    const instance = await runner.getRunner({ id: 'media-user' }, makeDb(docs, storedFiles, fileReads), chatId);
    return { instance, docs, storedFiles, fileReads };
}

test('prefetch reads only supported, unstripped image references', async () => {
    const messages = [
        {
            role: 'user', content: 'files', attachments: [
                { name: 'large.pdf', type: 'application/pdf', _file: 'images:document.pdf' },
                { name: 'page.png', type: 'image/png', _file: 'images:page.png' }
            ]
        },
        { role: 'tool', content: 'old', toolImages: ['/api/buckets/images/stripped.png'], toolImagesStripped: true },
        { role: 'tool', content: 'current', toolImages: ['/api/buckets/images/current.png'] }
    ];
    const { instance, fileReads } = await mount('chat_media_prefetch', messages);
    try {
        const read = await instance._prefetchImageBuffers(messages);
        assert.deepEqual(fileReads.sort(), ['images:current.png', 'images:page.png']);
        assert.equal(read('images', 'document', 'pdf'), null);
        assert.equal(read('images', 'page', 'png').byteLength, 3);
    } finally {
        clearTimeout(instance.idleTimer);
    }
});

test('next run strips legacy print.render images as well as flagged transient images', async () => {
    const messages = [
        { id: 'legacy', role: 'tool', content: 'print.render', toolImages: ['/api/buckets/images/legacy.png'] },
        { id: 'transient', role: 'tool', content: 'image_attach', toolImages: ['/api/buckets/images/transient.png'], toolImagesTransient: true },
        { id: 'stripped', role: 'tool', content: 'old', toolImages: ['/api/buckets/images/stripped.png'], toolImagesStripped: true }
    ];
    const { instance } = await mount('chat_media_strip', messages);
    try {
        await instance._stripTransientToolImages();
        assert.equal(messages[0].toolImagesStripped, true, 'legacy print.render image is stripped');
        assert.equal(messages[1].toolImagesStripped, true, 'transient image remains covered');
        assert.equal(messages[2].toolImagesStripped, true);
        assert.ok(messages[0].toolImages.length > 0, 'UI keeps its stored image reference');
    } finally {
        clearTimeout(instance.idleTimer);
    }
});

test('tool ingestion stores ordinary images but rejects PDF and oversized bytes with a note', async () => {
    const { instance, storedFiles } = await mount('chat_media_ingest', []);
    try {
        const result = await instance.extractToolResult({
            content: [
                { type: 'text', text: 'Render complete' },
                { type: 'image', mimeType: 'image/png', data: Buffer.from([1, 2, 3]).toString('base64') },
                { type: 'image', mimeType: 'image/png', data: Buffer.alloc(INLINE_IMAGE_MAX_BYTES + 1).toString('base64') },
                { type: 'image', mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') }
            ]
        });
        assert.equal(result.images.length, 1);
        assert.equal(storedFiles.length, 1);
        assert.equal(storedFiles[0].buffer.byteLength, 3);
        assert.match(result.text, /Render complete/);
        assert.match(result.text, /2 tool image\(s\) omitted/);
        assert.match(result.text, /application\/pdf/);
    } finally {
        clearTimeout(instance.idleTimer);
    }
});
