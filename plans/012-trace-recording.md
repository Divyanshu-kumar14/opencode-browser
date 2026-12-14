# 012 — On-demand Playwright trace recording (`browse_trace`)

- **Status**: DONE
- **Severity**: MEDIUM (flaky/timed-out flows are undebuggable beyond screenshots and telemetry)
- **Category**: Debugging + Robustness
- **Estimated scope**: 2 new source files (`core/tracing.ts`, `tools/trace.ts`), 4 touched (`core/errors.ts`, `core/turn.ts`, `core/browser-session.ts`, `core/session-manager.ts`, `tools/index.ts`), 2 test files, README/GLOSSARY/security — about 500 changed lines

## Problem

When a flow hangs or fails intermittently, the agent has only the element map, screenshots and
telemetry. Playwright's Trace Viewer (DOM snapshots, network, console, screenshots per action)
is not available.

## Target

New tool `browse_trace` with `action: "start" | "stop" | "status"`:

- `start` — `context.tracing.start({ screenshots: true, snapshots: true })` on this browser's
  context. One trace at a time for the whole browser: a second `start` fails clearly.
- `stop` — `context.tracing.stop({ path })` into `<screenshotDir>/traces/trace-<ts>-<rand>.zip`,
  then the file is tightened to `0600` inside the `0700` traces dir, the folder is pruned
  (24 h age, 128 MB cap, newest kept), and the result reports path, size and duration.
- `status` — whether a trace is recording (and since when) plus the saved traces on disk
  (name/date/size only).

Lifecycle guarantees:

- `BrowserSessionManager.close()` / browser reset discards any active trace without saving
  (`stop()` without a path, best-effort) and forgets it.
- **Timeout auto-save**: when a turn exceeds its deadline (`TurnTimeoutError`) while a trace is
  recording, the trace is stopped and saved (bounded wait) and the error's hint names the file,
  so the agent can hand it to the user. A failed auto-save never masks the timeout.
- Start/stop are refused while attached to the user's browser: a trace of the shared context
  would capture the user's own tabs. `status` still works.

## Public surface

- New tool `browse_trace`; new `TurnRequest` variant `kind: "trace"`.
- `TraceController` in `core/tracing.ts`, owned by `BrowserSessionManager` (`manager.traces`,
  added to the `SessionHost` pick), constructed with the traces directory (inside the
  screenshot dir), a `getContext` callback and the attach gate.
- `TurnTimeoutError` gains an optional trace path (hint changes; code/message unchanged).
- No new config/env var: retention constants live with the controller.

## Data flow

```
trace tool → turn({ kind: "trace", action })
  → browser-session.traceIntent → manager.traces.start/stop/status
  → perception runs as usual (annotate: false)
Timeout: turn() catches TurnTimeoutError from withDeadline
  → traces.stop() bounded 5 s → rethrow TurnTimeoutError(ms, path)
```

## Edge cases

- **Double start / stop with none recording**: `INVALID_INPUT` with a hint, state unchanged.
- **No browser yet / attached**: start/stop refuse with `INVALID_INPUT`.
- **`tracing.stop` failure**: the recording marker is cleared (nothing is stuck "recording"),
  the error propagates, and no partial file is reported.
- **Close/reset mid-trace**: marker dropped, Playwright-side recording discarded best-effort.
- **Retention**: pruning never deletes the trace just written; symlinks in the traces dir are
  skipped by listing and never unlinked through.

## Security / redaction impact

- Traces contain full page snapshots, network bodies and screenshots — sensitive like
  screenshots. They live in a `0700` directory as `0600` files and are age/size pruned.
- Refused in attach mode so the user's own tabs (same context) are never recorded.
- Tool output shows only the trace path, size, duration and file metadata — never trace contents.

## Tests

- Unit (`test/tracing.test.ts`): schema (action enum, execute mapping); fake-context lifecycle
  (start→status→stop writes `0600` zip in `0700` dir, double-start and stop-without-start
  errors, stop failure clears the marker, discard on reset, attach/no-context refusals);
  `pruneTraces` age/cap/keep rules; `TurnTimeoutError` hint with a trace path.
- E2E (`test/tracing.e2e.test.ts`): start, navigate + click, stop — a valid zip (`PK` magic,
  `0600`) whose path is reported; status shows recording then idle; a second start while
  recording errors; a turn that times out (separate session, 2 s deadline, slow server)
  auto-saves a trace and its error hint names the file.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/tracing.test.ts test/tracing.e2e.test.ts
bun test
```
