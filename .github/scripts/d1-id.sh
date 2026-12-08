#!/usr/bin/env bash
# Prints the id of the D1 database named token-board.
# With --create, it makes the database first if it does not exist.
# Run it from worker/ (it uses the cf CLI installed there). It needs
# CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID.
set -euo pipefail
NAME=token-board
find_id() {
  local out
  # --name filters on the server (a substring match), so paging is not a
  # concern. The exact name is checked below. cf prints JSON on stdout.
  out="$(npx --no-install cf d1 list --name "$NAME" --per-page 100)"
  printf '%s' "$out" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const j = JSON.parse(s);
      const list = Array.isArray(j) ? j : Array.isArray(j?.result) ? j.result : null;
      if (!list) { console.error("Unexpected cf d1 list output."); process.exit(2); }
      const hits = list.filter((d) => d && d.name === process.argv[1]);
      if (hits.length > 1) { console.error("More than one D1 database is named " + process.argv[1] + "."); process.exit(2); }
      if (hits.length === 1) {
        if (!hits[0].uuid) { console.error("cf d1 list gave no uuid."); process.exit(2); }
        process.stdout.write(hits[0].uuid);
      }
    });' "$NAME"
}
id="$(find_id)"
if [ -z "$id" ] && [ "${1:-}" = "--create" ]; then
  npx --no-install cf d1 create --name "$NAME" >&2
  id="$(find_id)"
fi
if [ -z "$id" ]; then
  echo "No D1 database named $NAME. Run the Setup workflow first." >&2
  exit 1
fi
echo "$id"
