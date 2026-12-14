/**
 * On-demand Playwright trace recording for browse_trace: one recording at a
 * time for this browser's context, saved as a zip into an owner-only folder
 * with age/size retention, like the screenshot folder.
 *
 * A trace holds full page snapshots, network traffic and screenshots — it is
 * sensitive in the same way screenshots are. Start/stop are refused while
 * attached to the user's browser, whose tabs share the context.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { InvalidInputError } from "./errors.ts";
import { ensurePrivateDir } from "./files.ts";

/** File name prefix for saved traces. */
export const TRACE_PREFIX = "trace-";
/** Default retention: delete traces older than this. */
export const TRACE_MAX_AGE_MS = 24 * 3600 * 1000;
/** Default retention: keep the traces folder at or under this many bytes. */
export const TRACE_MAX_BYTES = 128 * 1024 * 1024;

/** The slice of Playwright's BrowserContext tracing surface the controller uses. */
export interface TracingLike {
  start(options: { screenshots: boolean; snapshots: boolean }): Promise<unknown>;
  stop(options?: { path?: string }): Promise<unknown>;
}

export interface TracingContextLike {
  readonly tracing: TracingLike;
}

export interface TraceInfo {
  readonly path: string;
  readonly bytes: number;
  readonly startedAt: number;
  readonly stoppedAt: number;
  readonly durationMs: number;
}

export interface TraceStatus {
  readonly active: boolean;
  readonly startedAt: number | null;
}

export interface SavedTraceInfo {
  readonly name: string;
  readonly path: string;
  readonly savedAtMs: number;
  readonly sizeBytes: number;
}

interface ActiveTrace {
  readonly ctx: TracingContextLike;
  readonly startedAt: number;
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split("\n")[0] ?? text).slice(0, 200);
}

/**
 * Delete aged trace files, then oldest-first until the folder is within
 * `maxBytes`. The `keep` file (the one just written) is never deleted.
 * Symlinks are skipped, never followed. Returns the remaining trace bytes.
 */
export function pruneTraces(
  dir: string,
  opts: { readonly maxBytes: number; readonly maxAgeMs: number; readonly keep?: string },
): number {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const now = Date.now();
  const files: { full: string; size: number; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(TRACE_PREFIX) || !entry.name.endsWith(".zip")) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = fs.statSync(full);
      files.push({ full, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Vanished mid-scan.
    }
  }
  const unlink = (full: string): void => {
    try {
      fs.unlinkSync(full);
    } catch {
      // Already gone.
    }
  };
  let remaining = 0;
  const alive: typeof files = [];
  for (const file of files) {
    const aged = now - file.mtimeMs > opts.maxAgeMs;
    if (aged && file.full !== opts.keep) {
      unlink(file.full);
    } else {
      alive.push(file);
      remaining += file.size;
    }
  }
  if (opts.maxBytes > 0) {
    alive.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of alive) {
      if (remaining <= opts.maxBytes) break;
      if (file.full === opts.keep) continue;
      unlink(file.full);
      remaining -= file.size;
    }
  }
  return remaining;
}

export class TraceController {
  private active: ActiveTrace | null = null;

  constructor(
    private readonly opts: {
      /** Folder traces are written to (created `0700` on first stop/discard). */
      readonly dir: string;
      /** The live browser context, or null before launch. */
      readonly getContext: () => TracingContextLike | null;
      /** False while attached to the user's browser (shared context). */
      readonly enabled?: () => boolean;
      readonly maxBytes?: number;
      readonly maxAgeMs?: number;
    },
  ) {}

  /** Start recording. One trace at a time for this browser. */
  async start(): Promise<{ readonly startedAt: number }> {
    if (this.active !== null) {
      throw new InvalidInputError(
        `browse_trace: a trace is already recording (since ${new Date(this.active.startedAt).toISOString()})`,
        "stop it first with browse_trace stop",
      );
    }
    this.assertEnabled();
    const ctx = this.opts.getContext();
    if (ctx === null) {
      throw new InvalidInputError(
        "browse_trace: no browser is running yet, so there is nothing to record",
        "navigate somewhere first",
      );
    }
    try {
      await ctx.tracing.start({ screenshots: true, snapshots: true });
    } catch (error) {
      throw new InvalidInputError(`browse_trace: could not start recording (${firstLine(error)})`);
    }
    const startedAt = Date.now();
    this.active = { ctx, startedAt };
    return { startedAt };
  }

  /** Stop recording and save the trace zip (tightened to `0600`, folder pruned). */
  async stop(): Promise<TraceInfo> {
    const active = this.active;
    if (active === null) {
      throw new InvalidInputError(
        "browse_trace: no trace is recording",
        "start one with browse_trace start",
      );
    }
    // The recording ends here either way: a failed save must not leave the
    // controller stuck believing a trace is still running.
    this.active = null;
    const stoppedAt = Date.now();
    const file = path.join(
      this.opts.dir,
      `${TRACE_PREFIX}${stoppedAt}-${crypto.randomBytes(4).toString("hex")}.zip`,
    );
    try {
      ensurePrivateDir(this.opts.dir);
      await active.ctx.tracing.stop({ path: file });
    } catch (error) {
      throw new Error(`browse_trace: failed to save the trace (${firstLine(error)})`);
    }
    let bytes = 0;
    try {
      bytes = fs.statSync(file).size;
      // Playwright creates the zip with its own mode; the traces dir is 0700,
      // and the file itself becomes 0600 like every other artifact we write.
      fs.chmodSync(file, 0o600);
    } catch (error) {
      throw new Error(`browse_trace: failed to save the trace (${firstLine(error)})`);
    }
    pruneTraces(this.opts.dir, {
      maxBytes: this.opts.maxBytes ?? TRACE_MAX_BYTES,
      maxAgeMs: this.opts.maxAgeMs ?? TRACE_MAX_AGE_MS,
      keep: file,
    });
    return { path: file, bytes, startedAt: active.startedAt, stoppedAt, durationMs: stoppedAt - active.startedAt };
  }

  /** Forget any active trace without saving it (browser closing/resetting). */
  async discard(): Promise<void> {
    const active = this.active;
    if (active === null) return;
    this.active = null;
    try {
      await active.ctx.tracing.stop();
    } catch {
      // The context is going away anyway; nothing to clean up server-side.
    }
  }

  status(): TraceStatus {
    return this.active === null
      ? { active: false, startedAt: null }
      : { active: true, startedAt: this.active.startedAt };
  }

  /** Saved traces, newest first, from metadata only. */
  list(): SavedTraceInfo[] {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(this.opts.dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: SavedTraceInfo[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(TRACE_PREFIX) || !entry.name.endsWith(".zip")) continue;
      const full = path.join(this.opts.dir, entry.name);
      try {
        const stat = fs.statSync(full);
        out.push({ name: entry.name, path: full, savedAtMs: Math.round(stat.mtimeMs), sizeBytes: stat.size });
      } catch {
        // Vanished mid-scan.
      }
    }
    out.sort((a, b) => b.savedAtMs - a.savedAtMs || (a.name < b.name ? -1 : 1));
    return out;
  }

  private assertEnabled(): void {
    if (this.opts.enabled !== undefined && !this.opts.enabled()) {
      throw new InvalidInputError(
        "browse_trace: tracing is unavailable while attached to your browser, because the shared context would record your own tabs too",
        "launch the plugin's own browser (no OPENCODE_BROWSER_CDP_URL) to record traces",
      );
    }
  }
}
