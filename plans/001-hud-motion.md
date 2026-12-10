# 001 — Fix and polish the HUD's motion

- **Status**: DONE (commit c3cd1d7)
- **Commit**: 28df061
- **Severity**: HIGH (two features do not work at all: the click ripple and the cursor's first appearance)
- **Category**: Performance, Physicality & origin, Accessibility, Cohesion, Missed opportunities
- **Estimated scope**: 2 source files (`plugin/src/injected/agent-hud.ts`, `plugin/src/core/page-agent.ts` unchanged), 1 new test file, ~120 changed lines

## Problem

The HUD is the only motion in the plugin. It is injected into every page as one string in
`plugin/src/injected/agent-hud.ts`. It was measured in a headful Chromium on the committed code
(commit 28df061). Frequency tiers: the status pill, cursor and ripple run on every agent action
(hundreds per day). The Stop button is always visible while the agent works. The hand-off panel is
rare but is the moment the user must notice.

| # | Measured fact | Where |
|---|---|---|
| 1 | The click ripple is invisible. Its computed `opacity` was `0` at 30, 120, 250 and 400 ms. The base rule sets `opacity: 0` and the keyframes have only a `to` frame, so the missing `from` frame is `opacity: 0`. The rule also has no `width`/`height`, so even if visible it is a 4 px ring (border only). | `agent-hud.ts:78-79` |
| 2 | The cursor's first appearance flies in from the top-left corner. At 10 ms after the first `moveCursor(900, 500)` it was at (202, 112) with opacity 1; it reached the target at about 160 ms. | `agent-hud.ts:74-75, 183-190` |
| 3 | A hop of 860 px takes the same 160 ms as a hop of 20 px, so long hops read as a blink, not a moving pointer. | `agent-hud.ts:74` |
| 4 | The ripple plays at the moment the cursor starts moving, not when it arrives. | `plugin/src/core/action-engine.ts:144-150` (cursor, click, ripple in order) |
| 5 | The Stop button teleports: its x went from 1487 to 20 within 16 ms because the side swap changes `left`/`right`, which is not animated. | `agent-hud.ts:81, 168-174` |
| 6 | The hand-off panel appears with no entrance: `display: flex`, `opacity: 1` at 0 ms. It is the rare, important moment. | `agent-hud.ts:84-85` |
| 7 | There is no `prefers-reduced-motion` handling anywhere in the HUD. | whole file |
| 8 | The pill uses `backdrop-filter: blur(8px)`, which re-blurs whatever is beneath it whenever the page repaints, for as long as the HUD is shown. | `agent-hud.ts:70` |
| 9 | Three different easings are hand-typed (`ease`, `cubic-bezier(0.22, 1, 0.36, 1)`, `ease-out`) and no tokens exist. | `agent-hud.ts:70, 74, 78, 80` |
| 10 | The Stop button's hover scale is not gated by `(hover: hover) and (pointer: fine)` and there is no `:active` press feedback. | `agent-hud.ts:82` |

Current code, verbatim:

```js
// agent-hud.ts:78-79
".ripple { position: fixed; z-index: 2147483647; pointer-events: none; border: 2px solid rgba(59, 130, 246, 0.6); border-radius: 50%; transform: translate3d(-50%, -50%, 0) scale(0); opacity: 0; animation: ocRipple 500ms ease-out forwards; }",
"@keyframes ocRipple { to { transform: translate3d(-50%, -50%, 0) scale(2.6); opacity: 0; } }",

// agent-hud.ts:183-190
moveCursor(x, y){
  mount();
  // The cursor sits at (0, 0); the transform alone places it, so the
  // offset is applied once and the transition animates it.
  cursor.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
  cursor.classList.add("active");
  avoid(x, y);
},
```

Not verified from code, needs a recording on a real device: frame pacing during a hop on a busy
page. Step 9 adds a frame-pacing check that reports it.

## Target

All values come from the animation audit catalog. Do not approximate.

**Tokens** (first rule of the HUD CSS, line 69, extend `:host`):

```css
:host { position: fixed; top: 0; left: 0; width: 100%; height: 100%; z-index: 2147483647; pointer-events: none;
        --ease-out: cubic-bezier(0.23, 1, 0.32, 1); }
```

Use `var(--ease-out)` for every transition and animation below. No `ease`, no `ease-out` keyword.

**Pill** (replace line 70 transition; remove `backdrop-filter`; raise background opacity so it stays legible):

```css
.pill { /* …same layout… */ background: rgba(20, 20, 20, 0.88); /* no backdrop-filter */
        opacity: 0; transform: translate3d(-50%, 10px, 0);
        transition: opacity 150ms var(--ease-out), transform 150ms var(--ease-out); }
```

The label text change on every step stays instant: it happens hundreds of times a day.

**Cursor**:

```css
.cursor { /* …same… */ opacity: 0;
          transition: transform 160ms var(--ease-out), opacity 120ms var(--ease-out); }
/* remove `will-change: transform` (no pixel shift was observed; add it back only if one is seen) */
```

```js
// new state next to `let present = false;`
let lastX = 0, lastY = 0, arriveAt = 0;

moveCursor(x, y){
  mount();
  if (!cursor.classList.contains("active")) {
    // First appearance: start at the target and fade in. Never fly in from (0, 0).
    cursor.style.transition = "none";
    cursor.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
    void cursor.offsetWidth;                 // commit this position without animating it
    cursor.style.transition = "";
    cursor.classList.add("active");
    arriveAt = performance.now();
  } else {
    // Longer hops take longer: 120 ms + 0.2 ms per px, capped at 300 ms.
    const ms = Math.min(300, Math.round(120 + Math.hypot(x - lastX, y - lastY) * 0.2));
    cursor.style.transition = "transform " + ms + "ms var(--ease-out), opacity 120ms var(--ease-out)";
    cursor.style.transform = "translate3d(" + x + "px, " + y + "px, 0)";
    arriveAt = performance.now() + ms;
  }
  lastX = x; lastY = y;
  avoid(x, y);
},
```

**Ripple** (created when the cursor arrives, so it adds no latency to the real click):

```css
.ripple { position: fixed; z-index: 2147483647; pointer-events: none; width: 28px; height: 28px;
          border: 2px solid rgba(59, 130, 246, 0.7); border-radius: 50%;
          transform: translate3d(-50%, -50%, 0) scale(0.3); opacity: 0;
          animation: ocRipple 420ms var(--ease-out); }
@keyframes ocRipple {
  from { transform: translate3d(-50%, -50%, 0) scale(0.3); opacity: 0.8; }
  to   { transform: translate3d(-50%, -50%, 0) scale(1.8); opacity: 0; }
}
```

```js
showClickRipple(x, y){
  mount();
  const wait = Math.max(0, arriveAt - performance.now());   // let the cursor land first
  setTimeout(() => {
    const ripple = document.createElement("div");
    ripple.className = "ripple";
    ripple.style.left = x + "px";
    ripple.style.top = y + "px";
    shadow.appendChild(ripple);
    setTimeout(() => ripple.remove(), 500);
  }, wait);
},
```

**Stop button**: slide with the individual `translate` property instead of toggling `left`/`right`,
and let clicks pass through while it slides, because the agent's real click is dispatched right
after the swap and must not land on the Stop button.

```css
.stop { position: fixed; right: 20px; bottom: 20px; /* …same size and look… */
        translate: 0 0; scale: 1;
        transition: translate 200ms var(--ease-out), scale 140ms var(--ease-out), background 120ms ease; }
.stop.left { translate: calc(-100vw + 84px) 0; }
.stop.moving { pointer-events: none; }
@media (hover: hover) and (pointer: fine) { .stop:hover { background: #b91c1c; scale: 1.06; } }
.stop:active { scale: 0.95; }
```

```js
// in avoid(): replace `stopButton.classList.toggle("left")` with
stopButton.classList.add("moving");
stopButton.classList.toggle("left");
setTimeout(() => stopButton.classList.remove("moving"), 220);
```

Delete the `.stop.left { right: auto; left: 20px; }` rule (line 81).

**Hand-off panel** (rare and important, so it gets an entrance; keep it out of the tab order and
click path while hidden):

```css
.handoff { /* …same look… */ display: flex; visibility: hidden; opacity: 0; pointer-events: none;
           transform: translate3d(-50%, 8px, 0);
           transition: opacity 180ms var(--ease-out), transform 180ms var(--ease-out), visibility 0s linear 180ms; }
.handoff.visible { visibility: visible; opacity: 1; pointer-events: auto; transform: translate3d(-50%, 0, 0);
                   transition-delay: 0s; }
```

Delete the `.handoff.visible { display: flex; }` rule (line 85).

**Reduced motion** (fewer and gentler, not zero: keep opacity feedback, drop movement). Append last:

```css
@media (prefers-reduced-motion: reduce) {
  .pill, .handoff { transform: translate3d(-50%, 0, 0); transition: opacity 120ms linear; }
  .cursor { transition: opacity 120ms linear; }
  .ripple { display: none; }
  .pill .dot { animation: none; }
  .stop { transition: background 120ms linear; }
  .stop.left { translate: calc(-100vw + 84px) 0; }
}
```

## Repo conventions to follow

- The HUD is one template string; every CSS rule is an element of the `css` array joined with
  `"\\n"` (`agent-hud.ts:67-87`). Keep that shape, one rule per array element.
- Never use `innerHTML` in the HUD (Trusted Types pages block it): keep the DOM API, see the cursor
  SVG at `agent-hud.ts:104-120`.
- The HUD host tag is excluded from the element map (`HUD_TAG` in `plugin/src/core/som.ts`); do not
  rename classes the annotator or tests rely on: `.pill`, `.cursor`, `.ripple`, `.stop`, `.handoff`.
- Existing HUD tests to imitate: `plugin/test/hud.e2e.test.ts` (headless Chromium, init scripts via
  `pageScripts(100)`, `page.goto("data:text/html;…")`).
- Backtick or `${` inside the template string must be escaped (it is a template literal).

## Steps

1. Add the `--ease-out` token to the `:host` rule and replace every `ease`/`ease-out`/hand-typed
   curve in the HUD CSS with `var(--ease-out)` (pill, cursor, ripple, stop; keep `background 120ms ease`
   on the Stop button's colour change, which is a hover colour fade).
2. Pill: new background, remove `backdrop-filter`, new transition (Target section).
3. Cursor: new CSS, `lastX/lastY/arriveAt` state and the new `moveCursor` (Target section). Remove
   `will-change`.
4. Ripple: replace the two ripple rules and `showClickRipple` (Target section).
5. Stop button: replace CSS, delete the `.stop.left` rule, update `avoid()`.
6. Hand-off panel: replace CSS, delete the `.handoff.visible { display: flex; }` rule.
7. Append the reduced-motion block as the last CSS array element.
8. Dot pulse stays as is outside reduced motion.
9. Create `plugin/test/hud-motion.e2e.test.ts` (below) and run it red against the old HUD first:
   `cd plugin && bun test test/hud-motion.e2e.test.ts`. Expect tests 1, 3, 4, 5, 6 and 7 to fail,
   then pass after steps 1-7.

Tests to write (each samples computed style or geometry at fixed times after one call, like the
measurement used for this plan; use `hud.present(page, true)` first, serve pages over `data:` with a
real navigation so the init scripts run):

| # | Test | Assertion |
|---|---|---|
| 1 | ripple is visible | at +100 ms the `.ripple` computed opacity ≥ 0.3 and its width ≥ 24 px |
| 2 | ripple waits for the cursor | after a hop of ≥ 600 px, no `.ripple` exists at +20 ms and one exists by +arrival+60 ms |
| 3 | no fly-in | after the first `moveCursor(900, 500)`, every sample at 8, 40, 100 ms is within 2 px of (900, 500) and opacity is non-decreasing |
| 4 | distance-scaled hop | an 860 px hop is not at the target at +100 ms and is at the target by +340 ms; a 40 px hop is at the target by +200 ms |
| 5 | Stop slides, clicks pass through | at +16 ms the Stop's x is neither its start nor end value; a `page.mouse.click` at the old Stop position right after the swap hits a page button placed there (page handler fires, `stop` binding does not) |
| 6 | hand-off entrance | at 0 ms opacity < 0.2; at +250 ms opacity = 1 and `pointer-events: auto`; when cleared, visibility is `hidden` after 220 ms |
| 7 | reduced motion | with `page.emulateMedia({ reducedMotion: "reduce" })`: `.dot` animation-name is `none`, ripple `display: none`, cursor `transition-property` contains no `transform` |
| 8 | frame pacing (reports; asserts p95 ≤ 25 ms) | on a page with 400 links, run 10 alternating hops while sampling `requestAnimationFrame` deltas; log p50/p95 |

## Boundaries

- Do NOT touch `core/presence.ts`, `core/page-agent.ts` or any tool code. The HUD API
  (`updateStatus`, `moveCursor`, `showClickRipple`, `setPresent`, `hide`, `show`, `setHandoff`,
  `remount`) keeps its names and arguments.
- Do NOT make the real click wait for the cursor: the cursor and ripple are cosmetic and must add
  zero latency to an action.
- Do NOT animate the pill's label text.
- Do NOT add dependencies.
- If a line cited here no longer matches the file, STOP and report instead of improvising.

## Verification

- **Mechanical**: `cd plugin && bun run typecheck` (no errors); `bun test test/hud-motion.e2e.test.ts
  test/hud.e2e.test.ts test/bugfix.e2e.test.ts` (all pass); then the full suite
  `OPENCODE_BROWSER_E2E=1 bun test` (0 failures).
- **Feel check** (headful, `OPENCODE_BROWSER_HEADLESS=0`): run a 5-step agent task on a real site,
  then confirm:
  - the first click shows the pointer appearing at the button, not sweeping in from the corner;
  - a ripple blooms exactly when the pointer lands, not before;
  - a long hop reads as travel, a short hop as a tap;
  - the Stop button glides to the other corner and a click that arrives during the glide reaches the
    page, not the Stop button;
  - the hand-off panel rises in; in DevTools Animations at 10% speed, no property other than
    `opacity`, `transform`, `translate`, `scale` animates (no layout or paint properties);
  - with the OS "reduce motion" setting on, nothing travels or pulses, and feedback remains.
- **Done when**: tests 1-8 pass, the full suite passes, and the frame-pacing p95 is logged.
