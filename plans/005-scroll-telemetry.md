# 005 — Viewport scroll telemetry and scrollable container markers

- **Status**: DONE
- **Severity**: HIGH for long pages and modal/sidebar layouts: the agent cannot tell where it is or that an unindexed panel holds the rest of the content
- **Category**: Perception
- **Estimated scope**: 5 source files (`injected/dom-annotator.ts`, `core/page-agent.ts`, `core/perception.ts`, `core/turn.ts`, `utils/formatter.ts`), 1 call site, 2 test files, security doc — about 250 changed lines

## Problem

Every page payload (`utils/formatter.ts:buildPagePayload`) lists the [1..N] element map and
telemetry, but never the viewport position. On a 3 000 px page the payload before and after
`scroll` is identical except for which elements are indexed, so the agent cannot tell:

- whether it already saw the whole page or the half below the fold,
- how far a `scroll` amount moved it, or whether it is at the end,
- that a nested panel (`overflow-y:auto`) scrolls independently, unless one of its children
  happens to be indexed with a position that betrays the container.

The in-page annotator already visits every candidate and knows each element's local geometry, so the
missing information is one computation away.

## Target

- Every page payload prints `Scroll: y=<y>/<maxY> (<percent>%)` immediately after the URL and
  `Settled` lines. The 3 000 px fixture reports `y=0/… (0%)` first and 100 % after scrolling to
  the bottom.
- An indexed element that scrolls vertically gets `scroll=<y>/<max> (<percent>%)` appended to its
  `[id]` line.
- Up to six vertically scrollable containers that are **not** in the element map are listed under
  `## Scrollable containers` as `- <selector> "<label>" y=… WxH`, where a 222×122 box reads
  `222x122`.
- No new tool and no new environment variable. Typical payload growth is one line.
- The container scan is bounded (4 000 nodes, 8 ms) and the top-level line is O(1), so perception
  cost does not scale with page size.

## Data flow

1. `__opencodeSom.indexPage()` (already the perception round trip) computes the page's
   `scrollY`, `scrollHeight - clientHeight` maximum and percentage from
   `document.scrollingElement`.
2. It marks indexed elements whose computed `overflow-y` is `auto` / `scroll` / `overlay` and whose
   `scrollHeight > clientHeight + 1`.
3. It scans the roots it already searched for interactive elements (document, open shadow roots,
   same-origin frame documents) for further scrollable boxes, skipping indexed nodes, the top
   scroller, agent chrome and anything not intersecting the viewport. Bounded: 4 000 inspected
   nodes, 8 ms, at most 6 containers.
4. `indexPage()` returns `{ elements, frames, scroll }`; `captureOnce` copies it into
   `Perception`; `runTurn` copies it into `TurnSnapshot`; `buildPagePayload` renders it.
5. `page-agent.ts` re-types every page-supplied number to a finite value, truncates
   selectors/labels to 200 characters, drops containers without a selector and caps the list at 6.

## Edge cases

- Page not scrollable (`maxY <= 0`): percentage is 100 and the line stays `y=0/0 (100%)`.
- Overscrolled / stale position: `y` and the percentage are clamped before display; a forged
  `percent` is ignored and recomputed from the clamped values.
- A container taller than the viewport but fully off screen is not listed.
- A container inside the HUD, the SoM overlay, or a closed shadow root is skipped (not reachable).
- A huge page stops the scan on its node or time budget; the top-level line is still exact.
- A navigation race still yields the usual incomplete perception; `scroll` is then absent.
- A page that replaces `__opencodeSom` can forge the whole block; normalization keeps the payload
  bounded and well-typed instead of trusting it.
- Rotated or transient document state (`document.scrollingElement` missing) falls back to
  `document.documentElement`.

## Security / redaction

- Only numbers, computed `overflow-y`, CSS selectors and labels the element map already shows leave
  the page. Selectors and labels go through `sanitizePageText` / `escapeQuote` and are truncated.
  No values, cookies or other text are involved.
- No new files, timeouts or waits are introduced; the scan runs inside the existing perception
  budget.
- `docs/security.md` gains a "Scroll geometry" section and the page → agent table row mentions it.

## Tests

- Unit (`test/scroll.test.ts`): `Scroll:` line, clamping of overscroll/negative/max-0, element
  marker, container list sanitization, cap at six, page-side normalization of forged values.
- E2E (`test/scroll.e2e.test.ts`): a 3 000 px page reports 0 % first and 100 % after
  `scroll down 10000`; a sidebar with `overflow-y:auto` and `role=region` is marked, a plain
  scroll container outside the map is listed with its selector and position.
- Full suite (`cd plugin && bun test`) must stay at the 68870b4 baseline (426 pass, 1 skip) plus the
  new tests.

## Boundaries

- Does not change the `scroll` action, auto-scroll, screenshots, or viewport presets.
- Does not list symmetric horizontal scroll state; only vertical scrolling is reported.
- No config knob: the feature is passive, and the scan is bounded by design.
- No full-page screenshot or element cropping work (that is a later plan).

## Verification

```sh
cd plugin
bun run typecheck
bun test test/scroll.test.ts test/scroll.e2e.test.ts
bun test
```

Done when the type check passes, both scroll files are green against a real Chromium, and the full
suite shows no new failures. Manual: load the tall fixture, `browse_snapshot`, scroll to the bottom,
`browse_snapshot`; the `Scroll:` line moves from 0 % to 100 %.
