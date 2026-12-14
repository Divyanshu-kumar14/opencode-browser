# Security model

This is a local automation tool, not a sandbox: it drives a real Chromium with a
real, persistent profile. The goal is that *another local user*, *a hostile
page*, or *a mistaken agent* cannot escalate beyond what the user could do by
hand.

Everything below applies to the plugin in `plugin/src`, the Playwright engine
that OpenCode loads. The earlier Rust daemon design is kept at the git tag
`rust-daemon-archive`.

## Active plugin (`plugin/src`)

| Boundary | Enforced where | Mechanism |
|---|---|---|
| Agent → navigation | `core/url-policy.ts`, `core/browser-session.ts` | scheme allowlist on `browse_navigate goto` |
| Agent → page JS | `tools/evaluate.ts`, `index.ts` | `browser_eval` permission prompt, eval timeout |
| Page → agent | `injected/dom-annotator.ts`, `core/ax-fallback.ts`, `core/telemetry.ts` | sensitive-input and URL redaction; scroll geometry is numbers only; page text is data, never instructions |
| Local user → screenshots | `core/perception.ts` | owner-only directory and files |
| Pixel-change detection | `core/crop.ts` | before/after screenshots are memory-only buffers; no temp files written to disk; comparison is capped at 500 ms with a 2 000 ms screenshot timeout |
| Error body snippets | `core/error-body.ts` | only captured for status >= 400 and text-safe MIME types; bodies capped at 2 KB; sensitive JSON keys (token, password, api_key, etc.) replaced with "[redacted]"; bearer tokens masked; URLs redacted; opt-in default `0` |
| Agent → disk (uploads) | `core/files.ts` | only regular files inside `OPENCODE_BROWSER_UPLOAD_DIR` or the download folder, resolved through symlinks first; 50 MB per file |
| Page → disk (downloads) | `core/files.ts` | saved to an owner-only folder (0700) as 0600 files under a single safe name |
| Agent → sites | `core/site-rules.ts`, `core/site-guard.ts` | optional allow / deny host lists on every page load in agent tabs, including clicks, redirects and popups |
| Agent → network (mocks) | `core/routes.ts`, `core/browser-session.ts` | `browse_route` rules live only on the calling session's owned tab (owner checked per turn), are capped (20/tab, 64 KB bodies, 10 s delays) and in memory only, and run after a SiteGuard check: a blocked navigation is handed to SiteGuard untouched, never fulfilled, aborted or delayed by a rule |
| Agent → auth snapshots | `core/storage-state.ts` | `browse_state` files hold live cookies/localStorage: strictly validated names (no traversal), `0700` dir / `0600` files under the profile dir, contents structurally validated and size-capped before restore, values never printed (counts and names only); save/load refused while attached to the user's browser |
| Agent → trace recording | `core/tracing.ts`, `core/browser-session.ts` | `browse_trace` zips hold full page snapshots/network/screenshots: saved `0600` inside a `0700` `traces/` folder with 24 h / 128 MB retention pruning, one recording at a time, discarded unsaved on browser close/reset; start/stop refused while attached to the user's browser so their tabs are never recorded; a timed-out turn auto-saves its trace (bounded 5 s) and names the path in the error hint |
| Session → session | `core/tab-tracker.ts`, `core/telemetry.ts` | each session sees and acts on only its own tabs and their errors; the user's tabs are never claimed, their dialogs are left for the user to answer, and their downloads are never copied |
| Page → agent session | `injected/agent-hud.ts`, `core/presence.ts` | the HUD's Stop calls a host binding that only a trusted click reaches; the HUD removes the binding global before page scripts run |

### Navigation

- `browse_navigate goto` accepts only absolute `http:`, `https:`, and `about:`
  URLs. Any other scheme (`javascript:`, `data:`, `chrome:`, `file:`, …) fails
  with `INVALID_INPUT` before the page is touched.
- `file:` URLs are allowed only with `OPENCODE_BROWSER_ALLOW_FILE_URLS=1`.
- Only `goto` is checked. Links the page follows, redirects, and `back` /
  `forward` / `reload` are not re-checked (see "Not protected").

### `browse_eval`

Running arbitrary JS in the page is the most powerful tool here: it can read
cookies visible to JS, call same-origin APIs, and post data anywhere.

- Every call asserts the host permission `browser_eval` with the page URL as
  the resource, before the expression runs. The URL in the prompt has its query
  string, fragment, and userinfo removed. A denial ends the call; the
  expression never runs.
- With no permission rules the host resolves `browser_eval` to allow, so the
  plugin registers a permission hook that turns that default into **ask**: the
  user is prompted unless they opt out with `OPENCODE_BROWSER_EVAL_PROMPT=0`.
  With the opt-out, the host's own rules decide; `deny` and `ask` rules always
  apply.
- The approval is tied to the page: if the active page changed between the
  prompt and the run, the call fails with "page changed since browse_eval was
  approved" and must be retried.
- The tool is registered with `options.permission: "browser_eval"`.
- Each eval is bounded by `OPENCODE_BROWSER_EVAL_TIMEOUT_MS` (default 30000).
  A script that blocks the renderer (`while (true) {}`) is stopped with CDP
  `Runtime.terminateExecution`; a promise that never settles is abandoned, and
  the result says the page script may still be pending.
- Known limit: whether a user's "always allow" reply survives the ask upgrade
  has not been verified in an interactive TUI session yet.

### Sensitive inputs

- The element map never carries the value of a password field or of a field
  whose `autocomplete` tokens include `cc-number`, `cc-csc`, or
  `one-time-code`. A non-empty value is shown as `value="[redacted]"`, and the
  value is never used as the element's label.
- Redaction happens inside the page, so the plaintext never crosses the CDP
  connection as part of the element map.

### Scroll geometry

- Every element map reports where the top-level viewport sits
  (`scrollY`, the maximum, and a percentage), marks indexed elements that
  scroll vertically, and lists up to six scrollable containers outside the map
  by CSS selector, label, position, and size.
- Only numbers, the computed `overflow-y`, selectors, and labels the element
  map already shows cross the CDP connection. No input values, no scroll
  offsets from closed shadow roots (unreachable), and no other page text.
- The container scan is bounded (4 000 nodes, 8 ms); the top-level line is read
  in constant time, so a huge page cannot stall perception.
- The page can replace `__opencodeSom` and return forged geometry. The host
  re-types every number to a finite value, truncates labels and selectors,
  drops containers without a selector, caps the list at six, and clamps
  position and percentage before formatting. Geometry is data, never
  instructions.

### Cross-origin iframe controls (AX fallback)

Cross-origin iframes are opaque to the page script, so their controls are read
from the browser's accessibility tree (`core/ax-fallback.ts`), on by default
with `OPENCODE_BROWSER_AX_FALLBACK=1`:

- Only visible cross-origin root frames are visited (12 per perception, 4 000
  AX nodes, 750 ms, and the remaining element budget). The Cloudflare check
  widget (`challenges.cloudflare.com`) is never visited, so the hand-off rule
  for checks still holds.
- The AX tree supplies role, accessible name and value, and the DOM probe
  supplies geometry plus only `type`, `autocomplete`, `href`, `disabled` and
  `aria-disabled`. `DOM.describeNode` / `DOM.getAttributes` are never used:
  they would return a password's raw `value` attribute.
- Password, `cc-number`, `cc-csc` and `one-time-code` values are shown as
  `value="[redacted]"`; the plaintext never crosses the CDP connection in the
  map. Values and labels are flattened and capped at 60 characters.
- To make an id actionable, the host writes `data-opencode-id="N"` into the
  third-party frame through `Runtime.callFunctionOn`. The top page cannot read
  that attribute across the origin boundary, and every perception clears old
  markers in every frame first, so a reused id cannot resolve to a stale
  element in another frame. `OPENCODE_BROWSER_AX_FALLBACK=0` disables both the
  indexing and the clearing.
- A failed CDP session, timeout, navigation or closed frame drops that frame;
  perception still returns the DOM map and the frame's origin-only line. The
  fallback never fails a turn.
- **Closed shadow roots** in the main document get the same treatment
  (`core/closed-shadow.ts`): one bounded `DOM.getDocument` detects them, the
  main frame's AX tree supplies controls, and the probe reads the same safe
  fields. No CSS locator can pierce a closed root, so perception registers
  each control's viewport center and actions land there by mouse/keyboard;
  the registry is replaced every perception and cleared when the pass does
  not run, so a reused id never resolves to a stale position. Closed
  shadows inside iframes are not covered (the cross-origin probe still
  rejects closed-root nodes there).

### Console and network telemetry

- HTTP error responses, failed requests, console message sources, and page
  error stack frames are stored with the query string, fragment, and userinfo
  removed from every URL, so tokens such as `?access_token=…` do not reach the
  transcript. Stack frames keep their `:line:col`.
- The text of a console message is page-controlled and is not parsed; a URL
  inside the message text is not redacted.
- Request bodies and headers are never captured. Response bodies are captured
  only as bounded, redacted snippets of failed (4xx/5xx) text responses when a
  call passes `includeErrorBodies` (see `core/error-body.ts`).

### Network routes (`browse_route`)

- A rule applies only to the calling session's active owned tab: rules are
  keyed by page object, and the turn refuses a page the session does not own.
  The user's tabs and other sessions' tabs are never routed.
- SiteGuard keeps precedence for navigations. Playwright runs route handlers
  last-registered-first, so the mock handler runs before SiteGuard's; for a
  navigation SiteGuard would block, the mock handler immediately calls
  `route.fallback()` and the blocked page is served as usual. A rule can
  fulfill a navigation only to a site the rules allow.
- Everything is bounded and in memory: at most 20 rules per tab, patterns of
  500 characters matched by substring or a linear glob scan (never regex),
  fulfill bodies of 64 KB, delays of at most 10 seconds. Rules vanish when
  the tab closes or the browser resets.
- `list` never prints fulfill bodies, and patterns are flattened and capped
  before printing.

### Storage states (`browse_state`)

- Snapshots live in `<profileDir>/state/<name>.json`: live credentials, so
  the directory is `0700` (a symlink there is refused) and each file is
  `0600`, written via a `wx` temp file renamed over the target.
- Names must match `[A-Za-z0-9][A-Za-z0-9_-]{0,63}` in both the tool schema
  and the manager; the resolved path is checked to stay inside the state
  directory. There is no way to address a file outside it.
- Loading validates the file's shape (and a 10 MB cap, symlink and
  regular-file checks from `lstat`) before `setStorageState()` is called; a
  corrupt file leaves the context untouched.
- One browser context is shared by every session, so a loaded state replaces
  cookies/localStorage for all agent tabs, and every session can list the
  names. That is the documented trade-off for account switching; values
  themselves are never shown to any session.
- While attached to the user's browser (`OPENCODE_BROWSER_CDP_URL`), save
  and load are refused rather than rewriting a context that is not ours.

### Traces (`browse_trace`)

- Traces are written to `traces/` inside the screenshot directory (`0700`,
  files tightened to `0600` after Playwright writes them) and pruned like
  screenshots: older than a day, or beyond 128 MB total, oldest first. The
  trace just written is never pruned.
- A trace covers the whole context — every agent tab's snapshots, requests
  and screenshots — so it is sensitive like a screenshot folder, only more
  so. Treat a trace zip as a credential-bearing artifact.
- Recording is refused while attached to the user's browser; in the plugin's
  own browser it records only agent tabs (the context holds nothing else).
- Closing or resetting the browser discards an unsaved recording. A turn
  timeout instead saves it automatically (bounded wait) and reports the
  path in the error hint, so a hung flow still leaves evidence.

### Element-map diff baseline

- With `OPENCODE_BROWSER_ELEMENT_DIFF=1`, the plugin keeps the last element map
  it showed each session (at most 64 sessions, least recently used dropped) so
  the next look at the same tab and URL can print only the changed lines.
- The baseline holds the same redacted element lines already in the transcript:
  URLs without query strings, sensitive values as `[redacted]`. It lives in
  process memory only and is never written to disk or sent anywhere.
- The comparison key contains a SHA-256 fingerprint of the raw URL, not the URL.
- A diff never leaves a stale id: an id is omitted only when the same element
  (same tag, role, label, value, href, disabled/frame state, and scroll
  position) sits at that id in the new map.

### Screenshots

- Annotated PNGs are written to `OPENCODE_BROWSER_SCREENSHOT_DIR`, default
  `$TMPDIR/opencode/browser-screenshots`. They hold full page content: treat
  them as sensitive.
- The directory is created with mode `0700`, and an existing directory owned by
  the current user is tightened to `0700`. A symlink in place of the directory
  is refused.
- Each file is created with mode `0600` and `O_CREAT|O_EXCL`, so it stays
  private even when another user owns the parent directory, and a planted file
  or symlink is never followed.
- The folder is capped at `OPENCODE_BROWSER_SCREENSHOT_MAX_MB` (default
  128 MB), oldest files first. Under heavy use a recent screenshot can be
  deleted before the 24-hour age limit; the newest file is always kept.

### Profile and sandbox

- A persistent Chromium profile under `.opencode/browser-profile` (or
  `OPENCODE_BROWSER_PROFILE_DIR`) is reused across runs. Anything you log into
  stays logged in until that directory is removed.
- Chromium sandboxing stays on unless `OPENCODE_BROWSER_NO_SANDBOX=1` or the
  process runs as root, where the sandbox cannot work.

### Not protected

- **Dialogs:** alerts and `beforeunload` are accepted and confirms/prompts
  dismissed by default (`core/dialogs.ts`), always reported, with
  `browse_dialog` able to override the next one. A page can still spin its
  main thread before any dialog fires.
- **Redirects:** only `browse_navigate goto` is scheme-checked. Clicks,
  redirects and popups are host-checked by SiteGuard only when site rules
  are set, and no scheme is re-checked after a redirect.
- **Shared context:** one browser, profile and context serve every session
  in the process. Tabs are per-session owned (`core/tab-tracker.ts`) and the
  user's tabs are never claimed, but loading a storage state or starting a
  trace changes/records the shared context for all agent tabs, and saved
  states and trace files are visible to every session. Treat anyone who can
  call `browse_*` tools as holding the profile's credentials.
- **Page content** can still attack the browser itself (standard CDP caveat),
  and JS in the page can read the profile's cookies exactly as in normal
  browsing.
