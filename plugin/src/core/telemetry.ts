/**
 * Passive DevTools telemetry.
 *
 * Attaches persistent listeners to every tracked Page and records, in a
 * bounded ring buffer per tab (so a noisy tab, such as the user's own in an
 * attached browser, never pushes out another tab's unread errors):
 *   - console  : error / warning messages (with source location)
 *   - pageerror: uncaught exceptions (message + first 3 stack frames)
 *   - response : HTTP responses with status >= 400
 *   - requestfailed: aborted / CORS-failed requests
 *
 * Delta architecture: `drain(pages)` returns only events not yet drained and
 * marks them drained, so each tool execution reports only the *new* errors
 * since the previous tool call. Sessions run in parallel in their own tabs, so a
 * drain can be limited to that session's pages; events from other pages wait
 * for their own session's turn. `drain()` with no pages drains everything.
 *
 * URLs are redacted at the source (query, fragment, and userinfo removed), so
 * tokens in request URLs never reach the tool output. Console and page-error
 * text is page data: URLs in it are redacted too, and each line is cut to
 * MAX_TEXT so one huge log line cannot flood the agent's context.
 */

import { redactUrl, redactUrlsInText } from "./url-policy.ts";

export interface TelemetryEvent {
  type: "console" | "pageerror" | "response" | "requestfailed";
  timestamp: number;
  /** Human-readable one-line summary. */
  text: string;
  /** Source URL / location where available. */
  source: string;
  /** Repeat counter for consecutive duplicate console spam, e.g. " (x4)". */
  repeat?: string;
}

type Page = import("playwright").Page;

/** Longest event text kept (characters). */
const MAX_TEXT = 300;

interface Stored {
  readonly event: TelemetryEvent;
  /** Arrival order across all tabs. */
  readonly seq: number;
}

function clip(text: string): string {
  const clean = redactUrlsInText(text);
  return clean.length > MAX_TEXT ? clean.slice(0, MAX_TEXT - 1) + "…" : clean;
}

export class Telemetry {
  private readonly max: number;
  /** Unread events per tab, oldest first, at most `max` each. */
  private readonly perPage = new Map<Page, Stored[]>();
  private seq = 0;
  /** Last console text per tab, for dedup of identical consecutive messages. */
  private readonly lastConsole = new WeakMap<Page, { text: string; count: number }>();

  constructor(max = 200) {
    this.max = max;
  }

  /** Attach persistent listeners to a Playwright Page. Idempotent per page. */
  attach(page: Page): void {
    if (this.perPage.has(page)) return;
    this.perPage.set(page, []);
    // A closed tab's unread events are dropped with it.
    page.on("close", () => this.perPage.delete(page));
    page.on("console", (msg) => {
      const type = msg.type();
      if (type !== "error" && type !== "warning") return;
      const loc = msg.location();
      const source = loc.url ? redactUrl(loc.url) : "(inline)";
      this.addConsole(page, `[${type.toUpperCase()}] ${clip(msg.text())} (${source})`);
    });
    page.on("pageerror", (err) => {
      const stack = (err.stack ?? "")
        .split("\n")
        .slice(1, 4)
        .filter(Boolean)
        .map((frame) => redactUrlsInText(frame))
        .join(" | ");
      this.add(page, {
        type: "pageerror",
        text: clip(`[PAGE ERROR] ${err.message}${stack ? ` | ${stack}` : ""}`),
        source: "(page)",
        timestamp: Date.now(),
      });
    });
    page.on("response", (resp) => {
      if (resp.status() < 400) return;
      const url = redactUrl(resp.url());
      this.add(page, {
        type: "response",
        text: clip(`[HTTP ${resp.status()}] ${resp.request().method()} ${url}`),
        source: url,
        timestamp: Date.now(),
      });
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure();
      const reason = failure?.errorText ?? "failed";
      const url = redactUrl(req.url());
      this.add(page, {
        type: "requestfailed",
        text: clip(`[NET FAIL] ${req.method()} ${url} - net::${reason}`),
        source: url,
        timestamp: Date.now(),
      });
    });
  }

  /**
   * Record a console message, collapsing consecutive duplicates *inside the
   * current undrained delta*. Once a message has been drained, an identical
   * one starts a fresh event: the next tool call must still see that the error
   * happened again, instead of reporting "Errors: none".
   */
  private addConsole(page: Page, text: string): void {
    const list = this.perPage.get(page);
    const last = list?.[list.length - 1];
    const previous = this.lastConsole.get(page);
    if (last !== undefined && last.event.type === "console" && previous !== undefined && previous.text === text) {
      previous.count += 1;
      last.event.text = `${text} (x${previous.count})`;
      last.event.repeat = ` (x${previous.count})`;
      last.event.timestamp = Date.now();
      return;
    }
    this.lastConsole.set(page, { text, count: 1 });
    this.add(page, { type: "console", text, source: "(console)", timestamp: Date.now() });
  }

  private add(page: Page, event: TelemetryEvent): void {
    const list = this.perPage.get(page);
    if (list === undefined) return;
    list.push({ event, seq: ++this.seq });
    if (list.length > this.max) list.shift();
  }

  /**
   * Drain the events not drained yet, in arrival order: all of them, or only
   * those from `pages`. Drained events are never returned again.
   */
  drain(pages?: readonly Page[]): { readonly events: TelemetryEvent[] } {
    const from = pages === undefined ? [...this.perPage.keys()] : [...new Set(pages)];
    const out: Stored[] = [];
    for (const page of from) {
      const list = this.perPage.get(page);
      if (list === undefined || list.length === 0) continue;
      out.push(...list);
      list.length = 0;
      // A repeat after a drain starts a fresh event.
      this.lastConsole.delete(page);
    }
    out.sort((a, b) => a.seq - b.seq);
    return { events: out.map((stored) => stored.event) };
  }

  /** Unread events currently buffered, across all tabs. */
  size(): number {
    let total = 0;
    for (const list of this.perPage.values()) total += list.length;
    return total;
  }
}
