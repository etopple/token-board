import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeD1, dumpAll } from './helpers/d1.mjs';
import { claudeJson, codexJson, grokJson, agyLogsJson, toProtobuf, msToNs, PRIVATE_VALUES } from './helpers/otlp.mjs';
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
  const logs = (key, obj, { ct = 'application/json', now = NOW } = {}) => call('POST', '/v1/logs', {
    now, body: JSON.stringify(obj), headers: { authorization: 'Bearer ' + key, 'content-type': ct },
  });
  const report = (key, lines, now = NOW) => call('POST', '/api/report', {
    now, body: lines.map((l) => JSON.stringify(l)).join('\n'), headers: { authorization: 'Bearer ' + key, 'content-type': 'application/x-ndjson' },
  });
  const usage = (h) => DB.raw.prepare('SELECT date, tool, source, input, output, cache_read, cache_write FROM usage WHERE handle = ? ORDER BY date, tool, source').all(h).map((r) => ({ ...r }));
  return { DB, env, call, addPerson, otel, logs, report, usage };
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

test('telemetry: Grok (protobuf) moves cached reads out of input and ignores reasoning', async () => {
  const s = await setup();
  const key = await s.addPerson('kai');
  const body = grokJson({ startMs: T('2026-12-06T08:00:00Z'), endMs: T('2026-12-06T08:00:10Z'),
    counts: { input: 28715, output: 140, reasoning: 139, cache_read: 1664 } });
  assert.equal((await s.otel(key, body, { proto: true })).status, 200);
  assert.equal((await s.otel(key, body, { proto: true })).status, 200); // replay
  assert.deepEqual(s.usage('kai'), [{ date: '2026-12-06', tool: 'grok', source: 'otel', input: 27051, output: 140, cache_read: 1664, cache_write: 0 }]);
});

test('telemetry: Antigravity OTLP logs count only usage events, once each', async () => {
  const s = await setup();
  const key = await s.addPerson('lee');
  const body = agyLogsJson({ timeMs: T('2026-12-06T07:00:00Z'), counts: {
    'gen_ai.usage.input_tokens': 10959, 'gen_ai.usage.output_tokens': 23,
    'gen_ai.usage.cache_read.input_tokens': 900, 'gen_ai.usage.cache_creation.input_tokens': 59,
    'antigravity.usage.thinking_output_tokens': 21, 'antigravity.usage.response_output_tokens': 2 } });
  assert.equal((await s.logs(key, body)).status, 200);
  assert.equal((await s.logs(key, body)).status, 200); // replay
  assert.deepEqual(s.usage('lee'), [{ date: '2026-12-06', tool: 'antigravity', source: 'otel', input: 10000, output: 23, cache_read: 900, cache_write: 59 }]);
  await s.logs(key, agyLogsJson({ timeMs: T('2026-12-06T07:00:05Z'), responseId: 'resp-2', counts: { 'gen_ai.usage.input_tokens': 5, 'gen_ai.usage.output_tokens': 1 } }));
  assert.equal(s.usage('lee')[0].input, 10005);
  assert.equal((await s.logs(key, body, { ct: 'application/x-protobuf' })).status, 415);
  const noKey = await s.call('POST', '/v1/logs', { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  assert.equal(noKey.status, 401);
  // A metric with the event's name sent to /v1/metrics does not count.
  const fake = { resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ scope: { name: 'x' }, metrics: [{ name: 'antigravity.gen_ai.usage',
    sum: { aggregationTemporality: 1, dataPoints: [{ attributes: [{ key: '_type', value: { stringValue: 'input' } }], startTimeUnixNano: '0', timeUnixNano: msToNs(T('2026-12-06T07:10:00Z')), asDouble: 999 }] } }] }] }] };
  await s.otel(key, fake);
  assert.equal(s.usage('lee')[0].input, 10005);
});

test('privacy: only handle, date, tool and token counts are stored', async () => {
  const s = await setup();
  const key = await s.addPerson('riley');
  const body = claudeJson({ startMs: T('2026-12-06T11:00:00Z'), endMs: T('2026-12-06T11:01:00Z'), counts: { input: 1, output: 2, cacheRead: 3, cacheCreation: 4 } });
  await s.otel(key, body);
  await s.otel(key, body, { proto: true });
  await s.otel(key, codexJson({ startMs: T('2026-12-06T09:00:00Z'), endMs: T('2026-12-06T09:00:30Z'), counts: { input: 9, output: 1 } }));
  await s.otel(key, grokJson({ startMs: T('2026-12-06T08:00:00Z'), endMs: T('2026-12-06T08:00:10Z'), counts: { input: 9, output: 1 } }), { proto: true });
  await s.logs(key, agyLogsJson({ timeMs: T('2026-12-06T07:00:00Z'), counts: { 'gen_ai.usage.input_tokens': 9, 'gen_ai.usage.output_tokens': 1 } }));
  const all = dumpAll(s.DB);
  const text = JSON.stringify(all);
  for (const v of Object.values(PRIVATE_VALUES)) assert.ok(!text.includes(v), `stored data must not contain ${v}`);
  for (const bad of ['example-model', 'vscode', 'claude-code"', 'codex_cli', 'grok-cli', 'antigravity-cli', 'resp-1', 'service.name', 'USD']) {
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

test('board periods: hourly, Pacific daily, weekly and monthly; no period stays the 7-day view', async () => {
  const s = await setup();
  const kr = await s.addPerson('riley');
  const ks = await s.addPerson('sam');
  // NOW is 2026-12-06 12:00 UTC = Sunday 4 AM Pacific. The week began Monday 11-30.
  await s.otel(kr, claudeJson({ startMs: T('2026-12-06T04:59:00Z'), endMs: T('2026-12-06T05:00:00Z'), counts: { input: 100 } })); // Dec 5, 9 PM Pacific
  await s.otel(kr, claudeJson({ startMs: T('2026-12-06T10:59:00Z'), endMs: T('2026-12-06T11:00:30Z'), counts: { input: 7 } }));  // Dec 6, 3 AM Pacific; 60 min ago
  await s.otel(ks, claudeJson({ startMs: T('2026-12-06T11:30:00Z'), endMs: T('2026-12-06T11:31:00Z'), counts: { input: 50 } }));
  await s.report(ks, [rep('sam', '2026-12-04', 'codex', 500)]);
  assert.deepEqual(s.DB.raw.prepare('SELECT handle, hour, tool, tokens FROM hour_usage ORDER BY handle, hour').all().map((r) => [r.handle, r.hour, r.tokens]),
    [['riley', T('2026-12-06T05:00:00Z') / 3600000, 100], ['riley', T('2026-12-06T11:00:00Z') / 3600000, 7], ['sam', T('2026-12-06T11:00:00Z') / 3600000, 50]]);
  const get = async (q) => (await (await s.call('GET', '/api/board' + q)).json());
  const rows = (b) => b.rows.map((r) => [r.handle, r.total]);
  const def = await get('');
  assert.equal(def.period, 'week');
  assert.deepEqual(rows(def), [['riley', 107], ['sam', 50]]);
  assert.deepEqual(rows(await get('?period=hour')), [['sam', 50]]);
  const today = await get('?period=today');
  assert.equal(today.today, '2026-12-06');
  assert.deepEqual(rows(today), [['sam', 50], ['riley', 7]]);
  const week = await get('?period=thisweek');
  assert.equal(week.start, '2026-11-30');
  assert.deepEqual(rows(week), [['riley', 107], ['sam', 50]]);
  assert.deepEqual(rows(await get('?period=thisweek&view=all')), [['sam', 550], ['riley', 107]]);
  assert.deepEqual(rows(await get('?period=thismonth')), [['riley', 107], ['sam', 50]]);
  assert.equal((await s.call('GET', '/api/board?period=year')).status, 400);
});
