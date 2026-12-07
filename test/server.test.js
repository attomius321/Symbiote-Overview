// Starts the real server on a free port, with a throwaway data folder and a harmless test profile.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createServer } from '../src/server.js';
import { UsageIndex } from '../src/usage.js';
import { TerminalManager } from '../src/terminals.js';
import { DEFAULT_PRICES } from '../src/pricing.js';
import { defaultConfig } from '../src/config.js';

const isWin = process.platform === 'win32';
const TOKEN = 'x'.repeat(43);

async function start() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'so-server-'));
  const config = {
    ...defaultConfig(),
    port: 20000 + Math.floor(Math.random() * 20000),
    autoDetectOtherSide: false,
    claudeDirs: [],
    profiles: [
      isWin
        ? { id: 'echo', label: 'Echo', command: 'cmd.exe', args: ['/d', '/v:on', '/c', 'echo hello & set /p x= & echo got:!x!'] }
        : { id: 'echo', label: 'Echo', command: 'bash', args: ['-c', 'echo hello; read x; echo got:$x'] },
    ],
  };
  const usage = new UsageIndex({ stateFile: path.join(home, 'state.json'), prices: DEFAULT_PRICES });
  const terminals = new TerminalManager({ config, historyFile: path.join(home, 'terminals.json') });
  const app = createServer({ config, token: TOKEN, usage, terminals, appHome: home });
  await app.listen();
  const base = `http://127.0.0.1:${config.port}`;
  const cookie = `so_auth_${config.port}=${TOKEN}`;
  return { app, terminals, base, cookie, home, port: config.port };
}

test('locks out requests without the cookie, from other hosts, and cross-site writes', async (t) => {
  const s = await start();
  t.after(() => s.app.close());
  assert.equal((await fetch(`${s.base}/api/state`)).status, 401);
  assert.equal((await fetch(`${s.base}/api/state`, { headers: { cookie: s.cookie } })).status, 200);
  const login = await fetch(`${s.base}/?k=${TOKEN}`, { redirect: 'manual' });
  assert.equal(login.status, 302);
  assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
  assert.equal((await fetch(`${s.base}/?k=wrong`, { redirect: 'manual' })).status, 403);
  const json = { cookie: s.cookie, 'content-type': 'application/json' };
  const post = (headers) => fetch(`${s.base}/api/rescan`, { method: 'POST', headers, body: '{}' });
  assert.equal((await post(json)).status, 403, 'no Origin');
  assert.equal((await post({ ...json, origin: 'http://evil.example' })).status, 403, 'other Origin');
  assert.equal((await post({ ...json, origin: s.base, 'content-type': 'text/plain' })).status, 403, 'form type');
  assert.equal((await post({ ...json, origin: s.base })).status, 200);
  const csp = (await fetch(`${s.base}/api/ping`)).headers.get('content-security-policy');
  assert.match(csp, /frame-ancestors 'none'/);
});

test('rejects a wrong Host header (DNS rebinding)', async (t) => {
  const s = await start();
  t.after(() => s.app.close());
  const http = await import('node:http');
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/api/ping', headers: { host: `evil.example:${s.port}` } }, (res) => resolve(res.statusCode));
  });
  assert.equal(status, 421);
});

test('starts a profile in a folder and streams it over a WebSocket from our origin only', async (t) => {
  const s = await start();
  t.after(async () => {
    s.terminals.stopAll();
    await s.app.close();
  });
  const headers = { cookie: s.cookie, origin: s.base, 'content-type': 'application/json' };
  const bad = await fetch(`${s.base}/api/terminals`, { method: 'POST', headers, body: JSON.stringify({ profile: 'echo', cwd: 'relative' }) });
  assert.equal(bad.status, 400);
  const res = await fetch(`${s.base}/api/terminals`, { method: 'POST', headers, body: JSON.stringify({ profile: 'echo', cwd: s.home }) });
  assert.equal(res.status, 201);
  const term = await res.json();
  const wsUrl = `ws://127.0.0.1:${s.port}/ws/terminals/${term.id}`;
  const refused = await new Promise((resolve) => {
    const w = new WebSocket(wsUrl, { headers: { cookie: s.cookie, origin: 'http://evil.example' } });
    w.on('open', () => resolve(false));
    w.on('error', () => resolve(true));
  });
  assert.ok(refused, 'a WebSocket from another origin is refused');
  const output = await new Promise((resolve, reject) => {
    const w = new WebSocket(wsUrl, { headers: { cookie: s.cookie, origin: s.base } });
    let out = '';
    w.on('message', (d, binary) => {
      if (binary) out += d.toString();
      else if (JSON.parse(d.toString()).t === 'exit') resolve(out);
      if (out.includes('hello') && !w.sent) {
        w.sent = true;
        w.send(JSON.stringify({ t: 'in', d: 'world\r' }));
      }
    });
    w.on('error', reject);
    setTimeout(() => reject(new Error(`timed out; got ${JSON.stringify(out)}`)), 8000);
  });
  assert.match(output, /got:\s*world/);
});
