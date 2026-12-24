// ============================================
// changes-demo.mjs — safely startable isolated M1 demo server.
//
// Spawns a THROWAWAY `ndb serve` (its own temp data dir) and the real chat
// backend on ephemeral/override ports with the Change demo target rooted in
// that temp dir. Never touches the live ndb/chat service. Ctrl+C stops both.
//
//   node server/changes-demo.mjs [--port 18081] [--ndb-port 18323] [--dir <path>]
// ============================================
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const NDB_EXE = process.env.NDB_EXE || 'D:\\DEV\\nDB\\target\\release\\ndb.exe';

function arg(name, fallback) {
    const index = process.argv.indexOf(`--${name}`);
    return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitHealth(url, child, label) {
    const deadline = Date.now() + 20000;
    let last = null;
    while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`${label} exited with code ${child.exitCode}`);
        try {
            const res = await fetch(url);
            if (res.ok) return;
            last = new Error(`HTTP ${res.status}`);
        } catch (err) {
            last = err;
        }
        await sleep(150);
    }
    throw new Error(`${label} never became healthy (${url}): ${last?.message}`);
}

const port = Number(arg('port', process.env.CHAT_DEMO_PORT || 18081));
const bindHost = arg('host', process.env.CHAT_BIND_HOST || '127.0.0.1');
const ndbPort = Number(arg('ndb-port', process.env.CHAT_DEMO_NDB_PORT || 18323));
const dataDir = arg('dir', process.env.CHAT_CHANGE_DEMO_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'm1-changes-demo-')));
fs.mkdirSync(dataDir, { recursive: true });
const ndbRoot = path.join(dataDir, 'ndb');
fs.mkdirSync(ndbRoot, { recursive: true });
if (!fs.existsSync(NDB_EXE)) {
    console.error(`ndb binary not found: ${NDB_EXE} (set NDB_EXE)`);
    process.exit(1);
}

const children = [];
function stopAll() {
    for (const child of children) {
        if (child.exitCode === null) child.kill();
    }
}
process.on('SIGINT', () => { stopAll(); process.exit(0); });
process.on('SIGTERM', () => { stopAll(); process.exit(0); });

const ndb = spawn(
    NDB_EXE,
    ['serve', '--dir', ndbRoot, '--db', `chat_users=${path.join(dataDir, 'chat_users')}`, '--bind', '127.0.0.1', '--port', String(ndbPort)],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
);
children.push(ndb);
ndb.stderr.on('data', (chunk) => process.stderr.write(`[ndb] ${chunk}`));
await waitHealth(`http://127.0.0.1:${ndbPort}/health`, ndb, 'ndb serve');

const backend = spawn(process.execPath, [path.join(repoRoot, 'server', 'server.js')], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
        ...process.env,
        CHAT_PORT: String(port),
        CHAT_NDB_URL: `http://127.0.0.1:${ndbPort}`,
        CHAT_NDB_USERS_DB: 'chat_users',
        CHAT_NDB_USER_PREFIX: 'chat_',
        CHAT_NVDB_URL: process.env.CHAT_NVDB_URL || 'http://127.0.0.1:1',
        CHAT_LOGS_DIR: path.join(dataDir, 'logs'),
        CHAT_FILES_DIR: path.join(dataDir, 'files'),
        CHAT_USERS_DB: path.join(dataDir, 'users_db', 'data.jsonl'),
        CHAT_CHANGE_TARGET_ROOT: path.join(dataDir, 'change-demo'),
        CHAT_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`,
        CHAT_BIND_HOST: bindHost,
        CHAT_EMBED_URL: process.env.CHAT_EMBED_URL || 'http://127.0.0.1:1',
        LLM_GATEWAY_URL: process.env.LLM_GATEWAY_URL || 'http://127.0.0.1:3400',
        MCP_URL: process.env.MCP_URL || '',
        MCP_STORAGE_PATH: process.env.MCP_STORAGE_PATH || 'D:\\MCP_Storage'
    }
});
children.push(backend);
backend.stdout.on('data', (chunk) => process.stdout.write(`[server] ${chunk}`));
backend.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
await waitHealth(`http://127.0.0.1:${port}/health`, backend, 'chat backend');

console.log(`M1_DEMO_READY url=http://127.0.0.1:${port}/chat/ bind=${bindHost} user=chat_user password=chat2026 data=${dataDir}`);
console.log(`M1_DEMO_TARGET=${path.join(dataDir, 'change-demo')} (private staging target is loopback-only)`);
setInterval(() => {}, 1 << 30);
