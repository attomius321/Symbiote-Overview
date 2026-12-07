// ~/.symbiote-overview/config.json: written with defaults on first start, then the user's to edit.
import fs from 'node:fs';
import { writeFileAtomic } from './paths.js';

export const DEFAULT_PORT = 4870;

/**
 * Launch profiles: the only programs the page can start. The page never sends a command line; it names
 * a profile, a folder, and for Claude Code a session to resume. Add your own here, for example
 * { "id": "claude-sonnet", "label": "Claude Code (Sonnet)", "command": "claude", "args": ["--model", "sonnet"], "claudeSession": true }.
 */
export const DEFAULT_PROFILES = [
  { id: 'claude', label: 'Claude Code', command: 'claude', args: [], claudeSession: true },
  { id: 'codex', label: 'Codex', command: 'codex', args: [] },
];

export function defaultConfig() {
  return {
    port: DEFAULT_PORT,
    openBrowser: true,
    scanIntervalSeconds: 15,
    autoDetectOtherSide: true,
    claudeDirs: [],
    maxTerminals: 12,
    profiles: DEFAULT_PROFILES,
    prices: {},
  };
}

function isValidProfile(p) {
  return (
    p &&
    typeof p.id === 'string' &&
    /^[a-z0-9][a-z0-9._-]{0,40}$/i.test(p.id) &&
    typeof p.command === 'string' &&
    p.command.length > 0 &&
    (p.args === undefined || (Array.isArray(p.args) && p.args.every((a) => typeof a === 'string')))
  );
}

/** Reads the config, filling in defaults; writes the defaults the first time. */
export function loadConfig(file) {
  const defaults = defaultConfig();
  let user = {};
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error(`${file} is not valid JSON: ${err.message}`);
    }
  } else {
    writeFileAtomic(file, JSON.stringify(defaults, null, 2) + '\n');
  }
  const config = { ...defaults, ...user };
  const profiles = Array.isArray(config.profiles) ? config.profiles : defaults.profiles;
  const bad = profiles.filter((p) => !isValidProfile(p));
  if (bad.length) throw new Error(`${file}: invalid profile ${JSON.stringify(bad[0])}`);
  config.profiles = profiles.map((p) => ({ args: [], ...p }));
  const port = Number(config.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${file}: port must be 1024-65535`);
  config.port = port;
  return config;
}
