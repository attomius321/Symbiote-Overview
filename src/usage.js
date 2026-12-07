// Reads Claude Code's session logs (<claude dir>/projects/**/*.jsonl) incrementally and keeps token
// totals per session and per hour in ~/.symbiote-overview/usage/state.json.
//
// - Each file is read from where the last scan stopped, whole lines only.
// - Claude Code writes one line per content block of a reply, each repeating the reply's usage, so a
//   reply is counted once, by its message id. Ids are remembered across files: a resumed or forked
//   session can copy earlier replies into a new file.
// - Subagents log to <session>/subagents/*.jsonl with their parent's sessionId: they count toward it.
// - Totals stay after Claude Code deletes old logs (its cleanupPeriodDays): this file keeps them.
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './paths.js';
import { addTokens, costOf, emptyTokens, priceKey, TOKEN_FIELDS, tokensFromUsage } from './pricing.js';

const STATE_VERSION = 1;
const CHUNK = 4 * 1024 * 1024;
const PROMPT_MAX = 200;

export function emptyState() {
  return { version: STATE_VERSION, files: {}, seen: [], sessions: {} };
}

export function loadState(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (s.version !== STATE_VERSION) return emptyState();
    return s;
  } catch {
    return emptyState();
  }
}

function listJsonl(root, depth = 0, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory() && depth < 4) listJsonl(p, depth + 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The first thing the user typed, for a session with no title. */
function promptText(o) {
  if (o.isMeta || o.isSidechain) return null;
  const c = o.message?.content;
  let text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b) => b?.type === 'text')?.text : null;
  if (!text) return null;
  text = text.trim();
  if (!text || text.startsWith('<') || text.startsWith('Caveat:')) return null;
  return text.length > PROMPT_MAX ? text.slice(0, PROMPT_MAX) + '…' : text;
}

export class UsageIndex {
  /**
   * @param {object} opts
   * @param {string} opts.stateFile where the totals are kept
   * @param {object} opts.prices the price table (see pricing.js)
   */
  constructor({ stateFile, prices }) {
    this.stateFile = stateFile;
    this.prices = prices;
    this.state = loadState(stateFile);
    this.seen = new Set(this.state.seen);
    this.version = 0; // bumps when totals change
    this.lastScan = null;
    this.scanning = null;
  }

  rebuild() {
    this.state = emptyState();
    this.seen = new Set();
    this.version++;
  }

  session(id, source, file) {
    let s = this.state.sessions[id];
    if (!s) {
      s = this.state.sessions[id] = {
        id,
        source,
        project: path.basename(path.dirname(file).replace(/[\\/]subagents$/, '').replace(/[\\/][0-9a-f-]{36}$/i, '')),
        cwd: null,
        gitBranch: null,
        title: null,
        firstPrompt: null,
        firstTs: null,
        lastTs: null,
        messages: 0,
        subagentMessages: 0,
        usage: {},
        hours: {},
        reported: {},
      };
    }
    return s;
  }

  ingestLine(line, file, source) {
    // Most lines carry nothing to count; skip them before parsing.
    const wanted =
      line.includes('"usage":{') ||
      line.includes('"type":"cost-state"') ||
      line.includes('-title"') ||
      line.includes('"type":"user"');
    if (!wanted) return false;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      return false;
    }
    let sid = o.sessionId;
    if (typeof sid !== 'string') return false;

    if (o.type === 'assistant' && o.message?.usage) {
      const model = o.message.model;
      if (!model || model === '<synthetic>') return false;
      const id = o.message.id ?? o.uuid;
      if (!id || this.seen.has(id)) return false;
      this.seen.add(id);
      // A reply copied into another session's log (a resume, a fork) names the session that made it.
      const copied = typeof o.requestSessionId === 'string' && o.requestSessionId !== sid;
      if (copied) sid = o.requestSessionId;
      const s = this.session(sid, source, file);
      const key = priceKey(model, o.message.usage, this.prices);
      const t = tokensFromUsage(o.message.usage);
      addTokens((s.usage[key] ??= emptyTokens()), t);
      const ts = typeof o.timestamp === 'string' ? o.timestamp : null;
      if (ts) {
        const hour = new Date(ts).toISOString().slice(0, 13);
        const h = (s.hours[hour] ??= {});
        addTokens((h[key] ??= emptyTokens()), t);
        if (!s.firstTs || ts < s.firstTs) s.firstTs = ts;
        if (!s.lastTs || ts > s.lastTs) s.lastTs = ts;
      }
      s.messages++;
      if (o.isSidechain || /[\\/]subagents[\\/]/.test(file)) s.subagentMessages++;
      if (o.cwd && !o.isSidechain && !copied) s.cwd = o.cwd;
      if (o.gitBranch && !o.isSidechain && !copied) s.gitBranch = o.gitBranch;
      return true;
    }
    if (o.type === 'cost-state' && typeof o.totalCostUSD === 'number') {
      const s = this.session(sid, source, file);
      const k = String(o.startTime ?? 0);
      if (!(o.totalCostUSD <= (s.reported[k] ?? -1))) s.reported[k] = o.totalCostUSD;
      return true;
    }
    if (o.type === 'custom-title' && o.customTitle) {
      const s = this.session(sid, source, file);
      s.title = String(o.customTitle).slice(0, PROMPT_MAX);
      s.titleFrom = 'custom';
      return true;
    }
    if (o.type === 'ai-title' && o.aiTitle) {
      const s = this.session(sid, source, file);
      if (s.titleFrom !== 'custom') {
        s.title = String(o.aiTitle).slice(0, PROMPT_MAX);
        s.titleFrom = 'ai';
      }
      return true;
    }
    if (o.type === 'user') {
      const s = this.state.sessions[sid];
      if (s?.firstPrompt) return false;
      const text = promptText(o);
      if (!text) return false;
      const ss = this.session(sid, source, file);
      ss.firstPrompt = text;
      if (o.cwd && !ss.cwd) ss.cwd = o.cwd;
      return true;
    }
    return false;
  }

  /** Reads the new whole lines of one file. Returns true if anything changed. */
  ingestFile(file, source) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return false;
    }
    const known = this.state.files[file];
    if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return false;
    let offset = known?.offset ?? 0;
    if (st.size < offset) offset = 0; // rewritten shorter: read again; message ids stop double counting
    let changed = false;
    const fd = fs.openSync(file, 'r');
    try {
      let carry = '';
      let pos = offset;
      const buf = Buffer.alloc(CHUNK);
      while (pos < st.size) {
        const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
        if (n <= 0) break;
        pos += n;
        // Split on bytes so a multi-byte character cut by the chunk edge is joined before decoding.
        const chunk = carry ? Buffer.concat([Buffer.from(carry, 'latin1'), buf.subarray(0, n)]) : buf.subarray(0, n);
        const lastNl = chunk.lastIndexOf(10);
        if (lastNl === -1) {
          carry = chunk.toString('latin1');
          continue;
        }
        const text = chunk.subarray(0, lastNl).toString('utf8');
        carry = chunk.subarray(lastNl + 1).toString('latin1');
        for (const line of text.split('\n')) {
          if (line && this.ingestLine(line, file, source)) changed = true;
        }
        offset = pos - Buffer.byteLength(carry, 'latin1');
      }
    } finally {
      fs.closeSync(fd);
    }
    this.state.files[file] = { offset, size: st.size, mtimeMs: st.mtimeMs };
    return changed;
  }

  /** Scans every Claude Code folder; saves when anything changed. */
  async scan(dirs) {
    if (this.scanning) return this.scanning;
    this.scanning = (async () => {
      const started = Date.now();
      let changed = false;
      let files = 0;
      for (const { dir, label } of dirs) {
        // Main session logs before subagent logs, oldest first: a reply found in two logs counts for the
        // first one read, and copies land in newer logs, often subagent ones.
        const ordered = listJsonl(path.join(dir, 'projects'))
          .map((file) => ({ file, sub: /[\\/]subagents[\\/]/.test(file), mtime: mtimeOf(file) }))
          .sort((a, b) => a.sub - b.sub || a.mtime - b.mtime);
        for (const { file } of ordered) {
          files++;
          if (this.ingestFile(file, label)) changed = true;
          // Let the server answer requests during a long first scan.
          if (files % 25 === 0) await new Promise((r) => setImmediate(r));
        }
      }
      if (changed) {
        this.version++;
        this.save();
      } else if (!fs.existsSync(this.stateFile)) {
        this.save();
      }
      this.lastScan = { at: new Date().toISOString(), ms: Date.now() - started, files, dirs: dirs.map((d) => d.dir) };
      return changed;
    })().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  save() {
    this.state.seen = [...this.seen];
    writeFileAtomic(this.stateFile, JSON.stringify(this.state));
  }

  /**
   * Totals for the page: per local day (in `timeZone`), per session, and the headline sums.
   * Costs are computed here from the stored token counts, so a price change applies to all history.
   */
  summary({ timeZone = 'UTC', now = Date.now() } = {}) {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const dayOf = new Map();
    const localDay = (hour) => {
      let d = dayOf.get(hour);
      if (!d) dayOf.set(hour, (d = fmt.format(new Date(`${hour}:00:00Z`))));
      return d;
    };
    const days = {};
    const unpriced = new Set();
    const sessions = [];
    const modelTotals = {};
    for (const s of Object.values(this.state.sessions)) {
      const byDay = {};
      const tokens = emptyTokens();
      let cost = 0;
      for (const [hour, byKey] of Object.entries(s.hours)) {
        const day = localDay(hour);
        const d = (days[day] ??= { date: day, cost: 0, tokens: emptyTokens(), byModel: {}, sessions: 0 });
        for (const [key, t] of Object.entries(byKey)) {
          const c = costOf(key, t, this.prices);
          if (c === null) unpriced.add(key);
          const model = key.split('@')[0];
          d.cost += c ?? 0;
          d.byModel[model] = (d.byModel[model] ?? 0) + (c ?? 0);
          addTokens(d.tokens, t);
          byDay[day] = (byDay[day] ?? 0) + (c ?? 0);
          addTokens(tokens, t);
          cost += c ?? 0;
          const m = (modelTotals[model] ??= { cost: 0, tokens: emptyTokens() });
          m.cost += c ?? 0;
          addTokens(m.tokens, t);
        }
      }
      for (const day of Object.keys(byDay)) days[day].sessions++;
      const reported = Object.values(s.reported ?? {}).reduce((a, b) => a + b, 0);
      if (!s.messages && !s.firstPrompt) continue;
      sessions.push({
        id: s.id,
        title: s.title ?? s.firstPrompt ?? null,
        project: s.project,
        cwd: s.cwd,
        gitBranch: s.gitBranch,
        source: s.source,
        firstTs: s.firstTs,
        lastTs: s.lastTs,
        messages: s.messages,
        subagentMessages: s.subagentMessages,
        models: Object.keys(s.usage).map((k) => k.split('@')[0]).filter((v, i, a) => a.indexOf(v) === i),
        tokens,
        cost,
        reportedCost: reported || null,
        byDay,
      });
    }
    sessions.sort((a, b) => (b.lastTs ?? '').localeCompare(a.lastTs ?? ''));
    const today = fmt.format(new Date(now));
    const dayMs = 86_400_000;
    const sinceDays = (n) => {
      const keys = new Set();
      for (let i = 0; i < n; i++) keys.add(fmt.format(new Date(now - i * dayMs)));
      return keys;
    };
    const sumDays = (pred) => {
      const out = { cost: 0, tokens: emptyTokens() };
      for (const d of Object.values(days)) {
        if (!pred(d.date)) continue;
        out.cost += d.cost;
        addTokens(out.tokens, d.tokens);
      }
      return out;
    };
    const last7 = sinceDays(7);
    const month = today.slice(0, 7);
    return {
      version: this.version,
      timeZone,
      today,
      tokenFields: TOKEN_FIELDS,
      totals: {
        today: sumDays((d) => d === today),
        last7: sumDays((d) => last7.has(d)),
        month: sumDays((d) => d.startsWith(month)),
        all: sumDays(() => true),
      },
      days: Object.values(days).sort((a, b) => a.date.localeCompare(b.date)),
      models: Object.entries(modelTotals)
        .map(([model, v]) => ({ model, ...v }))
        .sort((a, b) => a.model.localeCompare(b.model)),
      sessions,
      unpriced: [...unpriced],
      lastScan: this.lastScan,
    };
  }

  /** Tokens and cost of one session, for a terminal's header. */
  sessionTotals(id) {
    const s = this.state.sessions[id];
    if (!s) return null;
    const tokens = emptyTokens();
    let cost = 0;
    for (const [key, t] of Object.entries(s.usage)) {
      addTokens(tokens, t);
      cost += costOf(key, t, this.prices) ?? 0;
    }
    return { id, tokens, cost, messages: s.messages, lastTs: s.lastTs };
  }
}
