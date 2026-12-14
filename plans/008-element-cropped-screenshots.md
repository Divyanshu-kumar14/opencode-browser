# 008 — Element-cropped screenshots and pixel-change detection

- **Status**: DONE
- **Severity**: MEDIUM (focused visual debugging of widgets/canvases without full-page noise; detecting canvas/SVG redraws that produce zero DOM mutations)
- **Category**: Perception + Action
- **Estimated scope**: 1 new source file (`core/crop.ts`), 4 touched (`tools/snapshot.ts`, `core/turn.ts`, `core/browser-session.ts`, `core/perception.ts`), 2 test files, README — about 300 changed lines

## Problem

When an agent needs to visually inspect a specific widget (a chart, canvas game, SVG diagram) the full-page screenshot is noisy and token-heavy. There is no way to get a tight crop of a single element.

Additionally, some DOM changes are purely visual — canvas redraws, CSS-only transitions, animated SVGs — that produce zero DOM mutations but change what the agent sees. Without a pixel check the agent thinks nothing happened and wastes turns re-acting.

## Target

### Element cropping on `browse_snapshot`

Extend the snapshot tool with optional `crop.elementId` or `crop.selector`. When set:

- The element locator is resolved through `resolveLocator` (supports `[data-opencode-id="N"]` and selector strings, including AX ids from the cross-origin fallback).
- `locator.screenshot({ animations: "disabled", timeout: 3000 })` captures a tight crop of just that element.
- The cropped PNG is saved with `savePng` (owner-only 0600), returned in the payload normally.
- `fullPage` and `crop` are mutually exclusive at the schema level.

### Pixel-change detection on `browse_interact`

When an action batch finishes and DOM mutations were zero, take a "before" screenshot captured just before the action and an "after" screenshot captured after settle:

- Both screenshots are full-page at viewport size, `animations: "disabled"`, timeout 500 ms.
- They are compared using Bun.Image (decode → resize to 160×90 → compare raw RGBA bytes) or a byte-level diff as fallback.
- A short note like `(page looks the same after action)` is added to the payload when pixels match; nothing printed when they differ (the agent already has both element maps).
- Never exceeds 500 ms total for comparison and never writes extra temp files.

## Public surface

### New schema fields on `browse_snapshot`

```ts
crop: z.object({
  elementId: z.number().optional().describe("Index into the current element map to crop."),
  selector: z.string().optional().describe("CSS selector of the element to crop."),
}).refine(d => d.elementId || d.selector, "Need one of elementId or selector")
```

`crop` and `fullPage` are mutually exclusive (zod refinement).

### Config flag (optional)

`OPENCODE_BROWSER_PIXEL_CHANGE` — default `1` (on). Set to `0` to disable pixel-change detection entirely.

## Data flow

```
snapshot tool (elementId/selector)
  → turn({ kind: "observe", crop })
  → browser-session.observeTab()
    → perception({ crop })
      → captureOnce()
        if crop: locator.screenshot() → savePng()
        else: page.screenshot() → savePng()
  → formatTurn() → { text + file attachment }

act flow (pixel-change):
  whileActing():
    beforeBuf = page.screenshot({ timeout: 500 })  // bounded, memory-only
  → execBatch()
  → settle() → trackDom.read() → n === 0?
    if pixelChange enabled && dom.n === 0:
      afterBuf = page.screenshot({ timeout: 500 })
      changed = compare(beforeBuf, afterBuf)  // resized + byte compare
      notice = "Page looks the same after action"
  → perception() (normal)
```

## Edge cases

- **Element not visible / zero boundingBox**: `locator.screenshot()` throws; fall back to full-page screenshot with a note.
- **Cross-origin element**: locator may not resolve across origin boundaries; crop falls back gracefully, the agent sees the full page instead.
- **Large elements** (full page): crop would be huge; cap resolution and let the agent use `browse_read` or coordinates if needed.
- **Before screenshot on every action**: bounded at 500 ms and memory-only — acceptable cost for a small percentage of actions where DOM mutations are zero.
- **Cursor in screenshots**: both before/after use `animations: "disabled"` which doesn't affect cursor blink; the resized comparison minimizes cursor-difference false positives.

## Security / redaction

- Cropped PNG files follow the same `0600` file and `0700` directory rules as full-page screenshots (already handled by `savePng`).
- Pixel-change detection never writes screenshots to disk — buffers stay in memory.
- No new env vars need secret handling; pixel-change config is an on/off flag.

## Tests

### Unit (`test/cropped-screenshot.test.ts`)
- Schema validation: `elementId` or `selector` required, mutual exclusion with `fullPage`.
- Pixel comparison helper (if extracted): identical images match, different images differ, resizing works, bounded time.

### E2E (`test/crop.e2e.test.ts`)
- Crop a specific element by elementId → cropped PNG is smaller than full-page and shows only that element.
- Crop by selector string works.
- Element off-screen: crop scrolls into view, captures.
- Element covered (overlay blocks): locator.screenshot returns covered state, falls back to full-page with note.
- FullPage + crop → schema error.
- Pixel-change: canvas redraw without DOM mutations shows "looks the same" when no change; shows nothing when canvas changes.
- DOM mutations present → pixel detection skipped.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/cropped-screenshot.test.ts test/crop.e2e.test.ts
bun test
```
