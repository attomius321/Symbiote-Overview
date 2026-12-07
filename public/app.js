// The overview page: cost tiles, the daily chart, sessions, and the agent terminals dock.
import { mountTerminal } from '/term.js';

const $ = (s, root = document) => root.querySelector(s);
const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
const SVG = 'http://www.w3.org/2000/svg';
const PAGE = 100;

const ui = {
  summary: null,
  state: null,
  view: 'chart',
  day: null,
  search: '',
  shown: PAGE,
  panes: new Map(), // terminal id -> { el, handle, tab, info }
  active: null,
  dockCollapsed: false,
};

// ---------- formatting ----------
const compactFmt = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const compact = (n) => compactFmt.format(n);
function money(n) {
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en')}`;
  return `$${n.toFixed(2)}`;
}
function axisMoney(n) {
  if (n >= 1000) return `$${compact(n)}`;
  return n < 10 && n % 1 ? `$${n.toFixed(1)}` : `$${Math.round(n)}`;
}
const inputTokens = (t) => t[0] + t[2] + t[3] + t[4];
const allTokens = (t) => t[0] + t[1] + t[2] + t[3] + t[4];
function relTime(iso) {
  if (!iso) return '–';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 172800) return 'yesterday';
  return new Date(iso).toLocaleDateString('en', { month: 'short', day: 'numeric' });
}
function dayLabel(date, opts = { month: 'short', day: 'numeric' }) {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en', opts);
}
/** claude-opus-5-5 -> Opus 5.5; claude-3-5-haiku -> Haiku 3.5 */
function modelName(id) {
  const m = /^claude-(?:(\d+(?:-\d+)?)-)?([a-z]+)(?:-(\d+(?:-\d+)?))?$/.exec(id);
  if (!m) return id;
  const family = m[2][0].toUpperCase() + m[2].slice(1);
  const version = (m[3] ?? m[1] ?? '').replace('-', '.');
  return version ? `${family} ${version}` : family;
}
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined) e.append(c);
  return e;
}
function svg(tag, attrs = {}) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// ---------- model colors: one slot per model, kept across visits so colors never move ----------
const SLOTS = 8;
function modelSlot(model) {
  let map = {};
  try {
    map = JSON.parse(localStorage.getItem('so.modelSlots') ?? '{}');
  } catch {
    /* start over */
  }
  if (map[model] === undefined) {
    const used = new Set(Object.values(map));
    let slot = 0;
    while (used.has(slot) && slot < SLOTS) slot++;
    map[model] = slot < SLOTS ? slot : -1;
    localStorage.setItem('so.modelSlots', JSON.stringify(map));
  }
  return map[model];
}
const modelColor = (model) => {
  const s = modelSlot(model);
  return s < 0 ? '#7a7a7a' : `var(--series-${s + 1})`;
};
const swatch = (model) => el('span', { class: 'swatch', style: `background:${modelColor(model)}` });

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { 'content-type': 'application/json' } : opts.method ? { 'content-type': 'application/json' } : {},
  });
  if (res.status === 401) {
    document.body.innerHTML =
      '<main style="padding:48px"><h1>Locked</h1><p class="muted">Open Symbiote Overview with the link it printed (run <code>symbiote-overview url</code>).</p></main>';
    throw new Error('Locked');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body;
}

let toastTimer;
function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 6000);
}

// ---------- tiles ----------
function renderTiles(s) {
  const tile = (id, total) => {
    $(`#kpi-${id}`).textContent = money(total.cost);
    $(`#kpi-${id}-sub`).textContent = `${compact(allTokens(total.tokens))} tokens · ${compact(total.tokens[1])} output`;
  };
  tile('today', s.totals.today);
  tile('7', s.totals.last7);
  tile('month', s.totals.month);
  tile('all', s.totals.all);
  const first = s.days[0]?.date;
  $('#kpi-all-sub').textContent += first ? ` · since ${dayLabel(first, { month: 'short', day: 'numeric', year: 'numeric' })}` : '';
}

// ---------- chart ----------
function lastDays(s, n = 30) {
  const byDate = new Map(s.days.map((d) => [d.date, d]));
  const [y, m, d] = s.today.split('-').map(Number);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const dt = new Date(y, m - 1, d - i);
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    out.push(byDate.get(key) ?? { date: key, cost: 0, tokens: [0, 0, 0, 0, 0, 0], byModel: {}, sessions: 0 });
  }
  return out;
}
function niceStep(max, count = 4) {
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * pow;
}
function modelsInOrder(days) {
  const set = new Set();
  for (const d of days) for (const m of Object.keys(d.byModel)) if (d.byModel[m] > 0) set.add(m);
  return [...set].sort((a, b) => modelSlot(a) - modelSlot(b));
}

function renderChart(s) {
  const box = $('#chart');
  const days = lastDays(s);
  const models = modelsInOrder(days);
  $('#legend').replaceChildren(
    ...models.map((m) => el('span', { class: 'legend-item' }, swatch(m), modelName(m))),
  );
  const W = box.clientWidth || 800;
  const H = box.clientHeight || 240;
  const M = { top: 10, right: 4, bottom: 24, left: 44 };
  const pw = W - M.left - M.right;
  const ph = H - M.top - M.bottom;
  const max = Math.max(...days.map((d) => d.cost), 0);
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Cost per day, last 30 days, stacked by model' });
  if (max === 0) {
    const t = svg('text', { x: W / 2, y: H / 2, 'text-anchor': 'middle', class: 'empty' });
    t.textContent = 'No usage in the last 30 days';
    root.append(t);
    box.replaceChildren(root);
    return;
  }
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const y = (v) => M.top + ph - (v / top) * ph;
  for (let v = 0; v <= top + 1e-9; v += step) {
    root.append(svg('line', { x1: M.left, x2: W - M.right, y1: y(v), y2: y(v), class: v === 0 ? 'baseline' : 'grid' }));
    const t = svg('text', { x: M.left - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'tick' });
    t.textContent = axisMoney(v);
    root.append(t);
  }
  const band = pw / days.length;
  const barW = Math.max(3, Math.min(24, band * 0.62));
  const GAP = 2;
  days.forEach((d, i) => {
    const cx = M.left + band * i + band / 2;
    const g = svg('g', { class: `day${ui.day && ui.day !== d.date ? ' dim' : ''}` });
    let acc = 0;
    const segs = models.filter((m) => (d.byModel[m] ?? 0) > 0);
    segs.forEach((m, k) => {
      const v = d.byModel[m];
      const y0 = y(acc);
      const y1 = y(acc + v);
      acc += v;
      const bottom = k === 0 ? y0 : y0 - GAP; // a 2px surface gap between stacked segments
      const h = bottom - y1;
      if (h < 0.75) return;
      const x = cx - barW / 2;
      const r = k === segs.length - 1 ? Math.min(4, h, barW / 2) : 0; // rounded data end, square at the base
      const path =
        r > 0
          ? `M${x},${bottom} V${y1 + r} Q${x},${y1} ${x + r},${y1} H${x + barW - r} Q${x + barW},${y1} ${x + barW},${y1 + r} V${bottom} Z`
          : `M${x},${bottom} V${y1} H${x + barW} V${bottom} Z`;
      g.append(svg('path', { d: path, fill: modelColor(m) }));
    });
    root.append(g);
    if (i % 5 === (days.length - 1) % 5) {
      const t = svg('text', { x: cx, y: H - 6, 'text-anchor': 'middle', class: 'tick' });
      t.textContent = i === days.length - 1 ? 'Today' : dayLabel(d.date);
      root.append(t);
    }
    const hit = svg('rect', { x: cx - band / 2, y: M.top, width: band, height: ph, class: 'hit', tabindex: 0, role: 'button', 'aria-label': `${dayLabel(d.date)}: ${money(d.cost)}` });
    hit.addEventListener('mouseenter', (ev) => showDayTip(d, ev));
    hit.addEventListener('mousemove', (ev) => moveTip(ev));
    hit.addEventListener('mouseleave', hideTip);
    hit.addEventListener('focus', () => {
      const r = hit.getBoundingClientRect();
      showDayTip(d, { clientX: r.left + r.width / 2, clientY: r.top + 20 });
    });
    hit.addEventListener('blur', hideTip);
    const pick = () => selectDay(ui.day === d.date ? null : d.date);
    hit.addEventListener('click', pick);
    hit.addEventListener('keydown', (ev) => (ev.key === 'Enter' || ev.key === ' ') && (ev.preventDefault(), pick()));
    root.append(hit);
  });
  box.replaceChildren(root);
}

function showDayTip(d, ev) {
  const tip = $('#tooltip');
  const rows = Object.entries(d.byModel)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => el('div', { class: 'tt-row' }, swatch(m), el('span', { text: modelName(m) }), el('span', { text: money(v) })));
  tip.replaceChildren(
    el('div', { class: 'tt-head' }, el('span', { text: dayLabel(d.date, { weekday: 'short', month: 'short', day: 'numeric' }) }), el('span', { text: money(d.cost) })),
    ...rows,
    el('div', { class: 'tt-foot', text: `${d.sessions} session${d.sessions === 1 ? '' : 's'} · ${compact(allTokens(d.tokens))} tokens` }),
  );
  tip.hidden = false;
  moveTip(ev);
}
function moveTip(ev) {
  const tip = $('#tooltip');
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14;
  let yy = ev.clientY + 14;
  if (x + r.width > innerWidth - 8) x = ev.clientX - r.width - 14;
  if (yy + r.height > innerHeight - 8) yy = ev.clientY - r.height - 14;
  tip.style.left = `${x}px`;
  tip.style.top = `${yy}px`;
}
function hideTip() {
  $('#tooltip').hidden = true;
}

function renderDayTable(s) {
  const days = lastDays(s).reverse();
  const rows = days.map((d) =>
    el(
      'tr',
      {},
      el('td', { text: dayLabel(d.date, { weekday: 'short', month: 'short', day: 'numeric' }) }),
      el('td', { class: 'num', text: money(d.cost) }),
      el('td', { class: 'num', text: compact(d.tokens[0]) }),
      el('td', { class: 'num', text: compact(d.tokens[1]) }),
      el('td', { class: 'num', text: compact(d.tokens[2] + d.tokens[3]) }),
      el('td', { class: 'num', text: compact(d.tokens[4]) }),
      el('td', { class: 'num', text: String(d.sessions) }),
    ),
  );
  const head = ['Day', 'Cost', 'Input', 'Output', 'Cache writes', 'Cache reads', 'Sessions'].map((h, i) =>
    el('th', { scope: 'col', class: i ? 'num' : null, text: h }),
  );
  $('#day-table').replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, head)), el('tbody', {}, rows)));
}

function setView(view) {
  ui.view = view;
  for (const b of document.querySelectorAll('.seg button')) b.setAttribute('aria-pressed', String(b.dataset.view === view));
  $('#chart').hidden = view !== 'chart';
  $('#legend').hidden = view !== 'chart';
  $('#day-table').hidden = view !== 'table';
  if (ui.summary) (view === 'chart' ? renderChart : renderDayTable)(ui.summary);
}

// ---------- sessions ----------
function liveSessionIds() {
  return new Set((ui.state?.terminals ?? []).filter((t) => t.status === 'running' && t.sessionId).map((t) => t.sessionId));
}

function selectDay(day) {
  ui.day = day;
  ui.shown = PAGE;
  renderSessions();
  if (ui.view === 'chart' && ui.summary) renderChart(ui.summary);
}

function renderSessions() {
  const s = ui.summary;
  if (!s) return;
  const q = ui.search.trim().toLowerCase();
  let list = s.sessions;
  if (ui.day) list = list.filter((x) => x.byDay[ui.day]).sort((a, b) => b.byDay[ui.day] - a.byDay[ui.day]);
  if (q) list = list.filter((x) => [x.title, x.cwd, x.gitBranch, x.project, x.id].some((v) => v && v.toLowerCase().includes(q)));
  const chip = $('#clear-day');
  chip.hidden = !ui.day;
  if (ui.day) chip.textContent = dayLabel(ui.day, { weekday: 'short', month: 'short', day: 'numeric' });
  $('#cost-col').textContent = ui.day ? 'Cost that day' : 'Cost';
  $('#sessions-caption').textContent = ui.day
    ? `${list.length} session${list.length === 1 ? '' : 's'} with use on this day, costliest first.`
    : `${list.length} Claude Code session${list.length === 1 ? '' : 's'}, most recent first.`;
  const live = liveSessionIds();
  const claudeProfile = (ui.state?.profiles ?? []).find((p) => p.claudeSession && p.available);
  const rows = list.slice(0, ui.shown).map((x) => {
    const where = x.cwd ? x.cwd.split(/[\\/]/).filter(Boolean).pop() : x.project;
    const meta = el(
      'div',
      { class: 's-meta' },
      el('span', { title: x.cwd ?? '', text: where }),
      x.gitBranch && x.gitBranch !== 'HEAD' ? el('span', { text: x.gitBranch }) : null,
      x.source && x.source !== ownSource() && x.source !== 'local' ? el('span', { class: 'badge', title: 'Logged by Claude Code on the other side of this machine', text: x.source === 'windows' ? 'Windows' : x.source === 'wsl' ? 'WSL' : x.source }) : null,
      x.subagentMessages ? el('span', { text: `${x.subagentMessages} subagent repl${x.subagentMessages === 1 ? 'y' : 'ies'}` }) : null,
      live.has(x.id) ? el('span', { class: 'badge live', text: 'running here' }) : null,
    );
    const cost = ui.day ? x.byDay[ui.day] ?? 0 : x.cost;
    const resumable = claudeProfile && x.cwd && isLocalPath(x.cwd);
    const actions = el(
      'div',
      { class: 'row-actions' },
      resumable
        ? el('button', {
            type: 'button',
            class: 'btn ghost small',
            text: 'Resume',
            title: `Resume this session in ${x.cwd}`,
            onclick: () => startTerminal({ profile: claudeProfile.id, cwd: x.cwd, resume: x.id }),
          })
        : null,
      resumable && ui.state?.externalTerminal
        ? el('button', {
            type: 'button',
            class: 'btn ghost small',
            text: '↗',
            title: `Resume in a separate window (${ui.state.externalTerminal})`,
            'aria-label': 'Resume in a separate window',
            onclick: () => startTerminal({ profile: claudeProfile.id, cwd: x.cwd, resume: x.id, external: true }),
          })
        : null,
    );
    const reported =
      x.reportedCost && Math.abs(x.reportedCost - x.cost) > 0.01
        ? `\nClaude Code's own counter: ${money(x.reportedCost)} (it carries over cost from sessions it resumed)`
        : '';
    return el(
      'tr',
      {},
      el('td', {}, el('span', { class: 's-title', title: x.title ?? x.id, text: x.title ?? '(untitled)' }), meta),
      el('td', {}, el('div', { class: 'models' }, x.models.map((m) => el('span', {}, swatch(m), modelName(m))))),
      el('td', { class: 'num', title: `Uncached ${x.tokens[0].toLocaleString()} · cache writes ${(x.tokens[2] + x.tokens[3]).toLocaleString()} · cache reads ${x.tokens[4].toLocaleString()}`, text: compact(inputTokens(x.tokens)) }),
      el('td', { class: 'num', text: compact(x.tokens[1]) }),
      el('td', { class: 'num', title: `All days: ${money(x.cost)}${reported}`, text: money(cost) }),
      el('td', { class: 'when', title: x.lastTs ? new Date(x.lastTs).toLocaleString() : '', text: relTime(x.lastTs) }),
      el('td', {}, actions),
    );
  });
  $('#sessions tbody').replaceChildren(...rows);
  const more = $('#more');
  more.hidden = list.length <= ui.shown;
  more.textContent = `Show more (${list.length - ui.shown} left)`;
}

/** Which side this server runs on, as the logs' source labels name it. */
function ownSource() {
  const p = ui.state?.platform;
  return p === 'windows' ? 'windows' : p === 'wsl' ? 'wsl' : 'local';
}

/** A folder path this server can use: Windows paths on Windows, POSIX paths elsewhere. */
function isLocalPath(p) {
  const win = /^[a-zA-Z]:[\\/]|^\\\\/.test(p);
  return ui.state?.platform === 'windows' ? win : p.startsWith('/');
}

// ---------- scan status & footnote ----------
function renderStatus() {
  const st = ui.state;
  if (!st) return;
  const scan = st.lastScan;
  $('#scan').textContent = st.scanning && !scan
    ? 'Reading session logs for the first time…'
    : scan
      ? `${scan.files} session logs · read ${relTime(scan.at)}`
      : '';
  const dirs = (st.claudeDirs ?? []).map((d) => `${d.dir} (${d.label})`).join(', ');
  const unpriced = ui.summary?.unpriced?.length ? ` No price for ${ui.summary.unpriced.join(', ')}: add it in config.json.` : '';
  $('#footnote').textContent =
    `Costs use Claude API prices as of ${st.pricesAsOf}. On a Claude subscription they show what the same use would cost on the API, not what you pay. ` +
    `Logs read: ${dirs || 'none found'}. Totals are kept in ${st.appHome}, so they outlive Claude Code's own log cleanup.${unpriced}`;
}

// ---------- terminals ----------
function renderTerminals() {
  const st = ui.state;
  if (!st) return;
  const running = new Map(st.terminals.map((t) => [t.id, t]));
  // Panes for terminals the server knows about (started here or in another window).
  for (const t of st.terminals) if (!ui.panes.has(t.id)) addPane(t, false);
  for (const [id, p] of ui.panes) {
    const t = running.get(id);
    if (!t) {
      removePane(id);
      continue;
    }
    p.info = t;
    p.dot.dataset.status = t.status;
    p.stateText.textContent = t.status === 'running' ? '' : `exited${t.exitCode !== null ? ` (${t.exitCode})` : ''}`;
    p.stop.textContent = t.status === 'running' ? 'Stop' : 'Close';
    p.tabDot.dataset.status = t.status;
    const usage = t.sessionId ? ui.summary?.sessions.find((x) => x.id === t.sessionId) : null;
    p.meta.textContent = usage ? `${money(usage.cost)} · ${compact(allTokens(usage.tokens))} tokens` : t.sessionId ? 'No tokens yet' : '';
  }
  const open = ui.panes.size > 0;
  $('#dock').hidden = !open;
  document.body.classList.toggle('dock-open', open && !ui.dockCollapsed);
  if (open && (!ui.active || !ui.panes.has(ui.active))) activate(ui.panes.keys().next().value);
}

function addPane(t, focus) {
  const dot = el('span', { class: 'status-dot', 'data-status': t.status });
  const tabDot = el('span', { class: 'status-dot', 'data-status': t.status });
  const tab = el('button', { type: 'button', class: 'tab', role: 'tab', 'aria-selected': 'false', title: t.cwd, onclick: () => activate(t.id) }, tabDot, t.label);
  const termEl = el('div', { class: 'term' });
  const meta = el('span', { class: 'pane-meta' });
  const stateText = el('span', { class: 'status-text' });
  const stop = el('button', { type: 'button', class: 'btn ghost small', text: 'Stop', onclick: () => stopTerminal(t.id) });
  const pop = el('button', {
    type: 'button',
    class: 'btn ghost small',
    text: 'Pop out',
    title: 'Open this terminal in a window of its own',
    onclick: () => window.open(`/terminal.html?id=${t.id}`, `term-${t.id}`, 'popup,width=1100,height=720'),
  });
  const pane = el(
    'div',
    { class: 'pane', role: 'tabpanel' },
    el('div', { class: 'pane-head' }, el('div', { class: 'pane-title' }, dot, el('strong', { text: t.label }), el('span', { class: 'muted', text: t.cwd }), stateText), meta, pop, stop),
    termEl,
  );
  $('#tabs').append(tab);
  $('#dock-body').append(pane);
  const entry = { el: pane, tab, termEl, dot, tabDot, meta, stateText, stop, info: t, handle: null };
  ui.panes.set(t.id, entry);
  $('#dock').hidden = false;
  if (focus || !ui.active) activate(t.id);
}

function activate(id) {
  ui.active = id;
  for (const [pid, p] of ui.panes) {
    const on = pid === id;
    p.el.classList.toggle('active', on);
    p.tab.setAttribute('aria-selected', String(on));
    if (on && !p.handle) {
      p.handle = mountTerminal(p.termEl, pid, {
        onExit: () => refreshState(),
      });
    }
    if (on) requestAnimationFrame(() => (p.handle?.fit(), p.handle?.focus()));
  }
}

function removePane(id) {
  const p = ui.panes.get(id);
  if (!p) return;
  p.handle?.dispose();
  p.el.remove();
  p.tab.remove();
  ui.panes.delete(id);
  if (ui.active === id) ui.active = null;
}

async function stopTerminal(id) {
  const p = ui.panes.get(id);
  if (p?.info.status === 'running' && !confirm(`Stop ${p.info.label}? It ends the program running in this terminal.`)) return;
  try {
    await api(`/api/terminals/${id}`, { method: 'DELETE' });
  } catch (err) {
    toast(err.message);
  }
  await refreshState();
}

async function startTerminal({ profile, cwd, resume, external }) {
  const p = ui.panes.get(ui.active);
  const size = p?.handle ? { cols: p.handle.term.cols, rows: p.handle.term.rows } : {};
  const t = await api('/api/terminals', { method: 'POST', body: JSON.stringify({ profile, cwd, resume, external, ...size }) }).catch((err) => {
    toast(err.message);
    return null;
  });
  if (!t) return null;
  if (external) {
    toast(`Opened in a separate window (${ui.state?.externalTerminal ?? 'terminal'}). Its tokens appear here as it works.`);
    $('#toast').style.borderColor = 'var(--accent)';
    setTimeout(() => ($('#toast').style.borderColor = ''), 6000);
    return t;
  }
  ui.dockCollapsed = false;
  $('#dock').classList.remove('collapsed');
  $('#dock-toggle').textContent = 'Hide';
  addPane(t, true);
  await refreshState();
  return t;
}

// ---------- new agent dialog ----------
function openNewDialog() {
  const st = ui.state;
  if (!st) return;
  const select = $('#new-profile');
  const remembered = localStorage.getItem('so.lastProfile');
  select.replaceChildren(
    ...st.profiles.map((p) =>
      el('option', { value: p.id, disabled: !p.available, selected: p.id === remembered && p.available }, p.available ? p.label : `${p.label} (not installed)`),
    ),
  );
  $('#folders').replaceChildren(...st.folders.map((f) => el('option', { value: f })));
  const cwd = $('#new-cwd');
  if (!cwd.value) cwd.value = localStorage.getItem('so.lastFolder') ?? st.folders[0] ?? '';
  const ext = st.externalTerminal;
  const extInput = $('#external-option input');
  extInput.disabled = !ext;
  $('#external-option').classList.toggle('disabled', !ext);
  $('#external-label').textContent = ext ? `A separate window (${ext})` : 'A separate window (no terminal program found)';
  if (!ext) $('#new-form').elements.where.value = 'page';
  $('#new-error').textContent = '';
  $('#new-dialog').showModal();
  cwd.focus();
  cwd.select();
}

$('#new-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const body = { profile: form.elements.profile.value, cwd: form.elements.cwd.value.trim(), external: form.elements.where.value === 'external' };
  $('#new-submit').disabled = true;
  try {
    const p = ui.panes.get(ui.active);
    const size = p?.handle ? { cols: p.handle.term.cols, rows: p.handle.term.rows } : {};
    const t = await api('/api/terminals', { method: 'POST', body: JSON.stringify({ ...body, ...size }) });
    localStorage.setItem('so.lastProfile', body.profile);
    localStorage.setItem('so.lastFolder', body.cwd);
    $('#new-dialog').close();
    if (body.external) toast(`Opened in a separate window (${ui.state?.externalTerminal}).`);
    else {
      ui.dockCollapsed = false;
      $('#dock').classList.remove('collapsed');
      addPane(t, true);
    }
    await refreshState();
  } catch (err) {
    $('#new-error').textContent = err.message;
  } finally {
    $('#new-submit').disabled = false;
  }
});
$('#new-cancel').addEventListener('click', () => $('#new-dialog').close());

// ---------- dock resize & collapse ----------
$('#dock-toggle').addEventListener('click', () => {
  ui.dockCollapsed = !ui.dockCollapsed;
  $('#dock').classList.toggle('collapsed', ui.dockCollapsed);
  $('#dock-toggle').textContent = ui.dockCollapsed ? 'Show' : 'Hide';
  $('#dock-toggle').setAttribute('aria-expanded', String(!ui.dockCollapsed));
  document.body.classList.toggle('dock-open', !ui.dockCollapsed && ui.panes.size > 0);
  if (!ui.dockCollapsed) ui.panes.get(ui.active)?.handle?.fit();
});
$('#dock-grip').addEventListener('pointerdown', (ev) => {
  const grip = ev.currentTarget;
  grip.setPointerCapture(ev.pointerId);
  const move = (e) => {
    const h = Math.min(innerHeight - 120, Math.max(160, innerHeight - e.clientY));
    document.documentElement.style.setProperty('--dock-h', `${h}px`);
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    ui.panes.get(ui.active)?.handle?.fit();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
});

// ---------- data refresh ----------
async function refreshSummary() {
  const s = await api(`/api/summary?tz=${encodeURIComponent(TZ)}`);
  const changed = !ui.summary || s.version !== ui.summary.version || s.today !== ui.summary.today;
  ui.summary = s;
  // First sight of a model takes the next color slot, biggest spend first, so the main model gets slot 1.
  for (const m of [...s.models].sort((a, b) => b.cost - a.cost)) modelSlot(m.model);
  if (changed) {
    renderTiles(s);
    if (ui.view === 'chart') renderChart(s);
    else renderDayTable(s);
    renderSessions();
  }
  renderStatus();
  renderTerminals();
}
async function refreshState() {
  const prevLive = [...liveSessionIds()].join();
  ui.state = await api('/api/state');
  renderStatus();
  renderTerminals();
  if ([...liveSessionIds()].join() !== prevLive) renderSessions();
}

$('#rescan').addEventListener('click', async () => {
  const b = $('#rescan');
  b.disabled = true;
  b.textContent = 'Reading…';
  try {
    await api('/api/rescan', { method: 'POST', body: '{}' });
    await Promise.all([refreshSummary(), refreshState()]);
  } catch (err) {
    toast(err.message);
  } finally {
    b.disabled = false;
    b.textContent = 'Read logs now';
  }
});
$('#new-agent').addEventListener('click', openNewDialog);
for (const b of document.querySelectorAll('.seg button')) b.addEventListener('click', () => setView(b.dataset.view));
$('#clear-day').addEventListener('click', () => selectDay(null));
$('#search').addEventListener('input', (ev) => {
  ui.search = ev.target.value;
  ui.shown = PAGE;
  renderSessions();
});
$('#more').addEventListener('click', () => {
  ui.shown += PAGE;
  renderSessions();
});
document.addEventListener('keydown', (ev) => {
  const typing = ev.target.closest?.('input, textarea, select, .xterm, dialog');
  if (!typing && ev.key === 'n' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    ev.preventDefault();
    openNewDialog();
  }
});
let resizeTimer;
addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => ui.summary && ui.view === 'chart' && renderChart(ui.summary), 100);
});

async function tick() {
  if (document.hidden) return;
  try {
    await Promise.all([refreshState(), refreshSummary()]);
  } catch (err) {
    if (err.message !== 'Locked') $('#scan').textContent = `Cannot reach the server: ${err.message}`;
  }
}
document.addEventListener('visibilitychange', tick);
setInterval(tick, 10000);
setInterval(() => !document.hidden && refreshState().catch(() => {}), 3000);
tick();
