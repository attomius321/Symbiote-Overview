// Turns a launch profile into a program to run, on Linux, WSL and Windows, and opens a separate
// terminal window (Windows Terminal) for it when asked.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isWsl } from './paths.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(s) {
  return typeof s === 'string' && UUID.test(s);
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds a command on PATH (and PATHEXT on Windows), like `which`/`where`. Returns the full path or null.
 * `platform`, `env` and `exists` are parameters for tests.
 */
export function resolveExecutable(command, { platform = process.platform, env = process.env, exists = isFile } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const exts =
    platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  const candidates = (base) => (platform === 'win32' && p.extname(base) ? [base] : exts.map((e) => base + e));
  if (p.isAbsolute(command) || command.includes('/') || (platform === 'win32' && command.includes('\\'))) {
    return candidates(p.resolve(command)).find(exists) ?? null;
  }
  const dirs = String(env.PATH ?? env.Path ?? '')
    .split(platform === 'win32' ? ';' : ':')
    .filter(Boolean);
  for (const dir of dirs) {
    for (const c of candidates(p.join(dir.replace(/^"|"$/g, ''), command))) {
      // On Windows a bare name without extension is not runnable.
      if (platform === 'win32' && !p.extname(c)) continue;
      if (exists(c)) return c;
    }
  }
  return null;
}

/** Quotes one argument for a Windows command line (CommandLineToArgvW rules). */
export function quoteWindowsArg(arg) {
  if (arg !== '' && !/[\s"]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

/**
 * The program and arguments for a profile.
 * opts.sessionId: a new Claude Code session's id (passed as --session-id), or
 * opts.resume: the id of a Claude Code session to resume (--resume).
 * Returns { file, args, sessionId } where on Windows `args` may be one command-line string.
 */
export function buildCommand(profile, opts = {}, { platform = process.platform, env = process.env, exists } = {}) {
  const resolved = resolveExecutable(profile.command, { platform, env, exists });
  if (!resolved) throw new Error(`"${profile.command}" was not found on PATH`);
  const args = [...(profile.args ?? [])];
  let sessionId = null;
  if (profile.claudeSession) {
    if (opts.resume) {
      if (!isUuid(opts.resume)) throw new Error('resume must be a session id');
      args.push('--resume', opts.resume);
      sessionId = opts.resume;
    } else {
      if (!isUuid(opts.sessionId)) throw new Error('a new session needs an id');
      args.push('--session-id', opts.sessionId);
      sessionId = opts.sessionId;
    }
  } else if (opts.resume) {
    throw new Error(`${profile.label ?? profile.id} cannot resume a Claude Code session`);
  }
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    // Batch files run through cmd.exe; /s strips the outer quotes and keeps the rest as written.
    const line = [resolved, ...args].map(quoteWindowsArg).join(' ');
    return { file: env.ComSpec || 'cmd.exe', args: `/d /s /c "${line}"`, sessionId, resolved, argv: args };
  }
  return { file: resolved, args, sessionId, resolved, argv: args };
}

function which(cmd) {
  return resolveExecutable(cmd);
}

/** Whether this machine can open a separate terminal window, and with what. */
export function externalTerminalKind() {
  if (process.platform === 'win32') return which('wt.exe') ? 'Windows Terminal' : 'Command Prompt';
  if (isWsl()) return which('wt.exe') ? 'Windows Terminal' : which('cmd.exe') ? 'Command Prompt' : null;
  if (process.platform === 'linux') {
    for (const t of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) if (which(t)) return t;
  }
  return null;
}

function posixQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/**
 * Starts a program in a separate terminal window: Windows Terminal (from Windows or WSL), else a
 * Command Prompt window, else the Linux desktop's terminal. The window is not attached to this server:
 * stopping the server leaves it running. `resolved` is the program's full path, `argv` its arguments.
 */
export function openExternalTerminal({ resolved, argv, cwd, title }) {
  // Windows Terminal reads ";" as a command separator, so it may appear nowhere in what it receives.
  if ([cwd, resolved, ...argv].some((a) => a.includes(';'))) {
    throw new Error('A separate window cannot take ";" in its folder or command');
  }
  const safeTitle = title.replace(/[^\w .:/()-]/g, '');
  let cmd;
  let cmdArgs;
  let options = {};
  if (process.platform === 'win32') {
    const program = /\.(cmd|bat)$/i.test(resolved) ? ['cmd.exe', '/d', '/k', resolved] : [resolved];
    if (which('wt.exe')) {
      cmd = 'wt.exe';
      cmdArgs = ['-w', 'new', 'new-tab', '--title', safeTitle, '-d', cwd, ...program, ...argv];
    } else {
      // start "title" /D folder program args, written out as one verbatim command line.
      const line = ['start', `"${safeTitle}"`, '/D', quoteWindowsArg(cwd), ...[...program, ...argv].map(quoteWindowsArg)].join(' ');
      cmd = process.env.ComSpec || 'cmd.exe';
      cmdArgs = ['/d', '/c', line];
      options = { windowsVerbatimArguments: true };
    }
  } else if (isWsl()) {
    // A login shell inside this distribution, so the user's PATH applies.
    const inner = `cd ${posixQuote(cwd)} && exec ${[resolved, ...argv].map(posixQuote).join(' ')}`;
    const wsl = ['wsl.exe', '-d', process.env.WSL_DISTRO_NAME ?? 'Ubuntu', '--', 'bash', '-lic', inner];
    if (which('wt.exe')) {
      cmd = 'wt.exe';
      cmdArgs = ['-w', 'new', 'new-tab', '--title', safeTitle, ...wsl];
    } else {
      cmd = 'cmd.exe';
      cmdArgs = ['/c', 'start', ...wsl];
    }
  } else {
    const kind = externalTerminalKind();
    if (!kind) throw new Error('No terminal program found to open a separate window');
    const inner = `cd ${posixQuote(cwd)} && exec ${[resolved, ...argv].map(posixQuote).join(' ')}`;
    cmd = kind;
    cmdArgs = kind === 'gnome-terminal' ? ['--', 'bash', '-lc', inner] : ['-e', 'bash', '-lc', inner];
  }
  const child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', ...options });
  child.on('error', () => {});
  child.unref();
  return { kind: externalTerminalKind() };
}

/** Opens a URL in the default browser. */
export function openBrowser(url) {
  let cmd;
  let args;
  if (process.platform === 'win32' || isWsl()) {
    cmd = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', url];
  } else if (process.platform === 'darwin') {
    cmd = 'open';
    args = [url];
  } else {
    cmd = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
