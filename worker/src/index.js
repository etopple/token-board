// Token Board Worker: telemetry intake, reporter intake, board API, admin and the page.
import { decodeJson, decodeProtobuf, decodeLogsJson } from './otlp.js';
import { ingestOtel, ingestReport, validateReport, cleanup, dailyChecks } from './ingest.js';
import { computeBoard, computePacificBoard, computeHourBoard, pacificWindow, PERIOD_DAYS, PERIODS } from './board.js';
import { addDays, todayUtc, pacificDate, pacificMidnightMs } from './dates.js';
import { renderPage } from './page.js';

export const LIMITS = {
  otelBytes: 1024 * 1024,      // one telemetry export, after gunzip
  reportBytes: 64 * 1024,
  reportLines: 400,
  otelPerMinute: 240,          // exports per person per minute (many parallel sessions)
  reportPerMinute: 20,
  badAuthPerMinute: 20,        // per IP
};
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,23}$/;
const COLORS = ['#f5c451', '#6ea8ff', '#9b7bff', '#4fd18b', '#ff8fb1', '#7fd6ff', '#ffb36b', '#c4e86b', '#ff7a6b', '#b39dff'];

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
const err = (status, message) => json({ error: message }, status);

export async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function bearer(request) {
  const h = request.headers.get('authorization') ?? '';
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m ? m[1] : null;
}

async function personForKey(db, key) {
  if (!key || key.length > 200) return null;
  return db.prepare('SELECT handle FROM people WHERE key_hash = ?').bind(await sha256Hex(key)).first();
}

// Fixed one-minute window counter. Returns true when the caller is over the limit.
export async function overLimit(db, scope, id, max, now = Date.now()) {
  const window = Math.floor(now / 60000);
  const row = await db.prepare(`INSERT INTO rate_limits (bucket, window, count) VALUES (?, ?, 1)
    ON CONFLICT (bucket) DO UPDATE SET count = CASE WHEN rate_limits.window = excluded.window THEN rate_limits.count + 1 ELSE 1 END,
      window = excluded.window RETURNING count`).bind(scope + ':' + id, window).first();
  return row.count > max;
}

// Read a body with a hard size cap, also after gunzip.
async function readBody(request, maxBytes) {
  const len = Number(request.headers.get('content-length') ?? 0);
  if (len > maxBytes) throw new HttpError(413, 'body too large');
  let stream = request.body;
  if (!stream) return new Uint8Array();
  if ((request.headers.get('content-encoding') ?? '').toLowerCase() === 'gzip') stream = stream.pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks = []; let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); throw new HttpError(413, 'body too large'); }
    chunks.push(value);
  }
  const out = new Uint8Array(total); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.byteLength; }
  return out;
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') ?? 'local';
}

async function authPerson(request, env, now) {
  const person = await personForKey(env.DB, bearer(request));
  if (!person) {
    if (await overLimit(env.DB, 'badauth', clientIp(request), LIMITS.badAuthPerMinute, now)) throw new HttpError(429, 'too many requests');
    throw new HttpError(401, 'missing or unknown key');
  }
  return person.handle;
}

// ---------- Routes ----------
async function handleMetrics(request, env, now) {
  const handle = await authPerson(request, env, now);
  if (await overLimit(env.DB, 'otel', handle, LIMITS.otelPerMinute, now)) throw new HttpError(429, 'too many requests');
  const body = await readBody(request, LIMITS.otelBytes);
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  let points;
  try {
    if (ct.includes('json')) points = decodeJson(JSON.parse(new TextDecoder().decode(body)));
    else if (ct.includes('protobuf') || ct === '') points = decodeProtobuf(body);
    else throw new HttpError(415, 'use application/json or application/x-protobuf');
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, 'could not read the OTLP metrics body');
  }
  await ingestOtel(env.DB, handle, points, env, now);
  // An empty ExportMetricsServiceResponse means "all accepted".
  if (ct.includes('json')) return json({});
  return new Response(new Uint8Array(), { status: 200, headers: { 'content-type': 'application/x-protobuf' } });
}

// OTLP logs: only token events (see TOKEN_LOG_EVENTS) count; every other
// record and every attribute is dropped. JSON encoding only.
async function handleLogs(request, env, now) {
  const handle = await authPerson(request, env, now);
  if (await overLimit(env.DB, 'otel', handle, LIMITS.otelPerMinute, now)) throw new HttpError(429, 'too many requests');
  const body = await readBody(request, LIMITS.otelBytes);
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  if (!ct.includes('json')) throw new HttpError(415, 'logs: use application/json (http/json)');
  let points;
  try { points = decodeLogsJson(JSON.parse(new TextDecoder().decode(body))); }
  catch { throw new HttpError(400, 'could not read the OTLP logs body'); }
  await ingestOtel(env.DB, handle, points, env, now);
  return json({});
}

async function handleReport(request, env, now) {
  const handle = await authPerson(request, env, now);
  if (await overLimit(env.DB, 'report', handle, LIMITS.reportPerMinute, now)) throw new HttpError(429, 'too many requests');
  const text = new TextDecoder().decode(await readBody(request, LIMITS.reportBytes));
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (lines.length >= LIMITS.reportLines) throw new HttpError(413, 'too many lines');
    try { lines.push(JSON.parse(line)); } catch { throw new HttpError(400, 'each line must be one JSON object'); }
  }
  if (!lines.length) throw new HttpError(400, 'no report lines');
  const v = validateReport(lines, handle, now);
  if (!v.ok) throw new HttpError(v.status ?? 400, v.error);
  const r = await ingestReport(env.DB, v.rows, env, now);
  return json({ ok: true, written: r.written });
}

export async function boardData(db, period, view, now = Date.now()) {
  const people = (await db.prepare('SELECT handle, color, created_at FROM people').all()).results ?? [];
  const usageSince = async (since, until) => (await db.prepare(`SELECT handle, date, tool, source, (input + output + cache_read + cache_write) AS total
    FROM usage WHERE date >= ? AND date <= ?`).bind(since, until).all()).results ?? [];
  const flagsSince = async (since) => (await db.prepare(`SELECT handle, date, kind, status FROM flags WHERE date >= ? AND status = 'open'`).bind(since).all()).results ?? [];
  let board;
  if (PERIOD_DAYS[period] || period === 'hour') {
    const today = todayUtc(now);
    const p = period === 'hour' ? 'week' : period;
    const since = addDays(today, -(2 * Math.max(PERIOD_DAYS[p], 14)));
    const flags = await flagsSince(since);
    board = computeBoard({ people, usage: await usageSince(since, addDays(today, 2)), flags, today, period: p, view });
    if (period === 'hour') {
      const minutes = (await db.prepare('SELECT handle, minute, tokens FROM minute_usage WHERE minute >= ?')
        .bind(Math.floor(now / 60000) - 120).all()).results ?? [];
      board = computeHourBoard({ people, minutes, flags, nowMs: now, view, dayBoard: board });
    }
  } else {
    const today = pacificDate(now);
    const w = pacificWindow(period, today);
    // One UTC day of margin on each side: a Pacific day spans two UTC dates.
    const first = [w.prevStart, addDays(today, -14)].sort()[0];
    const since = addDays(first, -1);
    const flags = await flagsSince(since);
    const hours = (await db.prepare('SELECT handle, hour, tool, tokens FROM hour_usage WHERE hour >= ?')
      .bind(Math.floor(pacificMidnightMs(since) / 3600000) - 24).all()).results ?? [];
    board = computePacificBoard({ people, usage: await usageSince(since, addDays(today, 2)), hours, flags, today, period, view });
  }
  board.feed = await feed(db, board, view);
  return board;
}

async function feed(db, board, view) {
  const items = [];
  const recent = (await db.prepare(`SELECT handle, date, tool, source, (input + output + cache_read + cache_write) AS total, updated_at
    FROM usage WHERE (input + output + cache_read + cache_write) > 0 ${view === 'verified' ? "AND source = 'otel'" : ''} ORDER BY updated_at DESC LIMIT 6`).all()).results ?? [];
  for (const r of recent) items.push({ at: r.updated_at, kind: 'report', handle: r.handle, tool: r.tool, date: r.date, tokens: r.total, verified: r.source === 'otel' });
  const joins = (await db.prepare('SELECT handle, created_at FROM people ORDER BY created_at DESC LIMIT 3').all()).results ?? [];
  for (const j of joins) items.push({ at: j.created_at, kind: 'join', handle: j.handle });
  for (const r of board.rows) {
    if (r.badges.includes('Climber')) items.push({ at: null, kind: 'climber', handle: r.handle });
    if (r.streak >= 7 && r.streak % 7 === 0) items.push({ at: null, kind: 'streak', handle: r.handle, days: r.streak });
  }
  return items.sort((a, b) => (b.at ?? '9') .localeCompare(a.at ?? '9')).slice(0, 8);
}

async function handleAdmin(request, env, url, now) {
  if (!env.ADMIN_SECRET) throw new HttpError(503, 'admin is off: ADMIN_SECRET is not set');
  const given = bearer(request) ?? '';
  if (!timingSafeEqual(given, env.ADMIN_SECRET)) {
    if (await overLimit(env.DB, 'badauth', clientIp(request), LIMITS.badAuthPerMinute, now)) throw new HttpError(429, 'too many requests');
    throw new HttpError(401, 'admin key required');
  }
  const db = env.DB;
  const path = url.pathname.replace(/^\/api\/admin/, '');
  const readJson = async () => { try { return JSON.parse(new TextDecoder().decode(await readBody(request, 4096))); } catch { throw new HttpError(400, 'body must be JSON'); } };

  if (path === '/people' && request.method === 'POST') {
    const b = await readJson();
    if (!HANDLE_RE.test(b.handle ?? '')) throw new HttpError(400, 'handle: 1-24 letters, digits, dot, dash or underscore');
    const existing = await db.prepare('SELECT handle, color FROM people WHERE handle = ?').bind(b.handle).first();
    if (existing && !b.rotate) throw new HttpError(409, 'handle exists; send "rotate": true to issue a new key');
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const key = 'tb_' + btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const hash = await sha256Hex(key);
    if (existing) await db.prepare('UPDATE people SET key_hash = ? WHERE handle = ?').bind(hash, b.handle).run();
    else {
      const count = (await db.prepare('SELECT COUNT(*) AS n FROM people').first()).n;
      await db.prepare('INSERT INTO people (handle, key_hash, color, created_at) VALUES (?, ?, ?, ?)')
        .bind(b.handle, hash, COLORS[count % COLORS.length], new Date(now).toISOString()).run();
    }
    return json({ handle: b.handle, key, note: 'This key is shown once. Send it to the person by a private channel.' }, existing ? 200 : 201);
  }
  if (path === '/people' && request.method === 'GET') {
    return json((await db.prepare('SELECT handle, color, created_at FROM people ORDER BY handle').all()).results);
  }
  const del = /^\/people\/([^/]+)$/.exec(path);
  if (del && request.method === 'DELETE') {
    const h = decodeURIComponent(del[1]);
    await db.batch([
      db.prepare('DELETE FROM usage WHERE handle = ?').bind(h),
      db.prepare('DELETE FROM flags WHERE handle = ?').bind(h),
      db.prepare('DELETE FROM minute_usage WHERE handle = ?').bind(h),
      db.prepare('DELETE FROM hour_usage WHERE handle = ?').bind(h),
      db.prepare('DELETE FROM people WHERE handle = ?').bind(h),
    ]);
    return json({ removed: h });
  }
  if (path === '/flags' && request.method === 'GET') {
    const status = url.searchParams.get('status') ?? 'open';
    return json((await db.prepare('SELECT id, handle, date, kind, detail, status, created_at, closed_at FROM flags WHERE status = ? ORDER BY created_at DESC LIMIT 200').bind(status).all()).results);
  }
  const clear = /^\/flags\/(\d+)\/clear$/.exec(path);
  if (clear && request.method === 'POST') {
    const r = await db.prepare(`UPDATE flags SET status = 'cleared', closed_at = ? WHERE id = ? AND status = 'open'`).bind(new Date(now).toISOString(), Number(clear[1])).run();
    return r.meta.changes ? json({ cleared: Number(clear[1]) }) : err(404, 'no open flag with that id');
  }
  throw new HttpError(404, 'unknown admin path');
}

export async function handle(request, env, now = Date.now()) {
  const url = new URL(request.url);
  try {
    if (url.pathname === '/v1/metrics') {
      if (request.method !== 'POST') throw new HttpError(405, 'POST only');
      return await handleMetrics(request, env, now);
    }
    if (url.pathname === '/v1/logs') {
      if (request.method !== 'POST') throw new HttpError(405, 'POST only');
      return await handleLogs(request, env, now);
    }
    if (url.pathname === '/api/report') {
      if (request.method !== 'POST') throw new HttpError(405, 'POST only');
      return await handleReport(request, env, now);
    }
    if (url.pathname === '/api/board' && request.method === 'GET') {
      const period = url.searchParams.get('period') ?? 'week';
      const view = url.searchParams.get('view') ?? 'verified';
      if (!PERIODS.includes(period)) throw new HttpError(400, 'period must be one of: ' + PERIODS.join(', '));
      if (!['verified', 'all'].includes(view)) throw new HttpError(400, 'view must be verified or all');
      return json(await boardData(env.DB, period, view, now));
    }
    if (url.pathname.startsWith('/api/admin/')) return await handleAdmin(request, env, url, now);
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(renderPage({ repoUrl: env.REPO_URL ?? '', boardUrl: url.origin }), {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:" },
      });
    }
    return err(404, 'not found');
  } catch (e) {
    if (e instanceof HttpError) return err(e.status, e.message);
    console.error('unhandled', e && e.stack ? e.stack : e);
    return err(500, 'server error');
  }
}

export default {
  fetch: (request, env) => handle(request, env),
  async scheduled(_event, env) {
    await cleanup(env.DB);
    await dailyChecks(env.DB, env);
  },
};
