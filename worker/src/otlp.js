// Reads OTLP/HTTP metrics (JSON or protobuf) and keeps ONLY token counters.
//
// Every attribute on arrival (email, account ids, session ids, model, paths,
// anything else) is used for one thing only: a one-way hash that tells two
// telemetry streams apart, so a replayed export is not counted twice. The
// attribute values themselves are never returned from this module and never
// stored.

// Which metrics count, which tool they belong to, and how each token type maps
// to a board field. Anything not listed here is dropped.
export const TOKEN_METRICS = {
  'claude_code.token.usage': {
    tool: 'claude-code',
    typeAttr: 'type',
    // Claude Code "input" already excludes cache tokens.
    fields: { input: { input: 1 }, output: { output: 1 }, cacheRead: { cache_read: 1 }, cacheCreation: { cache_write: 1 } },
  },
  'codex.turn.token_usage': {
    tool: 'codex',
    typeAttr: 'token_type',
    // Codex "input" includes cached and cache-write tokens, so move those out
    // of input. "total" and "reasoning_output" are ignored (already in others).
    fields: {
      input: { input: 1 },
      output: { output: 1 },
      cached_input: { cache_read: 1, input: -1 },
      cache_write_input: { cache_write: 1, input: -1 },
    },
  },
};

export const TEMPORALITY_DELTA = 1;
export const TEMPORALITY_CUMULATIVE = 2;

const NS_WIDTH = 20;
export function normNs(v) {
  if (v === undefined || v === null || v === '') return '0'.padStart(NS_WIDTH, '0');
  let b;
  try { b = BigInt(typeof v === 'number' ? Math.trunc(v) : String(v)); } catch { return null; }
  if (b < 0n) return null;
  return b.toString().padStart(NS_WIDTH, '0');
}

function anyValueToString(v) {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'object') return String(v);
  if ('stringValue' in v) return String(v.stringValue);
  if ('boolValue' in v) return String(v.boolValue);
  if ('intValue' in v) return String(v.intValue);
  if ('doubleValue' in v) return String(v.doubleValue);
  return JSON.stringify(v);
}

function attrsToMap(list) {
  const out = {};
  if (Array.isArray(list)) for (const kv of list) if (kv && typeof kv.key === 'string') out[kv.key] = anyValueToString(kv.value);
  return out;
}

// ---- JSON (OTLP/HTTP JSON encoding) ----
export function decodeJson(obj) {
  const out = [];
  for (const rm of obj?.resourceMetrics ?? []) {
    const resource = attrsToMap(rm?.resource?.attributes);
    for (const sm of rm?.scopeMetrics ?? []) {
      for (const m of sm?.metrics ?? []) {
        if (!m || !TOKEN_METRICS[m.name]) continue;
        const body = m.sum ?? m.histogram;
        if (!body) continue;
        const kind = m.sum ? 'sum' : 'histogram';
        const temporality = Number(body.aggregationTemporality ?? 0);
        for (const p of body.dataPoints ?? []) {
          let value;
          if (kind === 'sum') value = p.asInt !== undefined ? Number(p.asInt) : Number(p.asDouble);
          else value = Number(p.sum);
          out.push({ metric: m.name, kind, temporality, resource, attrs: attrsToMap(p.attributes),
            start: normNs(p.startTimeUnixNano), time: normNs(p.timeUnixNano), value });
        }
      }
    }
  }
  return out;
}

// ---- Protobuf (minimal wire-format reader for ExportMetricsServiceRequest) ----
class Reader {
  constructor(buf) { this.b = buf; this.p = 0; this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength); }
  eof() { return this.p >= this.b.length; }
  varint() {
    let result = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (this.p >= this.b.length) throw new Error('truncated varint');
      const byte = this.b[this.p++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
    }
    throw new Error('bad varint');
  }
  fixed64() { this.need(8); const v = this.dv.getBigUint64(this.p, true); this.p += 8; return v; }
  double() { this.need(8); const v = this.dv.getFloat64(this.p, true); this.p += 8; return v; }
  bytes() { const n = Number(this.varint()); this.need(n); const s = this.b.subarray(this.p, this.p + n); this.p += n; return s; }
  need(n) { if (this.p + n > this.b.length) throw new Error('truncated message'); }
  skip(wt) {
    if (wt === 0) this.varint();
    else if (wt === 1) { this.need(8); this.p += 8; }
    else if (wt === 2) this.bytes();
    else if (wt === 5) { this.need(4); this.p += 4; }
    else throw new Error('unsupported wire type ' + wt);
  }
  *fields() {
    while (!this.eof()) {
      const tag = Number(this.varint());
      yield { no: tag >>> 3, wt: tag & 7 };
    }
  }
}

const td = new TextDecoder();
function pbAnyValue(buf) {
  const r = new Reader(buf);
  let v = '';
  for (const f of r.fields()) {
    if (f.no === 1 && f.wt === 2) v = td.decode(r.bytes());
    else if (f.no === 2 && f.wt === 0) v = String(r.varint() !== 0n);
    else if (f.no === 3 && f.wt === 0) v = BigInt.asIntN(64, r.varint()).toString();
    else if (f.no === 4 && f.wt === 1) v = String(r.double());
    else r.skip(f.wt);
  }
  return v;
}
function pbKeyValue(buf) {
  const r = new Reader(buf);
  let key = '', value = '';
  for (const f of r.fields()) {
    if (f.no === 1 && f.wt === 2) key = td.decode(r.bytes());
    else if (f.no === 2 && f.wt === 2) value = pbAnyValue(r.bytes());
    else r.skip(f.wt);
  }
  return [key, value];
}
function pbResource(buf) {
  const r = new Reader(buf); const out = {};
  for (const f of r.fields()) {
    if (f.no === 1 && f.wt === 2) { const [k, v] = pbKeyValue(r.bytes()); out[k] = v; } else r.skip(f.wt);
  }
  return out;
}
function pbNumberPoint(buf) {
  const r = new Reader(buf); const p = { attrs: {}, start: normNs(0), time: normNs(0), value: 0 };
  for (const f of r.fields()) {
    if (f.no === 7 && f.wt === 2) { const [k, v] = pbKeyValue(r.bytes()); p.attrs[k] = v; }
    else if (f.no === 2 && f.wt === 1) p.start = normNs(r.fixed64());
    else if (f.no === 3 && f.wt === 1) p.time = normNs(r.fixed64());
    else if (f.no === 4 && f.wt === 1) p.value = r.double();
    else if (f.no === 6 && f.wt === 1) p.value = Number(BigInt.asIntN(64, r.fixed64()));
    else r.skip(f.wt);
  }
  return p;
}
function pbHistogramPoint(buf) {
  const r = new Reader(buf); const p = { attrs: {}, start: normNs(0), time: normNs(0), value: 0 };
  for (const f of r.fields()) {
    if (f.no === 9 && f.wt === 2) { const [k, v] = pbKeyValue(r.bytes()); p.attrs[k] = v; }
    else if (f.no === 2 && f.wt === 1) p.start = normNs(r.fixed64());
    else if (f.no === 3 && f.wt === 1) p.time = normNs(r.fixed64());
    else if (f.no === 5 && f.wt === 1) p.value = r.double();
    else r.skip(f.wt);
  }
  return p;
}
function pbAggregate(buf, pointFn) {
  const r = new Reader(buf); const res = { points: [], temporality: 0 };
  for (const f of r.fields()) {
    if (f.no === 1 && f.wt === 2) res.points.push(pointFn(r.bytes()));
    else if (f.no === 2 && f.wt === 0) res.temporality = Number(r.varint());
    else r.skip(f.wt);
  }
  return res;
}
function pbMetric(buf) {
  const r = new Reader(buf); let name = ''; let agg = null; let kind = null;
  for (const f of r.fields()) {
    if (f.no === 1 && f.wt === 2) name = td.decode(r.bytes());
    else if (f.no === 7 && f.wt === 2) { const b = r.bytes(); if (TOKEN_METRICS[name] || !name) { agg = b; kind = 'sum'; } }
    else if (f.no === 9 && f.wt === 2) { const b = r.bytes(); if (TOKEN_METRICS[name] || !name) { agg = b; kind = 'histogram'; } }
    else r.skip(f.wt);
  }
  if (!TOKEN_METRICS[name] || !agg) return null;
  const a = pbAggregate(agg, kind === 'sum' ? pbNumberPoint : pbHistogramPoint);
  return { name, kind, temporality: a.temporality, points: a.points };
}

export function decodeProtobuf(buf) {
  const out = [];
  const r = new Reader(buf);
  for (const f of r.fields()) {
    if (!(f.no === 1 && f.wt === 2)) { r.skip(f.wt); continue; }
    const rm = new Reader(r.bytes());
    let resource = {}; const scopes = [];
    for (const g of rm.fields()) {
      if (g.no === 1 && g.wt === 2) resource = pbResource(rm.bytes());
      else if (g.no === 2 && g.wt === 2) scopes.push(rm.bytes());
      else rm.skip(g.wt);
    }
    for (const sbuf of scopes) {
      const sm = new Reader(sbuf);
      for (const h of sm.fields()) {
        if (h.no === 2 && h.wt === 2) {
          const m = pbMetric(sm.bytes());
          if (!m) continue;
          for (const p of m.points) out.push({ metric: m.name, kind: m.kind, temporality: m.temporality, resource, attrs: p.attrs, start: p.start, time: p.time, value: p.value });
        } else sm.skip(h.wt);
      }
    }
  }
  return out;
}

// Turn raw points into token contributions. The return value holds ONLY:
// the stream hash (one-way), tool, temporality, times, field and value.
export async function toContributions(rawPoints, handle) {
  const out = [];
  for (const p of rawPoints) {
    const spec = TOKEN_METRICS[p.metric];
    if (!spec) continue;
    const type = p.attrs[spec.typeAttr];
    const fieldMap = spec.fields[type];
    if (!fieldMap) continue;
    if (!Number.isFinite(p.value) || p.value < 0 || p.start === null || p.time === null) continue;
    if (p.temporality !== TEMPORALITY_DELTA && p.temporality !== TEMPORALITY_CUMULATIVE) continue;
    const stream = await streamId(handle, p);
    out.push({ stream, tool: spec.tool, temporality: p.temporality, start: p.start, time: p.time, value: Math.round(p.value), fieldMap });
  }
  return out;
}

async function streamId(handle, p) {
  const canon = (o) => Object.keys(o).sort().map((k) => k + '=' + o[k]).join('\u0001');
  const text = [handle, p.metric, canon(p.resource), canon(p.attrs)].join('\u0002');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function nsToDate(ns) {
  const ms = Number(BigInt(ns) / 1000000n);
  return new Date(ms).toISOString().slice(0, 10);
}
export function nsToMinute(ns) {
  return Number(BigInt(ns) / 60000000000n);
}
