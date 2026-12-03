#!/bin/sh
# One command from a committed change to live on https://maze.tz.mt:
#   DELOS_D1_ID=<prod D1 id> sh deploy/ship.sh
# Tests (all files at once) -> push (in the background) -> build -> deploy -> wait until the edge serves this build.
# Refuses a dirty tree: what ships is exactly HEAD. Exit 0 only when the live index.html equals the local build.
set -eu
cd "$(dirname "$0")/.."
: "${DELOS_D1_ID:?set DELOS_D1_ID to the production D1 database id (account-specific, not a secret)}"
[ -z "$(git status --porcelain)" ] || { echo 'ship: commit first (tree is dirty)' >&2; exit 1; }
tmp=$(mktemp -d)
trap 'git checkout -q -- wrangler.toml; rm -rf "$tmp"' EXIT
t0=$(date +%s)

# Tests: every file in its own process; print only the logs of files that fail.
for f in test/*.mjs; do node "$f" > "$tmp/$(basename "$f").log" 2>&1 & echo "$! $f" >> "$tmp/pids"; done
fail=0
while read -r pid f; do wait "$pid" || { fail=1; echo "FAIL $f" >&2; cat "$tmp/$(basename "$f").log" >&2; }; done < "$tmp/pids"
[ "$fail" = 0 ] || exit 1
echo "ship: tests passed ($(($(date +%s) - t0)) s)"

git push -q origin HEAD > "$tmp/push.log" 2>&1 & push=$!

sh deploy/build.sh "$tmp/dist"
want=$(shasum -a 256 < "$tmp/dist/index.html" | cut -c1-64)
sed -i '' "s/00000000-0000-0000-0000-000000000000/$DELOS_D1_ID/" wrangler.toml
# ponytail: npx adds ~0.7 s per call (measured 2026-12-02); call a pinned wrangler directly if that ever matters.
npx -y wrangler pages deploy "$tmp/dist" --project-name delos-maze --branch main --commit-dirty=false > "$tmp/deploy.log" 2>&1 || { cat "$tmp/deploy.log" >&2; exit 1; }
git checkout -q -- wrangler.toml
wait "$push" || { cat "$tmp/push.log" >&2; echo 'ship: deployed, but git push failed' >&2; exit 1; }

# Go-live: the edge switches a few seconds after deploy and can briefly serve the old build again (measured
# 2026-12-02: up to 2.95 s of flips), so require 8 matching answers in a row, 0.5 s apart (3.5 s).
ok=0 i=0
while [ "$ok" -lt 8 ]; do
  i=$((i + 1)); [ "$i" -le 120 ] || { echo 'ship: live site still not serving this build after 60 s' >&2; exit 1; }
  got=$(curl -fsS -H 'Cache-Control: no-cache' "https://maze.tz.mt/?ship=$i$$" | shasum -a 256 | cut -c1-64) || got=
  if [ "$got" = "$want" ]; then ok=$((ok + 1)); else ok=0; fi
  sleep 0.5
done
test "$(curl -s -o /dev/null -w '%{http_code}' https://maze.tz.mt/api/runs)" = 200 || { echo 'ship: /api/runs is not 200' >&2; exit 1; }
echo "ship: live at https://maze.tz.mt ($(git rev-parse --short HEAD), $(($(date +%s) - t0)) s)"
