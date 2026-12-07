import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeBoard, streak, dailyTotals } from '../worker/src/board.js';
import { addDays } from '../worker/src/dates.js';

const today = '2026-12-06';
const people = [
  { handle: 'riley', color: '#f5c451', created_at: '2026-10-01T00:00:00Z' },
  { handle: 'sam', color: '#6ea8ff', created_at: '2026-12-04T00:00:00Z' },
  { handle: 'dev', color: '#9b7bff', created_at: '2026-10-01T00:00:00Z' },
];
const u = (handle, date, total, tool = 'claude-code', source = 'otel') => ({ handle, date, tool, source, total });

test('totals, ranks and change against the last period', () => {
  const usage = [
    u('riley', today, 300), u('riley', addDays(today, -1), 100),
    u('sam', today, 500), u('sam', addDays(today, -1), 1000),
    u('dev', addDays(today, -1), 50),
  ];
  const b = computeBoard({ people, usage, flags: [], today, period: 'day' });
  assert.deepEqual(b.rows.map((r) => [r.handle, r.rank, r.total, r.prevTotal, r.change, r.rankChange]),
    [['sam', 1, 500, 1000, -50, 0], ['riley', 2, 300, 100, 200, 0]]);
  assert.equal(b.stats.total, 800);
  assert.equal(b.stats.builders, 2);
  assert.deepEqual(b.stats.biggestDay, { handle: 'sam', date: today, tokens: 500 });
});

test('week and month windows', () => {
  const usage = [u('riley', today, 1), u('riley', addDays(today, -6), 10), u('riley', addDays(today, -7), 100), u('riley', addDays(today, -29), 1000)];
  assert.equal(computeBoard({ people, usage, flags: [], today, period: 'week' }).rows[0].total, 11);
  assert.equal(computeBoard({ people, usage, flags: [], today, period: 'week' }).rows[0].prevTotal, 100);
  assert.equal(computeBoard({ people, usage, flags: [], today, period: 'month' }).rows[0].total, 1111);
});

test('streak: consecutive days with tokens, today may still be empty', () => {
  const usage = [u('riley', addDays(today, -1), 5), u('riley', addDays(today, -2), 5), u('riley', addDays(today, -3), 5), u('riley', addDays(today, -5), 5)];
  const days = dailyTotals(usage, [], 'verified');
  assert.equal(streak(days.get('riley'), today), 3);
  const withToday = dailyTotals([...usage, u('riley', today, 1)], [], 'verified');
  assert.equal(streak(withToday.get('riley'), today), 4);
  const zero = dailyTotals([u('riley', addDays(today, -1), 0)], [], 'verified');
  assert.equal(streak(zero.get('riley'), today), 0);
});

test('badges: streak, Climber, multi-tool and New', () => {
  const usage = [];
  // Last week: riley 1st, dev 2nd, sam 3rd. This week: dev 1st (gains 1), sam 2nd (gains 1), riley 3rd.
  for (let i = 7; i < 14; i++) { usage.push(u('riley', addDays(today, -i), 100), u('dev', addDays(today, -i), 50), u('sam', addDays(today, -i), 10)); }
  for (let i = 0; i < 7; i++) { usage.push(u('dev', addDays(today, -i), 90), u('sam', addDays(today, -i), 80), u('riley', addDays(today, -i), 1)); }
  usage.push(u('sam', today, 5, 'codex'));
  const b = computeBoard({ people, usage, flags: [], today, period: 'week' });
  const by = Object.fromEntries(b.rows.map((r) => [r.handle, r]));
  assert.ok(by.dev.badges.includes('Climber'));
  assert.ok(by.sam.badges.includes('Climber'));
  assert.ok(!by.riley.badges.includes('Climber'));
  assert.ok(by.sam.badges.includes('Multi-tool'));
  assert.ok(by.sam.badges.includes('New'));
  assert.ok(by.riley.badges.includes('14-day streak'));
  assert.equal(by.dev.rankChange, 1);
});

test('held days do not count, cleared flags do', () => {
  const usage = [u('riley', today, 999), u('sam', today, 10)];
  const open = [{ handle: 'riley', date: today, kind: 'ceiling_day', status: 'open' }];
  let b = computeBoard({ people, usage, flags: open, today, period: 'day' });
  assert.deepEqual(b.rows.map((r) => r.handle), ['sam']);
  b = computeBoard({ people, usage, flags: [{ ...open[0], status: 'cleared' }], today, period: 'day' });
  assert.deepEqual(b.rows.map((r) => r.handle), ['riley', 'sam']);
  // A mismatch flag is shown but does not hold the day.
  b = computeBoard({ people, usage, flags: [{ ...open[0], kind: 'mismatch' }], today, period: 'day' });
  assert.equal(b.rows[0].mismatch, true);
});

test('all view: telemetry wins over the reporter for the same day and tool', () => {
  const usage = [u('riley', today, 100, 'claude-code', 'otel'), u('riley', today, 400, 'claude-code', 'reporter'), u('riley', today, 50, 'codex', 'reporter')];
  const all = computeBoard({ people, usage, flags: [], today, period: 'day', view: 'all' });
  assert.equal(all.rows[0].total, 150);
  assert.equal(all.rows[0].unverified, true);
  const ver = computeBoard({ people, usage, flags: [], today, period: 'day', view: 'verified' });
  assert.equal(ver.rows[0].total, 100);
  assert.equal(ver.rows[0].unverified, false);
});

// ---------- Pacific periods and the last 60 minutes ----------
import { pacificDays, pacificWindow, computePacificBoard, computeHourBoard } from '../worker/src/board.js';
import { pacificMidnightMs, pacificDate, weekStart } from '../worker/src/dates.js';

test('Pacific dates: midnight in winter and summer, Monday weeks, calendar windows', () => {
  assert.equal(new Date(pacificMidnightMs('2026-12-07')).toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(new Date(pacificMidnightMs('2026-07-01')).toISOString(), '2026-07-01T07:00:00.000Z');
  assert.equal(pacificDate(Date.parse('2026-12-07T07:59:00Z')), '2026-12-06');
  assert.equal(weekStart('2026-12-07'), '2026-12-07');
  assert.equal(weekStart('2026-12-06'), '2026-11-30');
  assert.deepEqual(pacificWindow('thismonth', '2026-12-07'), { start: '2026-12-01', prevStart: '2026-11-01', prevEnd: '2026-11-30' });
  assert.deepEqual(pacificWindow('thisweek', '2026-12-09'), { start: '2026-12-07', prevStart: '2026-11-30', prevEnd: '2026-12-06' });
  assert.deepEqual(pacificWindow('today', '2026-12-01'), { start: '2026-12-01', prevStart: '2026-11-30', prevEnd: '2026-11-30' });
});

test('pacificDays: hours count on their Pacific date, day tokens with no hour rows on their own date', () => {
  const H = (iso) => Date.parse(iso) / 3600000;
  const usage = [u('riley', '2026-12-06', 100), u('riley', '2026-12-04', 40, 'codex', 'reporter')];
  const hours = [{ handle: 'riley', hour: H('2026-12-06T03:00:00Z'), tool: 'claude-code', tokens: 30 }];
  const days = pacificDays(usage, hours, [], 'verified').get('riley');
  assert.equal(days.get('2026-12-05').total, 30);  // 7 PM Pacific on the 5th
  assert.equal(days.get('2026-12-06').total, 70);  // the rest of the UTC day, with no hour rows
  assert.equal(days.has('2026-12-04'), false);     // self-reported: not in the verified view
  const all = pacificDays(usage, hours, [], 'all').get('riley');
  assert.equal(all.get('2026-12-04').total, 40);
  assert.equal(all.get('2026-12-04').unverified, true);
});

test('computePacificBoard: today, this week and this month rank differently', () => {
  const H = (iso) => Date.parse(iso) / 3600000;
  const usage = [u('riley', '2026-12-07', 500), u('sam', '2026-12-08', 50), u('sam', '2026-12-02', 300)];
  const hours = [
    { handle: 'riley', hour: H('2026-12-07T10:00:00Z'), tool: 'claude-code', tokens: 500 }, // Dec 7, 2 AM Pacific
    { handle: 'sam', hour: H('2026-12-08T09:00:00Z'), tool: 'claude-code', tokens: 50 },    // Dec 8, 1 AM Pacific
    { handle: 'sam', hour: H('2026-12-02T20:00:00Z'), tool: 'claude-code', tokens: 300 },
  ];
  const b = (period) => computePacificBoard({ people, usage, hours, flags: [], today: '2026-12-08', period }).rows.map((r) => [r.handle, r.total]);
  assert.deepEqual(b('today'), [['sam', 50]]);
  assert.deepEqual(b('thisweek'), [['riley', 500], ['sam', 50]]);
  assert.deepEqual(b('thismonth'), [['riley', 500], ['sam', 350]]);
});

test('computeHourBoard: the last 60 minutes, against the 60 before', () => {
  const nowMs = Date.parse('2026-12-06T12:00:30Z'), m = Math.floor(nowMs / 60000);
  const minutes = [
    { handle: 'riley', minute: m, tokens: 10 }, { handle: 'riley', minute: m - 59, tokens: 5 }, { handle: 'riley', minute: m - 60, tokens: 1000 },
    { handle: 'sam', minute: m - 30, tokens: 100 },
  ];
  const b = computeHourBoard({ people, minutes, flags: [], nowMs });
  assert.deepEqual(b.rows.map((r) => [r.handle, r.total, r.prevTotal, r.rankChange]), [['sam', 100, 0, null], ['riley', 15, 1000, -1]]);
  assert.equal(b.rows[1].series.reduce((a, x) => a + x, 0), 15);
  const held = computeHourBoard({ people, minutes, flags: [{ handle: 'sam', date: '2026-12-06', kind: 'ceiling_minute', status: 'open' }], nowMs });
  assert.deepEqual(held.rows.map((r) => r.handle), ['riley']);
});
