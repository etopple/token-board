import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, buildPayload, claudeLine, ALLOWED_KEYS } from '../reporter/lib/parse.mjs';

const fx = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

test('Claude Code logs: sums per UTC day, counts each message id once', async () => {
  const t = await collect({ claudeDir: path.join(fx, 'claude') });
  assert.deepEqual(t.get('2026-12-05|claude-code'), { input: 117, output: 58, cache_read: 1000, cache_write: 200 });
  assert.deepEqual(t.get('2026-12-06|claude-code'), { input: 1, output: 2, cache_read: 3, cache_write: 4 });
});

test('Codex logs: counts a step only when the running total changes, moves cache out of input', async () => {
  const t = await collect({ codexDir: path.join(fx, 'codex') });
  assert.deepEqual(t.get('2026-12-05|codex'), { input: 1200, output: 50, cache_read: 1300, cache_write: 0 });
});

test('running the parser twice gives the same totals', async () => {
  const a = await collect({ claudeDir: path.join(fx, 'claude'), codexDir: path.join(fx, 'codex') });
  const b = await collect({ claudeDir: path.join(fx, 'claude'), codexDir: path.join(fx, 'codex') });
  assert.deepEqual([...a.entries()], [...b.entries()]);
});

test('privacy: the payload holds only the allowed keys, and no log content', async () => {
  const t = await collect({ claudeDir: path.join(fx, 'claude'), codexDir: path.join(fx, 'codex') });
  const lines = buildPayload('riley', t);
  assert.ok(lines.length >= 3);
  for (const l of lines) assert.deepEqual(Object.keys(l).sort(), [...ALLOWED_KEYS].sort());
  const wire = lines.map((l) => JSON.stringify(l)).join('\n');
  for (const bad of ['PROMPT-SECRET', 'CODE-SECRET', 'ACME', 'secret-client-repo', 'billing', '/home/', 'feature/top-secret', 'example-model', 'msg_A', 'req_1', 'Edit']) {
    assert.ok(!wire.includes(bad), `payload must not contain ${bad}`);
  }
});

test('privacy: one log line full of content gives only counts and a date', () => {
  const line = JSON.stringify({ type: 'assistant', timestamp: '2026-12-01T05:00:00Z', cwd: '/private/path',
    message: { id: 'm1', content: [{ type: 'text', text: 'PROMPT-SECRET' }], usage: { input_tokens: 5, output_tokens: 6, secret_field: 'PROMPT-SECRET' } } });
  const r = claudeLine(line, new Set());
  assert.deepEqual(r, { date: '2026-12-01', counts: { input: 5, output: 6, cache_read: 0, cache_write: 0 } });
});

test('buildPayload filters by date range', async () => {
  const t = await collect({ claudeDir: path.join(fx, 'claude') });
  const lines = buildPayload('riley', t, { fromDate: '2026-12-06' });
  assert.deepEqual(lines.map((l) => l.date), ['2026-12-06']);
});
