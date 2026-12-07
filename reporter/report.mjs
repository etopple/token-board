#!/usr/bin/env node
// Token Board reporter: the backfill and fallback for people who cannot use
// telemetry. Rows it sends show as "unverified" on the board.
//
//   node report.mjs setup --handle <name> --url <board url> --key <key>
//   node report.mjs                 # send the last 7 days
//   node report.mjs --days 30       # send more history (max 60)
//   node report.mjs --dry-run       # print what would be sent, send nothing
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collect, buildPayload } from './lib/parse.mjs';

const CONFIG = process.env.TOKEN_BOARD_CONFIG || path.join(os.homedir(), '.token-board.json');

function arg(name, args) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : undefined;
}

function readConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return null; }
}

function setup(args) {
  const handle = arg('handle', args), url = arg('url', args), key = arg('key', args);
  if (!handle || !url || !key) {
    console.error('Usage: node report.mjs setup --handle <name> --url <https://board.example.com> --key <your key>');
    process.exit(2);
  }
  if (!/^https?:\/\//.test(url)) { console.error('The URL must start with https://'); process.exit(2); }
  fs.writeFileSync(CONFIG, JSON.stringify({ handle, url: url.replace(/\/+$/, ''), key }, null, 2), { mode: 0o600 });
  console.log(`Saved to ${CONFIG}. Run "node report.mjs --dry-run" to see what would be sent.`);
}

function utcDay(offset) {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

async function run(args) {
  const dry = args.includes('--dry-run');
  const cfg = readConfig();
  if (!cfg && !dry) { console.error(`No config. Run: node report.mjs setup --handle <name> --url <board url> --key <key>`); process.exit(2); }
  const days = Math.min(60, Math.max(1, Number(arg('days', args) ?? 7)));
  const fromDate = utcDay(-(days - 1));
  const claudeDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
  const codexDir = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
  const totals = await collect({ claudeDir, codexDir, sinceMs: Date.parse(fromDate + 'T00:00:00Z') - 86400000 });
  const lines = buildPayload(cfg?.handle ?? 'you', totals, { fromDate, toDate: utcDay(0) });
  const body = lines.map((l) => JSON.stringify(l)).join('\n');
  if (dry) {
    console.log(body || '(no usage found in the last ' + days + ' days)');
    console.log(`\n${lines.length} line(s). Dry run: nothing was sent.`);
    return;
  }
  if (!lines.length) { console.log('No usage found. Nothing to send.'); return; }
  const res = await fetch(cfg.url + '/api/report', {
    method: 'POST',
    headers: { 'content-type': 'application/x-ndjson', authorization: 'Bearer ' + cfg.key },
    body,
  });
  const text = await res.text();
  if (!res.ok) { console.error(`The board refused the report (${res.status}): ${text}`); process.exit(1); }
  console.log(`Sent ${lines.length} line(s).`);
}

const args = process.argv.slice(2);
if (args[0] === 'setup') setup(args.slice(1));
else run(args).catch((e) => { console.error(e.message); process.exit(1); });
