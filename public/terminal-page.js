// A terminal in a window of its own (the page's "Pop out").
import { mountTerminal } from '/term.js';

const id = new URLSearchParams(location.search).get('id');
const $ = (s) => document.querySelector(s);

function setStatus(status) {
  $('#status-dot').dataset.status = status;
  $('#status-dot').title = status;
  $('#stop').textContent = status === 'running' ? 'Stop' : 'Close window';
}

async function showUsage(sessionId) {
  if (!sessionId) return;
  const res = await fetch(`/api/sessions/${sessionId}`);
  if (!res.ok) return;
  const s = await res.json();
  const tokens = s.tokens.slice(0, 5).reduce((a, b) => a + b, 0);
  $('#meta').textContent = `$${s.cost.toFixed(2)} · ${Intl.NumberFormat('en', { notation: 'compact' }).format(tokens)} tokens`;
}

let terminal = null;
let status = 'running';
const t = mountTerminal($('#term'), id, {
  onHello(info) {
    terminal = info;
    document.title = `${info.label} · Symbiote Overview`;
    $('#label').textContent = info.label;
    $('#cwd').textContent = info.cwd;
    status = info.status;
    setStatus(status);
    showUsage(info.sessionId);
  },
  onExit() {
    status = 'exited';
    setStatus(status);
  },
});
t.focus();
setInterval(() => terminal && showUsage(terminal.sessionId), 15000);

$('#stop').addEventListener('click', async () => {
  if (status !== 'running') {
    window.close();
    return;
  }
  if (!confirm('Stop this agent? It ends the program running in this terminal.')) return;
  await fetch(`/api/terminals/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } });
});
