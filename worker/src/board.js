// Board math. Pure functions with no database access, so tests can check them directly.
import { addDays, dateRange } from './dates.js';

export const PERIOD_DAYS = { day: 1, week: 7, month: 30 };
export const HOLD_KINDS = ['ceiling_day', 'ceiling_minute'];

// usage rows: { handle, date, tool, source, total }
// flags: { handle, date, kind, status }
// view: 'verified' (telemetry only) or 'all' (telemetry, else the reporter)
export function dailyTotals(usage, flags, view) {
  const held = new Set(flags.filter((f) => f.status === 'open' && HOLD_KINDS.includes(f.kind)).map((f) => f.handle + '|' + f.date));
  const byTool = new Map(); // handle|date|tool -> { otel, reporter }
  for (const u of usage) {
    const k = u.handle + '|' + u.date + '|' + u.tool;
    const e = byTool.get(k) ?? {};
    e[u.source] = (e[u.source] ?? 0) + Number(u.total);
    byTool.set(k, e);
  }
  const days = new Map(); // handle -> Map(date -> { total, unverified, held, tools })
  for (const [k, e] of byTool) {
    const [handle, date, tool] = k.split('|');
    let value = 0, unverified = false;
    if (e.otel !== undefined) value = e.otel;
    else if (view === 'all' && e.reporter !== undefined) { value = e.reporter; unverified = value > 0; }
    if (!days.has(handle)) days.set(handle, new Map());
    const m = days.get(handle);
    const d = m.get(date) ?? { total: 0, unverified: false, held: held.has(handle + '|' + date), tools: new Set() };
    if (value > 0) { d.tools.add(tool); }
    d.total += value;
    d.unverified = d.unverified || unverified;
    m.set(date, d);
  }
  return days;
}

const counted = (d) => (d && !d.held ? d.total : 0);

export function windowTotal(dayMap, start, end) {
  let t = 0;
  if (!dayMap) return 0;
  for (const [date, d] of dayMap) if (date >= start && date <= end) t += counted(d);
  return t;
}

// Consecutive days with tokens > 0, ending today (or yesterday if today has none yet).
export function streak(dayMap, today) {
  if (!dayMap) return 0;
  let d = counted(dayMap.get(today)) > 0 ? today : addDays(today, -1);
  let n = 0;
  while (counted(dayMap.get(d)) > 0) { n++; d = addDays(d, -1); }
  return n;
}

function rankMap(days, start, end) {
  const list = [];
  for (const [handle, m] of days) {
    const t = windowTotal(m, start, end);
    if (t > 0) list.push({ handle, t });
  }
  list.sort((a, b) => b.t - a.t || a.handle.localeCompare(b.handle));
  return new Map(list.map((x, i) => [x.handle, i + 1]));
}

export function computeBoard({ people, usage, flags, today, period = 'week', view = 'verified' }) {
  const n = PERIOD_DAYS[period] ?? 7;
  const start = addDays(today, -(n - 1));
  const prevEnd = addDays(start, -1);
  const prevStart = addDays(prevEnd, -(n - 1));
  const days = dailyTotals(usage, flags, view);
  const curRank = rankMap(days, start, today);
  const prevRank = rankMap(days, prevStart, prevEnd);

  // Climber: most ranks gained, this 7 days against the 7 days before.
  const wkRank = rankMap(days, addDays(today, -6), today);
  const wkPrev = rankMap(days, addDays(today, -13), addDays(today, -7));
  let bestGain = 0; const climbers = new Set();
  for (const [h, r] of wkRank) {
    if (!wkPrev.has(h)) continue;
    const gain = wkPrev.get(h) - r;
    if (gain > bestGain) { bestGain = gain; climbers.clear(); climbers.add(h); } else if (gain === bestGain && gain > 0) climbers.add(h);
  }

  const openMismatch = new Set(flags.filter((f) => f.status === 'open' && f.kind === 'mismatch').map((f) => f.handle + '|' + f.date));
  const personBy = new Map(people.map((p) => [p.handle, p]));
  const seriesDays = dateRange(addDays(today, -(Math.max(n, 7) - 1)), today);
  const rows = [];
  let longest = { handle: null, days: 0 };
  let biggest = { handle: null, date: null, tokens: 0 };

  for (const [handle, m] of days) {
    const s = streak(m, today);
    if (s > longest.days) longest = { handle, days: s };
    const total = windowTotal(m, start, today);
    if (total <= 0) continue;
    const prevTotal = windowTotal(m, prevStart, prevEnd);
    const tools = new Set(); let unverified = false, held = false, mismatch = false;
    for (const [date, d] of m) {
      if (date < start || date > today) continue;
      d.tools.forEach((t) => tools.add(t));
      unverified = unverified || (d.unverified && !d.held);
      held = held || d.held;
      mismatch = mismatch || openMismatch.has(handle + '|' + date);
      if (!d.held && d.total > biggest.tokens) biggest = { handle, date, tokens: d.total };
    }
    const p = personBy.get(handle);
    const badges = [];
    if (s >= 3) badges.push(`${s}-day streak`);
    if (climbers.has(handle)) badges.push('Climber');
    if (tools.size > 1) badges.push('Codex + Claude');
    if (p && Date.parse(p.created_at) > Date.parse(today + 'T00:00:00Z') - 6 * 86400000) badges.push('New');
    rows.push({
      handle,
      color: p?.color ?? '#8a93a8',
      total,
      prevTotal,
      change: prevTotal > 0 ? Math.round(((total - prevTotal) / prevTotal) * 1000) / 10 : null,
      rank: curRank.get(handle),
      rankChange: prevRank.has(handle) ? prevRank.get(handle) - curRank.get(handle) : null,
      streak: s,
      badges,
      tools: [...tools].sort(),
      unverified,
      held,
      mismatch,
      series: seriesDays.map((d) => counted(m.get(d))),
    });
  }
  rows.sort((a, b) => a.rank - b.rank);
  return {
    period, view, today, start,
    stats: {
      total: rows.reduce((a, r) => a + r.total, 0),
      builders: rows.length,
      longestStreak: longest,
      biggestDay: biggest,
    },
    rows,
  };
}
