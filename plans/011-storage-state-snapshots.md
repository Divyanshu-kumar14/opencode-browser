# 011 — Named auth state snapshots (`browse_state`)

- **Status**: DONE
- **Severity**: MEDIUM (switching test accounts or resetting auth currently means manual re-login)
- **Category**: State + Security
- **Estimated scope**: 2 new source files (`core/storage-state.ts`, `tools/state.ts`), 4 touched (`core/turn.ts`, `core/browser-session.ts`, `core/session-manager.ts`, `tools/index.ts`), 2 test files, README/GLOSSARY/security — about 450 changed lines

## Problem

There is no way to preserve a logged-in session (cookies + localStorage) under a name and restore
it later. Agents testing multiple accounts must re-login manually each time.

## Target

New tool `browse_state` with `action: "save" | "load" | "list" | "delete"`:

- `save` — snapshot `context.storageState()` (cookies + per-origin localStorage; no passkeys,
  IndexedDB or OPFS) to `<profileDir>/state/<name>.json`.
- `load` — validate the file, then `context.setStorageState(state)`, which replaces the
  context's cookies/localStorage (verified in Playwright 1.65.1 docs/types).
- `list` — names with save time and size only. Never contents.
- `delete` — remove one named file (`id`-less `delete` still needs a `name`; there is no
  delete-all).
- Names are global to this browser profile (one shared context): every session using this
  browser can list/load them, and loading changes cookies/localStorage for every agent tab.
  This is documented, not hidden.

## Public surface

- New tool `browse_state`; new `TurnRequest` variant `kind: "state"`; `stateIntent` in
  `browser-session.ts` (`annotate: false`, counts-only notices, metadata carries name/counts).
- New `StorageStateManager` in `core/storage-state.ts`, owned by `BrowserSessionManager`
  (`manager.states`, added to the `SessionHost` pick), constructed with the state directory
  (`<profileDir>/state`) and a `getContext` callback.
- No new config/env var.

## Rules

- **Names**: `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` — enforced in the zod schema and again in the
  manager. The resolved file path must stay directly inside the state directory.
- **Files**: directory `0700` via `ensurePrivateDir` (refuses a symlink dir), files written
  `0600` (`wx` temp file + rename over the target, so re-saving never follows a planted
  symlink and never leaves a world-readable window). Loads refuse symlinked or non-regular
  files and anything over 10 MB.
- **Contents**: the parsed state is structurally validated before use (cookie/origin shapes);
  corruption fails with `INVALID_INPUT` and `setStorageState` is never called. Tool output
  carries only the name and cookie/origin counts — never values.
- **Attach mode**: save/load are refused when attached to the user's browser
  (`manager.attached`), because `setStorageState` would rewrite the shared context's cookies.
  List/delete of our own profile files still work.

## Data flow

```
state tool → turn({ kind: "state", action, name })
  → browser-session.stateIntent(page, request)
      save:   manager.states.save(name)   → ctx.storageState() → validate → write 0600
      load:   manager.states.load(name)   → read+validate → ctx.setStorageState(state)
      list:   manager.states.list()       → stat-only entries
      delete: manager.states.delete(name) → unlink, boolean
  → perception still runs → formatTurn (notice shows counts/names/sizes only)
```

## Edge cases

- **No browser yet / attached**: save/load fail cleanly with `INVALID_INPUT`.
- **Missing name**: load/delete report it (load is an error; delete replies "no saved state").
- **Re-save same name**: atomically replaced via rename; still `0600`.
- **Oversized/corrupt file** (hand-edited): rejected before touching the context.
- **State dir absent**: `list` is empty, `delete` is false, `save` creates it `0700`.

## Security / redaction impact

- Cookie and token values never appear in any tool output; lists show name/date/size only.
- Files hold live credentials: `0700` dir + `0600` files, inside the owner-only profile dir.
- Name validation makes path traversal impossible (no separators, no dots, no leading `-`/`_`).
- Shared-context semantics are stated in the tool description and `docs/security.md`:
  loading a state replaces auth for every agent tab in this browser process.

## Tests

- Unit (`test/storage-state.test.ts`): name validation table; schema rules (save/load/delete
  need a name, list does not); fake-context save→load round-trip; `0600`/`0700` modes;
  re-save overwrite; missing/corrupt/oversized/symlink load refusals (context untouched);
  traversal attempts create nothing outside the dir; disabled (attach) save/load refusal;
  tool `execute` mapping through a fake session.
- E2E (`test/storage-state.e2e.test.ts`): set a cookie + localStorage value, save as `acct-a`;
  clear both and verify gone; load and verify restored. Save `acct-b` with different values,
  switch back and forth. List shows names but never the secret values; delete removes;
  loading a missing name errors; invalid name errors.

## Verification

```sh
cd plugin
bun run typecheck
bun test test/storage-state.test.ts test/storage-state.e2e.test.ts
bun test
```
