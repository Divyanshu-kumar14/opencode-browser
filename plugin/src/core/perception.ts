/**
 * Perception: re-index the page into the [1..N] element map, take a clean
 * screenshot, and drain the telemetry delta, all within one budget.
 *
 * One operation, `perceive`, owns the whole rule:
 *   - a navigation during capture is retried (up to 3 attempts) after the new
 *     document loads;
 *   - an attempt that outlives the deadline counts as a navigation race;
 *   - when the page never stabilizes, the result is "perception incomplete"
 *     with a notice instead of an error;
 *   - telemetry is drained exactly once per returned result, never by a
 *     failed attempt;
 *   - any other error propagates.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";
import type { Telemetry } from "./telemetry.ts";
import { viewportSizeOf } from "./viewport.ts";
import { cleanFrame, indexPage } from "./page-agent.ts";
import { resolveLocator } from "./action-engine.ts";
import {
  clearCrossOriginMarkers,
  indexClosedShadowControls,
  indexCrossOriginFrames,
  withoutIndexedFrames,
} from "./ax-fallback.ts";
import { clearClosedShadowTargets } from "./closed-shadow.ts";
import { ensurePrivateDir } from "./files.ts";
import type { ElementLine, ScrollState, UnindexedFrame } from "../utils/formatter.ts";

export interface Perception {
  readonly elements: readonly ElementLine[];
  /** Cross-origin frames on screen, listed by origin only. */
  readonly frames: readonly UnindexedFrame[];
  /** Top-level viewport position and nested scroll containers. */
  readonly scroll?: ScrollState;
  readonly screenshotPath: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly telemetryEvents: readonly { readonly type: string; readonly text: string }[];
  /** Set when perception is incomplete; tells the agent what to do next. */
  readonly notice: string | null;
  /** True when a crop was requested but the full page was captured instead. */
  readonly cropFallback?: boolean;
}

export interface PerceiveOptions {
  readonly telemetry: Telemetry;
  readonly screenshotDir: string;
  /** Byte cap on the screenshot folder; 0 disables it. */
  readonly screenshotMaxBytes: number;
  /** Absolute time (ms since epoch) by which perception must finish. */
  readonly deadline: number;
  /** The configured budget, quoted in the timeout notice. */
  readonly budgetMs: number;
  /** Paint SoM badges on the screenshot (default true). */
  readonly annotate?: boolean;
  readonly fullPage?: boolean;
  /** Take a screenshot (default true). `false` skips it and the HUD hide/show around it. */
  readonly screenshot?: boolean;
  /** Pages whose telemetry this perception reports (default: the perceived page). */
  readonly telemetryPages?: readonly Page[];
  /** Index cross-origin iframe controls through the accessibility tree (default true). */
  readonly axFallback?: boolean;
  /** Total element cap for the merged map; undefined keeps only the internal AX bounds. */
  readonly maxElements?: number;
  /** Crop the screenshot to a specific element (elementId or CSS selector). */
  readonly cropElement?: { readonly elementId?: number; readonly selector?: string };
}

const MAX_ATTEMPTS = 3;

/** Every screenshot file this module writes starts with this. */
const SCREENSHOT_PREFIX = "opencode-som-";

/**
 * Options for `pruneScreenshots`; every field has a default.
 */
export interface PruneScreenshotsOptions {
  /** Delete screenshots older than this (default one day). */
  readonly maxAgeMs?: number;
  /** Cap on the folder in bytes; 0 or undefined disables the byte cap. */
  readonly maxBytes?: number;
  /** Clock override for tests. */
  readonly now?: number;
  /** Absolute path that must survive (the screenshot just written). */
  readonly keep?: string;
}

/** True when a file operation failed because the path is already gone. */
function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/**
 * Delete this module's screenshots older than `maxAgeMs` from `dir`, then the
 * oldest remaining files until the folder fits `maxBytes`. They are per-turn
 * artifacts, and the temp folder is often RAM (tmpfs), so a long running
 * machine would otherwise fill it. Other files are left alone. Best-effort: a
 * file that cannot be read or removed is skipped, and one that cannot be
 * removed still counts against the cap.
 *
 * Returns the number of bytes left in the folder, so callers can keep an
 * accurate running total instead of guessing from recent writes. If the kept
 * file alone is larger than `maxBytes`, the folder stays over the cap: the
 * screenshot being returned must not be deleted to satisfy it.
 */
export function pruneScreenshots(dir: string, options: PruneScreenshotsOptions = {}): number {
  const maxAgeMs = options.maxAgeMs ?? SCREENSHOT_MAX_AGE_MS;
  const maxBytes = options.maxBytes ?? 0;
  const now = options.now ?? Date.now();
  const keep = options.keep;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  const kept: Array<{ file: string; size: number; mtimeMs: number }> = [];
  for (const name of names) {
    if (!name.startsWith(SCREENSHOT_PREFIX) || !name.endsWith(".png")) continue;
    const file = path.join(dir, name);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile()) continue;
      if (now - st.mtimeMs > maxAgeMs) {
        try {
          fs.unlinkSync(file);
          continue;
        } catch (error) {
          // Gone between listing and unlink: nothing left to count.
          if (isMissing(error)) continue;
          // Undeletable: keep it visible to the cap below.
        }
      }
      kept.push({ file, size: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  let total = 0;
  for (const file of kept) total += file.size;
  if (maxBytes <= 0 || total <= maxBytes) return total;
  // Oldest first, with the filename as a tiebreak, then keep the last one and
  // the file the caller just wrote. The newest is never deleted: a cap smaller
  // than one screenshot must not delete the screenshot being returned.
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file));
  const newest = kept[kept.length - 1];
  for (const file of kept) {
    if (total <= maxBytes) break;
    if (file === newest || file.file === keep) continue;
    try {
      fs.unlinkSync(file.file);
      total -= file.size;
    } catch (error) {
      // Deleted by someone else: it no longer occupies the folder.
      if (isMissing(error)) total -= file.size;
    }
  }
  return total;
}

export async function perceive(page: Page, opts: PerceiveOptions): Promise<Perception> {
  let lastRace: unknown = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const remaining = opts.deadline - Date.now();
    if (remaining <= 0) break;
    const capture = captureOnce(page, opts, remaining);
    capture.catch(() => undefined);
    try {
      const result = await raceDeadline(capture, remaining, () => new PerceptionTimeoutError(opts.budgetMs));
      return { ...result, telemetryEvents: drain(opts.telemetry, opts.telemetryPages ?? [page]), notice: null };
    } catch (error) {
      if (!isNavigationRace(error)) throw error;
      lastRace = error;
      const left = opts.deadline - Date.now();
      if (left <= 0) break;
      await page.waitForLoadState("domcontentloaded", { timeout: left }).catch(() => undefined);
    }
  }
  const size = page.isClosed() ? null : await viewportSizeOf(page);
  const reason = firstLine(lastRace) ?? `perception did not finish within ${opts.budgetMs}ms`;
  return {
    elements: [],
    frames: [],
    screenshotPath: null,
    width: size?.width ?? null,
    height: size?.height ?? null,
    telemetryEvents: drain(opts.telemetry, opts.telemetryPages ?? [page]),
    notice:
      `Perception incomplete: the page navigated during capture (${reason}). ` +
      "Call browse_snapshot to observe the new page.",
  };
}

/** One capture attempt; drains nothing, so a failed attempt consumes no events. */
async function captureOnce(
  page: Page,
  opts: PerceiveOptions,
  timeoutMs: number,
): Promise<Omit<Perception, "telemetryEvents" | "notice">> {
  const axOn = opts.axFallback !== false;
  if (axOn) await clearCrossOriginMarkers(page);
  else clearClosedShadowTargets(page);
  const indexed = await indexPage(page);
  const { elements, frames, scroll } = axOn
    ? await mergeAxFallback(page, indexed, opts, timeoutMs)
    : indexed;
  if (opts.screenshot === false) {
    const size = await viewportSizeOf(page);
    return {
      elements,
      frames,
      ...(scroll === undefined ? {} : { scroll }),
      screenshotPath: null,
      width: size?.width ?? null,
      height: size?.height ?? null,
    };
  }
  // annotate:false means a clean screenshot, not no screenshot.
  let buffer: Buffer | undefined;
  let size: { width: number; height: number } | null = null;

  let cropFallback = false;
  if (opts.cropElement) {
    const { cropElement } = opts;
    try {
      let locator: ReturnType<Page["locator"]> | null = null;
      if (cropElement.elementId !== undefined) {
        // resolveLocator also searches frames, so ids the AX fallback marked
        // inside a cross-origin iframe crop correctly, not just main-frame ids.
        const resolved = await resolveLocator(page, { type: "click", elementId: cropElement.elementId });
        if (resolved !== null && (await resolved.count().catch(() => 0)) > 0) locator = resolved;
      }
      if (!locator && cropElement.selector) {
        locator = page.locator(cropElement.selector);
      }
      if (locator) {
        ({ buffer, size } = await cleanFrame(
          page,
          { annotate: opts.annotate !== false },
          async () => {
            const rawBuffer = await locator!.screenshot({ animations: "disabled", timeout: Math.max(100, Math.round(timeoutMs)) });
            size = await viewportSizeOf(page);
            return { buffer: rawBuffer, size };
          },
        ));
      }
    } catch {
      // Element not found, detached, or actionability check failed — fall through to full-page.
    }
    if (!buffer) cropFallback = true;
  }

  if (!buffer) {
    ({ buffer, size } = await cleanFrame(page, { annotate: opts.annotate !== false }, async () => ({
      buffer: await page.screenshot({
        fullPage: opts.fullPage ?? false,
        timeout: Math.max(1, Math.round(timeoutMs)),
      }),
      size: await viewportSizeOf(page),
    })));
  }
  const screenshotPath = await savePng(buffer!, opts.screenshotDir, opts.screenshotMaxBytes);
  return {
    elements,
    frames,
    ...(scroll === undefined ? {} : { scroll }),
    screenshotPath,
    width: size?.width ?? null,
    height: size?.height ?? null,
    ...(cropFallback ? { cropFallback: true } : {}),
  };
}

/** Merge AX frame controls after the DOM map; a fallback failure changes nothing. */
async function mergeAxFallback(
  page: Page,
  indexed: Awaited<ReturnType<typeof indexPage>>,
  opts: PerceiveOptions,
  timeoutMs: number,
): Promise<Awaited<ReturnType<typeof indexPage>>> {
  const viewport = await viewportSizeOf(page);
  const budget = opts.maxElements ?? Number.MAX_SAFE_INTEGER;
  let merged = indexed;
  try {
    const result = await indexCrossOriginFrames(page, {
      firstId: indexed.elements.length + 1,
      maxElements: budget,
      deadline: Date.now() + Math.max(1, timeoutMs),
      viewport,
    });
    if (result.elements.length > 0) {
      merged = {
        elements: [...indexed.elements, ...result.elements],
        frames: withoutIndexedFrames(indexed.frames, result.frames),
        ...(indexed.scroll === undefined ? {} : { scroll: indexed.scroll }),
      };
    }
  } catch {
    // Keep the DOM map; the closed-shadow pass below still runs.
  }
  try {
    const closed = await indexClosedShadowControls(page, {
      firstId: merged.elements.length + 1,
      maxElements: budget,
      deadline: Date.now() + Math.max(1, timeoutMs),
      viewport,
    });
    if (closed.elements.length > 0) {
      merged = { ...merged, elements: [...merged.elements, ...closed.elements] };
    }
  } catch {
    // Closed-shadow indexing never fails a turn.
  }
  return merged;
}

/** Delta drain: only telemetry generated since the last tool call. */
function drain(telemetry: Telemetry, pages: readonly Page[]): { readonly type: string; readonly text: string }[] {
  return telemetry.drain(pages).events.map((e) => ({ type: e.type, text: e.text }));
}

/** Raised when a capture attempt runs past its perception budget. */
class PerceptionTimeoutError extends Error {
  constructor(ms: number) {
    super(`perception did not finish within ${ms}ms`);
    this.name = "PerceptionTimeoutError";
  }
}

/**
 * True for errors caused by the document changing under an evaluate or a
 * screenshot: the page navigated or reloaded during capture.
 */
function isNavigationRace(error: unknown): boolean {
  if (error instanceof PerceptionTimeoutError) return true;
  if (!(error instanceof Error)) return false;
  const message = error.message;
  if (
    message.includes("Execution context was destroyed") ||
    message.includes("frame was detached") ||
    message.includes("Cannot find context with specified id") ||
    // A reload swapped the page's render target out from under a screenshot.
    message.includes("Not attached to an active page")
  ) {
    return true;
  }
  return error.name === "TimeoutError" && message.includes("screenshot");
}

/** Reject with `makeError()` if `promise` has not settled within `ms`. */
function raceDeadline<T>(promise: Promise<T>, ms: number, makeError: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function firstLine(error: unknown): string | null {
  if (error === null || error === undefined) return null;
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] ?? null;
}

/** Per-directory prune state: when it last ran, the bytes it left, and the
 * folder mtime it saw, which reveals writes from another process. */
const pruneStates = new Map<string, { at: number; bytes: number; dirMtimeMs: number }>();
const PRUNE_EVERY_MS = 60 * 60 * 1000;
const SCREENSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function dirMtimeMs(dir: string): number {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

async function savePng(buffer: Buffer, screenshotDir: string, maxBytes: number): Promise<string> {
  ensurePrivateDir(screenshotDir);
  const file = path.join(
    screenshotDir,
    `${SCREENSHOT_PREFIX}${Date.now()}-${crypto.randomBytes(4).toString("hex")}.png`,
  );
  const mtimeBefore = dirMtimeMs(screenshotDir);
  // 0600 and O_CREAT|O_EXCL: private even under a shared parent directory, and
  // never follows a planted file or symlink.
  fs.writeFileSync(file, buffer, { mode: 0o600, flag: "wx" });
  // The byte total for a folder is only known after a scan, so the first save
  // in this process prunes to learn it. After that the running total comes from
  // that scan plus exact writes, so within one process the folder cannot exceed
  // the cap by more than the screenshot just written. A changed folder mtime
  // means another process wrote there; rescan rather than trust the total. The
  // hourly pass still handles age expiry and the narrow race where a foreign
  // write lands between the scan and the post-write stat.
  const state = pruneStates.get(screenshotDir);
  const changedElsewhere = state !== undefined && mtimeBefore !== state.dirMtimeMs;
  if (
    !state ||
    changedElsewhere ||
    Date.now() - state.at > PRUNE_EVERY_MS ||
    (maxBytes > 0 && state.bytes + buffer.length > maxBytes)
  ) {
    const bytes = pruneScreenshots(screenshotDir, {
      maxAgeMs: SCREENSHOT_MAX_AGE_MS,
      maxBytes,
      keep: file,
    });
    pruneStates.set(screenshotDir, { at: Date.now(), bytes, dirMtimeMs: dirMtimeMs(screenshotDir) });
  } else {
    state.bytes += buffer.length;
    state.dirMtimeMs = dirMtimeMs(screenshotDir);
  }
  return file;
}
