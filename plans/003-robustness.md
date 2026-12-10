# 003 — Make stalls impossible and prove it: watchdog, bounded calls, soak test

- **Status**: DONE (commits 7ba2459, 36fa350, and the tab-ownership race fix). Tab clean-up: idle tabs close after 30 min (OPENCODE_BROWSER_TAB_IDLE_MS).
- **Commit**: 28df061
- **Severity**: MEDIUM (HIGH for item 1: one hung turn blocks that session for good)
- **Category**: Robustness
- **Estimated scope**: 4 source files, 2 test files, ~150 changed lines

## Problem

Live testing found that a tab with an unfinished navigation cannot run `page.evaluate`, which hung
a turn for 89 s (fixed for HUD calls in commit 28df061). The same class of stall remains in other
places, and nothing caps a turn as a whole.

| # | Gap | Where |
|---|---|---|
| 1 | No overall deadline on a turn. `runExclusive` queues a session's turns one behind the other, so a turn that hangs blocks every later call of that session until the browser dies. | `plugin/src/core/browser-session.ts:97` (`turn` → `runExclusive`), `plugin/src/core/session-manager.ts` (`runExclusive`) |
| 2 | `await target.title()` is unbounded and can wait on a pending navigation like `evaluate` did. | `browser-session.ts:162` |
| 3 | After a navigation that timed out on a Cloudflare check page, the turn still waits the full `challengeWaitMs` (15 s), so the hand-off arrives after 30 s + 15 s = 46 s (measured on scrapingcourse.com and nowsecure.nl). | `browser-session.ts` (`navigateTolerant`, `withChallenge`) |
| 4 | The "unticked Turnstile box" hand-off tells the agent to stop using the browser. It could still fill the other fields of the form; only submitting and reloading are the problem. | `plugin/src/core/challenge.ts` (`blockedNotice`, widget branch) |
| 5 | `scrollAmount` has no limit. | `plugin/src/tools/interact.ts:27` |
| 6 | `browse_eval` is approved for a URL with its query string removed, so a page that changes only its query between approval and run passes the check. | `browser-session.ts:522-526`, `plugin/src/tools/evaluate.ts:61` |
| 7 | Nothing proves the plugin stays healthy over hours: no soak test for stalls, tab growth or memory. | `plugin/test/` |
| 8 | Tabs of finished sessions are never closed, so a long-lived OpenCode server accumulates one tab per session ever started. Not measured yet. | `session-manager.ts` (`openTabFor`) |

## Target

1. **Turn watchdog.** `PlaywrightBrowserSession.turn` races `runTurn` against a hard deadline
   (`TURN_DEADLINE_MS = 90_000`, a constant, not configurable). On expiry it rejects with
   `InvalidInputError`-style typed error code `TURN_TIMEOUT` and the message "the browser turn did
   not finish in 90 s; the page state is unknown, call browse_snapshot", and the session's queue is
   released. The abandoned turn is left to finish; its `finally` cleanup still runs.
2. **Bounded title.** `title: (await orNullAfter(target.title(), 1500)) ?? ""`.
3. **Shorter wait after a load timeout.** `navigateTolerant` records that it swallowed a timeout (a
   field on the returned intent metadata, `loadTimedOut: true`); `withChallenge` then uses
   `Math.min(config.challengeWaitMs, 5000)`. Result: hand-off at about 35 s, not 46 s.
4. **Widget hand-off wording.** Replace the second line of the widget branch with:
   "You can still fill other fields on this page, but do not submit the form or reload until the
   user ticks the box."
5. **Scroll limit.** `scrollAmount: z.number().min(-10000).max(10000).optional()`.
6. **Eval approval.** Compare an opaque hash of the full URL: in `evaluate.ts` pass
   `approvedUrl` as before for display and add `approvedHash = sha256(page.url()).slice(0, 16)`
   (`node:crypto`); `evaluateIntent` refuses when the hash differs. Never print the full URL.
7. **Soak test**, gated by `OPENCODE_BROWSER_SOAK=1` so the default suite stays fast.
8. **Tab lifecycle**: decision needed, see Boundaries.

## Repo conventions to follow

- Typed errors live in `plugin/src/core/errors.ts` (`InvalidInputError`); `tools/index.ts` converts
  known errors to `Tool.Error` with a `code` and `hint`. Add the timeout the same way and map it to
  `code: "TURN_TIMEOUT"`; do not return it as `INTERNAL`.
- Bounding helper: `orNullAfter(promise, ms)` already exists at the bottom of `browser-session.ts`.
- E2E tests skip when Chromium cannot launch unless `OPENCODE_BROWSER_E2E=1`; use `skipReason()`
  from `test/harness.ts`. Fixture servers: `Bun.serve` with `idleTimeout: 60` when a route must hold
  its connection (see `test/challenge.e2e.test.ts`, route `/never`).
- Never run `pkill -f "bun test"`; find pids with `ps -eo pid,cmd | grep "[b]un .*test"`.

## Steps

1. Item 2 (one line) with a test: a server that never answers `/never`, a turn after a swallowed
   timeout returns within 3 s of the other bounded steps. Red first, then green.
2. Item 1: add `TURN_DEADLINE_MS`, wrap `runTurn`; add the error and its mapping. Test: a fixture
   page whose evaluate never returns (`browse_eval` with `new Promise(() => {})` and
   `evalTimeoutMs: 120_000`) and a turn deadline overridden to 2 s for the test through an optional
   constructor argument `new PlaywrightBrowserSession(manager, perceive, { turnDeadlineMs: 2000 })`.
   Assert: the call rejects with `TURN_TIMEOUT` within 3 s, and the SAME session's next call
   (`observe`) succeeds. Red first (the second call hangs), then green.
3. Item 3: `navigateTolerant` returns `boolean`; thread it through `Intent.metadata` and `withChallenge`.
   Extend `test/challenge.e2e.test.ts` case "a navigation timeout on a check is a hand-off": with
   `challengeWaitMs: 15000` and `navigationTimeoutMs: 3000` the turn returns in ≤ 3 s + 5 s + 4 s.
4. Items 4, 5, 6: edit and add one assertion each to the existing tests
   (`challenge.e2e.test.ts`, `tools.engine.test.ts`, `bugfix.unit.test.ts` eval-approval test).
5. Item 7: create `plugin/test/soak.e2e.test.ts` (skipped unless `OPENCODE_BROWSER_SOAK=1`). Four
   sessions run concurrently, 150 turns each, chosen at random from navigate, click, type, read,
   snapshot, tabs open/close, a click on a covered element, a page that never answers, and the
   Cloudflare fixture pages. Assert: every call settles (resolves or rejects) within 20 s; no tab
   count above `sessions × 3` at any point; resident memory of the Bun process grows by less than
   150 MB between turn 50 and turn 600; at the end every session's `observe` still works.
6. Run the soak test three times in a row; all runs must pass (stall bugs are timing-dependent).

## Boundaries

- Do NOT make the watchdog configurable and do NOT lower it below 90 s: `browse_wait` can run 30 s,
  navigation 30 s and perception 15 s in one turn.
- Do NOT change any tool's schema other than `scrollAmount`.
- Do NOT close any tab automatically (item 8) in this plan. Decision needed from the owner: the
  options are (a) close a session's tabs after N minutes idle, (b) add a `browse_tabs close all`
  action the agent uses at the end of a task, (c) leave as is. Measure first: open 50 sessions and
  report the tab count and memory; then decide.
- Do NOT add dependencies.
- If a cited line does not match, STOP and report.

## Verification

- **Mechanical**: `cd plugin && bun run typecheck`; the new and extended tests pass; full suite
  `OPENCODE_BROWSER_E2E=1 bun test` (0 failures); `OPENCODE_BROWSER_SOAK=1 bun test
  test/soak.e2e.test.ts` three times (0 failures).
- **Live check**: rerun the live probe on scrapingcourse.com and nowsecure.nl: the hand-off now
  arrives in ≈ 35 s and the page is never reported as an error.
- **Done when**: items 1-7 are merged with their tests, the soak test passes three times, and the
  tab-lifecycle measurement (item 8) is reported to the owner.
