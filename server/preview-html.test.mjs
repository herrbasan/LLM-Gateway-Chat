import test from 'node:test';
import assert from 'node:assert/strict';

// preview.js imports into Node without a DOM (same pattern as
// preview-sessions.test.mjs). Under test: the #72 frame decision
// (htmlFrameSpec) and the parent-side media embedding that actually restores
// storage media inside a sandboxed frame (rewriteHtmlMedia).
const { htmlFrameSpec, rewriteHtmlMedia } = await import('../chat/js/preview.js');

// The real alpha-probe fixture (storage/temp/alpha-probe.html): checkerboard
// CSS background + one root-relative storage PNG.
const ALPHA_PROBE = '<!doctype html><meta charset="utf-8"><title>Alpha probe</title>'
    + '<style>body{margin:0;min-height:100vh;display:grid;place-items:center;'
    + 'background:conic-gradient(#e85d75 25%,#f7d774 0 50%,#e85d75 0 75%,#f7d774 0) 0 0/64px 64px}'
    + 'img{width:min(90vw,1024px);height:auto;display:block}</style>'
    + '<img id="probe" src="/storage/images/20261129_2255_alphaanything-brass-compass_full.png" alt="Brass compass alpha probe">';

const PROBE_BASE = 'http://192.168.0.100:3100/storage/temp/alpha-probe.html';
const PNG_DATA = 'data:image/png;base64,iVBORw==';

function okFetch(expectedPath) {
    const calls = [];
    const impl = async path => {
        calls.push(path);
        if (expectedPath && path !== expectedPath) throw new Error(`unexpected path ${path}`);
        return { bytes: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' };
    };
    return { impl, calls };
}

// ------------------------------------------------ htmlFrameSpec (#72)

test('#72 cross-origin document urls render via src — native relative resolution', () => {
    const spec = htmlFrameSpec({ kind: 'html', content: '<p>x</p>', url: 'https://example.com/docs/page.html', base: 'https://example.com/docs/page.html' });
    assert.equal(spec.attr, 'src');
    assert.equal(spec.value, 'https://example.com/docs/page.html');
    assert.equal(spec.sandbox, 'allow-scripts');
    assert.ok(!spec.sandbox.includes('allow-same-origin'));
});

test('#72 same-origin storage documents render srcdoc — the frame cannot carry cookies', () => {
    // Measured 2026-11-29: a src-navigated sandboxed frame loads the document
    // but its /storage media 401s — opaque origins send no credentials. So the
    // authed-proxy document renders srcdoc with media embedded (rewriteHtmlMedia).
    const spec = htmlFrameSpec({ kind: 'html', content: ALPHA_PROBE, url: '/storage/temp/alpha-probe.html', base: PROBE_BASE });
    assert.equal(spec.attr, 'srcdoc');
    assert.equal(spec.sandbox, 'allow-scripts');
    assert.ok(!spec.sandbox.includes('allow-same-origin'));
});

test('#72 content-mode HTML stays srcdoc — no document location, no invented base', () => {
    const spec = htmlFrameSpec({ kind: 'html', content: ALPHA_PROBE, url: null, base: null });
    assert.equal(spec.attr, 'srcdoc');
    assert.equal(spec.value, ALPHA_PROBE);
    assert.equal(spec.sandbox, 'allow-scripts');
    assert.ok(!spec.sandbox.includes('allow-same-origin'));
});

test('#72 the sandbox is identical in every mode and never gains allow-same-origin', () => {
    const specs = [
        htmlFrameSpec({ url: 'https://example.com/a.html', content: '<p>x</p>' }),
        htmlFrameSpec({ url: '/storage/a.html', content: '<p>x</p>' }),
        htmlFrameSpec({ content: '<p>x</p>' })
    ];
    for (const s of specs) assert.equal(s.sandbox, 'allow-scripts');
});

// --------------------------------------------- rewriteHtmlMedia (#72 core)

test('#72 root-relative /storage media is embedded as a data url (real fixture)', async () => {
    const { impl, calls } = okFetch('/storage/images/20261129_2255_alphaanything-brass-compass_full.png');
    const out = await rewriteHtmlMedia(ALPHA_PROBE, PROBE_BASE, { fetchImpl: impl });
    assert.deepEqual(calls, ['/storage/images/20261129_2255_alphaanything-brass-compass_full.png'],
        'the parent fetches the proxy path with credentials');
    assert.ok(out.includes(`src="${PNG_DATA}"`), 'the img src becomes the embedded data url');
    assert.ok(out.includes('conic-gradient'), 'the inline CSS (checkerboard) is untouched');
    assert.ok(out.includes('alt="Brass compass alpha probe"'), 'the rest of the document is untouched');
});

test('#72 document-relative media (../images/foo.png) resolves against the document base', async () => {
    const { impl, calls } = okFetch(null);
    const doc = '<!doctype html><html><body>'
        + '<img src="../images/foo.png" alt="relative media">'
        + '<img src="screens/shot.png" alt="storage sibling also embeds" /></body></html>';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/blog/post.html', { fetchImpl: impl });
    assert.deepEqual(calls, ['/storage/images/foo.png', '/storage/blog/screens/shot.png'],
        '../ resolves to /storage/images/; sibling resolves against /storage/blog/');
    assert.ok(out.includes(`src="${PNG_DATA}"`), 'the relative ref is embedded');
    assert.ok(out.includes(`alt="storage sibling also embeds"`));
    assert.ok(!out.includes('src="screens/shot.png"'), 'the storage sibling is embedded too');
});

test('#72 anchor navigation is never rewritten — only media positions', async () => {
    const { impl } = okFetch('/storage/images/foo.png');
    const doc = '<a href="../images/foo.png">download</a><img src="../images/foo.png" alt="m">';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/blog/post.html', { fetchImpl: impl });
    assert.ok(out.includes('<a href="../images/foo.png">'), 'the anchor href stays a link');
    assert.ok(out.includes(`src="${PNG_DATA}"`), 'the img is embedded');
});

test('#72 stylesheet links and CSS url() are embedded; failing fetches leave the ref visible', async () => {
    const fetchImpl = async path => {
        if (path === '/storage/css/theme.css') return { bytes: new Uint8Array([1]), mime: 'text/css' };
        if (path === '/storage/images/bg.png') return { bytes: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' };
        throw new Error('401');
    };
    const doc = '<link rel="stylesheet" href="/storage/css/theme.css">'
        + '<style>body{background:url(/storage/images/bg.png) no-repeat}</style>'
        + '<img src="/storage/images/gone.png" alt="missing">';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/index.html', { fetchImpl });
    assert.ok(out.includes('href="data:text/css;base64,AQ=="'), 'stylesheet href embedded');
    assert.ok(out.includes('url(data:image/png;base64,iVBORw==)'), 'css url() embedded (unquoted stays unquoted)');
    assert.ok(out.includes('src="/storage/images/gone.png"'), 'failed fetch leaves the ref as written');
});

test('#72 srcset candidates are embedded per-candidate', async () => {
    const { impl } = okFetch(null);
    const doc = '<img src="/storage/images/a.png" srcset="/storage/images/a.png 1x, /storage/images/b.png 2x" alt="s">';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/index.html', { fetchImpl: impl });
    assert.ok(out.includes('srcset="data:image/png;base64,iVBORw== 1x, data:image/png;base64,iVBORw== 2x"'));
});

test('#72 the budget stops embedding and leaves remaining refs as written — never a throw', async () => {
    const big = new Uint8Array(1000).fill(1);
    const fetchImpl = async () => ({ bytes: big, mime: 'image/png' });
    const doc = '<img src="/storage/a.png"><img src="/storage/b.png"><img src="/storage/c.png">';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/i.html', {
        fetchImpl, budgetBytes: 1500, maxResourceBytes: 1001, maxResources: 10
    });
    const embedded = out.match(/data:image\/png;base64,/g) || [];
    assert.equal(embedded.length, 1, 'budget spent after the first image — the rest stay visible refs');
    assert.ok(out.includes('src="/storage/b.png"'));
    assert.ok(out.includes('src="/storage/c.png"'));
});

test('#72 documents without storage media pass through unchanged', async () => {
    let called = 0;
    const impl = async () => { called += 1; return { bytes: new Uint8Array([1]), mime: 'image/png' }; };
    const doc = '<p>no media</p><img src="https://cdn.example.com/x.png">';
    const out = await rewriteHtmlMedia(doc, 'http://x/storage/i.html', { fetchImpl: impl });
    assert.equal(out, doc);
    assert.equal(called, 0);
});
