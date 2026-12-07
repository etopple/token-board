// Reads local usage logs and sums token counts per UTC day and tool.
// It reads only the numeric usage fields, the timestamp and a message id
// (used to avoid counting one message twice). Nothing else leaves this module.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const ALLOWED_KEYS = ['handle', 'date', 'tool', 'input', 'output', 'cache_read', 'cache_write'];
const n = (v) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
const emptyCounts = () => ({ input: 0, output: 0, cache_read: 0, cache_write: 0 });

function add(totals, date, tool, c) {
  const key = date + '|' + tool;
  const t = totals.get(key) ?? emptyCounts();
  t.input += c.input; t.output += c.output; t.cache_read += c.cache_read; t.cache_write += c.cache_write;
  totals.set(key, t);
}

function utcDate(ts) {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// Claude Code: one JSON object per line. Assistant lines carry message.usage.
// The same message can appear on several lines (and in resumed sessions), so
// count each message id once.
export function claudeLine(line, seen) {
  if (!line.includes('"usage"')) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const u = o?.message?.usage;
  if (!u || typeof u !== 'object') return null;
  const date = utcDate(o.timestamp);
  if (!date) return null;
  const id = o.message.id ?? o.requestId ?? o.uuid;
  if (id) { if (seen.has(id)) return null; seen.add(id); }
  return {
    date,
    counts: {
      input: n(u.input_tokens),
      output: n(u.output_tokens),
      cache_read: n(u.cache_read_input_tokens),
      cache_write: n(u.cache_creation_input_tokens),
    },
  };
}

// Codex: token_count events carry a running total for the session. Count a
// step only when the running total changed, using that step's own usage.
// Codex "input" includes cached and cache-write tokens; move those out.
export function codexLine(line, state) {
  if (!line.includes('"token_count"')) return null;
  let o;
  try { o = JSON.parse(line); } catch { return null; }
  const info = o?.payload?.type === 'token_count' ? o.payload.info : null;
  if (!info || !info.total_token_usage || !info.last_token_usage) return null;
  const total = info.total_token_usage.total_tokens;
  if (state.lastTotal === total) return null;
  state.lastTotal = total;
  const date = utcDate(o.timestamp);
  if (!date) return null;
  const u = info.last_token_usage;
  const cached = n(u.cached_input_tokens), cacheWrite = n(u.cache_write_input_tokens);
  return {
    date,
    counts: {
      input: Math.max(0, n(u.input_tokens) - cached - cacheWrite),
      output: n(u.output_tokens),
      cache_read: cached,
      cache_write: cacheWrite,
    },
  };
}

export function* walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile() && e.name.endsWith('.jsonl')) yield p;
  }
}

async function eachLine(file, fn) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) fn(line);
}

// Sum the logs. sinceMs skips files not changed since then (fast re-runs).
export async function collect({ claudeDir, codexDir, sinceMs = 0 } = {}) {
  const totals = new Map();
  if (claudeDir) {
    const seen = new Set();
    for (const f of walk(claudeDir)) {
      if (sinceMs && fs.statSync(f).mtimeMs < sinceMs) continue;
      await eachLine(f, (line) => { const r = claudeLine(line, seen); if (r) add(totals, r.date, 'claude-code', r.counts); });
    }
  }
  if (codexDir) {
    for (const f of walk(codexDir)) {
      if (sinceMs && fs.statSync(f).mtimeMs < sinceMs) continue;
      const state = {};
      await eachLine(f, (line) => { const r = codexLine(line, state); if (r) add(totals, r.date, 'codex', r.counts); });
    }
  }
  return totals;
}

// The ONLY place a payload is built. Fields are copied one by one from the
// allow-list, so nothing else can slip into what is sent.
export function buildPayload(handle, totals, { fromDate, toDate } = {}) {
  const lines = [];
  for (const [key, c] of [...totals.entries()].sort()) {
    const [date, tool] = key.split('|');
    if (fromDate && date < fromDate) continue;
    if (toDate && date > toDate) continue;
    lines.push({
      handle: String(handle),
      date,
      tool,
      input: c.input,
      output: c.output,
      cache_read: c.cache_read,
      cache_write: c.cache_write,
    });
  }
  return lines;
}
