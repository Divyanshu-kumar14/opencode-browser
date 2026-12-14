# 010 — Scoped network mocking and fault injection (`browse_route`)

- **Status**: DONE
- **Severity**: MEDIUM (frontend QA of error/slow/offline states currently needs `browse_eval` permission or server fixtures)
- **Category**: Network + Action
- **Estimated scope**: 2 new source files (`core/routes.ts`, `tools/route.ts`), 4 touched (`core/turn.ts`, `core/browser-session.ts`, `core/session-manager.ts`, `tools/index.ts`), 2 test files, README/GLOSSARY/security — about 550 changed lines

## Problem

There is no way to make a page's API calls fail, return canned errors, or respond slowly. The agent
must either use permission-gated `browse_eval` to stub `fetch`, or cannot test error states at all.

## Target

New tool `browse_route` (namespace tool `route`):

- `action: "add"` — install one rule on the session's active owned tab:
  - `pattern` (string, ≤ 500 chars) matched against the full request URL, either as a plain
    substring (`patternType: "substring"`, default) or as a glob (`patternType: "glob"`,
    `*` = any run, `?` = one char) via a bounded linear wildcard matcher (no regex).
  - `behavior: "fulfill"` — answer with `status` (default 200), `contentType`
    (default `text/plain; charset=utf-8`), `body` (default `""`, ≤ 64 KB).
  - `behavior: "abort"` — fail the request with Playwright `errorCode`
    (allow-listed; default `failed`).
  - `behavior: "delay"` — wait `delayMs` (0–10 000 ms), then let the request continue.
  - At most 20 rules per tab. Newest matching rule wins.
- `action: "list"` — show the tab's rules (ids, pattern, behavior summary). Bodies are never
  echoed; patterns are flattened and capped.
- `action: "clear"` — remove one rule by `id`, or every rule on the tab when `id` is omitted.
- Rules live only in memory, only on that tab, and vanish when the tab closes, the browser
  resets, or the tab's rules are cleared (`page.unroute`).

One catch-all handler per tab (`page.route("**/*", …)`) dispatches to the tab's rules, so rules
can be added/removed without re-registering with Playwright.

## SiteGuard precedence (verified against Playwright docs)

Playwright runs route handlers in **reverse registration order** (last registered first), and
`route.fallback()` invokes the next matching handler. `SiteGuard` registers its handler when a
tab is owned; this feature registers later, so the mock handler runs **first**. Therefore, before
applying any rule, the handler checks `SiteGuard.reasonFor(url)` for navigation requests: a
blocked navigation is handed straight to `route.fallback()` (SiteGuard answers the blocked page)
and is never fulfilled, aborted, delayed or continued by a mock rule. Non-matching requests and
delayed requests also end in `route.fallback()`, never `route.continue()`, so SiteGuard always
gets its turn.

## Public surface

- New tool `browse_route` (`tools/route.ts`), registered in `tools/index.ts`.
- New `TurnRequest` variant `kind: "route"` in `core/turn.ts`; `networkIntent`-style intent in
  `core/browser-session.ts` (`annotate: false`, notice lists the rules, metadata carries counts).
- New `RouteManager` in `core/routes.ts`, owned by `BrowserSessionManager` (`manager.routes`),
  added to the `SessionHost` pick. The manager injects `sites.reasonFor` as the guard callback.
- No new config flag or env var: mocking is per-call opt-in by using the tool.

## Data flow

```
route tool (add/list/clear)
  → turn({ kind: "route", … })
  → browser-session.routeIntent(page, request, sessionId)
      owner check: tabs.ownerOf(page) === sessionId, else InvalidInputError
      add:   manager.routes.add(page, rule)   → RouteManager registers catch-all once
      list:  manager.routes.list(page)
      clear: manager.routes.clear(page, id?)
  → perception still runs (screenshot per `screenshot` field) → formatTurn
Request time:
  page.route("**/*") handler → guard check (navigation) → newest matching rule
    → fulfill / abort / sleep+fallback → fallback when nothing matches
```

## Edge cases

- **Tab closed / browser reset**: `RouteManager` drops a tab's entry on its `close` event and
  `clearAll()` runs from `resetBrowserState()`; `unroute` failures are swallowed.
- **Another session / user tab**: rules are keyed by `Page` object and the intent refuses a page
  the session does not own; `ensureActivePage(sessionId)` never returns a user tab.
- **Rule cap / oversized body / long delay**: rejected with `InvalidInputError` before touching
  the page (schema caps plus manager re-validation).
- **Handler errors** (page closed mid-request, route already handled): caught per-request; the
  handler never throws into Playwright.
- **Delay on a navigation the guard allows**: sleeps, then `fallback()` — the real load proceeds,
  still through SiteGuard.

## Security / redaction impact

- Only the calling session's active owned tab is ever routed; user tabs and other sessions' tabs
  are unreachable (owner check + per-`Page` keying).
- SiteGuard cannot be bypassed for navigations (see precedence above); subresources keep
  SiteGuard's existing "not filtered" semantics, which is what mocking needs.
- `list` never prints fulfill bodies (agent-supplied data, but pointless to echo) and flattens/
  caps patterns before printing; URLs in patterns are page/agent data, never instructions.
- Bounded everything: 20 rules/tab, 500-char patterns, 64 KB bodies, 10 s delays, in-memory only.

## Tests

- Unit (`test/routes.test.ts`): schema validation (add needs pattern+behavior, per-behavior
  fields, clear/list shapes); matcher (substring, glob `*`/`?`, anchoring, bounded inputs);
  manager lifecycle with a fake page (catch-all registered once/unrouted on last clear, newest
  wins, fulfill/abort/delay dispatch, SiteGuard-blocked navigation falls back untouched,
  invalid rule rejection, cap enforcement, close/reset cleanup).
- E2E (`test/routes.e2e.test.ts`): fulfill a 500 JSON response and read it in the page; abort a
  fetch and observe the failure; delay a response and measure elapsed time; list/clear round-trip
  (mock stops applying after clear); with `denyOrigins` set, a fulfilled-rule navigation to the
  denied host still lands on the blocked page; a second session's tab is unaffected.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/routes.test.ts test/routes.e2e.test.ts
bun test
```
