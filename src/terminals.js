// Agent terminals: each one a pseudo-terminal (ConPTY on Windows) running one launch profile in one
// folder. The page shows them through a WebSocket; several windows can show the same terminal.
// Terminals live as long as this server: stopping it stops them.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pty from '@lydell/node-pty';
import { buildCommand, openExternalTerminal } from './launch.js';
import { writeFileAtomic } from './paths.js';

const SCROLLBACK_BYTES = 1024 * 1024;
const HISTORY_MAX = 200;

/** Checks a folder the page sent: absolute, existing, a directory. Returns its real path. */
export function checkFolder(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) throw new Error('Choose a folder');
  if (!path.isAbsolute(cwd)) throw new Error('The folder must be a full path');
  let real;
  try {
    real = fs.realpathSync(cwd);
  } catch {
    throw new Error(`No such folder: ${cwd}`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`Not a folder: ${cwd}`);
  return real;
}

export class TerminalManager {
  constructor({ config, historyFile }) {
    this.config = config;
    this.historyFile = historyFile;
    this.terminals = new Map();
    this.history = this.loadHistory();
  }

  loadHistory() {
    try {
      const h = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      // Anything recorded as running belonged to an earlier server, which took it down with it.
      return Array.isArray(h) ? h.map((t) => (t.status === 'running' && !t.external ? { ...t, status: 'stopped' } : t)) : [];
    } catch {
      return [];
    }
  }

  saveHistory() {
    this.history = this.history.slice(-HISTORY_MAX);
    try {
      writeFileAtomic(this.historyFile, JSON.stringify(this.history, null, 1));
    } catch {
      /* history is a convenience */
    }
  }

  record(t) {
    const i = this.history.findIndex((h) => h.id === t.id);
    const entry = {
      id: t.id,
      profile: t.profile,
      label: t.label,
      cwd: t.cwd,
      sessionId: t.sessionId,
      external: !!t.external,
      startedAt: t.startedAt,
      endedAt: t.endedAt ?? null,
      exitCode: t.exitCode ?? null,
      status: t.status,
    };
    if (i >= 0) this.history[i] = entry;
    else this.history.push(entry);
    this.saveHistory();
  }

  profile(id) {
    const p = this.config.profiles.find((x) => x.id === id);
    if (!p) throw new Error(`Unknown profile: ${id}`);
    return p;
  }

  /**
   * Starts a profile in a folder. `resume` (a Claude Code session id) resumes that session; otherwise
   * a Claude Code profile gets a new session id, so its tokens can be shown with the terminal.
   * With `external`, it opens in a separate terminal window instead of the page.
   */
  create({ profile: profileId, cwd, resume, external, cols = 120, rows = 32 }) {
    const profile = this.profile(profileId);
    const folder = checkFolder(cwd);
    const running = [...this.terminals.values()].filter((t) => t.status === 'running').length;
    if (!external && running >= this.config.maxTerminals) {
      throw new Error(`${running} terminals are running already; stop one first`);
    }
    const sessionId = resume ? null : crypto.randomUUID();
    const cmd = buildCommand(profile, { resume, sessionId });
    const id = crypto.randomUUID();
    const label = `${profile.label ?? profile.id} · ${path.basename(folder) || folder}`;
    const base = {
      id,
      profile: profile.id,
      label,
      cwd: folder,
      sessionId: cmd.sessionId,
      startedAt: new Date().toISOString(),
    };
    if (external) {
      openExternalTerminal({ resolved: cmd.resolved, argv: cmd.argv, cwd: folder, title: label });
      const t = { ...base, external: true, status: 'external' };
      this.record(t);
      return this.view(t);
    }
    const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
    const proc = pty.spawn(cmd.file, cmd.args, {
      name: 'xterm-256color',
      cols: clamp(cols, 20, 400),
      rows: clamp(rows, 5, 200),
      cwd: folder,
      env,
    });
    const t = { ...base, status: 'running', pid: proc.pid, proc, buffer: '', clients: new Set() };
    this.terminals.set(id, t);
    proc.onData((data) => {
      t.buffer += data;
      if (t.buffer.length > SCROLLBACK_BYTES) t.buffer = t.buffer.slice(-SCROLLBACK_BYTES);
      for (const ws of t.clients) send(ws, data);
    });
    proc.onExit(({ exitCode }) => {
      t.status = 'exited';
      t.exitCode = exitCode;
      t.endedAt = new Date().toISOString();
      t.proc = null;
      const note = `\r\n\x1b[2m[exited with code ${exitCode}]\x1b[0m\r\n`;
      t.buffer += note;
      for (const ws of t.clients) {
        send(ws, note);
        send(ws, JSON.stringify({ t: 'exit', code: exitCode }), true);
      }
      this.record(t);
    });
    this.record(t);
    return this.view(t);
  }

  view(t) {
    return {
      id: t.id,
      profile: t.profile,
      label: t.label,
      cwd: t.cwd,
      sessionId: t.sessionId,
      status: t.status,
      external: !!t.external,
      startedAt: t.startedAt,
      endedAt: t.endedAt ?? null,
      exitCode: t.exitCode ?? null,
      clients: t.clients?.size ?? 0,
    };
  }

  list() {
    return [...this.terminals.values()].map((t) => this.view(t));
  }

  recent(limit = 30) {
    return this.history.slice(-limit).reverse();
  }

  /** Connects a WebSocket to a terminal: sends what it printed so far, then live output. */
  attach(id, ws) {
    const t = this.terminals.get(id);
    if (!t) {
      ws.close(4404, 'No such terminal');
      return;
    }
    t.clients.add(ws);
    send(ws, JSON.stringify({ t: 'hello', terminal: this.view(t) }), true);
    if (t.buffer) send(ws, t.buffer);
    if (t.status !== 'running') send(ws, JSON.stringify({ t: 'exit', code: t.exitCode }), true);
    ws.on('message', (raw, isBinary) => {
      if (isBinary || raw.length > 64 * 1024 || !t.proc) return;
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg.t === 'in' && typeof msg.d === 'string') t.proc.write(msg.d);
      else if (msg.t === 'resize') t.proc.resize(clamp(msg.cols, 20, 400), clamp(msg.rows, 5, 200));
    });
    ws.on('close', () => t.clients.delete(ws));
  }

  /** Stops a running terminal, or forgets one that has exited. */
  remove(id) {
    const t = this.terminals.get(id);
    if (!t) return false;
    if (t.status === 'running' && t.proc) {
      try {
        t.proc.kill();
      } catch {
        /* already gone */
      }
      return true;
    }
    for (const ws of t.clients) ws.close(4410, 'Closed');
    this.terminals.delete(id);
    return true;
  }

  stopAll() {
    for (const t of this.terminals.values()) {
      if (t.proc) {
        try {
          t.proc.kill();
        } catch {
          /* already gone */
        }
      }
      t.status = 'stopped';
      t.endedAt = new Date().toISOString();
      this.record(t);
    }
  }
}

function clamp(n, lo, hi) {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

/** Terminal output goes as binary frames; control messages as text frames. */
function send(ws, data, control = false) {
  if (ws.readyState !== 1) return;
  if (control) ws.send(data);
  else ws.send(Buffer.from(data, 'utf8'), { binary: true });
}
