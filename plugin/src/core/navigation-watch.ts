/**
 * Main-frame navigations that the server has not answered yet, per tab, across
 * turns.
 *
 * A tab whose navigation has had no response cannot run page scripts: every
 * `page.evaluate` (read, inspect, typing, eval, perception) waits until the
 * server answers or lets go, which can take minutes. The turn that started the
 * navigation knows about it through settle; a later turn does not. This watch
 * remembers, so a navigation that stays unanswered can be cancelled, as a user
 * pressing Stop in the browser would, and the tab shows its previous page again.
 */
import type { Page } from "playwright";

/** A navigation with no response for this long is cancelled when the next turn starts. */
export const STALE_NAVIGATION_MS = 5000;

const CANCEL_BOUND_MS = 2000;

interface Pending {
  readonly url: string;
  readonly since: number;
}

/** What the watch needs from a tab; Playwright's Page satisfies it. */
type WatchedPage = Pick<Page, "on" | "mainFrame">;

export class NavigationWatch {
  private readonly pending = new WeakMap<object, Map<object, Pending>>();

  /** Start watching a tab (idempotent). */
  attach(page: WatchedPage): void {
    if (this.pending.has(page)) return;
    const requests = new Map<object, Pending>();
    this.pending.set(page, requests);
    const on = page.on.bind(page) as unknown as (event: string, fn: (arg: never) => void) => void;
    on("request", ((req: {
      isNavigationRequest(): boolean;
      frame(): unknown;
      url(): string;
    }) => {
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) {
        requests.set(req, { url: req.url(), since: Date.now() });
      }
    }) as never);
    // A response (even a redirect) means the server answered; a failure or an
    // abort ends the wait too.
    const done = ((arg: { request?: () => object }) => {
      requests.delete(typeof arg.request === "function" ? arg.request() : (arg as object));
    }) as never;
    on("response", done);
    on("requestfailed", done);
    on("requestfinished", done);
  }

  /** The oldest unanswered main-frame navigation that is at least `minAgeMs` old, or null. */
  pendingFor(page: object, minAgeMs = 0): { readonly url: string; readonly ageMs: number } | null {
    const requests = this.pending.get(page);
    if (requests === undefined) return null;
    let oldest: Pending | null = null;
    for (const entry of requests.values()) if (oldest === null || entry.since < oldest.since) oldest = entry;
    if (oldest === null) return null;
    const ageMs = Date.now() - oldest.since;
    return ageMs >= minAgeMs ? { url: oldest.url, ageMs } : null;
  }

  /** Stop the pending load, so the tab answers page calls again. Best effort and bounded. */
  async cancel(page: Page): Promise<void> {
    const bound = <T>(promise: Promise<T>): Promise<T | null> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CANCEL_BOUND_MS);
      });
      return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
    };
    try {
      const cdp = await bound(page.context().newCDPSession(page));
      if (cdp !== null) {
        await bound(cdp.send("Page.stopLoading")).catch(() => undefined);
        void cdp.detach().catch(() => undefined);
      }
    } catch {
      // The tab may be closing; nothing is left to cancel.
    }
    this.pending.get(page)?.clear();
  }
}
