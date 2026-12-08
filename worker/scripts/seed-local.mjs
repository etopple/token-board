// Fills the LOCAL D1 database with the made-up data from seed.mjs.
// It always passes --local. It never touches the live board.
// `cf d1 raw` takes SQL as an argument, not as a file, so this sends the
// statements in small groups to stay under command-line length limits.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const cfBin = join(dirname(require.resolve('cf/package.json')), 'bin', 'cf');
// Must match the placeholder in cloudflare.config.ts (local state is kept per ID).
const LOCAL_DB_ID = '00000000-0000-4000-8000-000000000000';
const MAX_CHARS = 6000;

const sql = execFileSync(process.execPath, [join(here, 'seed.mjs')], { encoding: 'utf8' });
const lines = sql.split('\n').filter((l) => l.trim());
const groups = [];
let cur = '';
for (const line of lines) {
  if (cur && cur.length + line.length + 1 > MAX_CHARS) {
    groups.push(cur);
    cur = '';
  }
  cur += (cur ? '\n' : '') + line;
}
if (cur) groups.push(cur);

for (const group of groups) {
  execFileSync(process.execPath, [cfBin, 'd1', 'raw', LOCAL_DB_ID, '--local', '--quiet', '--sql', group], {
    cwd: join(here, '..'),
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, CF_SEND_TELEMETRY: 'false' },
  });
}
console.log(`Seeded the local database: ${lines.length} statements in ${groups.length} groups.`);
