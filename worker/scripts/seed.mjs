// Prints SQL that fills a LOCAL database with made-up people and usage.
// Use it only with `wrangler d1 execute DB --local`. Never run it on the live board.
const people = [
  ['maple', '#f5c451'], ['quill', '#6ea8ff'], ['juniper', '#9b7bff'], ['pixel', '#4fd1a5'],
  ['otter', '#ff8a65'], ['nova', '#e57bd9'], ['basil', '#7fd3ff'],
];
const scale = [9, 7.5, 6, 4.2, 3, 2.2, 1.2];
const today = new Date();
const day = (n) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - n)).toISOString().slice(0, 10);
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const out = ['DELETE FROM usage;', 'DELETE FROM people;', 'DELETE FROM flags;'];
const created = (n) => new Date(Date.now() - n * 86400000).toISOString();
people.forEach(([h, color], i) => {
  out.push(`INSERT INTO people (handle, key_hash, color, created_at) VALUES ('${h}', 'seed-${h}', '${color}', '${created(i === 6 ? 3 : 60)}');`);
  for (let d = 0; d < 40; d++) {
    if (i === 6 && d > 3) break;
    if (rnd() < 0.12 && d > 0) continue;
    const base = scale[i] * 1e7 * (0.5 + rnd());
    const tools = i % 3 === 0 ? ['claude-code', 'codex'] : ['claude-code'];
    for (const tool of tools) {
      const t = tool === 'codex' ? base * 0.3 : base;
      const source = i === 4 ? 'reporter' : 'otel';
      const v = (f) => Math.round(t * f);
      out.push(`INSERT INTO usage (handle, date, tool, source, input, output, cache_read, cache_write, updated_at) VALUES ('${h}', '${day(d)}', '${tool}', '${source}', ${v(0.02)}, ${v(0.01)}, ${v(0.9)}, ${v(0.07)}, '${created(d)}');`);
    }
  }
});
console.log(out.join('\n'));
