#!/usr/bin/env bash
# Prints the id of the D1 database named token-board.
# With --create, it makes the database first if it does not exist.
set -euo pipefail
NAME=token-board
find_id() {
  npx wrangler d1 list --json | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const list = JSON.parse(s.slice(s.indexOf("[")));
      const db = list.find((d) => d.name === process.argv[1]);
      if (db) process.stdout.write(db.uuid);
    });' "$NAME"
}
id="$(find_id)"
if [ -z "$id" ] && [ "${1:-}" = "--create" ]; then
  npx wrangler d1 create "$NAME" >&2
  id="$(find_id)"
fi
if [ -z "$id" ]; then
  echo "No D1 database named $NAME. Run the Setup workflow first." >&2
  exit 1
fi
echo "$id"
