import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCommand, quoteWindowsArg, resolveExecutable } from '../src/launch.js';

const SID = '33333333-3333-4333-8333-333333333333';

test('finds a command on a Windows PATH through PATHEXT', () => {
  const files = new Set(['C:\\Users\\a\\.local\\bin\\claude.exe', 'C:\\npm\\codex.cmd']);
  const opts = { platform: 'win32', env: { PATH: 'C:\\Windows;C:\\Users\\a\\.local\\bin;C:\\npm', PATHEXT: '.COM;.EXE;.BAT;.CMD' }, exists: (p) => files.has(p) };
  assert.equal(resolveExecutable('claude', opts), 'C:\\Users\\a\\.local\\bin\\claude.exe');
  assert.equal(resolveExecutable('codex', opts), 'C:\\npm\\codex.cmd');
  assert.equal(resolveExecutable('missing', opts), null);
});

test('finds a command on a POSIX PATH', () => {
  const opts = { platform: 'linux', env: { PATH: '/usr/bin:/home/a/.local/bin' }, exists: (p) => p === '/home/a/.local/bin/claude' };
  assert.equal(resolveExecutable('claude', opts), '/home/a/.local/bin/claude');
});

test('a Claude Code profile gets --session-id, or --resume with a valid id only', () => {
  const env = { PATH: '/bin' };
  const exists = (p) => p === '/bin/claude';
  const profile = { id: 'claude', command: 'claude', args: ['--model', 'opus'], claudeSession: true };
  const fresh = buildCommand(profile, { sessionId: SID }, { platform: 'linux', env, exists });
  assert.deepEqual(fresh.args, ['--model', 'opus', '--session-id', SID]);
  assert.equal(fresh.sessionId, SID);
  const resumed = buildCommand(profile, { resume: SID }, { platform: 'linux', env, exists });
  assert.deepEqual(resumed.args, ['--model', 'opus', '--resume', SID]);
  assert.throws(() => buildCommand(profile, { resume: '$(rm -rf ~)' }, { platform: 'linux', env, exists }), /session id/);
});

test('other profiles cannot resume and get no session flags', () => {
  const env = { PATH: '/bin' };
  const exists = (p) => p === '/bin/codex';
  const profile = { id: 'codex', command: 'codex', args: [] };
  assert.deepEqual(buildCommand(profile, {}, { platform: 'linux', env, exists }).args, []);
  assert.throws(() => buildCommand(profile, { resume: SID }, { platform: 'linux', env, exists }), /cannot resume/);
});

test('batch files on Windows run through cmd.exe', () => {
  const env = { PATH: 'C:\\npm', PATHEXT: '.EXE;.CMD', ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
  const exists = (p) => p === 'C:\\npm\\codex.cmd';
  const cmd = buildCommand({ id: 'codex', command: 'codex', args: [] }, {}, { platform: 'win32', env, exists });
  assert.equal(cmd.file, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(cmd.args, '/d /s /c "C:\\npm\\codex.cmd"');
});

test('Windows argument quoting', () => {
  assert.equal(quoteWindowsArg('plain'), 'plain');
  assert.equal(quoteWindowsArg('C:\\Program Files\\x.exe'), '"C:\\Program Files\\x.exe"');
  assert.equal(quoteWindowsArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteWindowsArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
});
