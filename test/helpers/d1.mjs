// A small stand-in for Cloudflare D1 on top of node:sqlite, for tests only.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.join(here, '..', '..', 'worker', 'migrations');

class Stmt {
  constructor(db, sql, args = []) { this.db = db; this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.db, this.sql, args); }
  async run() {
    const s = this.db.prepare(this.sql);
    if (/\bRETURNING\b/i.test(this.sql)) { const rows = s.all(...this.args); return { success: true, results: rows, meta: { changes: rows.length } }; }
    const r = s.run(...this.args);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async all() { return { success: true, results: this.db.prepare(this.sql).all(...this.args) }; }
  async first(col) {
    const row = this.db.prepare(this.sql).get(...this.args);
    if (!row) return null;
    return col ? row[col] : { ...row };
  }
}

export function makeD1() {
  const db = new DatabaseSync(':memory:');
  for (const f of fs.readdirSync(MIGRATIONS).sort()) db.exec(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
  return {
    raw: db,
    prepare: (sql) => new Stmt(db, sql),
    batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
  };
}

// Every stored cell in every table, as one string. Used by the privacy test.
export function dumpAll(d1) {
  const tables = d1.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const out = {};
  for (const t of tables) out[t] = d1.raw.prepare(`SELECT * FROM ${t}`).all();
  return out;
}
