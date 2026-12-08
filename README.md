# Token Board

A friendly leaderboard for a group of friends who code with AI tools.
Each person's Claude Code, Codex, Grok CLI and Antigravity CLI token totals show up on one live page,
with a podium, streaks and badges. It is a game, not an audit.

## Periods

The board opens on the last 7 days by UTC date. The tabs rank by other periods:

| Tab | What it counts |
|---|---|
| 7 days | The last 7 days by UTC date (the default). |
| Hourly | The last 60 minutes. Telemetry only: self-reported totals have no time of day. |
| Daily | Today, from midnight Pacific time to now. |
| Weekly | This week, from Monday midnight Pacific time to now. |
| Monthly | This month, from the 1st at midnight Pacific time to now. |

Telemetry is kept per hour, so each hour counts on its Pacific date.
Self-reported totals and telemetry from before hourly rows were kept
(2026-12-07) have only a UTC date; they count on that date. A link can open a
tab directly, for example `/?period=thisweek`.

## What gets sent and kept

The board keeps **only**:

- your handle (the name the owner gave you on the board),
- the UTC date, and the UTC hour for telemetry,
- the tool (`claude-code`, `codex`, `grok` or `antigravity`),
- four token counts: input, output, cache read and cache write.

The board **never** keeps prompts, code, model output, file paths, project or
repo names, email addresses, account, organization or session ids, machine
names, model names or costs.

Telemetry sends more attributes than that (for example your email and session
id). The Worker reads the token counters and drops every other attribute as
soon as the request arrives. It never writes them anywhere. To stop exact
replays from counting twice, it keeps a one-way hash of each counter stream
and its timestamps for 3 days, then deletes them.

The tests prove this: `test/worker.test.mjs` sends telemetry that holds an
email, ids, a repo name and a host name, then reads every table and checks
that none of those values is there. `test/reporter.test.mjs` parses log lines
that hold prompts, code and paths, and checks that the payload has only the
allowed keys.

## How to join

Ask the board owner for a key. The key starts with `tb_` and is shown once.
Keep it private: anyone with your key can report as you.

In the steps below, replace `https://board.example.com` with the board address
and `tb_your_key` with your key.

### Claude Code (verified)

Add these lines to the `env` block of `~/.claude/settings.json`. Create the
block if it does not exist. Claude Code ignores telemetry settings in a
project's own settings file, so use the file in your home folder.

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_METRICS_ENDPOINT": "https://board.example.com/v1/metrics",
    "OTEL_EXPORTER_OTLP_METRICS_HEADERS": "Authorization=Bearer tb_your_key"
  }
}
```

That is all. Claude Code sends its own token counters while you work. There
is no program to install and no schedule to set up.

Optional: to send less, also add `"OTEL_METRICS_INCLUDE_SESSION_ID": "false"`
and `"OTEL_METRICS_INCLUDE_ACCOUNT_UUID": "false"`. The board drops these
values in any case.

If your company already sends Claude Code telemetry to its own collector,
these settings can replace it. Ask before you change them on a work machine.

### Codex (verified)

Add this to `~/.codex/config.toml`:

```toml
[otel]
metrics_exporter = { otlp-http = { endpoint = "https://board.example.com/v1/metrics", protocol = "json", headers = { "Authorization" = "Bearer tb_your_key" } } }
```

Codex reads the `[otel]` section only from the config file in your home
folder, not from a project.

### Grok CLI (verified)

Grok CLI sends OTLP metrics in protobuf. Add this to `~/.grok/config.toml`
(the board address has no path; Grok adds `/v1/metrics`):

```toml
[telemetry]
otel_enabled = true
otel_metrics_exporter = "otlp"
otel_logs_exporter = "none"
otel_protocol = "http/protobuf"
otel_endpoint = "https://board.example.com"
```

Then give Grok your key in an environment variable:

```
OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer tb_your_key
```

Or, to keep the key out of your environment, set `otel_headers_helper` in the
same `[telemetry]` section to a command that prints
`{"Authorization":"Bearer tb_your_key"}`.

The board counts the `grok_code.token.usage` counter. Grok's input count
includes cached reads, so the board moves those to cache read. Reasoning
tokens are already inside output.

### Antigravity CLI (verified)

Antigravity CLI sends token counts as OTLP log events, not metrics. Set these
environment variables (JSON encoding; the board does not read protobuf logs):

```
ANTIGRAVITY_OTEL_ENABLED=1
ANTIGRAVITY_OTEL_LOGS_EXPORTER=otlp
ANTIGRAVITY_OTEL_TRACES_EXPORTER=none
ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL=http/json
ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT=https://board.example.com
ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer tb_your_key
```

The board reads only the `antigravity.gen_ai.usage` events at `/v1/logs` and
drops every other log record, including prompts. Input there includes cache
reads and cache writes, so the board moves those out of input.

## Verified and unverified

- **Verified** rows come from the tool's own telemetry. The board opens on the
  Verified view, and only these rows rank there.
- **Unverified** rows come from the log reporter below. They show in the
  **All** view with an "unverified" tag. On a day where both exist for the
  same tool, telemetry wins.

## The log reporter (optional backfill)

The reporter reads the logs that Claude Code and Codex already write on your
computer, adds up the tokens per UTC day and sends the totals. Use it to fill
in days from before you set up telemetry, or as a check. It needs Node.js 22
or newer and has no other dependencies.

```sh
node reporter/report.mjs setup --handle your_handle --url https://board.example.com --key tb_your_key
node reporter/report.mjs --dry-run      # show what it would send; sends nothing
node reporter/report.mjs                # send the last 7 days
node reporter/report.mjs --days 30      # send the last 30 days
```

`setup` saves your settings in `~/.token-board.json`, readable only by you.
The reporter reads `~/.claude/projects/` (or `CLAUDE_CONFIG_DIR`) and
`~/.codex/sessions/` (or `CODEX_HOME`). It counts each Claude message once,
even when a log is copied into a resumed session. A second run for the same
day replaces that day; it never adds to it.

Note: if you use two computers, run the reporter on one only. Each run
replaces the day's total. Telemetry does not have this problem, because it
adds the counts from every computer.

### Run it every day (optional)

Windows (Task Scheduler), once:

```powershell
schtasks /Create /SC DAILY /ST 23:30 /TN "Token Board" /TR "node C:\path\to\token-board\reporter\report.mjs"
```

macOS or Linux (cron), add with `crontab -e`:

```
30 23 * * * node /path/to/token-board/reporter/report.mjs >/dev/null 2>&1
```

macOS (launchd): save this as `~/Library/LaunchAgents/com.example.token-board.plist`,
then run `launchctl load ~/Library/LaunchAgents/com.example.token-board.plist`.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.example.token-board</string>
  <key>ProgramArguments</key><array>
    <string>/usr/local/bin/node</string><string>/path/to/token-board/reporter/report.mjs</string>
  </array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>23</integer><key>Minute</key><integer>30</integer></dict>
</dict></plist>
```

## Fair play checks

The server does these checks:

- **Each key reports only for its own handle.** A key that sends another
  person's handle gets an error.
- **Replays do not count twice.** Telemetry is de-duplicated by counter
  stream and timestamps. Reporter days replace, they do not add.
- **Ceilings.** A day above `MAX_TOKENS_PER_DAY` (default 5 billion) or a
  minute above `MAX_TOKENS_PER_MINUTE` (default 60 million) is flagged. The
  day is held from ranking until the owner clears it. The defaults are about
  twice the busiest real day and minute we measured.
- **Sources must agree.** When telemetry and the reporter both cover a full
  day and differ by more than 25 % (and by more than 1 million tokens), the
  day gets a "sources disagree" tag. The tag goes away when they agree again.
- **Limits.** Requests have size limits and rate limits. Dates more than
  2 days in the future are refused.

An honest note: telemetry raises the bar, but it does not make cheating
impossible. A person who wants to cheat can send made-up telemetry with their
own key. This board is a friendly game. The checks catch the obvious cases
and the mistakes, and that is all they are for.

## Run it yourself (board owner)

You need a Cloudflare account and Node.js 22. The board is one Cloudflare
Worker with one D1 database.

The Worker uses the Cloudflare CLI, `cf`. Its settings are in
`worker/cloudflare.config.ts`. The deploy workflow below is the recommended way
to deploy. To deploy by hand from your own machine:

```sh
cd worker
npm ci
npx cf auth login
npx cf d1 create --name token-board                # note the "uuid" it prints
export D1_DATABASE_ID=<that uuid>
npx cf d1 migrations apply "$D1_DATABASE_ID" --dir migrations
npx cf build
npx cf deploy --prebuilt
npx cf workers secrets update ADMIN_SECRET --worker token-board --type secret_text --text '<a long random value>'
```

`cf d1 migrations apply` changes the remote database unless you add `--local`.

Optional settings are in `worker/cloudflare.config.ts` under `env`: `REPO_URL`
(a link in the page footer) and the ceilings.

To try it locally: `npm run migrate:local`, `npm run seed:local` (made-up
data), then `npm run dev`.

### Deploy from GitHub

`.github/workflows/deploy.yml` deploys on every push to `main`. It is skipped
until you add these repository secrets:

- `CLOUDFLARE_API_TOKEN`: a token with "Workers Scripts: Edit" and "D1: Edit"
  on your account only,
- `CLOUDFLARE_ACCOUNT_ID`.

Then run the **Setup** workflow once (Actions > Setup > Run workflow). It
makes the `token-board` D1 database (or reuses it), applies the migrations,
deploys the Worker and sets `ADMIN_SECRET`:

- If a repository secret `ADMIN_SECRET` exists, Setup uses it. Keep your own
  copy, then you can delete the repository secret.
- If not, Setup makes a random one that is kept only as a Worker secret. Run
  Setup again with "Make a new ADMIN_SECRET" ticked to replace it.

The deploy job finds the database by name. The `D1_DATABASE_ID` repository
variable is optional and overrides that.

### Admin

All admin calls need `Authorization: Bearer <ADMIN_SECRET>`.

```sh
B=https://board.example.com
A="Authorization: Bearer $ADMIN_SECRET"

curl -X POST $B/api/admin/people -H "$A" -d '{"handle":"riley"}'                 # add a person; prints the key once
curl -X POST $B/api/admin/people -H "$A" -d '{"handle":"riley","rotate":true}'   # new key for a person
curl $B/api/admin/people -H "$A"                                                 # list people
curl -X DELETE $B/api/admin/people/riley -H "$A"                                 # remove a person and their data
curl "$B/api/admin/flags?status=open" -H "$A"                                    # list open flags
curl -X POST $B/api/admin/flags/12/clear -H "$A"                                 # clear a flag; the day counts again
```

### Try it on your computer

```sh
cd worker
npm ci
echo "ADMIN_SECRET=local-only" > .dev.vars
npm run migrate:local
npm run seed:local        # made-up people and numbers, local only
npm run dev               # http://localhost:8787
```

## Tests

```sh
npm test
```

The tests use Node's built-in test runner and SQLite (Node 22.5 or newer).
They cover the log parser, the privacy allow-list, telemetry decoding (JSON
and protobuf), replay de-duplication, reporter idempotency, the fair play
checks and the board math.

## License

MIT. See `LICENSE`.
