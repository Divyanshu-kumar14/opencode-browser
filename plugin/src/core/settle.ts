/**
 * Deterministic post-action settling.
 *
 * `waitForSettled(page)` returns once the page has stopped reacting to the
 * action. It waits for ALL of these at once, polling every 25 ms:
 *   1. 50 ms, so synchronous click/input handlers can start their work;
 *   2. no mutable request (fetch / xhr / document) in flight, and the network
 *      quiet for a while: `quietWindowMs` (default 250 ms) if any request was
 *      seen since the action started, else only `idleWindowMs` (default 120 ms);
 *   3. the DOM quiet for a while: `quietWindowMs` if any mutation was seen
 *      since the action started, else only `idleWindowMs`;
 *   4. two animation frames, checked once at the end.
 * A page that never reacts is therefore settled in about 120 ms, while a page
 * that re-renders in steps keeps the full quiet window after its last change.
 *
 * A page that never stops changing (a ticker, a carousel) is given up on after
 * `quietWindowMs + 350` ms and reported as not settled; a request that never
 * finishes is waited for until `maxTimeoutMs` (default 2500 ms).
 *
 * Requests and mutations start *during the action*, before `waitForSettled` is
 * called. To see them, create the trackers before the action and pass them in:
 *
 *   const activity = trackNetwork(page);
 *   activity.dom = await trackDom(page);
 *   try { await execBatch(...); await waitForSettled(page, { activity }); }
 *   finally { activity.dispose(); }
 *
 * SSE, WebSocket, and analytics-ish resource types are ignored for the network
 * quiet test.
 */

import type { Page } from "playwright";
import { HUD_TAG } from "./som.ts";

export interface SettleOptions {
  readonly maxTimeoutMs?: number; // default 2500
  readonly quietWindowMs?: number; // default 250 (after a reaction)
  /** Quiet time for a page that has not reacted at all (default 120, never above quietWindowMs). */
  readonly idleWindowMs?: number;
  /** Trackers created before the action, so its requests and mutations are seen. */
  readonly activity?: NetworkActivity;
}

export interface SettleResult {
  readonly settled: boolean;
  readonly networkQuiet: boolean;
  readonly renderQuiet: boolean;
  readonly durationMs: number;
  /** URL of a main-frame navigation the server has not answered yet, if any. */
  readonly pendingNavigation: string | null;
}

/** DOM mutations since the tracker was created. */
export interface DomActivity {
  /**
   * Mutations seen and the time since the last one. A document that was
   * replaced (a navigation) or a page that does not answer counts as a
   * mutation just now, and the new document is observed from here on.
   */
  read(): Promise<{ readonly n: number; readonly sinceLastMs: number }>;
  dispose(): void;
}

/** Live view of mutable network activity for one page. */
export interface NetworkActivity {
  activeRequests(): number;
  lastActivityAt(): number;
  /** Mutable requests started since the tracker was created. */
  requestsSeen(): number;
  /** URL of a main-frame navigation request that has had no response yet, or null. */
  pendingNavigation(): string | null;
  /** Set by `trackDom` before the action; settle falls back to its own when absent. */
  dom?: DomActivity;
  dispose(): void;
}

const DEFAULT_IDLE_WINDOW_MS = 120;
const MIN_WAIT_MS = 50;
const POLL_MS = 25;
/** Longest one page call may take inside the settle loop. */
const CALL_BOUND_MS = 300;
const MUTABLE_RESOURCE_TYPES = new Set(["fetch", "xhr", "document"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `promise`'s value, or null when it has not settled within `ms`. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function resourceTypeOf(value: {
  resourceType?: () => string;
  request?: () => { resourceType(): string } | null;
}): string | undefined {
  if (value.request) {
    const req = value.request();
    return req?.resourceType();
  }
  return value.resourceType?.();
}

/**
 * Start tracking requests now. Call this **before** the action so a fetch
 * started by the click handler is counted; a tracker created after the action
 * can only see later requests.
 */
export function trackNetwork(page: Page): NetworkActivity {
  let active = 0;
  let seen = 0;
  let last = Date.now();
  // Main-frame navigation requests that have had no response yet.
  const navigations = new Map<object, string>();

  const onRequest = (req: {
    resourceType(): string;
    url?: () => string;
    isNavigationRequest?: () => boolean;
    frame?: () => unknown;
  }): void => {
    if (!MUTABLE_RESOURCE_TYPES.has(req.resourceType())) return;
    active += 1;
    seen += 1;
    last = Date.now();
    if (req.resourceType() === "document") {
      const mainFrame =
        typeof req.isNavigationRequest !== "function" ||
        (req.isNavigationRequest() && typeof req.frame === "function" && req.frame() === page.mainFrame());
      if (mainFrame) navigations.set(req, typeof req.url === "function" ? req.url() : "");
    }
  };
  const onDone = (ev: {
    resourceType?: () => string;
    request?: () => { resourceType(): string } | null;
  }): void => {
    const rt = resourceTypeOf(ev);
    navigations.delete(typeof ev.request === "function" ? (ev.request() ?? ev) : ev);
    if (rt === undefined || !MUTABLE_RESOURCE_TYPES.has(rt)) return;
    active = Math.max(0, active - 1);
    if (active === 0) last = Date.now();
  };

  page.on("request", onRequest as never);
  page.on("response", onDone as never);
  page.on("requestfailed", onDone as never);

  const activity: NetworkActivity = {
    activeRequests: () => active,
    lastActivityAt: () => last,
    requestsSeen: () => seen,
    pendingNavigation: () => navigations.values().next().value ?? null,
    dispose: () => {
      page.off("request", onRequest as never);
      page.off("response", onDone as never);
      page.off("requestfailed", onDone as never);
      activity.dom?.dispose();
    },
  };
  return activity;
}

/**
 * Start counting DOM mutations now (the agent's own HUD is ignored). Call this
 * **before** the action. The page calls are bounded, so a tab with a pending
 * navigation, which cannot run page scripts, cannot stall it: it then reports
 * "mutated just now", which keeps the full quiet window.
 */
export async function trackDom(page: Page): Promise<DomActivity> {
  // Page-side code is serialized, so each function is fully self-contained.
  const install = (hudTag: string): void => {
    const g = globalThis as unknown as Record<string, any>;
    const root = g.document && g.document.documentElement;
    if (!root) return;
    if (g.__ocDom && g.__ocDom.observer) g.__ocDom.observer.disconnect();
    const state: { n: number; last: number; observer: any } = {
      n: 0,
      last: performance.now(),
      observer: null,
    };
    state.observer = new g.MutationObserver((records: { target: unknown }[]) => {
      const hud = g.document.querySelector(hudTag);
      for (const record of records) {
        if (hud && (record.target === hud || (hud.contains && hud.contains(record.target as never)))) continue;
        state.n += 1;
        state.last = performance.now();
        return;
      }
    });
    state.observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    g.__ocDom = state;
  };
  const read = (): { n: number; sinceLastMs: number } | null => {
    const g = globalThis as unknown as Record<string, any>;
    const state = g.__ocDom;
    return state ? { n: state.n, sinceLastMs: performance.now() - state.last } : null;
  };

  const installed = await within(page.evaluate(install, HUD_TAG).then(() => true, () => false), 500);
  // `reacted` stays set once a replaced document was seen: it is a reaction.
  let reacted = installed !== true;
  let disposed = false;

  return {
    read: async () => {
      const state = disposed ? null : await within(page.evaluate(read).catch(() => null), CALL_BOUND_MS);
      if (state) return { n: reacted ? Math.max(state.n, 1) : state.n, sinceLastMs: state.sinceLastMs };
      // The document was replaced, or the page did not answer: a reaction just now.
      reacted = true;
      if (!disposed) await within(page.evaluate(install, HUD_TAG).catch(() => undefined), CALL_BOUND_MS);
      return { n: 1, sinceLastMs: 0 };
    },
    dispose: () => {
      disposed = true;
      void page
        .evaluate(() => {
          const g = globalThis as unknown as Record<string, any>;
          if (g.__ocDom && g.__ocDom.observer) g.__ocDom.observer.disconnect();
          delete g.__ocDom;
        })
        .catch(() => undefined);
    },
  };
}

/** Two animation frames have passed (false when the page cannot answer). */
function twoFrames(page: Page): Promise<boolean> {
  return page
    .evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const w = globalThis as unknown as Record<string, any>;
          let frames = 0;
          const tick = (): void => {
            frames += 1;
            if (frames >= 2) resolve(true);
            else w.requestAnimationFrame(tick);
          };
          w.requestAnimationFrame(tick);
        }),
    )
    .catch(() => false);
}

export async function waitForSettled(
  page: Page,
  options: SettleOptions = {},
): Promise<SettleResult> {
  const maxTimeoutMs = options.maxTimeoutMs ?? 2500;
  const quietWindowMs = options.quietWindowMs ?? 250;
  const idleWindowMs = Math.min(options.idleWindowMs ?? DEFAULT_IDLE_WINDOW_MS, quietWindowMs);
  const start = Date.now();

  // Callers that ran an action pass trackers created before it. Standalone
  // callers start their own; they cannot see what is already in flight.
  const ownNetwork = options.activity === undefined ? trackNetwork(page) : null;
  const activity = options.activity ?? ownNetwork!;
  const ownDom = activity.dom === undefined ? await trackDom(page) : null;
  const dom = activity.dom ?? ownDom!;
  const hardDeadline = start + maxTimeoutMs;
  // When only the DOM keeps changing, stop waiting for it after this long.
  const busyDeadline = start + quietWindowMs + 350;

  try {
    await sleep(MIN_WAIT_MS);

    let networkQuiet = false;
    let domQuiet = false;
    for (; ;) {
      const now = Date.now();
      // After a reaction the quiet time runs from its last request or mutation.
      // A page that has not reacted must stay quiet for the idle window after
      // the action ended: the trackers started before the action, which can
      // take longer than the window.
      const reactedNetwork = activity.requestsSeen() > 0;
      const netQuietFor = reactedNetwork ? now - activity.lastActivityAt() : now - start;
      networkQuiet = activity.activeRequests() === 0 && netQuietFor >= (reactedNetwork ? quietWindowMs : idleWindowMs);
      const seen = await dom.read();
      const domQuietFor = seen.n > 0 ? seen.sinceLastMs : Math.min(seen.sinceLastMs, now - start);
      domQuiet = domQuietFor >= (seen.n > 0 ? quietWindowMs : idleWindowMs);
      if (networkQuiet && domQuiet) break;
      if (now >= hardDeadline) break;
      if (networkQuiet && now >= busyDeadline) break;
      await sleep(POLL_MS);
    }

    // A navigation can destroy the context mid-evaluate; that only means the
    // render state is unknown, never that the completed action failed. A page
    // whose animation frames never fire (stubbed, hidden) cannot wedge settle.
    const frames = await Promise.race([twoFrames(page), sleep(CALL_BOUND_MS).then(() => false)]);
    const renderQuiet = domQuiet && frames;

    return {
      settled: networkQuiet && renderQuiet,
      networkQuiet,
      renderQuiet,
      durationMs: Date.now() - start,
      pendingNavigation: activity.pendingNavigation(),
    };
  } finally {
    ownNetwork?.dispose();
    ownDom?.dispose();
  }
}
