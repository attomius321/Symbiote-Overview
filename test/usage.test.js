import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageIndex } from '../src/usage.js';
import { DEFAULT_PRICES } from '../src/pricing.js';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'so-usage-'));
}

const SID = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';

function reply({ id, sid = SID, ts = '2026-12-07T10:15:00.000Z', model = 'claude-opus-5-5', out = 100, extra = {} }) {
  return JSON.stringify({
    type: 'assistant',
    sessionId: sid,
    timestamp: ts,
    cwd: '/work/app',
    gitBranch: 'main',
    requestId: `req_${id}`,
    message: {
      id,
      model,
      usage: { input_tokens: 10, output_tokens: out, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 },
    },
    ...extra,
  });
}

function setup() {
  const dir = tmp();
  const claude = path.join(dir, 'claude');
  const project = path.join(claude, 'projects', '-work-app');
  fs.mkdirSync(project, { recursive: true });
  const index = new UsageIndex({ stateFile: path.join(dir, 'state.json'), prices: DEFAULT_PRICES });
  return { dir, claude, project, index, dirs: [{ dir: claude, label: 'local' }] };
}

test('counts a reply once although it is logged once per content block', async () => {
  const { project, index, dirs } = setup();
  const log = path.join(project, `${SID}.jsonl`);
  fs.writeFileSync(log, [reply({ id: 'msg_a' }), reply({ id: 'msg_a' }), reply({ id: 'msg_b' })].join('\n') + '\n');
  await index.scan(dirs);
  const s = index.summary({ timeZone: 'UTC', now: Date.parse('2026-12-07T12:00:00Z') });
  assert.equal(s.sessions.length, 1);
  assert.equal(s.sessions[0].messages, 2);
  assert.equal(s.sessions[0].tokens[1], 200);
  assert.equal(s.totals.today.tokens[1], 200);
  assert.equal(s.sessions[0].cwd, '/work/app');
});

test('reads only new whole lines, and picks up a line finished later', async () => {
  const { project, index, dirs } = setup();
  const log = path.join(project, `${SID}.jsonl`);
  const full = reply({ id: 'msg_c' });
  fs.writeFileSync(log, reply({ id: 'msg_a' }) + '\n' + full.slice(0, 40));
  await index.scan(dirs);
  assert.equal(index.sessionTotals(SID).messages, 1);
  fs.appendFileSync(log, full.slice(40) + '\n');
  await index.scan(dirs);
  assert.equal(index.sessionTotals(SID).messages, 2);
  // Nothing new: no change.
  assert.equal(await index.scan(dirs), false);
});

test('totals survive a restart and the logs being deleted', async () => {
  const { project, index, dirs, dir } = setup();
  const log = path.join(project, `${SID}.jsonl`);
  fs.writeFileSync(log, reply({ id: 'msg_a' }) + '\n');
  await index.scan(dirs);
  fs.rmSync(log);
  const again = new UsageIndex({ stateFile: path.join(dir, 'state.json'), prices: DEFAULT_PRICES });
  await again.scan(dirs);
  assert.equal(again.sessionTotals(SID).messages, 1);
});

test('a copied reply counts for the session that made it', async () => {
  const { project, index, dirs } = setup();
  fs.writeFileSync(path.join(project, `${SID2}.jsonl`), reply({ id: 'msg_x', sid: SID2, extra: { requestSessionId: SID } }) + '\n');
  await index.scan(dirs);
  assert.equal(index.sessionTotals(SID)?.messages, 1);
  assert.equal(index.sessionTotals(SID2), null);
});

test('subagent logs count toward their parent session', async () => {
  const { project, index, dirs } = setup();
  const sub = path.join(project, SID, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(project, `${SID}.jsonl`), reply({ id: 'msg_main' }) + '\n');
  fs.writeFileSync(path.join(sub, 'agent-abc.jsonl'), reply({ id: 'msg_sub', model: 'claude-haiku-5-5', extra: { isSidechain: true } }) + '\n');
  await index.scan(dirs);
  const s = index.summary({ timeZone: 'UTC' }).sessions[0];
  assert.equal(s.messages, 2);
  assert.equal(s.subagentMessages, 1);
  assert.deepEqual(s.models.sort(), ['claude-haiku-5-5', 'claude-opus-5-5']);
});

test('days follow the viewer’s time zone', async () => {
  const { project, index, dirs } = setup();
  // 22:30 UTC on Dec 6 is Dec 7 in Bucharest (UTC+2).
  fs.writeFileSync(path.join(project, `${SID}.jsonl`), reply({ id: 'msg_a', ts: '2026-12-06T22:30:00.000Z' }) + '\n');
  await index.scan(dirs);
  assert.deepEqual(index.summary({ timeZone: 'UTC' }).days.map((d) => d.date), ['2026-12-06']);
  assert.deepEqual(index.summary({ timeZone: 'Europe/Bucharest' }).days.map((d) => d.date), ['2026-12-07']);
});

test('titles: a custom title wins over the generated one, which wins over the first prompt', async () => {
  const { project, index, dirs } = setup();
  const user = JSON.stringify({ type: 'user', sessionId: SID, message: { role: 'user', content: 'fix the login page' } });
  fs.writeFileSync(path.join(project, `${SID}.jsonl`), [user, reply({ id: 'msg_a' })].join('\n') + '\n');
  await index.scan(dirs);
  assert.equal(index.summary().sessions[0].title, 'fix the login page');
  fs.appendFileSync(path.join(project, `${SID}.jsonl`), JSON.stringify({ type: 'ai-title', sessionId: SID, aiTitle: 'Login fix' }) + '\n');
  await index.scan(dirs);
  assert.equal(index.summary().sessions[0].title, 'Login fix');
  fs.appendFileSync(path.join(project, `${SID}.jsonl`), JSON.stringify({ type: 'custom-title', sessionId: SID, customTitle: 'feature/login' }) + '\n');
  fs.appendFileSync(path.join(project, `${SID}.jsonl`), JSON.stringify({ type: 'ai-title', sessionId: SID, aiTitle: 'Other' }) + '\n');
  await index.scan(dirs);
  assert.equal(index.summary().sessions[0].title, 'feature/login');
});

test('skips synthetic replies and broken lines', async () => {
  const { project, index, dirs } = setup();
  fs.writeFileSync(path.join(project, `${SID}.jsonl`), ['{not json "usage":{', reply({ id: 'msg_s', model: '<synthetic>' }), reply({ id: 'msg_a' })].join('\n') + '\n');
  await index.scan(dirs);
  assert.equal(index.sessionTotals(SID).messages, 1);
});
