import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, dumpAll } from './helpers/d1.mjs';
import { claudeJson, codexJson, toProtobuf, PRIVATE_VALUES } from './helpers/otlp.mjs';
import { handle as route } from '../worker/src/index.js';
import { decodeJson, decodeProtobuf } from '../worker/src/otlp.js';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const ADMIN = 'test-admin-secret';

async function setup() {
  const DB = makeD1();
  const env = { DB, ADMIN_SECRET: ADMIN };
  const call = (method, path, { body, headers = {}, now = NOW } = {}) =>
    route(new Request('http://board.test' + path, { method, headers, body }), env, now);
  const addPerson = async (h) => {
    const r = await call('POST', '/api/admin/people', { body: JSON.stringify({ handle: h }), headers: { authorization: 'Bearer ' + ADMIN } });
    assert.equal(r.status, 201);
    return (await r.json()).key;
  };
  const otel = (key, obj, { proto = false, now = NOW } = {}) => call('POST', '/v1/metrics', {
    now,
    body: proto ? toProtobuf(obj) : JSON.stringify(obj),
    headers: { authorization: 'Bearer ' + key, 'content-type': proto ? 'application/x-protobuf' : 'application/json' },
  });
  const report = (key, lines, now = NOW) => call('POST', '/api/report', {
    now, body: lines.map((l) => JSON.stringify(l)).join('\n'), headers: { authorization: 'Bearer ' + key, 'content-type': 'application/x-ndjson' },
  });
  const usage = (h) => DB.raw.prepare('SELECT date, tool, source, input, output, cache_read, cache_write FROM usage WHERE handle = ? ORDER BY date, tool, source').all(h).map((r) => ({ ...r }));
  return { DB, env, call, addPerson, otel, report, usage };
}

const T = (iso) => Date.parse(iso);
const rep = (h, date, tool, n) => ({ handle: h, date, tool, input: n, output: 0, cache_read: 0, cache_write: 0 });

test('JSON and protobuf decode to the same points', () => {
  const body = claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 5, output: 6, cacheRead: 7, cacheCreation: 8 } });
  const a = decodeJson(body), b = decodeProtobuf(toProtobuf(body));
  assert.equal(a.length, 4);
  assert.deepEqual(b.map((p) => [p.metric, p.attrs.type, p.value, p.time]), a.map((p) => [p.metric, p.attrs.type, p.value, p.time]));
});

test('telemetry: verified rows, and a replayed export does not count twice', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const body = claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 100, output: 50, cacheRead: 1000, cacheCreation: 200 } });
  assert.equal((await s.otel(key, body)).status, 200);
  assert.equal((await s.otel(key, body)).status, 200);              // replay (JSON)
  assert.equal((await s.otel(key, body, { proto: true })).status, 200); // replay (protobuf)
  assert.deepEqual(s.usage('riley'), [{ date: '2026-12-06', tool: 'claude-code', source: 'otel', input: 100, output: 50, cache_read: 1000, cache_write: 200 }]);
  const next = claudeJson({ startMs: T('2026-12-06T11:01:00Z'), endMs: T('2026-12-06T11:02:00Z'), counts: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 } });
  await s.otel(key, next, { proto: true });
  assert.equal(s.usage('riley')[0].input, 101);
});

test('telemetry: cumulative counters count only the growth', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const start = T('2026-12-06T10:00:00Z');
  for (const [end, v] of [[T('2026-12-06T10:01:00Z'), 100], [T('2026-12-06T10:02:00Z'), 250], [T('2026-12-06T10:01:00Z'), 100], [T('2026-12-06T10:03:00Z'), 300]]) {
    await s.otel(key, claudeJson({ startMs: start, endMs: end, counts: { output: v }, temporality: 2 }));
  }
  assert.equal(s.usage('riley')[0].output, 300);
});

test('telemetry: Codex histogram moves cached input out of input', async () => {
  const s = await setup();
  const key = await s.addPerson('sam');
  await s.otel(key, codexJson({ startMs: T('2026-12-06T09:00:00Z'), endMs: T('2026-12-06T09:00:30Z'),
    counts: { input: 25714, cached_input: 7552, cache_write_input: 0, output: 5, reasoning_output: 0, total: 25719 } }));
  assert.deepEqual(s.usage('sam'), [{ date: '2026-12-06', tool: 'codex', source: 'otel', input: 18162, output: 5, cache_read: 7552, cache_write: 0 }]);
});

test('privacy: only handle, date, tool and token counts are stored', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const body = claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } });
  await s.otel(key, body);
  await s.otel(key, body, { proto: true });
  await s.otel(key, codexJson({ startMs: T('2026-12-06T09:00:00Z'), endMs: T('2026-12-06T09:00:30Z'), counts: { input: 9, output: 1 } }));
  const all = dumpAll(s.DB);
  const text = JSON.stringify(all);
  for (const v of Object.values(PRIVATE_VALUES)) assert.ok(!text.includes(v), `stored data must not contain ${v}`);
  for (const bad of ['example-model', 'vscode', 'claude-code"', 'codex_cli', 'service.name', 'USD']) {
    if (bad === 'claude-code"') continue; // the tool name is allowed
    assert.ok(!text.includes(bad), `stored data must not contain ${bad}`);
  }
  assert.deepEqual(Object.keys(all.usage[0]).sort(), ['cache_read', 'cache_write', 'date', 'handle', 'input', 'output', 'source', 'tool', 'updated_at']);
  // The dedupe table holds a one-way hash, times and a number only.
  for (const p of all.otel_points) {
    assert.match(p.stream, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(p).sort(), ['seen_at', 'start_ns', 'stream', 'time_ns', 'value']);
  }
});

test('reporter: upsert by (handle, date, tool) is idempotent, and a re-run replaces the day', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const lines = [rep('riley', '2026-12-05', 'claude-code', 500), rep('riley', '2026-12-05', 'codex', 70)];
  assert.equal((await s.report(key, lines)).status, 200);
  assert.equal((await s.report(key, lines)).status, 200);
  assert.deepEqual(s.usage('riley').map((r) => [r.tool, r.source, r.input]), [['claude-code', 'reporter', 500], ['codex', 'reporter', 70]]);
  await s.report(key, [rep('riley', '2026-12-05', 'claude-code', 650)]);
  assert.equal(s.usage('riley')[0].input, 650);
});

test('reporter: a key reports only for its own handle; shape is checked', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  await s.addPerson('sam');
  assert.equal((await s.report(key, [rep('sam', '2026-12-05', 'codex', 5)])).status, 403);
  assert.equal((await s.report(key, [{ ...rep('riley', '2026-12-05', 'codex', 5), prompt: 'hi' }])).status, 400);
  assert.equal((await s.report(key, [rep('riley', '2026-12-09', 'codex', 5)])).status, 400); // 3 days ahead
  assert.equal((await s.report(key, [rep('riley', '2026-12-08', 'codex', 5)])).status, 200); // 2 days ahead is OK
  assert.equal((await s.report(key, [rep('riley', '2026-12-05', 'cursor', 5)])).status, 400);
  assert.equal((await s.report(key, [{ ...rep('riley', '2026-12-05', 'codex', 5), input: -1 }])).status, 400);
  assert.equal((await s.report('tb_wrong', [rep('riley', '2026-12-05', 'codex', 5)])).status, 401);
  assert.equal(s.usage('sam').length, 0);
});

test('limits: body size and rate', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const big = 'x'.repeat(70 * 1024);
  const r = await s.call('POST', '/api/report', { body: big, headers: { authorization: 'Bearer ' + key } });
  assert.equal(r.status, 413);
  let last;
  for (let i = 0; i < 25; i++) last = await s.report(key, [rep('riley', '2026-12-05', 'codex', i)]);
  assert.equal(last.status, 429);
  // The next minute is a new window.
  assert.equal((await s.report(key, [rep('riley', '2026-12-05', 'codex', 1)], NOW + 60000)).status, 200);
});

test('ceilings: a day above the limit is flagged and held from ranking until cleared', async () => {
  const s = await setup();
  s.env.MAX_TOKENS_PER_DAY = '1000';
  s.env.MAX_TOKENS_PER_MINUTE = '100000';
  const key = await s.addPerson('riley');
  const k2 = await s.addPerson('sam');
  await s.otel(key, claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 5000 } }));
  await s.otel(k2, claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 10 } }));
  let board = await (await s.call('GET', '/api/board?period=day')).json();
  assert.deepEqual(board.rows.map((r) => r.handle), ['sam']);
  const flags = await (await s.call('GET', '/api/admin/flags', { headers: { authorization: 'Bearer ' + ADMIN } })).json();
  assert.equal(flags.length, 1);
  assert.equal(flags[0].kind, 'ceiling_day');
  assert.equal((await s.call('POST', `/api/admin/flags/${flags[0].id}/clear`, { headers: { authorization: 'Bearer ' + ADMIN } })).status, 200);
  board = await (await s.call('GET', '/api/board?period=day')).json();
  assert.deepEqual(board.rows.map((r) => r.handle), ['riley', 'sam']);
});

test('ceilings: too many tokens in one minute is flagged', async () => {
  const s = await setup();
  s.env.MAX_TOKENS_PER_MINUTE = '1000';
  const key = await s.addPerson('riley');
  await s.otel(key, claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:00:30Z'), counts: { input: 600 } }));
  await s.otel(key, claudeJson({ startMs: T('2026-12-06T11:00:30Z'), endMs: T('2026-12-06T11:00:50Z'), counts: { input: 600 } }));
  const kinds = s.DB.raw.prepare("SELECT kind FROM flags WHERE status = 'open'").all().map((r) => r.kind);
  assert.deepEqual(kinds, ['ceiling_minute']);
});

test('mismatch: telemetry and reporter that disagree on a full day are flagged; agreement resolves it', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  // Telemetry started on 12-03, so 12-05 is a fully covered day.
  await s.otel(key, claudeJson({ startMs: T('2026-12-03T11:00:00Z'), endMs: T('2026-12-03T11:01:00Z'), counts: { input: 10 } }));
  await s.otel(key, claudeJson({ startMs: T('2026-12-05T11:00:00Z'), endMs: T('2026-12-05T11:01:00Z'), counts: { input: 2_000_000 } }));
  await s.report(key, [rep('riley', '2026-12-05', 'claude-code', 9_000_000)]);
  let open = s.DB.raw.prepare("SELECT kind, date FROM flags WHERE status = 'open'").all();
  assert.deepEqual(open.map((f) => [f.kind, f.date]), [['mismatch', '2026-12-05']]);
  await s.report(key, [rep('riley', '2026-12-05', 'claude-code', 2_100_000)]);
  open = s.DB.raw.prepare("SELECT kind FROM flags WHERE status = 'open'").all();
  assert.equal(open.length, 0);
  // A day telemetry did not fully cover (its first day) is not compared.
  await s.report(key, [rep('riley', '2026-12-03', 'claude-code', 9_000_000)]);
  assert.equal(s.DB.raw.prepare("SELECT COUNT(*) AS n FROM flags WHERE status = 'open'").get().n, 0);
});

test('board: verified view ranks telemetry only; all view adds reporter rows tagged unverified', async () => {
  const s = await setup();
  const kr = await s.addPerson('riley');
  const ks = await s.addPerson('sam');
  await s.otel(kr, claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 100 } }));
  await s.report(ks, [rep('sam', '2026-12-06', 'codex', 500)]);
  const v = await (await s.call('GET', '/api/board?period=day&view=verified')).json();
  assert.deepEqual(v.rows.map((r) => [r.handle, r.total, r.unverified]), [['riley', 100, false]]);
  const a = await (await s.call('GET', '/api/board?period=day&view=all')).json();
  assert.deepEqual(a.rows.map((r) => [r.handle, r.total, r.unverified]), [['sam', 500, true], ['riley', 100, false]]);
});

test('admin: needs the admin secret; key is shown once and stored hashed', async () => {
  const s = await setup();
  const r = await s.call('POST', '/api/admin/people', { body: JSON.stringify({ handle: 'x' }), headers: { authorization: 'Bearer nope' } });
  assert.equal(r.status, 401);
  const key = await s.addPerson('riley');
  assert.match(key, /^tb_[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(dumpAll(s.DB)).includes(key));
  const dup = await s.call('POST', '/api/admin/people', { body: JSON.stringify({ handle: 'riley' }), headers: { authorization: 'Bearer ' + ADMIN } });
  assert.equal(dup.status, 409);
  const bad = await s.call('POST', '/api/admin/people', { body: JSON.stringify({ handle: '<script>' }), headers: { authorization: 'Bearer ' + ADMIN } });
  assert.equal(bad.status, 400);
  const off = await route(new Request('http://board.test/api/admin/flags'), { DB: s.DB });
  assert.equal(off.status, 503);
});

test('page is served', async () => {
  const s = await setup();
  const r = await s.call('GET', '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Token Board/);
});
