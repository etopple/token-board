// Board math. Pure functions with no database access, so tests can check them directly.
import { addDays, dateRange, pacificDate, weekStart, monthStart } from './dates.js';

// Rolling periods by UTC date. 'week' is the default view.
export const PERIOD_DAYS = { day: 1, week: 7, month: 30 };
// Calendar periods in Pacific time, plus the rolling last 60 minutes.
export const PACIFIC_PERIODS = ['today', 'thisweek', 'thismonth'];
export const PERIODS = [...Object.keys(PERIOD_DAYS), 'hour', ...PACIFIC_PERIODS];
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
  const seriesDays = dateRange(addDays(today, -(Math.max(n, 7) - 1)), today);
  return buildBoard({ people, days, flags, today, period, view, start, prevStart, prevEnd, seriesDays });
}

// The window of a Pacific calendar period: this one so far, and the whole one before it.
export function pacificWindow(period, today) {
  if (period === 'today') return { start: today, prevStart: addDays(today, -1), prevEnd: addDays(today, -1) };
  if (period === 'thisweek') { const s = weekStart(today); return { start: s, prevStart: addDays(s, -7), prevEnd: addDays(s, -1) }; }
  const s = monthStart(today);
  const prevEnd = addDays(s, -1);
  return { start: s, prevStart: monthStart(prevEnd), prevEnd };
}

// Telemetry is kept per UTC hour (hours rows) and per UTC day (usage rows).
// Each hour counts on its Pacific date. Day tokens with no hour rows (self-reported
// days, and telemetry from before hourly rows were kept) count on their own date.
// hours rows: { handle, hour (unix hours), tool, tokens }
export function pacificDays(usage, hours, flags, view) {
  const held = new Set(flags.filter((f) => f.status === 'open' && HOLD_KINDS.includes(f.kind)).map((f) => f.handle + '|' + f.date));
  const byKey = new Map(); // handle|utcDate|tool -> { otel, reporter, hours: [[hour, tokens]] }
  const entry = (k) => { let e = byKey.get(k); if (!e) { e = { hours: [] }; byKey.set(k, e); } return e; };
  for (const u of usage) { const e = entry(u.handle + '|' + u.date + '|' + u.tool); e[u.source] = (e[u.source] ?? 0) + Number(u.total); }
  for (const h of hours) {
    const date = new Date(h.hour * 3600000).toISOString().slice(0, 10);
    const e = byKey.get(h.handle + '|' + date + '|' + h.tool);
    if (e) e.hours.push([h.hour, Number(h.tokens)]);
  }
  const days = new Map();
  const add = (handle, date, tool, value, unverified, isHeld) => {
    if (!days.has(handle)) days.set(handle, new Map());
    const m = days.get(handle);
    const d = m.get(date) ?? { total: 0, unverified: false, held: false, tools: new Set() };
    if (value > 0) d.tools.add(tool);
    d.total += value;
    d.unverified = d.unverified || (unverified && value > 0);
    d.held = d.held || isHeld;
    m.set(date, d);
  };
  for (const [k, e] of byKey) {
    const [handle, date, tool] = k.split('|');
    const isHeld = held.has(handle + '|' + date);
    if (e.otel !== undefined) {
      let timed = 0;
      for (const [hour, tokens] of e.hours) { add(handle, pacificDate(hour * 3600000), tool, tokens, false, isHeld); timed += tokens; }
      add(handle, date, tool, Math.max(0, e.otel - timed), false, isHeld);
    } else if (view === 'all' && e.reporter !== undefined) {
      add(handle, date, tool, e.reporter, true, isHeld);
    }
  }
  return days;
}

export function computePacificBoard({ people, usage, hours, flags, today, period, view = 'verified' }) {
  const { start, prevStart, prevEnd } = pacificWindow(period, today);
  const days = pacificDays(usage, hours, flags, view);
  const seriesDays = dateRange(start < addDays(today, -6) ? start : addDays(today, -6), today);
  return buildBoard({ people, days, flags, today, period, view, start, prevStart, prevEnd, seriesDays });
}

// Last 60 minutes from per-minute telemetry. Self-reported totals have no time of
// day, so this view counts telemetry only in both views.
// minutes rows: { handle, minute (unix minutes), tokens }; dayBoard gives streaks and badges.
export function computeHourBoard({ people, minutes, flags, nowMs, view = 'verified', dayBoard }) {
  const nowMin = Math.floor(nowMs / 60000);
  const held = new Set(flags.filter((f) => f.status === 'open' && HOLD_KINDS.includes(f.kind)).map((f) => f.handle + '|' + f.date));
  const per = new Map(); // handle -> { cur, prev, series[12], held }
  for (const r of minutes) {
    const age = nowMin - Number(r.minute); // 0 = this minute
    if (age < 0 || age >= 120) continue;
    const p = per.get(r.handle) ?? { cur: 0, prev: 0, series: new Array(12).fill(0), held: false };
    per.set(r.handle, p);
    if (held.has(r.handle + '|' + new Date(r.minute * 60000).toISOString().slice(0, 10))) { if (age < 60) p.held = true; continue; }
    if (age < 60) { p.cur += Number(r.tokens); p.series[11 - Math.floor(age / 5)] += Number(r.tokens); } else p.prev += Number(r.tokens);
  }
  const rank = (key) => {
    const list = [...per].filter(([, p]) => p[key] > 0).sort((a, b) => b[1][key] - a[1][key] || a[0].localeCompare(b[0]));
    return new Map(list.map(([h], i) => [h, i + 1]));
  };
  const cur = rank('cur'), prev = rank('prev');
  const dayRow = new Map((dayBoard?.rows ?? []).map((r) => [r.handle, r]));
  const personBy = new Map(people.map((p) => [p.handle, p]));
  const rows = [];
  for (const [handle, p] of per) {
    if (p.cur <= 0) continue;
    const d = dayRow.get(handle);
    rows.push({
      handle,
      color: personBy.get(handle)?.color ?? '#8a93a8',
      total: p.cur,
      prevTotal: p.prev,
      change: p.prev > 0 ? Math.round(((p.cur - p.prev) / p.prev) * 1000) / 10 : null,
      rank: cur.get(handle),
      rankChange: prev.has(handle) ? prev.get(handle) - cur.get(handle) : null,
      streak: d?.streak ?? 0,
      badges: (d?.badges ?? []).filter((b) => b !== 'Multi-tool'),
      tools: [],
      unverified: false,
      held: p.held,
      mismatch: false,
      series: p.series,
    });
  }
  rows.sort((a, b) => a.rank - b.rank);
  return {
    period: 'hour', view, today: dayBoard?.today, start: new Date((nowMin - 59) * 60000).toISOString(),
    stats: {
      total: rows.reduce((a, r) => a + r.total, 0),
      builders: rows.length,
      longestStreak: dayBoard?.stats.longestStreak ?? { handle: null, days: 0 },
      biggestDay: dayBoard?.stats.biggestDay ?? { handle: null, date: null, tokens: 0 },
    },
    rows,
  };
}

function buildBoard({ people, days, flags, today, period, view, start, prevStart, prevEnd, seriesDays }) {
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
    if (tools.size > 1) badges.push('Multi-tool');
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
