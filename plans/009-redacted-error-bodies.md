# 009 — Redacted error-body inspection in `browse_network`

- **Status**: DONE
- **Severity**: MEDIUM (debugging 4xx/5xx API errors without needing `browse_eval` permission)
- **Category**: Network + Security
- **Estimated scope**: 2 touched files (`core/network-log.ts`, `tools/network.ts`), 1 type change (`core/turn.ts`), 1 test file, README/security — about 200 changed lines

## Problem

When an API call fails (4xx/5xx), the agent has no way to see the error response body without using `browse_eval` (which requires permission prompts and runs arbitrary JS). Network listings only show status codes and URLs.

## Target

Extend `browse_network` with opt-in `includeErrorBodies` (default `false`) that appends a bounded, redacted snippet of the response body for failed requests:

- Only capture bodies for `status >= 400` or failed (connection error) requests.
- Only for safe text MIME types: `application/json`, `text/plain`, `application/problem+json`.
- Cap snippets at 2 KB; redact sensitive JSON keys (`token`, `access_token`, `refresh_token`, `secret`, `password`, `authorization`, `cookie`, `api_key`, `apikey`) and bearer patterns (`Bearer ...`).
- Run `redactUrlsInText` + `sanitizePageText` on the final snippet.
- Never captures bodies for successful (2xx/3xx) requests, non-text MIME types, or when the flag is off.
- The body snippet is shown inline in the requests list, only when `includeErrorBodies=true`.

## Public surface

### New schema field on `browse_network`

```ts
includeErrorBodies: z.boolean().optional().default(false)
  .describe("Include bounded, redacted response body snippets for failed requests (4xx/5xx).")
```

### Network log change

`RequestEntry` gains an optional `bodySnippet?: string` field. Set during `requestfinished` only when status >= 400 and MIME type is safe text.

## Data flow

```
network tool → turn({ kind: "network", includeErrorBodies })
  → browser-session.networkIntent(page, request)
    → manager.network.requests(page, query)
      → RequestEntry[].filter → format each with bodySnippet when present
```

## Edge cases

- **Body too large**: cap at 2 KB; show truncated with "…" suffix.
- **Binary body** (image, zip): not text — skip body capture entirely.
- **Streaming body / no body on HEAD/DELETE**: `response.body()` may fail — swallow error, leave snippet undefined.
- **Large JSON with secrets**: redact sensitive keys recursively (top-level only, bounded).
- **URLs in bodies**: `redactUrlsInText` strips query strings and user info from any embedded URLs.

## Security / redaction

- **Only failed responses**: successful requests never have bodies captured.
- **MIME type guard**: only text/* and application/json/problem+json — no binary blobs.
- **2 KB cap**: prevents memory bloat and token cost from huge error responses.
- **Secret redaction**: top-level JSON keys like `token`, `password`, `api_key` are replaced with `"[redacted]"`. Bearer tokens (`Bearer <hex>...`) are masked to `Bearer [redacted]`.
- **URL redaction**: `redactUrlsInText` + `sanitizePageText` applied before storage.
- **Opt-in default**: `false` — normal network listings stay compact; the agent must explicitly ask.
- **Never writes to disk**: bodies live only in memory within the ring buffer.

## Tests

### Unit (`test/error-bodies.test.ts`)
- Sensitive JSON key redaction (token, password, api_key → "[redacted]").
- Bearer token masking (`Bearer abc123` → `Bearer [redacted]`).
- URL redaction in body text.
- Non-text MIME type exclusion.
- Body cap at 2 KB with truncation indicator.
- Clean HTML body ignored (not in safe MIME types).
- `RequestEntry.bodySnippet` is undefined for successful responses.

### E2E (`test/error-bodies.e2e.test.ts`)
- Navigate to a page that triggers a 404 request → browse_network shows "(none)" for requests (no body since default is false).
- With `includeErrorBodies: true`: same page's 404 shows body snippet.
- 500 JSON error response with secrets: secrets are redacted in the snippet.
- `onlyErrors: true` + `includeErrorBodies: true`: only errors have bodies, successes don't.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/error-bodies.test.ts test/error-bodies.e2e.test.ts
bun test
```
