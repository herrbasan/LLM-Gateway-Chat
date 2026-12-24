// Deterministic backend check for the demo app. Prints a stable code on
// failure so the Change layer can translate it into plain language.
import fs from 'node:fs';

function fail(code) {
    console.error(code);
    process.exit(1);
}

if (!fs.existsSync('index.html')) fail('MISSING_INDEX');
const html = fs.readFileSync('index.html', 'utf8');
if (!/\bid=["']app["']/.test(html)) fail('MISSING_APP_ROOT');
if (!/<h1[^>]*\bid=["']heading["'][^>]*>[\s\S]*?<\/h1>/.test(html)) fail('MISSING_HEADING');
const heading = html.match(/<h1[^>]*\bid=["']heading["'][^>]*>([\s\S]*?)<\/h1>/)?.[1] ?? '';
if (!/[A-Za-z0-9]/.test(heading)) fail('EMPTY_HEADING');
if (!/\bapp\.js\b/.test(html)) fail('MISSING_SCRIPT');
if (!fs.existsSync('styles.css')) fail('MISSING_STYLES');
console.log('DEMO_CHECK_OK');
