/**
 * Recent network requests and console lines per tab, for browse_network.
 *
 * Telemetry reports new errors once; this keeps a bounded history the agent
 * can query. It never stores bodies or headers (tokens live there). URLs are
 * redacted (query, fragment, user info) and console text is sanitized, because
 * all of it is page data.
 */

import type { Page } from "playwright";
import { redactUrl, redactUrlsInText } from "./url-policy.ts";
import { sanitizePageText } from "../utils/formatter.ts";
import { networkBodyOf, type ResponseLike } from "./error-body.ts";

export interface RequestEntry {
  readonly method: string;
  readonly url: string;
  readonly type: string;
  status: number | null;
  failure: string | null;
  pending: boolean;
  durationMs: number | null;
  readonly startedAt: number;
  /** Redacted response body snippet for status >= 400 (only when includeErrorBodies is set). */
  bodySnippet?: string;
}

export interface ConsoleEntry {
  readonly level: string;
  readonly text: string;
  readonly at: number;
}

export interface HistoryQuery {
  /** Case-insensitive substring of the URL or the console text. */
  readonly filter?: string;
  /** Only HTTP >= 400 and failed requests; only warning and error console lines. */
  readonly onlyErrors?: boolean;
  /** Keep the newest N (default all). */
  readonly limit?: number;
  /** Include bounded, redacted body snippets for failed responses. */
  readonly includeErrorBodies?: boolean;
}

const MAX_TEXT = 300;

interface RequestLike {
  url(): string;
  method(): string;
  resourceType(): string;
  response(): Promise<ResponseLike | null>;
  failure(): { errorText: string } | null;
}

interface PageHistory {
  readonly requests: RequestEntry[];
  readonly console: ConsoleEntry[];
  readonly open: WeakMap<object, RequestEntry>;
  /** Body captures still in flight; `whenIdle` waits (bounded) for these. */
  readonly pendingBodies: Set<Promise<void>>;
}

export class NetworkLog {
  private readonly pages = new WeakMap<object, PageHistory>();

  /** `max` bounds each tab's request list and console list. */
  constructor(private readonly max = 300) {}

  attach(page: Pick<Page, "on">): void {
    if (this.pages.has(page)) return;
    const history: PageHistory = { requests: [], console: [], open: new WeakMap(), pendingBodies: new Set() };
    this.pages.set(page, history);
    const on = page.on.bind(page) as unknown as (event: string, fn: (arg: never) => void) => void;
    on("request", (req: RequestLike) => {
      const entry: RequestEntry = {
        method: req.method(),
        url: redactUrl(req.url()),
        type: req.resourceType(),
        status: null,
        failure: null,
        pending: true,
        durationMs: null,
        startedAt: Date.now(),
      };
      history.open.set(req, entry);
      push(history.requests, entry, this.max);
    });
    on("requestfinished", (req: RequestLike) => {
      const entry = history.open.get(req);
      if (!entry) return;
      entry.pending = false;
      entry.durationMs = Date.now() - entry.startedAt;
      void req
        .response()
        .then((response) => {
          if (!response) return;
          entry.status = response.status();
          // Capture the body snippet for error responses. Tracked so a
          // browse_network call asking for bodies can wait (bounded) for
          // captures already in flight instead of reporting none.
          if (entry.status >= 400) {
            const capture = networkBodyOf(response)
              .then((snippet) => {
                if (snippet !== undefined && snippet !== "") entry.bodySnippet = snippet;
              })
              .catch(() => undefined);
            history.pendingBodies.add(capture);
            void capture.finally(() => history.pendingBodies.delete(capture));
          }
        })
        .catch(() => undefined);
    });
    on("requestfailed", (req: RequestLike) => {
      const entry = history.open.get(req);
      if (!entry) return;
      entry.pending = false;
      entry.durationMs = Date.now() - entry.startedAt;
      entry.failure = sanitizePageText(req.failure()?.errorText ?? "failed").slice(0, 120);
    });
    on("console", (msg: { type(): string; text(): string }) => {
      push(history.console, { level: msg.type(), text: clip(msg.text()), at: Date.now() }, this.max);
    });
  }

  requests(page: object, query: HistoryQuery): RequestEntry[] {
    const list = this.pages.get(page)?.requests ?? [];
    const needle = query.filter?.toLowerCase();
    const kept = list.filter((e) => {
      if (query.onlyErrors && !(e.failure !== null || (e.status !== null && e.status >= 400))) return false;
      return needle === undefined || e.url.toLowerCase().includes(needle);
    });
    return newest(kept, query.limit);
  }

  console(page: object, query: HistoryQuery): ConsoleEntry[] {
    const list = this.pages.get(page)?.console ?? [];
    const needle = query.filter?.toLowerCase();
    const kept = list.filter((e) => {
      if (query.onlyErrors && e.level !== "error" && e.level !== "warning") return false;
      return needle === undefined || e.text.toLowerCase().includes(needle);
    });
    return newest(kept, query.limit);
  }

  /**
   * Resolve once no body capture for this tab is in flight, or after
   * `timeoutMs` — whichever comes first. Lets an `includeErrorBodies` listing
   * include snippets for requests that finished moments ago.
   */
  async whenIdle(page: object, timeoutMs: number): Promise<void> {
    const history = this.pages.get(page);
    if (history === undefined || history.pendingBodies.size === 0) return;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (history.pendingBodies.size > 0 && Date.now() < deadline) {
      const remaining = deadline - Date.now();
      await Promise.race([
        Promise.allSettled([...history.pendingBodies]),
        new Promise((resolve) => setTimeout(resolve, Math.min(remaining, 50))),
      ]);
    }
  }
}

function push<T>(list: T[], item: T, max: number): void {
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

function newest<T>(list: readonly T[], limit: number | undefined): T[] {
  return limit === undefined ? [...list] : list.slice(Math.max(0, list.length - limit));
}

function clip(text: string): string {
  const clean = sanitizePageText(redactUrlsInText(text));
  return clean.length > MAX_TEXT ? clean.slice(0, MAX_TEXT - 1) + "…" : clean;
}
