// Connects an xterm.js terminal in an element to a terminal on the server.
import { Terminal } from '/vendor/xterm.mjs';
import { FitAddon } from '/vendor/addon-fit.mjs';

const THEME = {
  background: '#111214',
  foreground: '#e6e6e6',
  cursor: '#efefef',
  selectionBackground: '#338ced55',
  black: '#191919',
  brightBlack: '#5c5c5c',
  red: '#eb6263',
  brightRed: '#f18a8a',
  green: '#53c556',
  brightGreen: '#7ad67c',
  yellow: '#d28e05',
  brightYellow: '#fbb315',
  blue: '#338ced',
  brightBlue: '#6aabf1',
  magenta: '#e24d8b',
  brightMagenta: '#ee7fac',
  cyan: '#00a888',
  brightCyan: '#3fd0b0',
  white: '#d0d0d0',
  brightWhite: '#ffffff',
};

/**
 * @param {HTMLElement} el
 * @param {string} id the server's terminal id
 * @param {{ onHello?: (t: object) => void, onExit?: (code: number) => void, onClose?: () => void }} [hooks]
 */
export function mountTerminal(el, id, hooks = {}) {
  const term = new Terminal({
    fontFamily: 'ui-monospace, "Cascadia Mono", "Cascadia Code", Consolas, "DejaVu Sans Mono", monospace',
    fontSize: 13,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: false,
    theme: THEME,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  const decoder = new TextDecoder();
  const ws = new WebSocket(`ws://${location.host}/ws/terminals/${id}`);
  ws.binaryType = 'arraybuffer';
  const send = (msg) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
  const resize = () => {
    if (!el.isConnected || el.offsetParent === null) return;
    try {
      fit.fit();
    } catch {
      return;
    }
    send({ t: 'resize', cols: term.cols, rows: term.rows });
  };
  ws.addEventListener('open', resize);
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.t === 'hello') hooks.onHello?.(msg.terminal);
      if (msg.t === 'exit') hooks.onExit?.(msg.code);
      return;
    }
    term.write(decoder.decode(new Uint8Array(ev.data), { stream: true }));
  });
  ws.addEventListener('close', () => hooks.onClose?.());
  term.onData((d) => send({ t: 'in', d }));
  const ro = new ResizeObserver(() => resize());
  ro.observe(el);
  return {
    term,
    fit: resize,
    focus: () => term.focus(),
    dispose() {
      ro.disconnect();
      ws.close();
      term.dispose();
    },
  };
}
