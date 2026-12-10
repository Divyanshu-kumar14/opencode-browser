# 002 — Make every action respond faster: activity-adaptive settle

- **Status**: DONE (commit 3a558c3)
- **Commit**: 28df061
- **Severity**: HIGH (this is the plugin's main latency: about 90% of an action's time)
- **Category**: Speed
- **Estimated scope**: 2 source files (`plugin/src/core/settle.ts`, `plugin/src/config.ts`), README row, 1 new test file, ~120 changed lines

## Problem

After every click, type and navigation the plugin waits for the page to "settle" before it looks.
Measured headful on commit 28df061 (medians of 6-10 runs, local fixture pages):

| Turn | Total | Of which settle |
|---|---|---|
| click, no screenshot (light page) | 569 ms | 517 ms |
| type, no screenshot | 553 ms | 521 ms |
| click with screenshot | 633 ms | 520 ms |
| click on a 400-row page, screenshot | 787 ms | 421 ms |
| navigate to a local page | 640 ms | 519 ms |
| observe (screenshot) / observe (no screenshot) / read | 74 / 6 / 11 ms | none |

So looking at a page costs 6-74 ms and acting costs 550-790 ms. Browser round trips are not the
cause: each `page.evaluate` costs about 1 ms (a turn makes 4-10 of them), so batching HUD calls would
save under 10 ms and is NOT part of this plan.

Why settle takes about 520 ms (`plugin/src/core/settle.ts`): it runs two phases one after the other.

```ts
// settle.ts:119   await sleep(50);
// settle.ts:124-133 phase 1: wait until no fetch/xhr/document request is active AND
//                   now - lastActivityAt >= quietWindowMs (250)   -> about 250 ms from the action
// settle.ts:141-190 phase 2: 2 requestAnimationFrame ticks, then a MutationObserver
//                   quiet window of quietWindowMs (250)           -> about 280 ms more
```

and `quietWindowMs` defaults to 250 (`plugin/src/config.ts:155`, env
`OPENCODE_BROWSER_SETTLE_QUIET_WINDOW_MS`). The phases add up even when nothing happens.

Shortening the window everywhere is not the fix. Measured with the existing config knob on a
click that re-renders in steps A, B, C (want the agent to see C):

| quiet window | idle click total | steps 60 ms apart | 120 ms | 200 ms | 300 ms |
|---|---|---|---|---|---|
| 250 (today) | 564 ms | C | C | C | B |
| 150 | 333 ms | C | C | B | A |
| 100 | 237 ms | C | B | A | A |
| 60 | 183 ms | C | B | A | A |

A shorter window is fast but shows the agent a stale page on pages that re-render in steps. The
plan keeps the 250 ms window wherever the page is actually reacting and uses a short window only
when the page has shown no reaction at all.

## Target

`waitForSettled` becomes one loop with one set of conditions. It returns when ALL of these hold:

1. at least 50 ms have passed since the action (as now);
2. no mutable request (fetch, xhr, document) is active;
3. at least `netQuiet` ms have passed since the last request activity, where
   `netQuiet = 250` if any request was seen since the action started, else `idleMs`;
4. at least `domQuiet` ms have passed since the last DOM mutation, where
   `domQuiet = 250` if any mutation was seen since the action started, else `idleMs`;
5. two `requestAnimationFrame` ticks have passed;
6. or the hard cap (`maxTimeoutMs`, 2500) is reached, as now.

`idleMs` defaults to 120 and comes from a new setting. "Seen since the action started" needs a
DOM observer that is attached BEFORE the action, so the page's synchronous reaction counts.

Expected result (estimates from the sweep above, to be confirmed by Step 6):

| Case | Settle today | Target |
|---|---|---|
| nothing happens (idle click) | about 520 ms | ≤ 220 ms |
| page reacts at once, then goes quiet | about 520 ms | ≤ 340 ms |
| page reacts in steps ≤ 200 ms apart | catches C | still catches C |
| fetch that takes 400 ms | waits for it + 250 | unchanged |

Documented cost: a page that does nothing for more than `idleMs` (120 ms) after the click and then
reacts (a delayed first reaction, for example a 200 ms debounce) can be missed by the fast path
where today's 250 ms window catches it. Setting `OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS=250`
restores today's behaviour for idle pages, and `browse_wait` covers the rest.

## Repo conventions to follow

- Settle is a pure function of a Playwright `Page` and a `NetworkActivity` tracker
  (`trackNetwork`, `settle.ts:70-102`); callers create the tracker before the action
  (`PlaywrightBrowserSession.withNetwork`, `browser-session.ts`). Keep that contract and add the DOM
  tracker the same way: created before the action, disposed in `finally`.
- Page-side functions passed to `page.evaluate` are serialized, so they must be fully
  self-contained: no outer variables, no helper calls (see the existing `renderCheck` at
  `settle.ts:141`).
- Config: add the field to `ResolvedConfig` and `loadConfig()` next to `settleQuietWindowMs`
  (`config.ts:62`, `config.ts:155`) with a doc comment; read it with `envNum`.
- **Every `OPENCODE_BROWSER_*` variable read in `config.ts` must have a README table row starting
  with `` | `OPENCODE_BROWSER_NAME` ``** (test "Group 7: documentation" in `bugfix.unit.test.ts`
  fails otherwise). Add the row under "Timing and permissions".
- Keep `waitForSettled`'s result shape (`settled`, `networkQuiet`, `renderQuiet`, `durationMs`);
  `turn.ts` prints `Settled: yes|no (Nms)` from it.

## Steps

1. `config.ts`: add `settleIdleWindowMs: number` (doc: "How long a page that has shown no reaction
   to an action must stay quiet before it counts as settled; default 120"), loaded with
   `envNum("OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS", 120)`. Add the README row:
   `` | `OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS` | `120` | Quiet time that settles a page that has not reacted to the action. `250` restores the old, slower behaviour for idle pages. | ``
2. `settle.ts`: extend `NetworkActivity` with `requestsSeen(): number` (count of mutable requests
   started since the tracker was created); increment it in `onRequest`.
3. `settle.ts`: add `trackDom(page)`, created before the action next to `trackNetwork`. It runs one
   `page.evaluate` that installs `window.__ocDom = { n: 0, last: performance.now() }` and a
   `MutationObserver` on `document.documentElement` (`childList`, `subtree`, `attributes`,
   `characterData`) that increments `n` and sets `last`; it replaces any previous install. The
   returned handle has `read(): Promise<{ n: number; sinceLastMs: number } | null>` (one
   `page.evaluate` returning `{ n, sinceLastMs: performance.now() - last }`, `null` if the document
   was replaced or the call fails) and `dispose()` (disconnects the observer, best effort). Treat a
   `null` read as "the page navigated": count it as a reaction.
4. `settle.ts`: rewrite `waitForSettled` as a loop that polls every 25 ms: read the network tracker
   and the DOM handle, evaluate conditions 1-5, and return. Keep `maxTimeoutMs` as the hard cap and
   keep the existing page-side `requestAnimationFrame` pair as condition 5 (run it once, in
   parallel with the first polls, not after them). Callers that pass no DOM tracker (standalone
   calls) create their own, exactly like the existing `own` network tracker.
5. `browser-session.ts`: in `withNetwork`, create the DOM tracker alongside the network tracker and
   pass it to `settle`; dispose it in `finally`. Pass `idleMs: config.settleIdleWindowMs` from
   `settle()`.
6. Create `plugin/test/settle.e2e.test.ts` using a local `Bun.serve` fixture (a page with a button
   whose click runs a script given by a `?script=` parameter is enough). Run it red against the old
   `settle.ts` first (the timing and the new setting will fail), then green. Cases:

| # | Fixture | Assertion |
|---|---|---|
| 1 | idle click (handler does nothing) | median of 8: settle ≤ 220 ms, total ≤ 300 ms (today about 520 / 564) |
| 2 | click renders A at once | median settle ≤ 340 ms, final state A |
| 3 | click renders A, B at +120 ms, C at +240 ms | the turn's element map shows C (today C) |
| 4 | same chain with steps 200 ms apart | shows C (today C) |
| 5 | click starts a fetch to a route that waits 400 ms, then renders | shows the rendered state; settle ≥ 400 ms |
| 6 | click, nothing for 100 ms, then renders | shows the rendered state (idle window 120 ≥ 100) |
| 7 | click, nothing for 200 ms, then renders | documented miss with the default; passes with `settleIdleWindowMs: 250` |
| 8 | navigation click (new document) | shows the new page, never the old one |
| 9 | hard cap: page mutates every 20 ms forever | returns at `maxTimeoutMs`, `settled: false` |

## Boundaries

- Do NOT change the default `OPENCODE_BROWSER_SETTLE_QUIET_WINDOW_MS` (250) or
  `OPENCODE_BROWSER_SETTLE_MAX_TIMEOUT_MS` (2500).
- Do NOT touch `perception.ts`, the HUD or any tool file.
- Do NOT add dependencies.
- Do NOT use a pre-action observer that stays installed after the turn: `dispose()` must remove it.
- If a cited line does not match, STOP and report.

## Verification

- **Mechanical**: `cd plugin && bun run typecheck`; `bun test test/settle.e2e.test.ts
  test/bugfix.unit.test.ts test/wait.e2e.test.ts test/e2e.test.ts`; then the full suite
  `OPENCODE_BROWSER_E2E=1 bun test` (0 failures; a test that asserted the old 250/250 timing may
  need its fixture adjusted, say so in the report rather than loosening an assertion).
- **Measure before and after** with the same script: median total and settle for the rows in the
  Problem table (click, type, navigate, click on the 400-row page). Report both tables.
- **Differential check on real pages**: for 10 real sites, perform one click, take the element map
  immediately after the turn and again 1.5 s later; report how many differ, for the old and new
  settle. The new settle must not differ more often than the old one on the pages that react
  (the idle-page misses are the documented cost).
- **Done when**: all cases 1-9 pass, the idle-click settle is ≤ 220 ms median, the chain cases 3-4
  still land on C, and the before/after table is in the PR description.
