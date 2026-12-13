# Optimisation roadmap: fast, robust, smooth

Written against commit `28df061` (main, pushed). Nothing in this folder changes code; each plan is
written so any agent can execute it without this conversation.

## The plans

| # | Plan | Severity | Status | What it buys |
|---|---|---|---|---|
| 002 | [Activity-adaptive settle](002-adaptive-settle.md) | HIGH | DONE (3a558c3) | An idle action drops from about 520 ms to ≤ 220 ms of waiting; reactive actions to ≤ 340 ms; no loss on pages that re-render in steps |
| 001 | [HUD motion](001-hud-motion.md) | HIGH | DONE (c3cd1d7) | The click ripple and the cursor's first appearance start working; cursor, Stop button and hand-off panel move smoothly; reduced motion respected |
| 003 | [Robustness](003-robustness.md) | MEDIUM | DONE | No turn can block a session forever; hand-off after a load timeout arrives in about 35 s, not 46 s; a soak test proves it |
| 004 | [Perception cost](004-perception-cost.md) | MEDIUM | DONE (uncommitted) | Element-map indexing drops from 152 ms to ≤ 60 ms on a 5 000-row feed and from 27 ms to ≤ 20 ms on GitHub; the screenshot folder gets a 128 MB byte cap instead of growing until the 24 h age prune |

**Recommended order: 002, 001, 003.** 002 is the largest change you will feel (every action). 001 is
independent of it and touches only the HUD file. 003's soak test should run last, because it then
checks the other two together. 003's items 2-6 are small and can be done at any time.

Dependencies: 001 and 002 touch different files and can run in parallel. 003 step 5 (soak test)
depends on 001 and 002 being merged.

## Measured baseline (commit 28df061, headful Chromium, local pages, medians)

| Turn | Total | Settle part |
|---|---|---|
| click (no screenshot) | 569 ms | 517 ms |
| type (no screenshot) | 553 ms | 521 ms |
| click with screenshot | 633 ms | 520 ms |
| navigate to a local page | 640 ms | 519 ms |
| click on a 400-row page, screenshot | 787 ms | 421 ms |
| observe: screenshot / no screenshot | 74 / 6 ms | none |
| read | 11 ms | none |
| one `page.evaluate` round trip | about 1 ms | n/a |

HUD motion (same run): ripple opacity `0` at 30, 120, 250 and 400 ms; first cursor move starts at
(202, 112) 10 ms after being sent to (900, 500); an 860 px and a 20 px hop both take 160 ms; Stop
button moves 1,467 px in under 16 ms; hand-off panel is fully opaque at 0 ms; no
`prefers-reduced-motion` rule.

## What I looked at and decided not to plan

- **Batching the HUD's browser calls.** Each call is about 1 ms; a turn makes 4-10, so the saving is
  under 10 ms. Not worth the added complexity.
- **JPEG instead of PNG screenshots.** On the flat test page PNG was smaller (47 KB vs 73 KB) and
  JPEG only 20 ms faster (45 vs 66 ms). The result depends on the page; measure on real sites
  before deciding. Not planned.
- **Shorter quiet windows everywhere.** Rejected by the sweep in plan 002: 150 ms already misses
  re-renders 200 ms apart.
- **Making the click wait for the cursor.** It would add up to 300 ms to every action for a cosmetic
  effect. The ripple waits for the cursor instead (plan 001).

## Missed opportunities (additive, all inside plan 001)

1. The hand-off panel has no entrance, and it is the one moment the user must notice.
2. The cursor appears at its target instead of crossing the screen from the corner.
3. The ripple lands when the cursor does, not before it.
4. Long cursor hops read as travel, short ones as a tap.

## Not verified

- Frame pacing of the HUD on a busy page and on a weaker machine. Plan 001's test 8 reports it, but
  a recording on a real device is the real check.
- The settle fast path against the 10 real sites; plan 002's differential check does this.
- Tab growth over days (plan 003 item 8).

## Decisions needed from you

1. **Settle default.** Should the adaptive settle be on by default (recommended, with
   `OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS=250` as the opt-out), or opt-in?
2. **Tab clean-up.** Decided: a session's tabs close after 30 minutes without browser use
   (`OPENCODE_BROWSER_TAB_IDLE_MS`), except tabs handed to the user.
3. **Leftovers on disk.** `bench/`, `prebuilds/` and the 4.3 GB `daemon/target/` are untracked build
   output from the removed daemon. Delete them?
4. **Execution.** Run the plans yourself in this chat (one at a time, with review between), or as a
   workflow (plan, implement, review loop)?
