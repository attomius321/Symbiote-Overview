// The local server: the page, its JSON API, and terminal WebSockets. Listens on 127.0.0.1 only.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { claudeDirs, isWsl } from './paths.js';
import { resolveExecutable, externalTerminalKind } from './launch.js';
import { PRICES_AS_OF } from './pricing.js';
import {
  HOST,
  authCookie,
  hasValidCookie,
  hostAllowed,
  originAllowed,
  securityHeaders,
  tokenMatches,
} from './security.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const modules = path.join(root, 'node_modules');

// The only files served: the page's own, and the terminal library's.
const STATIC = {
  '/': path.join(publicDir, 'index.html'),
  '/terminal.html': path.join(publicDir, 'terminal.html'),
  '/app.js': path.join(publicDir, 'app.js'),
  '/term.js': path.join(publicDir, 'term.js'),
  '/terminal-page.js': path.join(publicDir, 'terminal-page.js'),
  '/style.css': path.join(publicDir, 'style.css'),
  '/vendor/xterm.mjs': path.join(modules, '@xterm/xterm/lib/xterm.mjs'),
  '/vendor/xterm.css': path.join(modules, '@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.mjs': path.join(modules, '@xterm/addon-fit/lib/addon-fit.mjs'),
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css' };

const LOCKED_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Symbiote Overview</title>
<style>body{font:15px system-ui,sans-serif;background:#0b0b0b;color:#efefef;display:grid;place-items:center;height:100vh;margin:0}
main{max-width:34rem;line-height:1.5}code{background:#191919;padding:2px 6px;border-radius:4px}</style></head>
<body><main><h1>Symbiote Overview is locked</h1><p>Open it with the link it printed when it started.
To print the link again, run <code>symbiote-overview url</code>.</p></main></body></html>`;

function sendJson(res, status, body, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Folders the user worked in recently, from the session logs, that exist on this machine. */
function recentFolders(usage, limit = 25) {
  const seen = new Set();
  const out = [];
  const sessions = Object.values(usage.state.sessions).sort((a, b) => (b.lastTs ?? '').localeCompare(a.lastTs ?? ''));
  for (const s of sessions) {
    if (!s.cwd || seen.has(s.cwd) || !path.isAbsolute(s.cwd)) continue;
    seen.add(s.cwd);
    try {
      if (!fs.statSync(s.cwd).isDirectory()) continue;
    } catch {
      continue;
    }
    out.push(s.cwd);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * @param {object} opts
 * @param {object} opts.config
 * @param {string} opts.token
 * @param {import('./usage.js').UsageIndex} opts.usage
 * @param {import('./terminals.js').TerminalManager} opts.terminals
 * @param {string} opts.appHome
 */
export function createServer({ config, token, usage, terminals, appHome }) {
  const port = config.port;
  const headers = securityHeaders(port);
  let dirs = [];
  const rescan = async () => {
    dirs = await claudeDirs(config);
    return usage.scan(dirs);
  };

  const profilesView = () =>
    config.profiles.map((p) => ({
      id: p.id,
      label: p.label ?? p.id,
      claudeSession: !!p.claudeSession,
      available: !!resolveExecutable(p.command),
    }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${HOST}:${port}`);
    if (!hostAllowed(req, port)) {
      res.writeHead(421, headers);
      res.end('Wrong host');
      return;
    }
    // Lets a second start find this one; says nothing else.
    if (url.pathname === '/api/ping') {
      sendJson(res, 200, { app: 'symbiote-overview' }, headers);
      return;
    }
    // The link printed at start: trade the token for the cookie, then drop it from the address bar.
    if (url.pathname === '/' && url.searchParams.has('k')) {
      if (tokenMatches(url.searchParams.get('k'), token)) {
        res.writeHead(302, { ...headers, 'set-cookie': authCookie(port, token), location: '/' });
      } else {
        res.writeHead(403, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.write(LOCKED_PAGE);
      }
      res.end();
      return;
    }
    if (!hasValidCookie(req, port, token)) {
      const isApi = url.pathname.startsWith('/api/');
      if (isApi) sendJson(res, 401, { error: 'Locked' }, headers);
      else {
        res.writeHead(401, { ...headers, 'content-type': 'text/html; charset=utf-8' });
        res.end(LOCKED_PAGE);
      }
      return;
    }
    const writes = req.method !== 'GET' && req.method !== 'HEAD';
    if (writes) {
      // A form on another site cannot send JSON from our own origin.
      if (!originAllowed(req, port) || !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        sendJson(res, 403, { error: 'Refused' }, headers);
        return;
      }
    }
    try {
      await route(req, res, url);
    } catch (err) {
      sendJson(res, 400, { error: err.message }, headers);
    }
  });

  async function route(req, res, url) {
    const p = url.pathname;
    if (req.method === 'GET' && STATIC[p]) {
      const file = STATIC[p];
      res.writeHead(200, { ...headers, 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
      return;
    }
    if (req.method === 'GET' && p === '/api/summary') {
      const tz = url.searchParams.get('tz') || 'UTC';
      if (!validTimeZone(tz)) throw new Error('Unknown time zone');
      sendJson(res, 200, usage.summary({ timeZone: tz }), headers);
      return;
    }
    if (req.method === 'GET' && p === '/api/state') {
      sendJson(
        res,
        200,
        {
          profiles: profilesView(),
          terminals: terminals.list(),
          recentTerminals: terminals.recent(),
          folders: recentFolders(usage),
          externalTerminal: externalTerminalKind(),
          platform: process.platform === 'win32' ? 'windows' : isWsl() ? 'wsl' : process.platform,
          appHome,
          claudeDirs: dirs,
          pricesAsOf: PRICES_AS_OF,
          scanning: !!usage.scanning,
          lastScan: usage.lastScan,
          usageVersion: usage.version,
        },
        headers,
      );
      return;
    }
    if (req.method === 'GET' && p.startsWith('/api/sessions/')) {
      const totals = usage.sessionTotals(p.slice('/api/sessions/'.length));
      sendJson(res, totals ? 200 : 404, totals ?? { error: 'No usage yet' }, headers);
      return;
    }
    if (req.method === 'POST' && p === '/api/terminals') {
      const body = await readJson(req);
      const t = terminals.create({
        profile: body.profile,
        cwd: body.cwd,
        resume: body.resume || undefined,
        external: !!body.external,
        cols: body.cols,
        rows: body.rows,
      });
      sendJson(res, 201, t, headers);
      return;
    }
    if (req.method === 'DELETE' && p.startsWith('/api/terminals/')) {
      const ok = terminals.remove(p.slice('/api/terminals/'.length));
      sendJson(res, ok ? 200 : 404, { ok }, headers);
      return;
    }
    if (req.method === 'POST' && p === '/api/rescan') {
      await readJson(req);
      const changed = await rescan();
      sendJson(res, 200, { changed, lastScan: usage.lastScan }, headers);
      return;
    }
    sendJson(res, 404, { error: 'Not found' }, headers);
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://${HOST}:${port}`);
    const m = /^\/ws\/terminals\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (!m || !hostAllowed(req, port) || !originAllowed(req, port) || !hasValidCookie(req, port, token)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => terminals.attach(m[1], ws));
  });

  let timer = null;
  return {
    server,
    rescan,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, HOST, () => {
          server.off('error', reject);
          resolve();
        });
      });
    },
    startScanning() {
      const tick = () => rescan().catch((err) => console.error(`Scan failed: ${err.message}`));
      tick();
      timer = setInterval(tick, Math.max(5, config.scanIntervalSeconds) * 1000);
      timer.unref();
    },
    close() {
      clearInterval(timer);
      for (const ws of wss.clients) ws.terminate();
      const closed = new Promise((resolve) => server.close(() => resolve()));
      // Keep-alive connections would otherwise hold the server open.
      server.closeAllConnections();
      return closed;
    },
  };
}
