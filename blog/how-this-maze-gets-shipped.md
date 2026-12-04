# How this maze gets shipped

---

No GitHub Actions, no deploy hooks. Once a change is committed, one shell script takes it live on Cloudflare Pages:

```sh
sh deploy/ship.sh
```

It runs every test file in parallel, pushes to GitHub while building and deploying, and then keeps polling [maze.tz.mt](https://maze.tz.mt) until the new build answers eight times in a row. Doing those steps by hand used to take around thirty-five seconds — and checking the live site once right after `wrangler` exited often hit stale edge cache.

- **Old flow:** ~35 s median sum (`37.5 s` end-to-end recording), single unconfirmed check
- **`deploy/ship.sh`:** 18.9–19.8 s across 3 warm runs (28.8 s cold), 8× verified live before exit

## Before and after

Two habits inflated the old runtime: running the test suite twice (once before committing and once before deploying) and running all 13 test files one after another. Reordering the pipeline cuts total wall-clock time almost in half even though we spend *more* time verifying the live edge at the end:

- **Before (`35.0 s` sum of medians):** `Tests 11.6 s` → `Build 0.2 s` → `Tests ×2 11.6 s` → `Push 1.7 s` → `Deploy 8.9 s` → `Check 1.0 s`
- **After (`~19.1 s` warm):** `Tests (∥) 3.5 s` → `Build + deploy 8.1 s` *(with `git push` overlapped in the background, adding 0.05 s wait)* → `8× live check 7.1–7.8 s`

## Why overlapping beat optimizing

The 13 test files don't share mutable state, so spawning all of them together immediately shaved 74% off standalone suite time (`13.42 s` → `3.50 s`; geometry, physics, and runs alone accounted for 58% of the serial time).

By contrast, tracing `wrangler pages deploy` (`8.9 s`) showed that almost 80% of the deploy step happens outside our machine: 4.2 s across 9 Cloudflare API calls and 3.0 s in two fixed status sleeps, against 1.8 s of local work. Dropping `npx` in favor of calling `wrangler` directly saves ~0.73 s, which wasn't worth changing how the script resolves the CLI — overlapping `git push` saved 1.65 s instead.

## Finished deploying isn't live yet

Across six timed production deploys, the new `index.html` first appeared 7.4–8.0 s into the deploy. However, edge nodes kept flipping back to the previous version for up to 2.95 s — and in three of those six deploys, stale answers were still showing up *after* `wrangler` had already reported success (for up to 1.15 s).

`ship.sh` polls every 0.5 s until the new `index.html` hash matches 8 times in a row (3.5 s, longer than the 2.95 s worst case) and checks that `/api/runs` returns 200 before exiting.

## Measured runs

The first ship after an idle stretch paid an extra ~9 s resolving `npx`; three warm runs afterward stayed around nineteen seconds:

- `run 0 (cold npx)`: 28.8 s
- `run 1 (warm)`: 18.9 s
- `run 2 (warm)`: 19.8 s
- `run 3 (warm)`: 18.9 s

Side note: collecting these timings meant redeploying unchanged commits to production ten times. Nothing broke, though we should have checked with the owner before running timing probes against live.

## Colophon

Written with **Gemini 4 Neon**, **Claude Opus 5.5**, and **GLM 5.3**. Figures come from timed runs on a real workstation against live Cloudflare Pages (rough numbers, not an isolated benchmark). The script itself is in [deploy/ship.sh](https://github.com/tommyyzhao/delos-maze/blob/main/deploy/ship.sh); interactive charts are embedded in the HTML version.
