// Writes token counts to D1 and runs the server-side checks.
import { toContributions, nsToDate, nsToMinute, TEMPORALITY_DELTA } from './otlp.js';
import { addDays, todayUtc, isValidDate } from './dates.js';

export const TOOLS = ['claude-code', 'codex', 'grok', 'antigravity'];
export const REPORT_KEYS = ['handle', 'date', 'tool', 'input', 'output', 'cache_read', 'cache_write'];
const COUNT_KEYS = ['input', 'output', 'cache_read', 'cache_write'];
const MAX_COUNT = 1e13;

export function limits(env = {}) {
  const num = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    maxPerDay: num(env.MAX_TOKENS_PER_DAY, 5_000_000_000),
    maxPerMinute: num(env.MAX_TOKENS_PER_MINUTE, 60_000_000),
    mismatchRatio: num(env.MISMATCH_RATIO, 0.25),
    mismatchMinTokens: num(env.MISMATCH_MIN_TOKENS, 1_000_000),
    maxDaysAhead: 2,
    maxDaysBack: 35,
  };
}

const nowIso = (now) => new Date(now).toISOString();

// ---------- Telemetry (verified) ----------
export async function ingestOtel(db, handle, rawPoints, env = {}, now = Date.now()) {
  const lim = limits(env);
  const today = todayUtc(now);
  const contribs = await toContributions(rawPoints, handle);
  const byDayTool = new Map();   // "date|tool" -> counts
  const byMinute = new Map();    // minute -> tokens
  const byHourTool = new Map();  // "hour|tool" -> net tokens
  let accepted = 0, duplicate = 0, rejected = 0;

  for (const c of contribs) {
    const date = nsToDate(c.time);
    if (date > addDays(today, lim.maxDaysAhead) || date < addDays(today, -lim.maxDaysBack)) { rejected++; continue; }
    let delta;
    if (c.temporality === TEMPORALITY_DELTA) {
      const r = await db.prepare('INSERT OR IGNORE INTO otel_points (stream, start_ns, time_ns, value, seen_at) VALUES (?, ?, ?, ?, ?)')
        .bind(c.stream, c.start, c.time, c.value, now).run();
      if (!r.meta || r.meta.changes !== 1) { duplicate++; continue; }
      delta = c.value;
    } else {
      // Cumulative: count only the growth since the newest point already seen for this stream.
      const last = await db.prepare('SELECT time_ns, value FROM otel_points WHERE stream = ? AND start_ns = ? ORDER BY time_ns DESC LIMIT 1')
        .bind(c.stream, c.start).first();
      if (last && last.time_ns >= c.time) { duplicate++; continue; }
      const r = await db.prepare('INSERT OR IGNORE INTO otel_points (stream, start_ns, time_ns, value, seen_at) VALUES (?, ?, ?, ?, ?)')
        .bind(c.stream, c.start, c.time, c.value, now).run();
      if (!r.meta || r.meta.changes !== 1) { duplicate++; continue; }
      delta = last ? c.value - Number(last.value) : c.value;
      if (delta < 0) delta = c.value; // counter reset
    }
    accepted++;
    if (delta === 0) continue;
    const key = date + '|' + c.tool;
    const row = byDayTool.get(key) ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
    for (const [field, sign] of Object.entries(c.fieldMap)) row[field] += sign * delta;
    byDayTool.set(key, row);
    const net = Object.values(c.fieldMap).reduce((a, b) => a + b, 0) * delta;
    if (net !== 0) {
      const hk = Math.floor(nsToMinute(c.time) / 60) + '|' + c.tool;
      byHourTool.set(hk, (byHourTool.get(hk) ?? 0) + net);
    }
    if (c.fieldMap.input !== -1) { // a moved-out cache count is not new tokens
      const minute = nsToMinute(c.time);
      byMinute.set(minute, (byMinute.get(minute) ?? 0) + delta);
    }
  }

  const ts = nowIso(now);
  for (const [key, r] of byDayTool) {
    const [date, tool] = key.split('|');
    await db.prepare(`INSERT INTO usage (handle, date, tool, source, input, output, cache_read, cache_write, updated_at)
      VALUES (?, ?, ?, 'otel', ?, ?, ?, ?, ?)
      ON CONFLICT (handle, date, tool, source) DO UPDATE SET
        input = MAX(0, input + excluded.input), output = MAX(0, output + excluded.output),
        cache_read = MAX(0, cache_read + excluded.cache_read), cache_write = MAX(0, cache_write + excluded.cache_write),
        updated_at = excluded.updated_at`)
      .bind(handle, date, tool, r.input, r.output, r.cache_read, r.cache_write, ts).run();
  }

  for (const [key, tokens] of byHourTool) {
    const [hour, tool] = key.split('|');
    await db.prepare(`INSERT INTO hour_usage (handle, hour, tool, tokens) VALUES (?, ?, ?, ?)
      ON CONFLICT (handle, hour, tool) DO UPDATE SET tokens = tokens + excluded.tokens`)
      .bind(handle, Number(hour), tool, tokens).run();
  }

  for (const [minute, tokens] of byMinute) {
    const row = await db.prepare(`INSERT INTO minute_usage (handle, minute, tokens) VALUES (?, ?, ?)
      ON CONFLICT (handle, minute) DO UPDATE SET tokens = tokens + excluded.tokens RETURNING tokens`)
      .bind(handle, minute, tokens).first();
    if (row && row.tokens > lim.maxPerMinute) {
      const date = new Date(minute * 60000).toISOString().slice(0, 10);
      await raiseFlag(db, handle, date, 'ceiling_minute', `${row.tokens} tokens in one minute (limit ${lim.maxPerMinute})`, now);
    }
  }

  const dates = new Set([...byDayTool.keys()].map((k) => k.split('|')[0]));
  for (const date of dates) await checkDayCeiling(db, handle, date, 'otel', lim, now);
  return { accepted, duplicate, rejected };
}

// ---------- Reporter backfill (self-reported) ----------
// Returns { ok, error?, rows? }. Checks every line before it writes any.
export function validateReport(lines, handle, now = Date.now()) {
  const lim = limits();
  const today = todayUtc(now);
  const rows = [];
  for (const [i, obj] of lines.entries()) {
    const where = `line ${i + 1}`;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: `${where}: not an object` };
    const keys = Object.keys(obj);
    const extra = keys.filter((k) => !REPORT_KEYS.includes(k));
    if (extra.length) return { ok: false, error: `${where}: field not allowed: ${extra.join(', ')}` };
    for (const k of REPORT_KEYS) if (!(k in obj)) return { ok: false, error: `${where}: missing ${k}` };
    if (obj.handle !== handle) return { ok: false, status: 403, error: `${where}: this key can report only for its own handle` };
    if (!isValidDate(obj.date)) return { ok: false, error: `${where}: date must be YYYY-MM-DD` };
    if (obj.date > addDays(today, lim.maxDaysAhead)) return { ok: false, error: `${where}: date is too far in the future` };
    if (obj.date < addDays(today, -400)) return { ok: false, error: `${where}: date is too old` };
    if (!TOOLS.includes(obj.tool)) return { ok: false, error: `${where}: unknown tool` };
    for (const k of COUNT_KEYS) {
      if (!Number.isSafeInteger(obj[k]) || obj[k] < 0 || obj[k] > MAX_COUNT) return { ok: false, error: `${where}: ${k} must be a whole number >= 0` };
    }
    rows.push({ handle, date: obj.date, tool: obj.tool, input: obj.input, output: obj.output, cache_read: obj.cache_read, cache_write: obj.cache_write });
  }
  return { ok: true, rows };
}

// Upsert by (handle, date, tool): a re-run replaces the day, never adds to it.
export async function ingestReport(db, rows, env = {}, now = Date.now()) {
  const lim = limits(env);
  const ts = nowIso(now);
  for (const r of rows) {
    await db.prepare(`INSERT INTO usage (handle, date, tool, source, input, output, cache_read, cache_write, updated_at)
      VALUES (?, ?, ?, 'reporter', ?, ?, ?, ?, ?)
      ON CONFLICT (handle, date, tool, source) DO UPDATE SET
        input = excluded.input, output = excluded.output, cache_read = excluded.cache_read,
        cache_write = excluded.cache_write, updated_at = excluded.updated_at`)
      .bind(r.handle, r.date, r.tool, r.input, r.output, r.cache_read, r.cache_write, ts).run();
  }
  const seen = new Set();
  for (const r of rows) {
    if (!seen.has(r.date)) { seen.add(r.date); await checkDayCeiling(db, r.handle, r.date, 'reporter', lim, now); }
    await checkMismatch(db, r.handle, r.date, r.tool, lim, now);
  }
  return { written: rows.length };
}

// ---------- Checks ----------
const TOTAL_SQL = 'COALESCE(SUM(input + output + cache_read + cache_write), 0)';

async function checkDayCeiling(db, handle, date, source, lim, now) {
  const row = await db.prepare(`SELECT ${TOTAL_SQL} AS t FROM usage WHERE handle = ? AND date = ? AND source = ?`)
    .bind(handle, date, source).first();
  if (row && row.t > lim.maxPerDay) {
    await raiseFlag(db, handle, date, 'ceiling_day', `${row.t} ${source} tokens in one day (limit ${lim.maxPerDay})`, now);
  }
}

// Compare telemetry with the reporter for one complete day. Only days fully
// covered by telemetry are compared (telemetry started on an earlier day).
export async function checkMismatch(db, handle, date, tool, lim = limits(), now = Date.now()) {
  if (date >= todayUtc(now)) return null;
  const first = await db.prepare(`SELECT MIN(date) AS d FROM usage WHERE handle = ? AND tool = ? AND source = 'otel'`)
    .bind(handle, tool).first();
  if (!first || !first.d || first.d >= date) return null;
  const rows = await db.prepare(`SELECT source, (input + output + cache_read + cache_write) AS t FROM usage WHERE handle = ? AND date = ? AND tool = ?`)
    .bind(handle, date, tool).all();
  const by = Object.fromEntries((rows.results ?? []).map((r) => [r.source, r.t]));
  if (by.reporter === undefined) return null;
  const otel = by.otel ?? 0, rep = by.reporter;
  const diff = Math.abs(otel - rep);
  const big = Math.max(otel, rep);
  const kind = 'mismatch';
  if (diff >= lim.mismatchMinTokens && big > 0 && diff / big > lim.mismatchRatio) {
    await raiseFlag(db, handle, date, kind, `${tool}: telemetry ${otel} vs reporter ${rep}`, now);
    return 'flagged';
  }
  await db.prepare(`UPDATE flags SET status = 'resolved', closed_at = ? WHERE handle = ? AND date = ? AND kind = ? AND status = 'open'`)
    .bind(nowIso(now), handle, date, kind).run();
  return 'ok';
}

async function raiseFlag(db, handle, date, kind, detail, now) {
  // A flag the owner already cleared stays cleared for that day.
  await db.prepare(`INSERT INTO flags (handle, date, kind, detail, status, created_at) VALUES (?, ?, ?, ?, 'open', ?)
    ON CONFLICT (handle, date, kind) DO UPDATE SET detail = excluded.detail,
      status = CASE WHEN flags.status = 'resolved' THEN 'open' ELSE flags.status END`)
    .bind(handle, date, kind, detail, nowIso(now)).run();
}

export async function cleanup(db, now = Date.now()) {
  await db.prepare('DELETE FROM otel_points WHERE seen_at < ?').bind(now - 3 * 86400000).run();
  await db.prepare('DELETE FROM minute_usage WHERE minute < ?').bind(Math.floor(now / 60000) - 3 * 1440).run();
  await db.prepare('DELETE FROM hour_usage WHERE hour < ?').bind(Math.floor(now / 3600000) - 70 * 24).run();
  await db.prepare('DELETE FROM rate_limits WHERE window < ?').bind(Math.floor(now / 60000) - 60).run();
}

// Run the mismatch check for yesterday for everyone (daily cron).
export async function dailyChecks(db, env = {}, now = Date.now()) {
  const y = addDays(todayUtc(now), -1);
  const rows = await db.prepare(`SELECT DISTINCT handle, tool FROM usage WHERE date = ? AND source = 'reporter'`).bind(y).all();
  for (const r of rows.results ?? []) await checkMismatch(db, r.handle, y, r.tool, limits(env), now);
}
