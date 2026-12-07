// Builders for OTLP test bodies: JSON and a tiny protobuf encoder.
// The attribute set copies what Claude Code and Codex really send (with made-up
// values), so the tests prove that the private ones are dropped.

export const PRIVATE_VALUES = {
  email: 'riley@example.com',
  account: '11111111-2222-3333-4444-555555555555',
  org: '99999999-8888-7777-6666-555555555555',
  session: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  userId: 'f00dfeedf00dfeedf00dfeedf00dfeed',
  repo: 'secret-client-repo',
  host: 'rileys-laptop',
};

const s = (v) => ({ stringValue: v });
export const msToNs = (ms) => (BigInt(ms) * 1000000n).toString();

export function claudeAttrs(type, extra = {}) {
  return [
    { key: 'user.id', value: s(PRIVATE_VALUES.userId) },
    { key: 'session.id', value: s(PRIVATE_VALUES.session) },
    { key: 'organization.id', value: s(PRIVATE_VALUES.org) },
    { key: 'user.email', value: s(PRIVATE_VALUES.email) },
    { key: 'user.account_uuid', value: s(PRIVATE_VALUES.account) },
    { key: 'terminal.type', value: s('vscode') },
    { key: 'vcs.repository.name', value: s(PRIVATE_VALUES.repo) },
    { key: 'model', value: s('example-model') },
    { key: 'type', value: s(type) },
    ...Object.entries(extra).map(([k, v]) => ({ key: k, value: s(v) })),
  ];
}

export function claudeJson({ startMs, endMs, counts, temporality = 1, extra = {} }) {
  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: s('claude-code') }, { key: 'host.name', value: s(PRIVATE_VALUES.host) }] },
      scopeMetrics: [{
        scope: { name: 'com.anthropic.claude_code' },
        metrics: [
          { name: 'claude_code.cost.usage', unit: 'USD', sum: { aggregationTemporality: temporality, isMonotonic: true,
            dataPoints: [{ attributes: claudeAttrs('x'), startTimeUnixNano: msToNs(startMs), timeUnixNano: msToNs(endMs), asDouble: 1.23 }] } },
          { name: 'claude_code.token.usage', unit: 'tokens', sum: { aggregationTemporality: temporality, isMonotonic: true,
            dataPoints: Object.entries(counts).map(([type, v]) => ({
              attributes: claudeAttrs(type, extra), startTimeUnixNano: msToNs(startMs), timeUnixNano: msToNs(endMs), asDouble: v })) } },
        ],
      }],
    }],
  };
}

export function codexJson({ startMs, endMs, counts }) {
  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: s('codex_cli') }, { key: 'env', value: s('dev') }] },
      scopeMetrics: [{
        scope: { name: 'codex' },
        metrics: [{ name: 'codex.turn.token_usage', histogram: { aggregationTemporality: 1,
          dataPoints: Object.entries(counts).map(([type, v]) => ({
            attributes: [{ key: 'model', value: s('example-model') }, { key: 'session_source', value: s(PRIVATE_VALUES.session) }, { key: 'token_type', value: s(type) }],
            startTimeUnixNano: msToNs(startMs), timeUnixNano: msToNs(endMs), count: 1, sum: v })) } }],
      }],
    }],
  };
}

// ---- protobuf encoder (just enough for ExportMetricsServiceRequest) ----
function varint(n) {
  let v = BigInt(n); const out = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v > 0n) b |= 0x80; out.push(b); } while (v > 0n);
  return out;
}
const tag = (no, wt) => varint((no << 3) | wt);
const enc = new TextEncoder();
function lenField(no, bytes) { return [...tag(no, 2), ...varint(bytes.length), ...bytes]; }
function fixed64(no, big) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(big), true); return [...tag(no, 1), ...b]; }
function double(no, v) { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, v, true); return [...tag(no, 1), ...b]; }
function kv(k, v) { return lenField(1, enc.encode(k)).concat(lenField(2, lenField(1, enc.encode(v)))); }

export function toProtobuf(obj) {
  const out = [];
  for (const rm of obj.resourceMetrics) {
    const res = rm.resource.attributes.flatMap((a) => lenField(1, kv(a.key, a.value.stringValue)));
    let rmBytes = lenField(1, res);
    for (const sm of rm.scopeMetrics) {
      let smBytes = lenField(1, lenField(1, enc.encode(sm.scope.name)));
      for (const m of sm.metrics) {
        const isSum = !!m.sum; const body = m.sum ?? m.histogram;
        const attrNo = isSum ? 7 : 9;
        let agg = [];
        for (const p of body.dataPoints) {
          let pb = [];
          for (const a of p.attributes) pb = pb.concat(lenField(attrNo, kv(a.key, a.value.stringValue)));
          pb = pb.concat(fixed64(2, p.startTimeUnixNano), fixed64(3, p.timeUnixNano));
          pb = pb.concat(isSum ? double(4, p.asDouble) : double(5, p.sum));
          agg = agg.concat(lenField(1, pb));
        }
        agg = agg.concat(tag(2, 0), varint(body.aggregationTemporality));
        const mBytes = lenField(1, enc.encode(m.name)).concat(lenField(isSum ? 7 : 9, agg));
        smBytes = smBytes.concat(lenField(2, mBytes));
      }
      rmBytes = rmBytes.concat(lenField(2, smBytes));
    }
    out.push(...lenField(1, rmBytes));
  }
  return new Uint8Array(out);
}

// Grok CLI: a delta sum named grok_code.token.usage, attribute "type".
export function grokJson({ startMs, endMs, counts }) {
  return {
    resourceMetrics: [{
      resource: { attributes: [{ key: 'service.name', value: s('grok-cli') }, { key: 'host.name', value: s(PRIVATE_VALUES.host) }] },
      scopeMetrics: [{
        scope: { name: 'grok_code' },
        metrics: [{ name: 'grok_code.token.usage', unit: 'tokens', sum: { aggregationTemporality: 1, isMonotonic: true,
          dataPoints: Object.entries(counts).map(([type, v]) => ({
            attributes: [
              { key: 'user.email', value: s(PRIVATE_VALUES.email) },
              { key: 'user.id', value: s(PRIVATE_VALUES.userId) },
              { key: 'session.id', value: s(PRIVATE_VALUES.session) },
              { key: 'model', value: s('example-model') },
              { key: 'type', value: s(type) },
            ],
            startTimeUnixNano: msToNs(startMs), timeUnixNano: msToNs(endMs), asDouble: v })) } }],
      }],
    }],
  };
}

// Antigravity CLI: OTLP logs. Token counts are string attributes on an
// "antigravity.gen_ai.usage" event; other events in the same export are dropped.
export function agyLogsJson({ timeMs, responseId = 'resp-1', counts }) {
  const usage = [
    { key: 'event.name', value: s('antigravity.gen_ai.usage') },
    { key: 'gen_ai.conversation.id', value: s(PRIVATE_VALUES.session) },
    { key: 'antigravity.trajectory_id', value: s(PRIVATE_VALUES.account) },
    { key: 'antigravity.generator.index', value: s('0') },
    { key: 'gen_ai.request.model', value: s('example-model') },
    { key: 'gen_ai.response.id', value: s(responseId) },
    ...Object.entries(counts).map(([k, v]) => ({ key: k, value: s(String(v)) })),
  ];
  return {
    resourceLogs: [{
      resource: { attributes: [{ key: 'service.name', value: s('antigravity-cli') }, { key: 'host.name', value: s(PRIVATE_VALUES.host) }, { key: 'user.email', value: s(PRIVATE_VALUES.email) }] },
      scopeLogs: [{
        scope: { name: 'antigravity' },
        logRecords: [
          { timeUnixNano: msToNs(timeMs), observedTimeUnixNano: msToNs(timeMs), body: s('antigravity.user_prompt'),
            attributes: [{ key: 'event.name', value: s('antigravity.user_prompt') }, { key: 'prompt', value: s(PRIVATE_VALUES.repo) }] },
          { timeUnixNano: msToNs(timeMs), observedTimeUnixNano: msToNs(timeMs), body: s('antigravity.gen_ai.usage'), attributes: usage },
        ],
      }],
    }],
  };
}
