/**
 * Singleton browser lifecycle for the perception-action engine.
 *
 * Dual connection modes:
 *   - Persistent launch (default): launches Chromium with a persistent user
 *     profile dir (preserves cookies / localStorage), headful by default.
 *   - CDP attach: OPENCODE_BROWSER_CDP_URL connects to a running browser;
 *     with no URL set, a browser on 127.0.0.1:9222 is used when present.
 *
 * Multi-tab awareness lives in the tab tracker (core/tab-tracker.ts): every
 * page the context opens is tracked and becomes active, with a one-shot
 * notice for the next tool response.
 *
 * Concurrency: one launch at a time (single-flight). `runExclusive` serializes
 * one session's turns, so they never interleave on its tabs; different
 * sessions work in their own tabs and run at the same time.
 *
 * One manager per process lives in core/process-browser.ts, which also owns
 * signal teardown.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { ResolvedConfig } from "../config.ts";
import { loadConfig } from "../config.ts";
import { Telemetry } from "./telemetry.ts";
import { pruneScreenshots } from "./perception.ts";
import { pageScripts } from "./page-agent.ts";
import { Dialogs } from "./dialogs.ts";
import { Downloads } from "./files.ts";
import { NetworkLog } from "./network-log.ts";
import { NavigationWatch } from "./navigation-watch.ts";
import { SiteGuard } from "./site-guard.ts";
import { RouteManager } from "./routes.ts";
import { StorageStateManager } from "./storage-state.ts";
import { TraceController } from "./tracing.ts";
import { parseSiteRules } from "./site-rules.ts";
import { Presence } from "./presence.ts";
import { PAGE_GLOBALS } from "./som.ts";
import { Viewport } from "./viewport.ts";
import { DEFAULT_SESSION, TabTracker } from "./tab-tracker.ts";

/**
 * Conventional local DevTools endpoint. Chrome/Brave 136+ refuse remote
 * debugging on their default profile, so this only matches a browser that was
 * deliberately started with --remote-debugging-port and a dedicated profile.
 */
export const AUTODETECT_CDP_URL = "http://127.0.0.1:9222";

/** Longest a single click, type or other element action may wait for its target. */
export const ACTION_TIMEOUT_MS = 10_000;

/**
 * True when a DevTools endpoint answers and advertises a browser websocket.
 * A closed port fails immediately; the timeout only guards a hung listener.
 */
export async function probeCdpEndpoint(url: string, timeoutMs = 300): Promise<boolean> {
  try {
    const response = await fetch(`${url}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const info = (await response.json()) as { webSocketDebuggerUrl?: unknown };
    return typeof info.webSocketDebuggerUrl === "string";
  } catch {
    return false;
  }
}

/**
 * Explicit OPENCODE_BROWSER_CDP_URL wins. Otherwise, unless autodetect is
 * disabled, attach to a browser already listening on the conventional port
 * instead of launching a second one.
 */
export async function resolveCdpEndpoint(
  config: Pick<ResolvedConfig, "cdpUrl" | "cdpAutoDetect">,
  probe: (url: string) => Promise<boolean> = probeCdpEndpoint,
): Promise<string | undefined> {
  if (config.cdpUrl !== undefined) return config.cdpUrl;
  if (!config.cdpAutoDetect) return undefined;
  return (await probe(AUTODETECT_CDP_URL)) ? AUTODETECT_CDP_URL : undefined;
}

/**
 * Singleton browser session. One instance per OpenCode server process; all
 * tool invocations in a session share the same browser / context.
 */
export class BrowserSessionManager {
  private readonly config: ResolvedConfig;
  private readonly telemetry: Telemetry;
  /** HUD + SoM scripts; installed into every document. */
  private readonly pageScripts: readonly string[];

  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  /** Tabs of the current browser; reset whenever the browser goes away. */
  readonly tabs: TabTracker<Page>;
  private closed = false;
  private deathWatchArmed = false;
  /** Site-rule installs in progress; a turn waits for them before acting. */
  private readonly pendingGuards = new Set<Promise<void>>();

  /** Resolves once every owned tab has its site rules in place. */
  async sitesReady(): Promise<void> {
    // Guards remove themselves on settle; loop in case another one starts
    // while we are awaiting the current batch.
    while (this.pendingGuards.size > 0) await Promise.all([...this.pendingGuards]);
  }

  /** True when attached to a browser the user runs (CDP), not one this plugin launched. */
  private attached = false;
  /** Answers and reports alert / confirm / prompt dialogs on the agent's tabs. */
  readonly dialogs: Dialogs;
  /** Keeps agent tabs to the allowed sites (when rules are set). */
  readonly sites: SiteGuard;
  /** Per-tab network mock rules (browse_route); checked against the site rules first. */
  readonly routes: RouteManager;
  /** Named auth snapshots (browse_state) in `<profileDir>/state`, owner-only. */
  readonly states: StorageStateManager;
  /** On-demand trace recording (browse_trace) in `<screenshotDir>/traces`, owner-only. */
  readonly traces: TraceController;
  /** Recent requests and console lines per tab (browse_network). */
  readonly network = new NetworkLog();
  /** Navigations no server has answered yet, across turns. */
  readonly navigation = new NavigationWatch();
  /** Saves downloads from every tracked tab and reports them. */
  readonly downloads: Downloads;
  /** The agent's visible presence (HUD) on the tabs it uses. */
  readonly presence: Presence;
  /** Viewport for the current launch; its mode is chosen in launchAndSetup. */
  private viewport = new Viewport("emulated");

  /** In-flight launch, shared by concurrent callers (single-flight). */
  private launching: Promise<void> | null = null;
  /** When each session last started or finished a turn. */
  private readonly lastUsed = new Map<string, number>();
  /** One idle sweep at a time: a sweep awaits tab closes and page loads. */
  private sweeping = false;
  /** One-shot note for a session whose tabs were closed while it was idle. */
  private readonly idleNotices = new Map<string, string>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  /** Tail of each session's turn queue; a turn waits for that session's previous one. */
  private readonly turnQueues = new Map<string, Promise<void>>();
  private turnsActive = 0;

  constructor(config?: Partial<ResolvedConfig>) {
    this.config = { ...loadConfig(), ...(config ?? {}) };
    this.telemetry = new Telemetry(this.config.maxTelemetry);
    this.pageScripts = pageScripts(this.config.maxElements);
    this.presence = new Presence({ timeoutMs: this.config.hudTimeoutMs });
    const owned = (page: object): boolean => this.tabs.ownerOf(page as Page) !== null;
    this.dialogs = new Dialogs({ isOwned: owned, userPresent: () => this.presence.enabled });
    this.downloads = new Downloads(this.config.downloadDir, { isOwned: owned });
    this.sites = new SiteGuard(parseSiteRules(this.config.allowOrigins, this.config.denyOrigins));
    this.routes = new RouteManager({ blockedReason: (url) => this.sites.reasonFor(url) });
    this.states = new StorageStateManager({
      dir: path.join(this.config.profileDir, "state"),
      getContext: () => this.context,
      // Attached to the user's browser, the context is not ours alone:
      // loading a snapshot would rewrite its cookies.
      enabled: () => !this.attached,
    });
    this.traces = new TraceController({
      dir: path.join(this.config.screenshotDir, "traces"),
      getContext: () => this.context,
      // A trace of the shared context would record the user's own tabs.
      enabled: () => !this.attached,
    });
    this.tabs = new TabTracker<Page>((page) => {
      this.telemetry.attach(page);
      this.dialogs.attach(page);
      this.downloads.attach(page);
      this.network.attach(page);
      this.navigation.attach(page);
      this.installPageScripts(page);
    }, (page) => {
      // Only a session's own tabs are filtered; the user's are left alone.
      const job = this.sites.guard(page);
      this.pendingGuards.add(job);
      void job.finally(() => this.pendingGuards.delete(job));
    });
  }

  /** The resolved config this manager was created with (single source). */
  getConfig(): ResolvedConfig {
    return this.config;
  }

  /** Telemetry shared across all tracked pages (delta cursor is global). */
  getTelemetry(): Telemetry {
    return this.telemetry;
  }

  /**
   * Run `fn` with exclusive use of `sessionId`'s tabs: that session's turns run
   * one at a time, in call order, while other sessions run alongside. The lock
   * is released whether `fn` resolves or rejects.
   */
  async runExclusive<T>(fn: () => Promise<T>, sessionId: string = DEFAULT_SESSION): Promise<T> {
    const previous = this.turnQueues.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.turnQueues.set(sessionId, mine);
    await previous;
    this.turnsActive += 1;
    this.lastUsed.set(sessionId, Date.now());
    try {
      return await fn();
    } finally {
      this.turnsActive -= 1;
      this.lastUsed.set(sessionId, Date.now());
      release();
      // Forget an idle session's queue.
      if (this.turnQueues.get(sessionId) === mine) this.turnQueues.delete(sessionId);
    }
  }

  /** The note for a session whose tabs were closed while it was idle, once. */
  takeIdleNotice(sessionId: string): string | null {
    const note = this.idleNotices.get(sessionId) ?? null;
    this.idleNotices.delete(sessionId);
    return note;
  }

  /**
   * Close the tabs of sessions that have not used the browser for
   * `config.tabIdleMs`. Each tab costs about 140 MB, and OpenCode starts a new
   * session (or subagent) for every task, so a long-lived server would
   * otherwise keep one per task it ever ran. Kept: tabs handed to the user, and
   * every tab of a session with a turn running or queued. The browser's last
   * tab is blanked and released instead of closed, so the browser stays open.
   */
  async closeIdleTabs(now = Date.now()): Promise<void> {
    const limit = this.config.tabIdleMs;
    const ctx = this.context;
    if (limit <= 0 || ctx === null || this.sweeping) return;
    this.sweeping = true;
    try {
      for (const sessionId of [...this.lastUsed.keys()]) {
        // A turn may have started or finished while an earlier tab closed:
        // re-read the session's state right before deciding to close its tabs.
        const currentUsedAt = this.lastUsed.get(sessionId);
        if (currentUsedAt === undefined || now - currentUsedAt < limit || this.turnQueues.has(sessionId)) continue;
        const owned = this.tabs.list(sessionId).map((tab) => tab.page);
        const closable = owned.filter((page) => !this.presence.isHandedOff(page));
        if (owned.length === 0) {
          this.lastUsed.delete(sessionId);
          continue;
        }
        if (closable.length === 0) continue;
        // Keep one tab when these are all the browser has: closing it could close the window.
        const others = ctx.pages().filter((page) => !page.isClosed() && !closable.includes(page));
        const keep = !this.attached && others.length === 0 ? closable.pop()! : null;
        await Promise.all(closable.map((page) => page.close().catch(() => undefined)));
        if (keep !== null) {
          this.tabs.release(keep);
          await keep.goto("about:blank", { timeout: 3000 }).catch(() => undefined);
        }
        const count = closable.length + (keep === null ? 0 : 1);
        const minutes = Math.max(1, Math.round(limit / 60000));
        this.idleNotices.set(
          sessionId,
          `This session's ${count === 1 ? "tab was" : `${count} tabs were`} closed after ${minutes} min without browser use, ` +
            "to free memory. Earlier tab and element ids no longer exist; this is a new tab.",
        );
        if (closable.length === owned.length - (keep === null ? 0 : 1) && this.tabs.list(sessionId).length === 0) {
          this.lastUsed.delete(sessionId);
        }
      }
    } finally {
      this.sweeping = false;
    }
  }

  /** Run the idle sweep in the background, often enough for the limit. */
  private armSweep(): void {
    if (this.sweepTimer !== null || this.config.tabIdleMs <= 0) return;
    const every = Math.min(60_000, Math.max(100, Math.floor(this.config.tabIdleMs / 2)));
    const timer = setInterval(() => void this.closeIdleTabs().catch(() => undefined), every) as unknown as {
      unref?: () => void;
    };
    if (typeof timer.unref === "function") timer.unref();
    this.sweepTimer = timer as unknown as ReturnType<typeof setInterval>;
  }

  /** True while any session's turn is running. */
  isTurnActive(): boolean {
    return this.turnsActive > 0;
  }

  /**
   * Ensure a browser + context exist and return `sessionId`'s active tab,
   * giving the session a tab of its own when it has none.
   */
  async ensureActivePage(sessionId: string = DEFAULT_SESSION): Promise<Page> {
    // A manager that was closed (or whose plugin instance was disposed) can be
    // reused: clear the terminal flag so relaunch and teardown work again. The browser is process-global, not per plugin instance.
    if (this.closed) {
      this.closed = false;
      this.deathWatchArmed = false;
    }
    const active = this.tabs.active(sessionId);
    if (active && !active.isClosed()) return active;
    await this.ensureBrowser();
    return this.openTabFor(sessionId);
  }

  /**
   * A tab for `sessionId`. A browser this plugin launched starts with one
   * blank tab nobody owns, which the first session takes. In an attached
   * browser every tab already there is the user's, so a session always gets a
   * new one.
   */
  async openTabFor(sessionId: string): Promise<Page> {
    const ctx = this.context!;
    if (!this.attached) {
      const blank = ctx.pages().find((p) => !p.isClosed() && this.tabs.ownerOf(p) === null && p.url() === "about:blank");
      if (blank) {
        this.tabs.activate(blank, sessionId);
        return blank;
      }
    }
    const page = await ctx.newPage();
    this.tabs.activate(page, sessionId);
    return page;
  }

  /** The viewport module for the current launch (apply / release overrides). */
  getViewport(): Viewport {
    return this.viewport;
  }

  /** Close the browser / context and clear all state. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    try {
      await this.context?.close();
    } catch {
      // Best effort.
    }
    try {
      await this.browser?.close();
    } catch {
      // Best effort.
    }
    this.resetBrowserState();
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private async ensureBrowser(): Promise<void> {
    if (this.browserReady()) return;
    // Single-flight: concurrent callers share one launch instead of racing
    // two launches onto the same profile.
    this.launching ??= this.launchAndSetup().finally(() => {
      this.launching = null;
    });
    await this.launching;
  }

  /**
   * Forget the browser and everything tied to it. The one reset, shared by
   * close(), a failed setup and a browser that died.
   */
  private resetBrowserState(): void {
    this.browser = null;
    this.context = null;
    this.deathWatchArmed = false;
    this.tabs.reset();
    this.presence.discard();
    // Mock rules belong to the dead browser's pages; drop them with it.
    void this.routes.clearAll();
    // An unsaved trace belongs to the dead browser too; discard it.
    void this.traces.discard();
  }

  private browserReady(): boolean {
    return this.browser !== null && this.context !== null;
  }

  /**
   * Launch (or attach) and run every setup step on locals. State is published
   * only after all steps succeed, so a failure leaves nothing half-initialized
   * and the next call runs the full setup again.
   */
  private async launchAndSetup(): Promise<void> {
    // Screenshots are kept for a day and under the folder cap; the rest only
    // use space.
    pruneScreenshots(this.config.screenshotDir, { maxBytes: this.config.screenshotMaxBytes });
    // Explicit URL wins; otherwise a real browser already listening on 9222 is
    // adopted instead of launching the plugin's own Chromium.
    const cdpUrl = await resolveCdpEndpoint(this.config);
    // Native: the page follows the real window (headful launch, CDP attach).
    const mode = cdpUrl !== undefined || !this.config.headless ? "native" : "emulated";
    const viewportOptions = Viewport.launchOptions(mode);
    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    try {
      if (cdpUrl) {
        browser = await chromium.connectOverCDP(cdpUrl);
        const first = browser.contexts()[0];
        context = first ?? (await browser.newContext({ viewport: viewportOptions.viewport }));
      } else {
        // The viewport module supplies the mode's options (no emulation and
        // --start-maximized when headful). Playwright passes --no-sandbox
        // unless chromiumSandbox is enabled — that flag is what drew Chrome's
        // "unsupported command-line flag" infobar, so opt in.
        ignoreInGit(this.config.profileDir);
        context = await chromium.launchPersistentContext(this.config.profileDir, {
          headless: this.config.headless,
          ...("viewport" in viewportOptions ? { viewport: viewportOptions.viewport } : {}),
          executablePath: this.config.executablePath,
          chromiumSandbox: !this.config.noSandbox,
          args: [
            ...(this.config.noSandbox ? ["--no-sandbox"] : []),
            "--disable-dev-shm-usage",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-extensions",
            "--mute-audio",
            ...viewportOptions.args,
          ],
        });
        browser = context.browser();
      }

      // Init scripts run on EVERY document (including after navigations), so
      // the SoM indexer and HUD survive page loads. Tracking a page also
      // evaluates them once for pages that already exist.
      // The HUD's Stop button calls this binding: a Take over. It is exposed
      // first so each document's HUD script can capture it and remove the
      // global before page scripts run. A headless browser never presents the
      // HUD, so the binding is idle there.
      if (this.config.indicators) {
        await context.exposeBinding(PAGE_GLOBALS.stop, () => {
          void this.presence.takeOver();
        });
      }
      // Playwright's default action timeout is 30 s: a click on an element a
      // banner covers would hang the turn that long. Navigation, waits and
      // screenshots pass their own timeouts.
      context.setDefaultTimeout(ACTION_TIMEOUT_MS);
      for (const script of this.pageScripts) await context.addInitScript(script);
      this.tabs.watch(context);
    } catch (error) {
      // Roll back: close what we launched (an attached browser is only
      // disconnected, never closed) and clear everything setup touched.
      if (cdpUrl) {
        await browser?.close().catch(() => undefined);
      } else {
        await context?.close().catch(() => undefined);
      }
      this.resetBrowserState();
      throw error;
    }

    this.context = context;
    this.browser = browser;
    this.viewport = new Viewport(mode);
    this.attached = cdpUrl !== undefined;
    this.presence.enabled = mode === "native" && this.config.indicators;
    this.armSweep();

    // Dead-browser recovery: if Chromium dies (or is killed externally), drop
    // the stale handles so the next tool call relaunches cleanly instead of
    // wedging on a dead connection. Skipped during intentional close().
    if (browser !== null && !this.deathWatchArmed) {
      this.deathWatchArmed = true;
      browser.on("disconnected", () => {
        if (this.closed) return;
        this.resetBrowserState();
      });
    }
  }

  /** Evaluate the page scripts once in a page that existed before the init scripts. */
  private installPageScripts(page: Page): void {
    // Best-effort: the page still works without perception or the HUD.
    for (const script of this.pageScripts) void page.evaluate(script).catch(() => undefined);
  }
}

/**
 * The profile holds logins (cookies) and by default sits in the project's
 * .opencode/ folder, which people commit. A `*` .gitignore inside it keeps
 * git from ever adding it.
 */
function ignoreInGit(profileDir: string): void {
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const file = path.join(profileDir, ".gitignore");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "# Browser profile (logins): never commit.\n*\n");
}
