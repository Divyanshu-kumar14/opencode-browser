# 004 — Perception cost: a leaner element map and a bounded screenshot folder

- **Status**: DONE (commit 309aa44)
- **Commit**: a5c825b
- **Severity**: MEDIUM (perception is the whole latency of `observe`/`read` and 5–10 % of an action; the screenshot folder is unbounded in RAM on tmpfs)
- **Category**: Speed + Memory
- **Estimated scope**: 3 source files (`injected/dom-annotator.ts`, `core/perception.ts`, `core/config.ts`), 2 call sites, 2 test files, README + security doc — about 150 changed lines

## Problem

### Where a turn spends its time

Measured on this machine (headless Chromium 1255 / Playwright 1.65, local fixture, medians of 8, warm page):

| Turn | Total | Settle | Action | Everything else |
|---|---|---|---|---|
| click, no screenshot | 216 ms | 143–160 ms | ~50 ms | ~9 ms |
| observe, no screenshot | 6.8 ms | — | — | index + 2 evaluates |
| observe, screenshot | 49.4 ms | — | — | screenshot ~34 ms |
| read | 11–19 ms | — | — | read + index |

Settle is **not** a target. Its floor is intentional: 50 ms minimum + 120 ms idle window + 25 ms polls + two animation frames (plan 002 tuned it from ~520 ms). Each `page.evaluate` costs 1–2 ms and a turn makes 4–10, so batching HUD calls cannot buy 10 ms.

### What indexing costs

`indexPage` runs on every turn that returns an element map (all of them except `inspect`). It scans every candidate in the document, resolves styles and hit-tests them, then returns up to 100 rows to Node. Medians of 5, wall time including Playwright's return serialization:

| Page | DOM nodes | Candidates | On screen | Today | Restructured |
|---|---|---|---|---|---|
| synthetic feed, 5 000 rows | 40 007 | 20 000 | 20 | **151.8 ms** | **46.9 ms** |
| synthetic dashboard, 400 rows | 3 607 | 1 600 | 20 | 17.4 ms | 7.9 ms |
| news.ycombinator.com | 785 | 199 | 199 | 19.1 ms | 12.5 ms |
| en.wikipedia.org/wiki/Browser_engine | 1 251 | 329 | 91 | 14.9 ms | 9.7 ms |
| github.com/microsoft/playwright | 3 043 | 452 | 153 | 27.4 ms | 17.0 ms |

Two separate costs:

1. **Scan shape.** The filter loop measures every candidate twice (`getBoundingClientRect` in `visibleRect` and again in `absRect`) and resolves `getComputedStyle` before it knows whether the element is even in the viewport. On a feed page 1 600–20 000 candidates are scanned to index 20. The shadow scan is a second `querySelectorAll("*")` over every node with `tagName.toLowerCase()` per node, plus a third full walk of the document that duplicates it.
2. **Payload shape.** Returning 100 element objects costs 12.7–15.2 ms on its own; 5–6 ms of that is the `bbox` field, which **no consumer reads**: `ElementLine` (`utils/formatter.ts:8-19`) has no bbox, `formatElementMap` (`utils/formatter.ts:55-68`) never uses it, and `renderSoMOverlay` re-measures with `absRect`. Measured payload costs for 100 rows: today 12.7–15.2 ms, the planned shape (same objects, no bbox, keeps `selectorFallback`) 8.4 ms, no selector at all 8.5 ms (so the selector is free), 100 tiny objects (the floor) 2.5 ms, empty 0.7 ms.

### What memory costs

PSS of the whole Chromium process tree, 1 280×720, one page of 400 rows:

| State | PSS |
|---|---|
| 1 tab | 193–208 MB |
| 8 tabs, same site | 447 MB (~35 MB/tab) |
| 8 tabs + `--process-per-site` | 364 MB |
| 8 tabs + `Page.setWebLifecycleState("frozen")` on 7 tabs | 452 MB (no change) |
| 8 tabs + `--renderer-process-limit=4` | 433 MB |
| 8 tabs + `--js-flags=--max-old-space-size=256` | 448 MB |

The Chromium floor dominates and is not safely reducible: `--process-per-site` halves the process count but couples crashes and lifetime across same-site tabs, and buys nothing at the usual 1–3 tabs; the other flags buy 0–3 %. `--disable-gpu` and `--in-process-gpu` change neither PSS (208/208/210 MB) nor screenshot time (51.4/51.6/50.2 ms). Do not add Chromium flags.

The plugin's own growth is flat: the 400-turn soak (4 concurrent sessions) finished with **−1 MB RSS growth**, p50 359 ms, p95 1 978 ms, max tabs 8. Telemetry (200) and the network log (300) are bounded; idle tabs are swept after 30 minutes (`OPENCODE_BROWSER_TAB_IDLE_MS`).

The one unbounded artifact is the **screenshot folder**. A 1 280×720 PNG is 67–160 KB on real sites and a `fullPage` capture of a long article can be several MB; the default directory is `$TMPDIR/opencode/browser-screenshots`, which is **tmpfs (RAM)** on this machine; pruning is by age (24 h) only, so there is no byte ceiling.

### Measured and rejected

- **Settle tuning**: 143–160 ms is the designed floor; plan 002's sweep shows shorter windows miss stepwise re-renders.
- **`sourceFingerprint` cache**: 3.8 ms per plugin load, 292 loads in an afternoon ≈ 1.1 s total. Not a problem.
- **`getComputedStyle` → `checkVisibility()` in `read`**: semantics match exactly for `display:none` / `visibility:hidden` (verified in Chromium 141), but 16 003 elements cost 8.4 → 6.5 ms. At most 2 ms on a real read; not worth a task.
- **Read on a 2 MB page**: 184 ms, but `total` for the pagination footer requires the full traversal. Typical reads are 17–19 ms.
- **JPEG screenshots**: larger (54 KB vs 45 KB) and slower on the fixture.
- **Batching HUD calls**: each is ~1 ms; under 10 ms per turn.

## Target

- `indexPage` on the 5 000-row feed: **≤ 60 ms** median (today 151.8), and **≤ 20 ms** on the GitHub page (today 27.4), with the **same `formatElementMap` output** on all five fixtures. The suite guards the invariant instead of a wall-clock time: an off-screen candidate must never resolve style (test 5 below).
- 100-row return payload: **≤ 9 ms** (today 12.7–15.2) by not serializing `bbox`.
- Screenshot folder: **≤ 128 MB by default**, oldest first, the newest file always kept, other files never touched (`OPENCODE_BROWSER_SCREENSHOT_MAX_MB`, `0` disables the byte cap).
- One intentional behaviour change: a focusable shadow host no longer hides its own shadow root. Today `<div role=button tabindex=0>` with a shadow `<button>` yields only the host; after the change both are indexed. Verified in a probe; this is the Web Components case the old `!visited.has(el)` guard skipped by accident.

## Repo conventions to follow

- The annotator is a serialized template string in `injected/dom-annotator.ts`; its inner functions have no Serena symbols. Edit it with exact string anchors, and keep every page-side function self-contained (no imports, no outer references).
- The element map is read through `window.__opencodeSom.indexPage()`; tests call it directly, and `test/oracle/dom-annotator.ts` is a frozen copy used for differential testing. The oracle comparison goes through `formatElementMap` on both sides (`test/bugfix.pbt.test.ts:450-454`), which ignores `bbox`, so trimming the payload does not disturb it.
- `pruneScreenshots` is exported, called once at launch (`core/session-manager.ts:355`) and from `savePng` (`core/perception.ts:194-209`) when the hourly/byte trigger fires. Screenshot files stay `0600` + `O_CREAT|O_EXCL`; do not change that.
- Every `OPENCODE_BROWSER_*` variable read in `config.ts` needs a README table row starting with `` | `OPENCODE_BROWSER_NAME` `` (Group 7 in `test/bugfix.unit.test.ts`).
- The harness (`test/harness.ts:93-103`) accepts `Partial<ResolvedConfig>`, so a test can set `screenshotMaxBytes` without env vars.

## Steps

1. **`collectFromRoot` shadow scan** (`dom-annotator.ts:285-294`). Replace the `querySelectorAll("*")` loop with one `TreeWalker` over the root:
   ```js
   const walker = (root.ownerDocument || root).createTreeWalker(root, 1 /* SHOW_ELEMENT */);
   let el = root.nodeType === 1 ? root : null;
   for (;;){
     if (el && el.shadowRoot && el.localName !== HUD_TAG) {
       collectFromRoot(el.shadowRoot, out, visited, roots);
     }
     el = walker.nextNode();
     if (!el) break;
   }
   ```
   Use `localName` (already lowercase) instead of `tagName.toLowerCase()`, and drop the `!visited.has(el)` guard: `visited` only holds candidates, so the guard skipped the shadow roots of interactive hosts. Keep the `try/catch`.

2. **Delete the defensive shadow walk** (`dom-annotator.ts:309-324`). `roots` is assigned and pushed to but never read, and `collectFromRoot` already recurses into every shadow root reachable from `document`.

3. **One layout read per candidate** (`dom-annotator.ts:357-365`). Hoist the viewport size once per `indexPage`, then:
   ```js
   for (const el of candidates){
     const local = el.getBoundingClientRect();
     if (local.width < 4 || local.height < 4) continue;
     if (el.ownerDocument === document && !intersectsViewport(local, 50, size)) continue;
     const rect = visibleRect(el, local);
     if (!rect) continue;
     if (!intersectsViewport(rect, 50, size)) continue;
     if (isOccluded(el, rect)) continue;
     rects.push({ el, rect });
   }
   ```
   - `visibleRect(el, measured)` (`:164-183`) and `absRect(el, measured)` (`:158-163`) use the passed rect instead of measuring again.
   - `intersectsViewport(rect, buffer = 50, size)` (`:185-190`) takes the hoisted `{vw, vh}` optionally; existing two-argument callers keep working.
   - `isHiddenNativeInput` is deleted: its size and opacity tests are exactly what `visibleRect` already rejects, and the pre-check has already run the size test for free.
   - Remove the now-duplicated `isHiddenNativeInput(el)` call in `collectFromRoot` (`:279`).
   Off-screen elements no longer pay a style resolution. The pre-check is limited to top-document elements: a frame element's rect is frame-local, so comparing it with the top viewport would drop an on-screen element inside a tall frame after the host page scrolls. For frame elements the absolute rect check below is authoritative, and the same rule applies to the frame element itself when it is scanned.

4. **Trim the return entry** (`dom-annotator.ts:389-401`). Remove the `bbox` object; keep `id, tag, role, label, value, href, disabled, inFrame, selectorFallback`. Update the shape comment at `:34`. Nothing downstream reads `bbox`, and `renderSoMOverlay` re-measures.

5. **Tests** in `test/annotator.e2e.test.ts` (a local `Bun.serve` fixture as today):

   | # | Fixture | Assertion |
   |---|---|---|
   | 1 | button 5 000 rows below the fold | not in the map |
   | 2 | `div[role=button][tabindex=0]` with `width:200px;height:0` | not in the map (a real `<button>` keeps its UA min-height even at `height:0`, so it is a poor fixture) |
   | 3 | `visibility:hidden` and `pointer-events:none` buttons | not in the map |
   | 4 | focusable shadow host containing a `<button>` | host **and** inner button in the map (today: host only) |
   | 5 | 5 000-row feed (20 000 candidates) plus a 12×12 grid of 144 visible buttons; `window.getComputedStyle` wrapped to count calls before indexing | `count === 100`, ids `1..100` in reading order (`G0` … `G99`), and **fewer than 300** style resolutions; today every candidate resolves style, so the count is about 20 000 |
   | 6 | 120 links in a 12×10 grid, all on-screen | map formats to 100 lines, ids 1..100 |

   Case 5 is the regression guard, and it is deterministic: it asserts the invariant “an off-screen candidate never resolves style”, not a wall-clock time. The absolute timings stay in the probe table.

6. **`config.ts`**: add `screenshotMaxBytes: number` next to `screenshotDir`, documented as “Cap on the screenshot folder in bytes; oldest first, 0 = no cap (default 128 MB)”, loaded with `envNum("OPENCODE_BROWSER_SCREENSHOT_MAX_MB", 128) * 1024 * 1024`. Add the README row under the screenshot settings.

7. **`pruneScreenshots`** (`core/perception.ts:65-82`): change the signature to
   ```ts
   export interface PruneScreenshotsOptions { maxAgeMs?: number; maxBytes?: number; now?: number; keep?: string }
   export function pruneScreenshots(dir: string, options: PruneScreenshotsOptions = {}): number
   ```
   Prune by age first; collect the remaining matching files with `size` and `mtimeMs`; if `maxBytes > 0` and the total exceeds it, delete oldest-first until it fits, **never the newest file** and never the `keep` path (a cap smaller than one screenshot must not delete the one just returned), skip non-matching files, and keep per-file failures silent. A file whose age prune `unlink` fails stays in the kept set so it still counts against the cap; one whose `unlink` fails with `ENOENT` is already gone and is not counted. The cap loop subtracts the size of a file that disappeared before it could be deleted. Return the remaining bytes so callers can keep an exact running total.

8. **Wire it through**: `PerceiveOptions` gains required `screenshotMaxBytes: number`; `runTurn` passes `config.screenshotMaxBytes` where it builds the options (`core/browser-session.ts:178-192`); `captureOnce` passes it to `savePng` (`core/perception.ts:136`); the launch prune at `core/session-manager.ts:355` passes `{ maxBytes: this.config.screenshotMaxBytes }`.
   `savePng` writes the new file, then prunes when this directory has no known total yet (the first save in the process, which also learns it), when the folder's mtime changed since the last scan (another process wrote there), when an hour has passed, or when the known total plus the file just written exceeds the cap. It then stores the returned total and the post-write folder mtime per directory. Within one process the accounting is exact, so the folder cannot overshoot the cap by more than the screenshot just written; a foreign write is caught on the next save by the mtime change, with the hourly pass as the backstop for the narrow race between the scan and the post-write stat. The newest file and the file just written are never deleted.

9. **Screenshot tests** in `test/screenshots.e2e.test.ts` (the pure cases need no browser):

   | # | Setup | Assertion |
   |---|---|---|
   | 1 | five 1 KB screenshots, `maxBytes: 3 KB` | the three newest exist, the two oldest are gone |
   | 2 | same folder + a 2 KB `notes.txt` | `notes.txt` untouched |
   | 3 | `maxBytes: 0` | all five kept (age prune only) |
   | 4 | one 2 KB screenshot, `maxBytes: 1 KB` | the newest is kept |
   | 5 | launch with `screenshotMaxBytes: 1024` and three old files | the over-cap oldest is deleted at launch |
   | 6 | three equal-mtime files, `maxBytes: 2 KB`, `keep` = the first | the keep path survives even when sorting would delete it |

   Keep the existing 24-hour age test. A negative `OPENCODE_BROWSER_SCREENSHOT_MAX_MB` keeps the 128 MB default instead of silently disabling the cap; the parser case lives in `test/bugfix.unit.test.ts`.

10. **Docs and measurement**: add the screenshot cap to the “Screenshots” section of `docs/security.md` (files can disappear before 24 h under pressure), add the plan row to `plans/README.md`, and re-run the probe (400-row page, 5 000-row feed, HN, Wikipedia, GitHub) before and after; put the filled table in the PR description.

## Boundaries

- Do NOT touch `settle.ts`, the HUD, the viewport code, `MAX_ELEMENTS`, the screenshot format or the default screenshot directory.
- Do NOT add or remove Chromium launch args (a second `--disable-features` would clobber Playwright's own list).
- Do NOT change `ElementLine` or `formatElementMap`; `selectorFallback` stays in the payload.
- Do NOT add dependencies.
- If a cited line or anchor does not match, STOP and report.

## Verification

- **Mechanical**: `cd plugin && ./node_modules/.bin/tsc --noEmit`; then
  `OPENCODE_BROWSER_E2E=1 bun test test/annotator.e2e.test.ts test/screenshots.e2e.test.ts test/frames.e2e.test.ts test/bugfix.pbt.test.ts test/core.test.ts`.
- **Full suite**: `cd plugin && OPENCODE_BROWSER_E2E=1 OPENCODE_BROWSER_NO_SANDBOX=1 bun test`. Baseline on this commit: 397 pass, 1 skip, 1 fail (“a click that closes its own tab”), which passes in isolation and is a pre-existing flake — rerun it alone and report, do not loosen it.
- **Soak**: `OPENCODE_BROWSER_E2E=1 OPENCODE_BROWSER_SOAK=1 OPENCODE_BROWSER_SOAK_TURNS=100 bun test test/soak.e2e.test.ts`. Baseline: 400 turns, 0 failures, p50 359 ms, RSS growth −1 MB.
- **Map equality**: on the five fixtures (including the synthetic feed), `formatElementMap` before and after must be byte-identical, except the intentional shadow-host case in test 4.
- **Done when**: the index table meets the targets, the 100-row payload is ≤ 9 ms, the folder cap tests pass, and the full suite has no new failures.

## Decisions needed from you

1. **Screenshot cap default**: 128 MB (recommended for a desktop) or 64 MB (safer on the 1 GB test VM).
2. **Execution**: implement the two tasks here sequentially with review between, or dispatch one subagent per task and review the diffs.
