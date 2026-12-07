// Where Symbiote Overview keeps its own files, and where it finds Claude Code's session logs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** True inside WSL (Linux running under Windows). */
export function isWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME) return true;
  try {
    return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'));
  } catch {
    return false;
  }
}

/** The app's cache folder: ~/.symbiote-overview (on Windows: %USERPROFILE%\.symbiote-overview). */
export function appHome() {
  return process.env.SYMBIOTE_OVERVIEW_HOME || path.join(os.homedir(), '.symbiote-overview');
}

export function appPaths(home = appHome()) {
  return {
    home,
    config: path.join(home, 'config.json'),
    auth: path.join(home, 'auth.json'),
    server: path.join(home, 'server.json'),
    usageState: path.join(home, 'usage', 'state.json'),
    terminals: path.join(home, 'terminals.json'),
    log: path.join(home, 'logs', 'server.log'),
  };
}

/** Creates the cache folder, readable by the current user only (where the OS supports modes). */
export function ensureAppHome(home = appHome()) {
  for (const dir of [home, path.join(home, 'usage'), path.join(home, 'logs')]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(home, 0o700);
    } catch {
      /* not ours to fix */
    }
  }
  return appPaths(home);
}

/** Writes a file atomically: a temporary file, then a rename over the old one. */
export function writeFileAtomic(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows refuses a rename over a file another process has open; fall back to a plain write.
    fs.rmSync(tmp, { force: true });
    if (process.platform === 'win32') fs.writeFileSync(file, data, { mode });
    else throw err;
  }
}

/** This machine's own Claude Code config folder. */
export function ownClaudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function hasProjects(dir) {
  try {
    return fs.statSync(path.join(dir, 'projects')).isDirectory();
  } catch {
    return false;
  }
}

/** On WSL: Claude Code folders of the Windows users, under /mnt/c/Users. */
function windowsClaudeDirsFromWsl() {
  const users = '/mnt/c/Users';
  const skip = new Set(['All Users', 'Default', 'Default User', 'Public', 'WsiAccount', 'desktop.ini']);
  try {
    return fs
      .readdirSync(users)
      .filter((name) => !skip.has(name))
      .map((name) => path.join(users, name, '.claude'))
      .filter(hasProjects);
  } catch {
    return [];
  }
}

function run(file, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'buffer', windowsHide: true }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

/** On Windows: Claude Code folders inside the WSL distributions, under \\wsl.localhost. */
async function wslClaudeDirsFromWindows() {
  const out = await run('wsl.exe', ['--list', '--quiet'], 4000);
  if (!out) return [];
  // wsl.exe prints UTF-16LE.
  const distros = out
    .toString('utf16le')
    .split(/\r?\n/)
    .map((s) => s.replace(/\0/g, '').trim())
    .filter(Boolean);
  const dirs = [];
  for (const distro of distros) {
    const homeRoot = `\\\\wsl.localhost\\${distro}\\home`;
    let users = [];
    try {
      users = fs.readdirSync(homeRoot);
    } catch {
      continue;
    }
    for (const user of users) {
      const dir = path.win32.join(homeRoot, user, '.claude');
      if (hasProjects(dir)) dirs.push(dir);
    }
  }
  return dirs;
}

/**
 * Every Claude Code folder to read: this machine's own, the other side's (Windows from WSL, WSL from
 * Windows) when `autoDetectOtherSide` is on, and any listed in the config's `claudeDirs`.
 * Each entry is { dir, label }.
 */
export async function claudeDirs(config) {
  const found = [{ dir: ownClaudeDir(), label: process.platform === 'win32' ? 'windows' : isWsl() ? 'wsl' : 'local' }];
  if (config.autoDetectOtherSide !== false) {
    if (isWsl()) for (const dir of windowsClaudeDirsFromWsl()) found.push({ dir, label: 'windows' });
    if (process.platform === 'win32') for (const dir of await wslClaudeDirsFromWindows()) found.push({ dir, label: 'wsl' });
  }
  for (const dir of config.claudeDirs ?? []) found.push({ dir: path.resolve(dir), label: 'extra' });
  const seen = new Set();
  return found.filter(({ dir }) => {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key) || !hasProjects(dir)) return false;
    seen.add(key);
    return true;
  });
}
