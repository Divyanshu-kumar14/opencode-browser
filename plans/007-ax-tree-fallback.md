# 007 — Cross-origin iframe controls via the CDP accessibility tree

- **Status**: DONE
- **Severity**: MEDIUM (embedded sign-in, payment and consent widgets are the one part of the page the map cannot see; the agent falls back to guessing coordinates)
- **Category**: Perception + Robustness
- **Estimated scope**: 1 new source file (`core/ax-fallback.ts`), 5 touched (`config.ts`, `core/perception.ts`, `core/browser-session.ts`, `core/inspect.ts`, `core/challenge.ts`), 2 test files + README/GLOSSARY/security — about 500 changed lines

## Problem

The element map walks the top document, open shadow roots and same-origin iframes. A
cross-origin iframe is only reported as a box:

```
## Frames not indexed
- https://widget.example at x=40, y=300, 360x220 (cross-origin: contents are not readable; act on it by coordinates)
```

The page script cannot read that document (`contentDocument` is null), but the browser's
accessibility tree can: CDP `Accessibility.getFullAXTree` returns every control's role, accessible
name and value, and `DOM.resolveNode` gives a handle that can carry the same
`data-opencode-id` marker the DOM annotator uses. Playwright's locators already search every
frame, so once the marker is set the existing `[N]` actions work unchanged.

## Target

With `OPENCODE_BROWSER_AX_FALLBACK=1` (default; `0` keeps today's output byte-for-byte):

- Controls inside visible cross-origin iframes appear in the normal
  `## Interactive elements` map, numbered after the DOM-indexed elements and marked
  `(in frame)`. Iframe, `title`/`alt`-only images, static text and the frame document itself are
  not controls and are not listed.
- Every id is actable exactly like a DOM id: `browse_act` click/type/hover/etc. and
  `browse_inspect` resolve it through `[data-opencode-id="N"]` in the frame.
- Values of password fields and `cc-number` / `cc-csc` / `one-time-code` fields are
  `[redacted]`; the element's `value` attribute is never read on the host side. Other values use
  the AX value, flattened and bounded like labels.
- A frame with at least one listed control is removed from `## Frames not indexed`; a frame with
  no controls, a failed CDP query, or a list that is capped/offscreen stays in that section.
- Cloudflare Turnstile frames (`challenges.cloudflare.com`) are never indexed: the hand-off
  invariant ("the agent must not try") stays true. The section keeps its line.
- Fallback failures (no CDP, attach mode limitation, navigation, closed frame) never fail a turn:
  perception returns the DOM map and the frame line, exactly as today.
- Bounded: at most 12 frames, 4 000 AX nodes and 750 ms per perception, and never more than
  `OPENCODE_BROWSER_MAX_ELEMENTS` total lines.

## Data flow

1. `captureOnce` (when the flag is on) clears old `data-opencode-id` attributes in cross-origin
   frame subtrees. The top-page annotator only clears its own reachable roots; stale markers in a
   frame could otherwise shadow an id that a later turn assigned to another element.
2. `indexPage()` assigns DOM ids `1..N` as today.
3. `indexCrossOriginFrames(page, { firstId: N+1, limit, deadline, viewport })`:
   - **Roots** are frames with `window.frameElement === null` (cross-origin relative to their
     parent), whose iframe box intersects the viewport, and whose host is not the challenge host.
     Nested OOPIFs are roots too; a same-origin child of an OOPIF is reached through its root's
     frame tree, not iterated twice.
   - For each root: `context.newCDPSession(root)`, `Page.getFrameTree`, then
     `Accessibility.getFullAXTree({ frameId })` for the root and each same-process child.
   - A control is an AX node with `backendDOMNodeId` that is not ignored and has a widget role
     (`button`, `link`, `textbox`, `searchbox`, `combobox`, `listbox`, `option`, `checkbox`,
     `radio`, `switch`, `slider`, `spinbutton`, `menuitem*`, `tab`, `treeitem`), or a focusable
     `generic` element (custom `div role=button`-style widgets are usually typed; a generic with
     a tabindex is the fallback).
   - For each control: `DOM.resolveNode`, then one `Runtime.callFunctionOn` that checks
     `isConnected`, tag not `html`/`body`, style (`display`, `visibility`, `opacity`,
     `pointer-events`), open shadow root only (CSS locators cannot reach closed roots), size
     ≥ 4×4, centre inside its own frame viewport, and topmost at that point in its document. It
     also returns the tag, `type`, `autocomplete`, `href`, `disabled` and local rect.
   - Map to the top viewport: `frameContentOffset(root)` (walks `frameElement()` +
     `clientLeft/Top` + padding through every ancestor) + the child frame's offset from
     `Page.createIsolatedWorld` + the local rect. Reject points outside the top viewport or where
     `elementFromPoint` at the top is not the outermost iframe (parent-page overlay).
   - Sort candidates by top `y`, then `x`; slice to the remaining element budget; assign ids; mark
     each with `data-opencode-id` through its remote object. A failed mark drops that line.
   - Return the listed frames' `{origin, rounded bbox}` so `captureOnce` can drop their
     `## Frames not indexed` entries.
4. `captureOnce` returns `elements = [...dom, ...ax]` and the filtered `frames` to the turn.

`browse_inspect` keeps its existing top-document probe. When an id is not found there, it loops
Playwright frames, takes the first `[data-opencode-id="N"]`, runs the same extraction with
`locator.evaluate`, and adds `frameContentOffset(frame)` to the reported bbox. Same-origin
frames already work through the existing probe and are unchanged.

## Edge cases

- **No controls in the frame**: nothing is returned; the old origin line remains. The existing
  `/second` fixture frame (an `<h1>` only) is unchanged.
- **First look after a frame navigates**: markers died with the document; the new map gets new
  ids. A reloaded identical page can still diff as unchanged when only its ids moved back.
- **Same-origin child of an OOPIF**: the root's frame tree includes it; it gets an entry once,
  and its offset comes from its own isolated world. A nested cross-origin child is its own root,
  so it is counted separately and never duplicated.
- **Nested same-origin child inside a cross-origin frame that scrolls out of view**: its mapped
  centre leaves the root's box, the top hit is no longer the iframe, and it is omitted.
- **iframes with `sandbox` (opaque origin)**: `frameElement` is null; they are indexed through
  the same path. Frames whose URL origin is `null` simply cannot be matched back to the
  annotator's frame line, which then stays (harmless).
- **Password / OTP**: AX may expose a one-time code in plain text and usually masks passwords
  (`••••••`); both are reduced to `[redacted]`. The raw `value` attribute is never read, only
  `type`/`autocomplete`.
- **Closed shadow root**: skipped, because Playwright's CSS locator cannot find the marker and
  the id would not be actable.
- **Capped map**: if the DOM already filled `OPENCODE_BROWSER_MAX_ELEMENTS`, no AX frame is
  queried; old markers are still cleared.
- **CDP unavailable / timeout / frame closed**: catch per root, detach the session, keep the
  frame line. No notice is added; a fallback that cannot run is not a failed turn.
- **Challenge frame**: host match skips the whole subtree, preserving the hand-off contract.
- **Parent-page overlay over the iframe**: top-level hit test rejects every control under it.
- **An overlay inside an outer cross-origin frame over a nested frame**: not detected beyond the
  element's own document; a rare case, and a click fails visibly rather than silently.

## Security

- The fallback reads only role, accessible name, AX value, `type`, `autocomplete`, `href`,
  `disabled`, and geometry from the frame. It never calls `DOM.getAttributes`; that would return
  a password's raw `value` (confirmed in a Chromium probe).
- Values go through the same `sanitizePageText` / `escapeQuote` path as DOM lines and are bounded
  to 60 characters. `href` is redacted later by `browser-session.ts` like every element.
- The `data-opencode-id` attribute is visible to the third-party frame's own scripts. That is the
  marker the annotator already writes in the top document; it is not readable by the top page
  across the origin boundary. `OPENCODE_BROWSER_AX_FALLBACK=0` opts out.
- CDP sessions are per-frame, closed in `finally`, and bounded in frames/nodes/time. Nothing is
  persisted; only the finished `ElementLine[]` is kept.
- `docs/security.md` gains a "Cross-origin accessibility fallback" section and the table row.

## Tests

- Unit (`test/ax-fallback.test.ts`), no browser:
  - `isAxControl`: widget roles, focusable generic, ignored/no backend/document/frame roles
    rejected.
  - text/value: newline flattening, 60-char ellipsis, non-string values empty, password/cc/otp
    redacted only when non-empty, ordinary values kept.
  - `axElementLine`: tag/role/label/value, href only on `<a>`, disabled flag, `inFrame`,
    `selectorFallback`.
  - `withoutIndexedFrames`: same origin + rounded box removed once; different bbox or origin
    kept; duplicate origins remove only as many entries as indexed.
  - `isChallengeFrameUrl` and config default/`0` parsing.
- E2E (`test/ax-fallback.e2e.test.ts`), two local origins (different ports):
  - parent button + cross-origin iframe with Pay/Email/password/OTP/disabled/off-screen
    controls → AX lines numbered after the DOM lines, values/redaction, disabled marker, frame
    line gone, off-screen control absent, no raw password/OTP text.
  - click and type by AX id → child's `postMessage` reaches the parent and the next map shows the
    typed value.
  - `browse_inspect` on an AX id → tag/text/redacted value, no secret.
  - same-origin iframe control appears once (not duplicated by the fallback).
  - a second browser with `axFallback: false` → the frame line is back and the child controls are
    absent.
  - challenge-host frame URL is skipped (unit predicate) and the existing
    `challenge.e2e.test.ts` still passes.
- Existing suites: `frames.e2e.test.ts` (`/second` has no controls), `annotator.e2e.test.ts`,
  `redaction.e2e.test.ts`, `turn-loop.test.ts` must stay green.

## Steps

1. `config.ts`: `axFallback: envBool("OPENCODE_BROWSER_AX_FALLBACK", true)`; README table row.
2. `core/challenge.ts`: export `TURNSTILE_HOST` and `isChallengeFrameUrl(url)`; use it in
   `visibleTurnstile`.
3. New `core/ax-fallback.ts`: role set, text/value/line helpers, `frameContentOffset`,
   `isChallengeFrameUrl` re-export, `clearCrossOriginMarkers`, `indexCrossOriginFrames`, and
   `withoutIndexedFrames`.
4. `core/perception.ts`: optional `axFallback`/`maxElements`; clear before `indexPage`, index and
   merge after it, bound by the capture deadline.
5. `core/browser-session.ts`: pass `axFallback` and `maxElements` to `perceive`.
6. `core/inspect.ts`: locator fallback for ids not found by the existing probe.
7. `docs/security.md`, `README.md` (feature bullet, Iframes note, known limits, config row),
   `GLOSSARY.md` (AX fallback).
8. Tests as above; all targeted suites, then the full suite.

## Boundaries

- No SoM badges are painted inside cross-origin frames; a screenshot shows the widget without a
  number while the map still lists it.
- No scroll metrics for AX elements, and the scroll-container scan stays top/same-origin only.
- Elements with no accessible role (a bare clickable `div` with no tabindex/role) stay invisible.
- Closed shadow roots, canvas-only controls, and cross-origin frame text remain unindexed.
- The fallback does not diff by itself; the existing element-map diff treats the merged map as
  one map.
- No new tool: the map, `browse_act` and `browse_inspect` are the interface.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/ax-fallback.test.ts test/ax-fallback.e2e.test.ts test/frames.e2e.test.ts test/challenge.e2e.test.ts
bun test
```

Done when the type check passes, the new files are green, and the full suite shows no new
failures. Manual: on a page with a Stripe/YouTube/embedded form, call `browse_snapshot`; the
frame's controls are in the map and a click by id works. Set
`OPENCODE_BROWSER_AX_FALLBACK=0`, restart, and confirm the frame is back to an origin-only line.
