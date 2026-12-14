/**
 * The browser seam.
 *
 * Tools depend on `BrowserSession`, never on Playwright. The Playwright
 * adapter below owns the one closed loop every turn shares:
 *
 *   ensure page -> intent -> settle (when mutating) -> perceive + screenshot
 *   -> drain telemetry -> format -> clear HUD
 *
 * A fake adapter in `test/fake-session.ts` satisfies the same interface, so
 * handler and registry tests run without a browser.
 */

import type { Page } from "playwright";
import type { BrowserSessionManager } from "./session-manager.ts";
import { execBatch, resolveLocator, type Action } from "./action-engine.ts";
import { InvalidInputError, TurnTimeoutError } from "./errors.ts";
import { STALE_NAVIGATION_MS } from "./navigation-watch.ts";
import { resolveUploadPaths } from "./files.ts";
import * as path from "node:path";
import { hud } from "./page-agent.ts";
import { perceive } from "./perception.ts";
import { ElementDiffTracker } from "./element-diff.ts";
import { DEFAULT_SESSION } from "./tab-tracker.ts";
import { paginate, readPage } from "./read.ts";
import { waitFor } from "./wait.ts";
import { inspectElement } from "./inspect.ts";
import { waitForSettled, trackDom, trackNetwork, type NetworkActivity, type SettleResult } from "./settle.ts";
import {
  formatTurn,
  type ToolResult,
  type TurnOutcome,
  type TurnRequest,
  type TurnSnapshot,
} from "./turn.ts";
import { resolveViewport, viewportSizeOf } from "./viewport.ts";
import { checkNavigationUrl, fingerprintUrl, redactUrl } from "./url-policy.ts";
import { awaitChallenge, blockedNotice, DENIED_NOTICE, detectChallenge, HANDOFF_REASON, passedNotice } from "./challenge.ts";
import { captureScreenshot, pixelsMatch } from "./crop.ts";
import { formatRouteRule } from "./routes.ts";

/** Who is asking: the OpenCode session whose tool call this turn serves. */
export interface TurnContext {
  readonly sessionId?: string;
}

export interface BrowserSession {
  /** Run one tool turn and return the formatted result. */
  turn(request: TurnRequest, context?: TurnContext): Promise<ToolResult>;
  /** URL of the session's active tab, without launching a browser ("about:blank" if none). */
  activeUrl(context?: TurnContext): string;
}

/** What the turn loop needs from the process browser; the manager satisfies it. */
export type SessionHost = Pick<
  BrowserSessionManager,
  "ensureActivePage" | "openTabFor" | "runExclusive" | "getConfig" | "getTelemetry" | "getViewport" | "tabs" | "presence" | "dialogs" | "downloads" | "sites" | "sitesReady" | "network" | "navigation" | "routes" | "states" | "traces" | "takeIdleNotice"
>;

/** What one request kind's intent hands back to the shared turn sequence. */
interface Intent {
  readonly settle?: SettleResult;
  readonly notice?: string | null;
  readonly metadata?: Record<string, unknown>;
  /** SoM badges on the screenshot (default true). */
  readonly annotate?: boolean;
  readonly fullPage?: boolean;
  /** Crop the screenshot to a single element. */
  readonly crop?: { readonly elementId?: number; readonly selector?: string };
  /** Runs after the HUD is settled at the end of the turn (e.g. a hand-off notice). */
  readonly after?: () => Promise<void>;
  /** The outcome built from the snapshot; default is a page outcome. */
  readonly outcome?: (snapshot: TurnSnapshot, metadata: Record<string, unknown>) => TurnOutcome;
}

/** Turns made without a session (direct callers, tests) share this id. */
const UNKNOWN_SESSION = DEFAULT_SESSION;

/** Longest a whole turn may take before its session is freed. */
const TURN_DEADLINE_MS = 90_000;

/** Perception budget when the tab is still waiting for a navigation to answer. */
const PENDING_NAVIGATION_BUDGET_MS = 1000;

/** How much longer a bot check is waited for after its page already hit the load timeout. */
const LOAD_TIMEOUT_EXTRA_WAIT_MS = 5000;

export class PlaywrightBrowserSession implements BrowserSession {
  /** Tabs whose bot check was already waited out (by URL), so repeat turns report it at once. */
  private readonly challengeWaited = new WeakMap<Page, string>();
  /** Last element map each session was shown, for element-map diffs. */
  private readonly elementDiffs = new ElementDiffTracker();
  /** DOM activity snapshot captured by the most recent `withNetwork` call (for pixel-change detection). */
  private _lastDomActivity: { read: () => Promise<{ n: number }>; dispose: () => void } | null = null;
  /**
   * `perceiveTab` is the perception adapter: core/perception.ts in
   * production, a stand-in in turn-loop tests.
   */
  constructor(
    private readonly manager: SessionHost,
    private readonly perceiveTab: typeof perceive = perceive,
    private readonly options: { readonly turnDeadlineMs?: number } = {},
  ) { }

  activeUrl(context: TurnContext = {}): string {
    const page = this.manager.tabs.active(context.sessionId ?? UNKNOWN_SESSION);
    if (!page || page.isClosed()) return "about:blank";
    return page.url();
  }

  /**
   * One turn at a time: the manager's lock serializes turns so two calls
   * never interleave their intent and perception on the shared page.
   */
  turn(request: TurnRequest, context: TurnContext = {}): Promise<ToolResult> {
    const sessionId = context.sessionId ?? UNKNOWN_SESSION;
    return this.manager.runExclusive(async () => {
      try {
        return await this.withDeadline(this.runTurn(request, sessionId));
      } catch (error) {
        // A trace that was recording when this turn timed out is exactly the
        // evidence needed to debug it: save it (bounded) and say where.
        if (error instanceof TurnTimeoutError) {
          const tracePath = await this.autoSaveTrace().catch(() => null);
          if (tracePath !== null) throw new TurnTimeoutError(error.ms, tracePath);
        }
        throw error;
      }
    }, sessionId);
  }

  /** Stop and save an active trace after a turn timeout; null when none is recording or saving fails. */
  private async autoSaveTrace(): Promise<string | null> {
    try {
      const traces = this.manager.traces;
      if (traces === undefined || traces === null || !traces.status().active) return null;
      const info = await orNullAfter(traces.stop(), 5000);
      return info?.path ?? null;
    } catch {
      return null;
    }
  }

  /**
   * A turn that has not finished by its deadline frees its session: the caller
   * gets a typed error and the session's next call is not stuck behind it. The
   * abandoned turn is left to finish; its cleanup still runs. The deadline is
   * above every bound inside a turn (navigation 30 s, wait 30 s, perception 15 s).
   */
  private async withDeadline<T>(work: Promise<T>): Promise<T> {
    const ms = this.options.turnDeadlineMs ?? TURN_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TurnTimeoutError(ms)), ms);
    });
    work.catch(() => undefined); // a late failure of an abandoned turn is not unhandled
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The shared sequence every kind runs: ensure page -> intent -> pick the
   * tab to perceive -> perceive -> snapshot -> format, and clear the HUD on
   * every tab the turn touched, success or failure.
   */
  private async runTurn(request: TurnRequest, sessionId: string): Promise<ToolResult> {
    // Validate before anything is touched, so a bad URL never opens a tab.
    if (request.kind === "tabs" && request.action === "open" && request.url !== undefined) {
      this.checkUrl(request.url);
    }
    const page = await this.manager.ensureActivePage(sessionId);
    const config = this.manager.getConfig();
    let target: Page = page;
    let afterTurn: (() => Promise<void>) | undefined;
    try {
      // Site rules must be in place on this session's tabs before it acts.
      await this.manager.sitesReady();
      // The agent is using the browser: show its presence on this tab.
      await this.manager.presence.begin(sessionId, [page]);
      // A navigation the server has not answered for a while leaves the tab unable to run
      // page scripts. Cancel it (the tab shows its previous page again) and say so.
      let staleNotice: string | null = this.manager.takeIdleNotice(sessionId);
      const stale = request.kind === "navigate" ? null : this.manager.navigation.pendingFor(page, STALE_NAVIGATION_MS);
      if (stale !== null) {
        await this.manager.navigation.cancel(page);
        staleNotice = (staleNotice === null ? "" : staleNotice + "\n\n") +
          `${redactUrl(stale.url)} had not answered after ${Math.round(stale.ageMs / 1000)} s, so its load was cancelled; ` +
          "this tab shows the previous page.";
      }
      const intent = await this.intent(page, request, sessionId);

      // Perceive the tab that is active now, not the one the turn started on:
      // the intent may open or close tabs, which moves the active pointer.
      // Wait until any popup it opened knows which session it belongs to.
      await this.manager.tabs.attributed();
      await this.manager.sitesReady();
      // A tab waiting for a server cannot be read: do not spend the whole budget on it.
      const pending = intent.settle?.pendingNavigation ?? null;
      const budgetMs = pending === null ? config.perceptionTimeoutMs : Math.min(config.perceptionTimeoutMs, PENDING_NAVIGATION_BUDGET_MS);
      const deadline = Date.now() + budgetMs;
      const after = this.manager.tabs.active(sessionId);
      if (after !== page || page.isClosed()) {
        target = after && !after.isClosed() ? after : await this.manager.ensureActivePage(sessionId);
        const wait = Math.max(1, Math.min(deadline - Date.now(), config.navigationTimeoutMs));
        await target.waitForLoadState("domcontentloaded", { timeout: wait }).catch(() => undefined);
      }

      const perception = await this.perceiveTab(target, {
        telemetry: this.manager.getTelemetry(),
        screenshotDir: config.screenshotDir,
        screenshotMaxBytes: config.screenshotMaxBytes,
        // Every tab this session owns (including ones in the background), and
        // nothing else: other sessions' errors are theirs to report.
        telemetryPages: [
          ...new Set<Page>([page, target, ...this.manager.tabs.list(sessionId).map((tab) => tab.page)]),
        ],
        deadline,
        budgetMs,
        annotate: intent.annotate ?? true,
        fullPage: intent.fullPage ?? false,
        cropElement: intent.crop,
        // Reading is a text task: no screenshot unless asked for.
        screenshot: config.screenshots && (request.kind === "read" ? request.screenshot === true : request.screenshot !== false),
        axFallback: config.axFallback,
        maxElements: config.maxElements,
      });
      const touched = target === page ? [page] : [page, target];
      // A download the intent started is usually written within moments.
      await Promise.all(touched.map((tab) => this.manager.downloads.settle(tab, 3000)));
      const dialogNotes = [
        ...touched.flatMap((tab) => this.manager.dialogs.take(tab).map((note) => `Dialog: ${note}`)),
        ...touched.flatMap((tab) => this.manager.downloads.take(tab).map((note) => `Download: ${note}`)),
        ...touched.flatMap((tab) => this.manager.sites.take(tab).map((note) => `Blocked: ${note}`)),
      ].join("\n");
      const cropNote = perception.cropFallback
        ? "Crop target was not found or not capturable; showing the full page instead."
        : null;
      const notice =
        [staleNotice, intent.notice, dialogNotes, cropNote, perception.notice, pending === null ? null : pendingNotice(pending)]
          .filter((n): n is string => !!n)
          .join("\n\n") || null;
      const rawUrl = target.url();
      const tabId = this.manager.tabs.idOf(target);
      const elements = perception.elements.map((el) => (el.href ? { ...el, href: redactUrl(el.href) } : el));
      // Only a turn that prints the map moves the baseline. inspect/read/eval
      // never show it, so the next page turn still diffs against what the
      // agent last saw.
      const elementDiff =
        config.elementDiff && intent.outcome === undefined
          ? this.elementDiffs.compare(sessionId, tabId, fingerprintUrl(rawUrl), elements)
          : undefined;
      const snapshot: TurnSnapshot = {
        // URLs lose query, fragment and user info: tokens live there.
        url: redactUrl(rawUrl),
        // A tab waiting for a server cannot answer, so its title is not asked for.
        title: pending === null ? ((await orNullAfter(target.title().catch(() => ""), 1500)) ?? "") : "",
        tabId,
        elements,
        ...(elementDiff === undefined ? {} : { elementDiff }),
        ...(perception.scroll === undefined ? {} : { scroll: perception.scroll }),
        frames: perception.frames,
        screenshotPath: perception.screenshotPath,
        width: perception.width,
        height: perception.height,
        telemetry: perception.telemetryEvents,
        tabSwitch: this.manager.tabs.takeNotice(sessionId),
        settled: intent.settle?.settled,
        durationMs: intent.settle?.durationMs,
        notice,
        ...(perception.cropFallback ? { cropFallback: true } : {}),
      };
      const metadata = intent.metadata ?? {};
      afterTurn = intent.after;
      return formatTurn(intent.outcome ? intent.outcome(snapshot, metadata) : { kind: "page", snapshot, metadata });
    } finally {
      // Never leave the pill showing a stale step: "Thinking…" while the agent
      // is still working, cleared when it is not (headless, or released).
      // Perception restores the hidden HUD before this runs.
      await this.manager.presence.settle(target === page ? [page] : [page, target]);
      // A hand-off is shown last, so the end-of-turn HUD update cannot hide it.
      if (afterTurn !== undefined) await afterTurn().catch(() => undefined);
    }
  }

  /** Run one request kind's intent on `page`. */
  private intent(page: Page, request: TurnRequest, sessionId: string): Promise<Intent> {
    switch (request.kind) {
      case "tabs":
        return this.tabsIntent(page, request, sessionId);
      case "handoff":
        return this.handoffIntent(page, request, sessionId);
      case "upload":
        return this.whileActing(sessionId, () => this.uploadIntent(page, request));
      case "network":
        return this.networkIntent(page, request);
      case "route":
        return this.routeIntent(page, request, sessionId);
      case "state":
        return this.stateIntent(page, request);
      case "trace":
        return this.traceIntent(page, request);
      case "navigate":
        return this.navigateIntent(page, request).then((intent) => this.withChallenge(page, intent, sessionId));
      case "act":
        return this.actIntent(page, request.actions, sessionId).then((intent) => this.withChallenge(page, intent, sessionId));
      case "observe":
        return this.withChallenge(page, { annotate: request.annotate !== false, fullPage: request.fullPage ?? false, crop: request.crop }, sessionId, false);
      case "inspect":
        return this.inspectIntent(page, request);
      case "viewport":
        return this.viewportIntent(page, request, sessionId);
      case "read":
        return this.readIntent(page, request).then((intent) => this.withChallenge(page, intent, sessionId, false));
      case "dialog":
        return Promise.resolve(this.dialogIntent(page, request));
      case "wait":
        return this.waitIntent(page, request).then((intent) => this.withChallenge(page, intent, sessionId, false));
      case "evaluate":
        return this.whileActing(sessionId, () => this.evaluateIntent(page, request));
    }
  }

  private async navigateIntent(page: Page, request: Extract<TurnRequest, { kind: "navigate" }>): Promise<Intent> {
    let loadTimedOut = false;
    const settle = await this.withNetwork(page, async (activity) => {
      loadTimedOut = await this.navigateTolerant(page, request.action, request.url, request.waitUntil);
      return this.settle(page, activity);
    });
    return { settle, metadata: { action: request.action, ...(loadTimedOut ? { loadTimedOut: true } : {}) } };
  }

  /**
   * A tab with no opener (a noopener link, window.open from browse_eval)
   * that appears while `run` acts belongs to `sessionId`. Only actions count
   * (interact, upload, eval, each with its settle): a tab the user opens
   * during a wait, a navigation or a Cloudflare wait is theirs.
   */
  private async whileActing<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    this.manager.tabs.beginTurn(sessionId);
    try {
      return await run();
    } finally {
      this.manager.tabs.endTurn(sessionId);
    }
  }

  private async actIntent(page: Page, requested: readonly Action[], sessionId: string): Promise<Intent> {
    const actions = [...requested];
    if (actions.length === 0) {
      throw new Error("browse_interact: pass `actions` or a single `type` action");
    }
    if (actions.length > 1) await hud.status(page, `Batch: ${actions.length} actions`);
    // Capture a "before" screenshot for pixel-change detection. Memory-only, bounded.
    const config = this.manager.getConfig();
    const beforeBuf = config.pixelChange ? await captureScreenshot(page, 2000) : null;
    const { batch, settle } = await this.whileActing(sessionId, () =>
      this.withNetwork(page, async (activity) => {
        const batch = await execBatch(page, actions);
        return { batch, settle: await this.settle(page, activity) };
      }),
    );
    // Read DOM mutation count captured by withNetwork before it was disposed.
    let domMutationsZero = false;
    if (this._lastDomActivity !== null) {
      const d = await this._lastDomActivity.read();
      domMutationsZero = d.n === 0;
      this._lastDomActivity.dispose();
      this._lastDomActivity = null;
    }
    let notice = batch.message ?? undefined;
    // If zero DOM mutations, compare before/after screenshots for visual changes.
    if (config.pixelChange && beforeBuf !== null && domMutationsZero) {
      const afterBuf = await captureScreenshot(page, 500);
      if (afterBuf !== null) {
        try {
          const matched = await pixelsMatch(beforeBuf, afterBuf);
          if (matched) notice = [notice, "Page looks the same after action"].filter((s): s is string => !!s).join("\n");
        } catch { /* pixel compare failed silently */ }
      }
    }
    if (batch.staleElementId !== null) {
      await hud.status(page, `Stopped at [${batch.staleElementId}] — stale`);
    } else if (actions.length > 1) {
      await hud.status(page, `Batch complete (${batch.completed}/${actions.length})`);
    }
    return {
      settle,
      notice: notice ?? undefined,
      metadata: { stoppedAt: batch.stoppedAt, batchMessage: batch.message ?? undefined },
    };
  }

  private async inspectIntent(page: Page, request: Extract<TurnRequest, { kind: "inspect" }>): Promise<Intent> {
    const inspected = await inspectElement(page, request);
    return {
      annotate: false,
      metadata: { elementId: request.elementId, selector: request.selector, found: inspected.found },
      outcome: (snapshot, metadata) => ({
        kind: "inspect",
        snapshot,
        lines: inspected.lines,
        found: inspected.found,
        metadata,
      }),
    };
  }

  private async viewportIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "viewport" }>,
    sessionId: string,
  ): Promise<Intent> {
    // null = release the override and follow the live window again.
    const resolved = resolveViewport(request);
    const settle = await this.withNetwork(page, async (activity) => {
      // A release only resets this session's own tabs.
      const mine = this.manager.tabs.list(sessionId).map((tab) => tab.page);
      await this.manager.getViewport().apply(page, resolved, mine);
      return this.settle(page, activity);
    });
    return { settle, metadata: { viewport: resolved ?? (await viewportSizeOf(page)) } };
  }

  private async networkIntent(page: Page, request: Extract<TurnRequest, { kind: "network" }>): Promise<Intent> {
    // A just-finished error response may still be capturing its body snippet;
    // wait briefly (bounded) so the listing includes it.
    if (request.includeErrorBodies) await this.manager.network.whenIdle(page, 250);
    const query = {
      ...(request.filter === undefined ? {} : { filter: request.filter }),
      onlyErrors: request.onlyErrors,
      includeErrorBodies: request.includeErrorBodies,
      limit: request.limit,
    };
    const sections: string[] = [];
    let requestCount = 0;
    let consoleCount = 0;
    if (request.show !== "console") {
      const rows = this.manager.network.requests(page, query);
      requestCount = rows.length;
      sections.push(
        "## Requests (newest last)",
        rows.length === 0
          ? "(none)"
          : rows
              .map((e) => {
                const outcome = e.pending ? "pending" : (e.failure ?? String(e.status ?? "?"));
                const ms = e.durationMs === null ? "" : ` ${e.durationMs}ms`;
                let line = `- ${outcome} ${e.method} ${e.url} [${e.type}]${ms}`;
                if (request.includeErrorBodies && e.bodySnippet) {
                  const snippet = e.bodySnippet.split("\n").slice(0, 3).join(" ").trim();
                  if (snippet) line += `\n  Body: ${snippet}`;
                }
                return line;
              })
              .join("\n"),
      );
    }
    if (request.show !== "requests") {
      const rows = this.manager.network.console(page, query);
      consoleCount = rows.length;
      sections.push(
        "## Console (newest last)",
        rows.length === 0 ? "(none)" : rows.map((e) => `- [${e.level}] ${e.text}`).join("\n"),
      );
    }
    return {
      annotate: false,
      notice: sections.join("\n"),
      metadata: { requests: requestCount, console: consoleCount },
    };
  }

  /**
   * browse_route: install, list or remove mock rules on this session's active
   * tab. The owner check is defence in depth — `ensureActivePage` already
   * handed this turn one of the session's own tabs, never a user tab.
   */
  private async routeIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "route" }>,
    sessionId: string,
  ): Promise<Intent> {
    if (this.manager.tabs.ownerOf(page) !== sessionId) {
      throw new InvalidInputError(
        "browse_route: this tab is not owned by your session, so it cannot be routed",
        "open your own tab with browse_tabs and route that one",
      );
    }
    const routes = this.manager.routes;
    if (request.action === "add") {
      if (request.pattern === undefined || request.behavior === undefined) {
        throw new InvalidInputError("browse_route: `add` needs `pattern` and `behavior`");
      }
      const rule = await routes.add(page, {
        pattern: request.pattern,
        patternType: request.patternType ?? "substring",
        behavior: request.behavior,
        ...(request.status === undefined ? {} : { status: request.status }),
        ...(request.contentType === undefined ? {} : { contentType: request.contentType }),
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.errorCode === undefined ? {} : { errorCode: request.errorCode }),
        ...(request.delayMs === undefined ? {} : { delayMs: request.delayMs }),
      });
      return {
        annotate: false,
        notice: `Added network route on this tab:\n${formatRouteRule(rule)}`,
        metadata: { routes: routes.list(page).length, routeId: rule.id },
      };
    }
    if (request.action === "list") {
      const rules = routes.list(page);
      return {
        annotate: false,
        notice:
          rules.length === 0
            ? "No network routes on this tab."
            : `## Network routes on this tab\n${rules.map(formatRouteRule).join("\n")}`,
        metadata: { routes: rules.length },
      };
    }
    const removed = await routes.clear(page, request.id);
    return {
      annotate: false,
      notice:
        request.id === undefined
          ? `Cleared ${removed} network route${removed === 1 ? "" : "s"} from this tab.`
          : removed === 1
            ? `Removed route ${request.id} from this tab.`
            : `No route ${request.id} on this tab.`,
      metadata: { routes: routes.list(page).length },
    };
  }

  /**
   * browse_state: save/load/list/delete named auth snapshots. Notices carry
   * counts and metadata only — cookie/token values never reach the agent.
   */
  private async stateIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "state" }>,
  ): Promise<Intent> {
    void page;
    const states = this.manager.states;
    if (request.action === "list") {
      const entries = states.list();
      return {
        annotate: false,
        notice:
          entries.length === 0
            ? "No saved storage states."
            : "## Saved storage states\n" +
              entries
                .map((e) => `- ${e.name} (saved ${new Date(e.savedAtMs).toISOString().slice(0, 19).replace("T", " ")} UTC, ${formatBytes(e.sizeBytes)})`)
                .join("\n"),
        metadata: { states: entries.map((e) => e.name) },
      };
    }
    if (request.name === undefined) {
      throw new InvalidInputError("browse_state: `name` is required unless action is \"list\"");
    }
    if (request.action === "save") {
      const summary = await states.save(request.name);
      return {
        annotate: false,
        notice: `Saved storage state "${summary.name}" (${summary.cookies} cookie${summary.cookies === 1 ? "" : "s"}, ${summary.origins} origin${summary.origins === 1 ? "" : "s"}).`,
        metadata: { stateName: summary.name, cookies: summary.cookies, origins: summary.origins },
      };
    }
    if (request.action === "load") {
      const summary = await states.load(request.name);
      return {
        annotate: false,
        notice: `Loaded storage state "${summary.name}" (${summary.cookies} cookie${summary.cookies === 1 ? "" : "s"}, ${summary.origins} origin${summary.origins === 1 ? "" : "s"}); it replaced the cookies and localStorage of every agent tab.`,
        metadata: { stateName: summary.name, cookies: summary.cookies, origins: summary.origins },
      };
    }
    const removed = states.delete(request.name);
    return {
      annotate: false,
      notice: removed
        ? `Deleted saved storage state "${request.name}".`
        : `No saved storage state named "${request.name}".`,
      metadata: { stateName: request.name, deleted: removed },
    };
  }

  /**
   * browse_trace: start/stop/status for trace recording. Output carries only
   * paths, sizes and durations — never trace contents.
   */
  private async traceIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "trace" }>,
  ): Promise<Intent> {
    void page;
    const traces = this.manager.traces;
    if (request.action === "start") {
      const { startedAt } = await traces.start();
      return {
        annotate: false,
        notice: `Trace recording started (${new Date(startedAt).toISOString().slice(0, 19).replace("T", " ")} UTC). Call browse_trace stop to save it.`,
        metadata: { tracing: true, startedAt },
      };
    }
    if (request.action === "stop") {
      const info = await traces.stop();
      return {
        annotate: false,
        notice: `Trace saved to ${info.path} (${formatBytes(info.bytes)}, recorded ${formatSeconds(info.durationMs)}). Open it in the Trace Viewer with: npx playwright show-trace ${info.path}`,
        metadata: { tracing: false, tracePath: info.path, traceBytes: info.bytes, durationMs: info.durationMs },
      };
    }
    const status = traces.status();
    const saved = traces.list();
    const lines: string[] = [
      status.active
        ? `Recording since ${new Date(status.startedAt ?? 0).toISOString().slice(0, 19).replace("T", " ")} UTC.`
        : "No trace is recording.",
    ];
    if (saved.length > 0) {
      lines.push(
        "## Saved traces",
        ...saved.map(
          (t) => `- ${t.name} (saved ${new Date(t.savedAtMs).toISOString().slice(0, 19).replace("T", " ")} UTC, ${formatBytes(t.sizeBytes)})`,
        ),
      );
    }
    return {
      annotate: false,
      notice: lines.join("\n"),
      metadata: { tracing: status.active, traces: saved.map((t) => t.name) },
    };
  }

  private async uploadIntent(page: Page, request: Extract<TurnRequest, { kind: "upload" }>): Promise<Intent> {
    const config = this.manager.getConfig();
    // Refused before the page is touched when any path is outside the folders.
    const files = resolveUploadPaths(request.paths, [config.uploadDir, config.downloadDir]);
    const target = await resolveLocator(page, {
      type: "click",
      ...(request.elementId === undefined ? {} : { elementId: request.elementId }),
      ...(request.selector === undefined ? {} : { selector: request.selector }),
    });
    if (target === null) throw new InvalidInputError("browse_upload: pass `elementId` or `selector`");
    await hud.status(page, `Uploading ${files.length} file${files.length === 1 ? "" : "s"}`);
    const isFileInput = await target
      .evaluate((el) => (el as unknown as { tagName: string; type?: string }).tagName === "INPUT" &&
        String((el as unknown as { type?: string }).type).toLowerCase() === "file")
      .catch(() => false);
    const settle = await this.withNetwork(page, async (activity) => {
      if (isFileInput) {
        await target.setInputFiles(files);
      } else {
        // A button that opens the picker: answer the picker it opens.
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser", { timeout: 3000 }),
          target.click(),
        ]).catch(() => {
          throw new InvalidInputError(
            "browse_upload: the target is not a file input and clicking it opened no file picker",
            "target the <input type=file>, or the button that opens the file picker",
          );
        });
        await chooser.setFiles(files);
      }
      return this.settle(page, activity);
    });
    const names = files.map((file) => path.basename(file)).join(", ");
    return { settle, notice: `Uploaded: ${names}`, metadata: { uploaded: files.length } };
  }

  private async handoffIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "handoff" }>,
    sessionId: string,
  ): Promise<Intent> {
    return {
      notice:
        `Handed this tab to the user: ${request.reason}\n` +
        "Stop using the browser now. Tell the user what to do in this tab and to reply when they are done; " +
        "then continue on the same tab.",
      metadata: { handedOff: true },
      after: () => this.manager.presence.handOff(sessionId, page, request.reason),
    };
  }

  /**
   * The turn may have landed on a bot check (core/challenge.ts). Turns that
   * act (`mayWait`) wait for it to clear by itself, once per page and URL;
   * then, or on a turn that only looks, it is reported at once. A check that
   * does not clear hands the tab to the user; a denial is only reported.
   */
  private async withChallenge(page: Page, intent: Intent, sessionId: string, mayWait = true): Promise<Intent> {
    // A click can move the session to a popup; check the tab it is on now.
    // A tab still waiting for a server to answer cannot be probed (see PENDING_NAVIGATION_BUDGET_MS).
    if (intent.settle?.pendingNavigation) return intent;
    await this.manager.tabs.attributed();
    const active = this.manager.tabs.active(sessionId);
    const target = active && !active.isClosed() ? active : page;
    const config = this.manager.getConfig();
    const url = target.url();
    const waited = this.challengeWaited.get(target) === url;
    // A check page that already had the whole load timeout to clear gets a short extra wait.
    const fullWait = intent.metadata?.["loadTimedOut"] === true ? Math.min(config.challengeWaitMs, LOAD_TIMEOUT_EXTRA_WAIT_MS) : config.challengeWaitMs;
    const waitMs = mayWait && !waited ? fullWait : 0;
    const outcome = await awaitChallenge(target, waitMs, () => waitForSettled(target, {
      maxTimeoutMs: config.settleMaxTimeoutMs,
      quietWindowMs: config.settleQuietWindowMs,
      idleWindowMs: config.settleIdleWindowMs,
    }));
    if (outcome.kind === "none") {
      this.challengeWaited.delete(target);
      return intent;
    }
    const metadata: Record<string, unknown> = { ...(intent.metadata ?? {}), challenge: outcome.kind };
    const join = (note: string): string => [intent.notice, note].filter((n): n is string => !!n).join("\n\n");
    if (outcome.kind === "passed") {
      this.challengeWaited.delete(target);
      return { ...intent, notice: join(passedNotice(outcome.waitedMs)), metadata };
    }
    if (outcome.kind === "denied") return { ...intent, notice: join(DENIED_NOTICE), metadata };
    if (waitMs > 0) this.challengeWaited.set(target, url);
    const visible = !config.headless || this.manager.presence.enabled;
    return {
      ...intent,
      notice: join(blockedNotice(outcome.challenge, outcome.waitedMs, visible)),
      metadata: { ...metadata, challengeType: outcome.challenge, handedOff: true },
      after: async () => {
        await intent.after?.();
        await this.manager.presence.handOff(sessionId, target, HANDOFF_REASON[outcome.challenge]);
      },
    };
  }

  private async tabsIntent(
    page: Page,
    request: Extract<TurnRequest, { kind: "tabs" }>,
    sessionId: string,
  ): Promise<Intent> {
    const tabs = this.manager.tabs;
    switch (request.action) {
      case "list": {
        const active = tabs.active(sessionId);
        const lines = await Promise.all(
          tabs.list(sessionId).map(async ({ pageId, page: tab, url }) => {
            const title = (await orNullAfter(tab.title().catch(() => ""), 1500)) ?? "";
            return `${tab === active ? "*" : " "} ${pageId} ${redactUrl(url)}${title ? ` — ${title}` : ""}`;
          }),
        );
        return { notice: ["## Tabs", ...lines].join("\n"), metadata: { tabs: lines.length } };
      }
      case "open": {
        const opened = await this.manager.openTabFor(sessionId);
        // The new tab's site rules must be in place before it loads anything.
        await this.manager.sitesReady();
        if (request.url !== undefined) {
          // A new tab's load is treated like a navigation: a check page that
          // never finishes loading is handed over, not waited out twice.
          let loadTimedOut = false;
          const settle = await this.withNetwork(opened, async (activity) => {
            loadTimedOut = await this.navigateTolerant(opened, "goto", request.url, undefined);
            return this.settle(opened, activity);
          });
          return this.withChallenge(
            opened,
            {
              settle,
              metadata: { opened: tabs.idOf(opened), ...(loadTimedOut ? { loadTimedOut: true } : {}) },
            },
            sessionId,
          );
        }
        return { metadata: { opened: tabs.idOf(opened) } };
      }
      case "switch": {
        await tabs.switchTo(request.tabId!, sessionId);
        return { metadata: { switched: request.tabId } };
      }
      case "close": {
        const target = request.tabId === undefined ? page : tabs.list().find((t) => t.pageId === request.tabId)?.page;
        if (target === undefined || target.isClosed()) throw new Error(`browser: tab ${request.tabId} not found or closed`);
        if (tabs.ownerOf(target) !== sessionId) {
          throw new Error(`browser: tab ${request.tabId} belongs to another session or to the user`);
        }
        const id = tabs.idOf(target);
        await target.close();
        // Closing the last tab leaves the session a fresh one on the same turn.
        if (tabs.active(sessionId) === null) await this.manager.openTabFor(sessionId);
        // The close is the agent's own doing; no "tab closed" notice for it.
        tabs.takeNotice(sessionId);
        return { metadata: { closed: id } };
      }
    }
  }

  private async readIntent(page: Page, request: Extract<TurnRequest, { kind: "read" }>): Promise<Intent> {
    await hud.status(page, "Reading the page");
    const { text } = await readPage(page, { selector: request.selector, links: request.links });
    const window = paginate(text, request.offset, request.maxChars);
    return {
      annotate: false,
      outcome: (snapshot, metadata) => ({
        kind: "read",
        snapshot,
        markdown: window.text,
        window: { total: window.total, offset: window.offset, nextOffset: window.nextOffset, length: window.text.length },
        metadata,
      }),
    };
  }

  private dialogIntent(page: Page, request: Extract<TurnRequest, { kind: "dialog" }>): Intent {
    this.manager.dialogs.plan(page, {
      accept: request.accept,
      ...(request.promptText === undefined ? {} : { promptText: request.promptText }),
    });
    return {
      notice: `The next dialog on this tab will be ${request.accept ? "accepted" : "dismissed"}.`,
      metadata: { accept: request.accept },
    };
  }

  private async waitIntent(page: Page, request: Extract<TurnRequest, { kind: "wait" }>): Promise<Intent> {
    await hud.status(page, "Waiting…");
    const result = await waitFor(page, request.conditions, request.timeoutMs);
    return {
      notice: result.summary,
      metadata: { waited: result.ok, waitedMs: result.waitedMs },
    };
  }

  private async evaluateIntent(page: Page, request: Extract<TurnRequest, { kind: "evaluate" }>): Promise<Intent> {
    const config = this.manager.getConfig();
    if (request.approvedUrl !== undefined) {
      const now = redactUrl(page.url());
      const hashChanged = request.approvedHash !== undefined && fingerprintUrl(page.url()) !== request.approvedHash;
      if (now !== request.approvedUrl || hashChanged) {
        throw new Error(
          `page changed since browse_eval was approved (approved ${request.approvedUrl}, now ${now}); retry`,
        );
      }
    }
    const evaluated = await this.evaluateBounded(page, request.expression, config.evalTimeoutMs);
    let rendered: string;
    let threw = true;
    let metadata: Record<string, unknown>;
    if (evaluated.kind === "value") {
      threw = false;
      const value = evaluated.value;
      if (value === undefined) {
        rendered = "undefined";
      } else {
        try {
          rendered = JSON.stringify(value);
        } catch {
          rendered = String(value);
        }
      }
      metadata = { threw: false };
    } else if (evaluated.kind === "error") {
      const error = evaluated.error;
      rendered = error instanceof Error ? error.message : String(error);
      metadata = { threw: true };
    } else {
      rendered =
        `timed out after ${config.evalTimeoutMs}ms` +
        (evaluated.terminated
          ? "; the page script was terminated"
          : "; the page script may still be pending");
      metadata = { threw: true, timedOut: true };
    }
    return {
      annotate: false,
      metadata,
      outcome: (snapshot, meta) => ({ kind: "evaluate", snapshot, rendered, threw, metadata: meta }),
    };
  }

  /**
   * `page.evaluate` bounded by `timeoutMs`. On timeout, a short probe tells a
   * pending promise (renderer idle) from a blocking script (renderer busy);
   * only a blocked renderer gets `Runtime.terminateExecution`, because CDP
   * would otherwise terminate the next script instead. The CDP session is
   * opened before the eval starts: a blocked renderer cannot accept a new one.
   */
  private async evaluateBounded(
    page: Page,
    expression: string,
    timeoutMs: number,
  ): Promise<
    | { readonly kind: "value"; readonly value: unknown }
    | { readonly kind: "error"; readonly error: unknown }
    | { readonly kind: "timeout"; readonly terminated: boolean }
  > {
    const cdp = await orNullAfter(
      page.context().newCDPSession(page).catch(() => null),
      2000,
    );
    try {
      const evaluation = page.evaluate<unknown>(expression).then(
        (value) => ({ kind: "value" as const, value }),
        (error: unknown) => ({ kind: "error" as const, error }),
      );
      const first = await orNullAfter(evaluation, timeoutMs);
      if (first !== null) return first;

      const responsive =
        (await orNullAfter(
          page.evaluate("1").then(
            () => true,
            () => true,
          ),
          250,
        )) ?? false;
      let terminated = false;
      if (!responsive && cdp !== null) {
        terminated =
          (await orNullAfter(
            cdp.send("Runtime.terminateExecution").then(
              () => true,
              () => false,
            ),
            2000,
          )) ?? false;
      }
      return { kind: "timeout", terminated };
    } finally {
      if (cdp !== null) void cdp.detach().catch(() => undefined);
    }
  }

  /** Track mutable requests from before the action until settle finishes. */
  private async withNetwork<T>(
    page: Page,
    run: (activity: NetworkActivity) => Promise<T>,
  ): Promise<T> {
    const activity = trackNetwork(page);
    // Mutations are counted from before the action, so its synchronous reaction is seen.
    activity.dom = await trackDom(page);
    this._lastDomActivity = activity.dom;
    try {
      return await run(activity);
    } finally {
      activity.dispose();
    }
  }

  /**
   * `navigate`, except that a load timeout on a bot check is not an error. A
   * check page often never finishes loading (its scripts keep running), so the
   * agent used to get a raw timeout, retry, and start the check over. The turn
   * goes on and `withChallenge` waits for the check or hands the tab over.
   */
  private async navigateTolerant(
    page: Page,
    action: "goto" | "back" | "forward" | "reload",
    url: string | undefined,
    waitUntil: "load" | "domcontentloaded" | "networkidle" | undefined,
  ): Promise<boolean> {
    try {
      await this.navigate(page, action, url, waitUntil);
      return false;
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
      const check = await orNullAfter(detectChallenge(page), 1500);
      if (check === null || check === undefined) throw error;
      return true;
    }
  }

  /**
   * `navigateOnce`, and when it times out against a server that has not answered,
   * cancel that load: Playwright leaves it running, and the tab could not run
   * page scripts until the server let go.
   */
  private async navigate(
    page: Page,
    action: "goto" | "back" | "forward" | "reload",
    url: string | undefined,
    waitUntil: "load" | "domcontentloaded" | "networkidle" | undefined,
  ): Promise<void> {
    try {
      await this.navigateOnce(page, action, url, waitUntil);
    } catch (error) {
      if (error instanceof Error && error.name === "TimeoutError" && this.manager.navigation.pendingFor(page) !== null) {
        await this.manager.navigation.cancel(page);
      }
      throw error;
    }
  }

  private async navigateOnce(
    page: Page,
    action: "goto" | "back" | "forward" | "reload",
    url: string | undefined,
    waitUntil: "load" | "domcontentloaded" | "networkidle" | undefined,
  ): Promise<void> {
    const config = this.manager.getConfig();
    const timeout = config.navigationTimeoutMs;
    if (action === "goto") {
      if (!url) throw new Error("browse_navigate: `url` is required when action is `goto`");
      this.checkUrl(url);
      await hud.status(page, `Navigating to ${url}`);
      await page.goto(url, {
        waitUntil: waitUntil ?? "load",
        timeout,
      });
      return;
    }
    if (action === "back") {
      await hud.status(page, "Going back");
      await page.goBack({ timeout });
      return;
    }
    if (action === "forward") {
      await hud.status(page, "Going forward");
      await page.goForward({ timeout });
      return;
    }
    await hud.status(page, "Reloading");
    await page.reload({ timeout });
  }

  /** The scheme policy, then the site rules; both reject before anything loads. */
  private checkUrl(url: string): void {
    checkNavigationUrl(url, { allowFile: this.manager.getConfig().allowFileUrls });
    const reason = this.manager.sites.reasonFor(url);
    if (reason !== null) {
      throw new InvalidInputError(`browse: ${reason}`, "pick an allowed site, or change the site rules");
    }
  }

  private settle(page: Page, activity: NetworkActivity): Promise<SettleResult> {
    const config = this.manager.getConfig();
    return waitForSettled(page, {
      maxTimeoutMs: config.settleMaxTimeoutMs,
      quietWindowMs: config.settleQuietWindowMs,
      idleWindowMs: config.settleIdleWindowMs,
      activity,
    });
  }
}

/** `promise`'s value, or null if it has not settled within `ms`. */
function orNullAfter<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/** Human-readable duration for trace reports. */
function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Human-readable byte count for state listings (metadata only, never contents). */
function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const kb = n / 1024;
  return kb < 1024 ? `${kb.toFixed(1)} KB` : `${(kb / 1024).toFixed(1)} MB`;
}

/** What the agent is told when a navigation has had no answer from the server. */
function pendingNotice(url: string): string {
  return (
    `The tab is still loading ${redactUrl(url)}: the server has not answered yet, so the page cannot be read. ` +
    "Do not click or reload; call browse_wait for the page to appear, then browse_snapshot."
  );
}
