# 006 — Element-map diffs: stop reprinting a page the agent has already seen

- **Status**: DONE
- **Severity**: MEDIUM (a 100-line map costs 1–2 k tokens on every look; long agent loops re-send it unchanged)
- **Category**: Tokens + Perception
- **Estimated scope**: 1 new source file (`core/element-diff.ts`), 4 touched (`config.ts`, `utils/formatter.ts`, `core/turn.ts`, `core/browser-session.ts`), 3 test files, README + security doc — about 300 changed lines

## Problem

Every page-rendering turn prints the whole `[1..N]` element map. On a chat, a feed, or a
multi-step form the map usually changes in one or two lines between actions, yet the agent pays for
all 100 again. Repeated `browse_snapshot` calls after waiting print the identical map.

The plugin already has every fact needed for a diff (the element lines it just built and the
session id of the caller), and it already redacts hrefs before formatting, so no new page data is
required.

## Target

With `OPENCODE_BROWSER_ELEMENT_DIFF=1` (default off):

- The first look at a tab+URL is unchanged: the full map, exactly as today.
- A later look at the same tab and URL whose map is identical prints one line instead of the map:
  `(unchanged since the last snapshot: 12 elements; ids are still valid)`.
- A later look whose map changed in at most half its elements prints:

  ```
  ## Interactive elements
  (changes since the last snapshot: 1 added, 1 removed; ids not shown are unchanged)
  + [13] <button> "Save draft"
  - [4] <button> "Discard"
  ```

  `+` lines are new or changed elements in the current map, `-` lines are elements that were at
  that id before and are different now. Unlisted ids are byte-identical at that id, so the
  ids the agent already has stay valid.
- A different tab or URL, a first look, or more than 50 % churn prints the full map (today's
  output). The diff line is never printed for an empty map.
- `browse_inspect`, `browse_read` and `browse_eval` do not update the baseline: they never show the
  element map, so the next page-rendering turn still diffs against what the agent last saw.
- No new tool. Flag off means byte-identical output to today.

## How it is keyed

- One baseline per OpenCode session: `{ tabId, urlFingerprint, elements }`, where the fingerprint
  is `fingerprintUrl(rawUrl)` (already used by `browse_eval`, SHA-256, no query string stored).
- An element's signature is `tag`, `role`, `label`, `value`, `href`, `disabled`, `inFrame`, and its
  `scroll` metrics. `id` and `selectorFallback` are excluded: ids are what the diff is about, and
  the fallback selector is an id alias for most elements.
- Two elements compare equal only at the same id with the same signature. Therefore every omitted
  id is unchanged, and a diff can never leave a stale id behind.
- Churn is `max(added, removed) / max(before.length, after.length)`: the share of map positions
  that changed. More than 0.5 renders the full map.
- The store is bounded: at most 64 sessions, least recently used evicted. Memory only, never disk.

## Edge cases

- Empty → empty: the section keeps `(no interactive elements in viewport)`; the "unchanged" line
  would be noise.
- Empty → non-empty and non-empty → empty: added / removed lines; churn is 100 % when the old map
  was empty, so an empty-to-full change renders the full map.
- Reload at the same URL: fingerprint matches, so the diff runs; a reloaded identical page is
  reported unchanged (the URL/Settled lines already say it reloaded).
- Query-string change (same path): fingerprint differs → full map. Redaction still strips the
  query from the printed URL and hrefs.
- A page that changes more than half the visible map (a modal, a route change inside the same URL)
  gets the full map.
- A turn that fails before perception never reads or writes the baseline.
- `screenshot: false` still updates the baseline: the map was shown.
- Elements that scroll: a new `scroll` position changes the signature, so the container line is
  reprinted while the rest stays omitted.

## Security / redaction

- The baseline holds exactly the element lines already printed (hrefs redacted, sensitive values
  already `[redacted]` in the page). Process memory only; capped at 64 sessions.
- The raw URL is only hashed. The `-` lines can show a label that disappeared since the last turn;
  it goes through the same `escapeQuote` / `sanitizePageText` path as a normal line.
- No new network, disk, or page access; the diff is computed in the host from data already in the
  turn.
- `docs/security.md` gets an "Element-map diff baseline" note.

## Tests

- Unit (`test/element-diff.test.ts`):
  - identical maps → `unchanged`, count, no lines;
  - one label/value change → `changes` with that id in both lists;
  - append at the end → one `+`, ids of existing elements unchanged;
  - insert at the front → ids shift, churn crosses 50 % → `full`;
  - exactly 50 % churn stays a diff, 51 % is full;
  - scroll metrics in the signature;
  - the 64-session LRU eviction (oldest session gets a full map again);
  - formatter: unchanged line, `+`/`-` escaping, full fallback, empty map.
- Turn loop (`test/turn-loop.test.ts`): flag off repeats the full map; flag on prints unchanged,
  then `+` lines after a changed map; a tab switch or URL change prints full; inspect does not
  reset the baseline.
- E2E (`test/element-diff.e2e.test.ts`): a static page observed twice is unchanged; clicking a
  button that appends a row prints `+`; navigating to another page prints the full map.
- Full suite stays at the 3e44b36 baseline (434 pass, 1 skip) plus the new tests.

## Steps

1. `config.ts`: `elementDiff: envBool("OPENCODE_BROWSER_ELEMENT_DIFF", false)`.
2. New `core/element-diff.ts`: signature, `diffElementMaps`, `ElementDiffTracker`.
3. `utils/formatter.ts`: `elementDiff` option, unchanged/changes rendering; export
   `formatElementLine` for the `+`/`-` lines.
4. `core/turn.ts`: `TurnSnapshot.elementDiff`, pass to the payload.
5. `core/browser-session.ts`: compute the raw URL and tab id once, compare only for page outcomes,
   store the new baseline (flag on).
6. README: configuration row + a feature bullet. `docs/security.md`: baseline note.
7. Tests as above.

## Boundaries

- No change to `formatElementMap`'s output for a full map.
- No stable-id work in the annotator: ids stay positional and the diff proves which ones moved.
- No persistence across process restarts.
- Does not diff telemetry, scroll containers when absent from the map, or screenshots.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/element-diff.test.ts test/turn-loop.test.ts test/element-diff.e2e.test.ts
bun test
OPENCODE_BROWSER_ELEMENT_DIFF=1 OPENCODE_BROWSER_E2E=1 bun test test/element-diff.e2e.test.ts
```

Done when the type check passes, the three files are green, and the full suite shows no new
failures. Manual: on the fixture, call `browse_snapshot` twice with the flag on; the second payload
has the unchanged line, and clicking `Sign In` (which changes nothing visible) keeps it unchanged.
