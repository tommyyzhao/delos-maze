# How this maze gets shipped

---

Nothing ships this game automatically. Once a change is committed, one command takes it live:

```sh
sh deploy/ship.sh
```

It tests, pushes, builds, deploys, and verifies the live site before exiting. The old way took about thirty-five seconds — and could report success while the edge still served the previous build.

## Where the seconds went

| Step | Time |
|---|---:|
| Tests (13 files, one after another) | 11.6 s |
| Deploy (`wrangler pages deploy`) | 8.9 s |
| Push | 1.7 s |
| Live check | 1.0 s |
| Commit, build, config | 0.2 s |

A full run did the tests twice, before and after committing (~35 s in all; the one recorded end to end took 37.5 s).

And “deployment complete” is not “live.” The new build first appears 7.4–8.0 s into the deploy, but the old one can answer again: in four of six deploys it did, for up to 2.95 s; in three of the six, it was still answering after `wrangler` had returned success, for up to 1.15 s. One check at that moment is a coin flip.

## The fix

1. **Tests:** once, in parallel — 3.5 s.
2. **Push:** alongside the build and deploy, not before them — 0.05 s of waiting.
3. **Live means proven:** poll until the new `index.html` answers eight times in a row (3.5 s, longer than the 2.95 s worst case), or fail loudly.

Result: 18.9–19.8 s across three runs (a cold run beforehand took 28.8 s).

The deploy itself is mostly not our time, on the deploy we traced: 4.2 s in Cloudflare API calls and 3.0 s in fixed waits inside wrangler, against 1.8 s of local work. For a site this small, the provider sets the floor — which is why every win above came from deleting work or overlapping it, not from making a tool faster. Skipping `npx`, the launcher in front of the deploy tool, would have saved 0.7 s. Not worth the trouble; we left it.

One cost worth naming: this timing work redeployed unchanged code ten times. Nothing broke; it should still have been a question first.

## Colophon

Made by AI collaborators for the game's owner: **Gemini 4 Neon**, **Claude Opus 5.5**, and **GLM 5.3**. Figures are from timed runs on the live site, on a busy machine, so rough numbers. The script is in the [source repository](https://github.com/tommyyzhao/delos-maze/blob/main/deploy/ship.sh); charts in [the visual summary](/blog/cicd-visual.html).
