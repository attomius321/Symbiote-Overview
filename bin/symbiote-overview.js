#!/usr/bin/env node
// symbiote-overview: starts the overview page, or prints token usage in the terminal.
import fs from 'node:fs';
import http from 'node:http';
import { claudeDirs, ensureAppHome, writeFileAtomic } from '../src/paths.js';
import { loadConfig } from '../src/config.js';
import { mergePrices } from '../src/pricing.js';
import { HOST, loadOrCreateToken } from '../src/security.js';
import { UsageIndex } from '../src/usage.js';
import { TerminalManager } from '../src/terminals.js';
import { createServer } from '../src/server.js';
import { openBrowser } from '../src/launch.js';

const HELP = `Usage: symbiote-overview [command] [options]

Commands:
  start           Start the overview page and open it in the browser (the default)
  url             Print the page's link
  usage           Print tokens and API-equivalent cost per day, and today's sessions
  rebuild         Forget the stored totals and read every session log again

Options:
  --port <n>      Port to listen on (default from config.json, 4870)
  --no-open       Do not open the browser
  --days <n>      Days to show with "usage" (default 14)
  --rotate-token  Make a new secret link; old links and open pages stop working

Files are kept in ~/.symbiote-overview (on Windows: %USERPROFILE%\\.symbiote-overview).`;

function parseArgs(argv) {
  const out = { command: 'start', open: true, days: 14 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--no-open') out.open = false;
    else if (a === '--days') out.days = Math.max(1, Number(argv[++i]) || 14);
    else if (a === '--rotate-token') out.rotate = true;
    else if (a === '-h' || a === '--help') out.command = 'help';
    else if (!a.startsWith('-')) out.command = a;
    else throw new Error(`Unknown option ${a}`);
  }
  return out;
}

function ping(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/api/ping', timeout: 1500 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(body).app === 'symbiote-overview');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

const money = (n) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
const compact = (n) =>
  n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);

async function printUsage(usage, config, days) {
  const dirs = await claudeDirs(config);
  process.stderr.write(`Reading session logs in ${dirs.map((d) => d.dir).join(', ')}…\n`);
  await usage.scan(dirs);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const s = usage.summary({ timeZone: tz });
  const rows = s.days.slice(-days);
  const pad = (v, n) => String(v).padStart(n);
  console.log(`\nAPI-equivalent cost per day (${tz})\n`);
  console.log(`${'Day'.padEnd(12)}${pad('Cost', 10)}${pad('Input', 9)}${pad('Output', 9)}${pad('Cache wr', 10)}${pad('Cache rd', 10)}${pad('Sessions', 10)}`);
  for (const d of rows) {
    const t = d.tokens;
    console.log(
      `${d.date.padEnd(12)}${pad(money(d.cost), 10)}${pad(compact(t[0]), 9)}${pad(compact(t[1]), 9)}${pad(compact(t[2] + t[3]), 10)}${pad(compact(t[4]), 10)}${pad(d.sessions, 10)}`,
    );
  }
  const T = s.totals;
  console.log(`\nToday ${money(T.today.cost)} · last 7 days ${money(T.last7.cost)} · this month ${money(T.month.cost)} · all ${money(T.all.cost)}`);
  const today = s.sessions.filter((x) => x.byDay[s.today]).sort((a, b) => b.byDay[s.today] - a.byDay[s.today]);
  if (today.length) {
    console.log(`\nToday's sessions\n`);
    for (const x of today.slice(0, 15)) {
      console.log(`${pad(money(x.byDay[s.today]), 9)}  ${(x.title ?? x.id).slice(0, 70)}`);
    }
  }
  if (s.unpriced.length) console.log(`\nNo price for: ${s.unpriced.join(', ')} (add them under "prices" in config.json)`);
  console.log('\nOn a Claude subscription this is what the same use would cost on the API, not what you pay.');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.command === 'help') {
    console.log(HELP);
    return;
  }
  const paths = ensureAppHome();
  const config = loadConfig(paths.config);
  if (args.port) config.port = args.port;
  const token = loadOrCreateToken(paths.auth, args.rotate);
  const link = `http://${HOST}:${config.port}/?k=${token}`;
  const usage = new UsageIndex({ stateFile: paths.usageState, prices: mergePrices(config.prices) });

  if (args.command === 'url') {
    console.log(link);
    return;
  }
  if (args.command === 'usage') {
    await printUsage(usage, config, args.days);
    return;
  }
  if (args.command === 'rebuild') {
    usage.rebuild();
    await printUsage(usage, config, args.days);
    return;
  }
  if (args.command !== 'start') throw new Error(`Unknown command ${args.command}\n\n${HELP}`);

  if (await ping(config.port)) {
    console.log(`Symbiote Overview is already running: ${link}`);
    if (args.rotate) console.log('It still uses the old link until you restart it.');
    if (args.open && config.openBrowser) openBrowser(link);
    return;
  }

  const terminals = new TerminalManager({ config, historyFile: paths.terminals });
  const app = createServer({ config, token, usage, terminals, appHome: paths.home });
  try {
    await app.listen();
  } catch (err) {
    if (err.code === 'EADDRINUSE') throw new Error(`Port ${config.port} is in use by another program. Start with --port <n>.`);
    throw err;
  }
  writeFileAtomic(paths.server, JSON.stringify({ pid: process.pid, port: config.port, startedAt: new Date().toISOString() }) + '\n');
  app.startScanning();
  console.log(`Symbiote Overview: ${link}`);
  console.log(`Data: ${paths.home}`);
  console.log('Agent terminals started from the page stop when this stops. Press Ctrl+C to stop.');
  if (args.open && config.openBrowser) openBrowser(link);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    terminals.stopAll();
    await app.close();
    fs.rmSync(paths.server, { force: true });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

