/**
 * Named storage-state snapshots for browse_state: the browser context's
 * cookies and per-origin localStorage, saved to owner-only files in the
 * profile's state directory and restored with `setStorageState()`.
 *
 * Safety rules:
 *  - Names are `[A-Za-z0-9][A-Za-z0-9_-]{0,63}` — no separators, dots or
 *    traversal, re-checked here beyond the tool schema, and the resolved
 *    path must stay directly inside the state directory.
 *  - The directory is `0700` (symlink refused) and files are `0600`, written
 *    through a `wx` temp file renamed over the target.
 *  - File contents are structurally validated before anything reaches the
 *    browser; corrupt, oversized or symlinked files are refused untouched.
 *  - Nothing here ever returns cookie or token values — summaries carry a
 *    name and counts only.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { InvalidInputError } from "./errors.ts";
import { ensurePrivateDir } from "./files.ts";

/** A safe snapshot name: one alnum, then up to 63 alnums, hyphens or underscores. */
export const STATE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Largest saved state accepted, in bytes (checked before reading). */
export const MAX_STATE_BYTES = 10 * 1024 * 1024;

/** The slice of Playwright's BrowserContext the manager uses. */
export interface StorageContextLike {
  storageState(): Promise<unknown>;
  setStorageState(state: unknown): Promise<void>;
}

export interface StorageStateSummary {
  readonly name: string;
  readonly cookies: number;
  readonly origins: number;
}

export interface SavedStateInfo {
  readonly name: string;
  readonly savedAtMs: number;
  readonly sizeBytes: number;
}

/** Validate a snapshot name, or throw the error the tool layer reports as INVALID_INPUT. */
export function validateStateName(name: unknown): string {
  if (typeof name !== "string" || !STATE_NAME_RE.test(name)) {
    throw new InvalidInputError(
      "browse_state: `name` must be 1-64 characters of letters, digits, hyphens and underscores, starting with a letter or digit",
      'for example "acct-work"',
    );
  }
  return name;
}

interface NormalizedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

interface NormalizedOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

interface NormalizedState {
  cookies: NormalizedCookie[];
  origins: NormalizedOrigin[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate an unknown storage-state value down to the cookie/localStorage
 * shape Playwright accepts. Every failure names `label` as corrupted.
 */
function validateState(raw: unknown, label: string): NormalizedState {
  const bad = (why: string): InvalidInputError =>
    new InvalidInputError(`${label}: ${why}`, "delete the saved state and save it again");
  if (!isRecord(raw)) throw bad("not an object");
  if (!Array.isArray(raw["cookies"]) || !Array.isArray(raw["origins"])) {
    throw bad("`cookies` and `origins` must be arrays");
  }
  const cookies: NormalizedCookie[] = (raw["cookies"] as unknown[]).map((entry, i) => {
    if (!isRecord(entry)) throw bad(`cookies[${i}] is not an object`);
    const { name, value, domain, path: cookiePath } = entry as Record<string, unknown>;
    if (
      typeof name !== "string" || name === "" ||
      typeof value !== "string" ||
      typeof domain !== "string" || domain === "" ||
      typeof cookiePath !== "string" || cookiePath === ""
    ) {
      throw bad(`cookies[${i}] needs string name, value, domain and path`);
    }
    const expires = entry["expires"];
    if (expires !== undefined && (typeof expires !== "number" || !Number.isFinite(expires))) {
      throw bad(`cookies[${i}].expires must be a number`);
    }
    const httpOnly = entry["httpOnly"];
    const secure = entry["secure"];
    if (
      (httpOnly !== undefined && typeof httpOnly !== "boolean") ||
      (secure !== undefined && typeof secure !== "boolean")
    ) {
      throw bad(`cookies[${i}].httpOnly/secure must be booleans`);
    }
    const sameSite = entry["sameSite"];
    const cookie: NormalizedCookie = {
      name,
      value,
      domain,
      path: cookiePath,
      expires: typeof expires === "number" ? expires : -1,
      httpOnly: httpOnly === true,
      secure: secure === true,
    };
    if (sameSite === "Strict" || sameSite === "Lax" || sameSite === "None") cookie.sameSite = sameSite;
    return cookie;
  });
  const origins: NormalizedOrigin[] = (raw["origins"] as unknown[]).map((entry, i) => {
    if (!isRecord(entry)) throw bad(`origins[${i}] is not an object`);
    const origin = entry["origin"];
    const localStorage = entry["localStorage"];
    if (typeof origin !== "string" || origin === "" || !Array.isArray(localStorage)) {
      throw bad(`origins[${i}] needs a string origin and a localStorage array`);
    }
    const items = (localStorage as unknown[]).map((item, j) => {
      if (!isRecord(item) || typeof item["name"] !== "string" || typeof item["value"] !== "string") {
        throw bad(`origins[${i}].localStorage[${j}] needs string name and value`);
      }
      return { name: item["name"] as string, value: item["value"] as string };
    });
    return { origin, localStorage: items };
  });
  return { cookies, origins };
}

export class StorageStateManager {
  private readonly dir: string;

  constructor(
    private readonly opts: {
      /** Directory holding `<name>.json` files (created `0700` on first save). */
      readonly dir: string;
      /** The live browser context, or null before launch. */
      readonly getContext: () => StorageContextLike | null;
      /**
       * False when attached to the user's browser: save/load would rewrite a
       * context that is not ours alone, so they are refused. List/delete of
       * our own files still work.
       */
      readonly enabled?: () => boolean;
    },
  ) {
    this.dir = path.resolve(opts.dir);
  }

  /** Snapshot the context's cookies/localStorage under `name`. Values never leave this process except to the file. */
  async save(nameRaw: string): Promise<StorageStateSummary> {
    const name = validateStateName(nameRaw);
    this.assertEnabled();
    const ctx = this.contextOrThrow("save");
    const raw = await ctx.storageState();
    let parsed: unknown = raw;
    if (typeof raw === "string") {
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new InvalidInputError("browse_state: the browser returned a malformed storage state");
      }
    }
    const state = validateState(parsed, "the browser returned a malformed storage state");
    const json = JSON.stringify(state);
    if (Buffer.byteLength(json) > MAX_STATE_BYTES) {
      throw new InvalidInputError(
        `browse_state: the storage state is over ${MAX_STATE_BYTES / (1024 * 1024)} MB and was not saved`,
      );
    }
    ensurePrivateDir(this.dir);
    const target = this.filePathFor(name);
    const tmp = path.join(this.dir, `.tmp-${name}-${crypto.randomBytes(6).toString("hex")}`);
    try {
      // wx + rename: the replacement is born 0600 and lands atomically, so a
      // planted symlink at the target name is replaced, never followed.
      fs.writeFileSync(tmp, json, { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, target);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Already renamed (or never written).
      }
    }
    return { name, cookies: state.cookies.length, origins: state.origins.length };
  }

  /** Replace the context's cookies/localStorage with the named snapshot. */
  async load(nameRaw: string): Promise<StorageStateSummary> {
    const name = validateStateName(nameRaw);
    this.assertEnabled();
    const ctx = this.contextOrThrow("load");
    const file = this.filePathFor(name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch {
      throw new InvalidInputError(
        `browse_state: no saved storage state named "${name}"`,
        "call browse_state with action \"list\" to see the saved names",
      );
    }
    const label = `browse_state: saved storage state "${name}" is corrupted`;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new InvalidInputError(`${label} (not a regular file)`, "delete it and save the state again");
    }
    if (stat.size > MAX_STATE_BYTES) {
      throw new InvalidInputError(
        `browse_state: saved storage state "${name}" is too large (${stat.size} bytes)`,
        "delete it and save the state again",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new InvalidInputError(label, "delete it and save the state again");
    }
    const state = validateState(parsed, label);
    await ctx.setStorageState(state);
    return { name, cookies: state.cookies.length, origins: state.origins.length };
  }

  /** Saved snapshots by name, from metadata only — contents are never read. */
  list(): SavedStateInfo[] {
    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(this.dir);
    } catch {
      return [];
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return [];
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: SavedStateInfo[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const name = entry.name.slice(0, -".json".length);
      if (!STATE_NAME_RE.test(name)) continue;
      try {
        const stat = fs.statSync(path.join(this.dir, entry.name));
        out.push({ name, savedAtMs: Math.round(stat.mtimeMs), sizeBytes: stat.size });
      } catch {
        // Vanished between listing and stat; skip it.
      }
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  }

  /** Remove one snapshot. Returns false when there was nothing to remove. */
  delete(nameRaw: string): boolean {
    const name = validateStateName(nameRaw);
    try {
      fs.unlinkSync(this.filePathFor(name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw error;
    }
  }

  private assertEnabled(): void {
    if (this.opts.enabled !== undefined && !this.opts.enabled()) {
      throw new InvalidInputError(
        "browse_state: storage states are unavailable while attached to your browser, because loading one would replace its cookies",
        "launch the plugin's own browser (no OPENCODE_BROWSER_CDP_URL) to use saved states",
      );
    }
  }

  private contextOrThrow(action: "save" | "load"): StorageContextLike {
    const ctx = this.opts.getContext();
    if (ctx === null) {
      throw new InvalidInputError(
        `browse_state: no browser is running yet, so there is nothing to ${action}`,
        "navigate somewhere first, then save the state",
      );
    }
    return ctx;
  }

  /** The file for a validated name; asserts it stays directly inside the state dir. */
  private filePathFor(name: string): string {
    const file = path.join(this.dir, `${name}.json`);
    if (path.dirname(path.resolve(file)) !== this.dir) {
      throw new InvalidInputError("browse_state: invalid state name");
    }
    return file;
  }
}
