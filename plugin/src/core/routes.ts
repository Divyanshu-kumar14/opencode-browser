/**
 * Scoped network mocking for browse_route: per-tab rules that fulfill, abort
 * or delay matching requests, installed through one catch-all Playwright
 * handler per tab.
 *
 * Invariants:
 *  - Rules are keyed by the `Page` object and live only in memory; a tab's
 *    rules vanish with its close event, and `clearAll()` runs on browser reset.
 *  - SiteGuard precedence: Playwright runs handlers last-registered-first, so
 *    this handler (registered after SiteGuard's) runs first. Before applying
 *    any rule it asks the guard about navigation requests and hands blocked
 *    ones to `route.fallback()` untouched. Everything that is not a terminal
 *    mock also ends in `fallback()`, never `continue()`, so SiteGuard always
 *    gets its turn.
 *  - Everything is bounded: rules per tab, pattern and body sizes, delays.
 */

import type { Page, Route } from "playwright";
import { InvalidInputError } from "./errors.ts";
import { sanitizePageText } from "../utils/formatter.ts";

export type RouteBehavior = "fulfill" | "abort" | "delay";
export type PatternType = "substring" | "glob";

/** Most rules one tab may carry. */
export const MAX_ROUTES_PER_TAB = 20;
/** Longest URL pattern, in characters. */
export const MAX_PATTERN_CHARS = 500;
/** Largest fulfill body, in characters. */
export const MAX_BODY_CHARS = 65_536;
/** Longest artificial delay, in milliseconds. */
export const MAX_DELAY_MS = 10_000;

/** Playwright abort codes the tool accepts (`Route.abort` errorCode). */
export const ABORT_ERROR_CODES = [
  "aborted",
  "accessdenied",
  "addressunreachable",
  "blockedbyclient",
  "blockedbyresponse",
  "connectionaborted",
  "connectionclosed",
  "connectionfailed",
  "connectionrefused",
  "connectionreset",
  "failed",
  "internetdisconnected",
  "namenotresolved",
  "timedout",
] as const;

export interface RouteRuleInput {
  readonly pattern: string;
  readonly patternType?: PatternType;
  readonly behavior: RouteBehavior;
  readonly status?: number;
  readonly contentType?: string;
  readonly body?: string;
  readonly errorCode?: string;
  readonly delayMs?: number;
}

/** A rule with every default applied; only the fields its behavior uses are set. */
export interface RouteRule {
  readonly id: string;
  readonly pattern: string;
  readonly patternType: PatternType;
  readonly behavior: RouteBehavior;
  readonly status?: number;
  readonly contentType?: string;
  readonly body?: string;
  readonly errorCode?: string;
  readonly delayMs?: number;
}

/** The slice of Playwright's `Route` the dispatcher uses (fakes satisfy it in tests). */
export interface RouteLike {
  request(): { url(): string; isNavigationRequest(): boolean };
  fulfill(options: { status?: number; contentType?: string; body?: string }): Promise<void>;
  abort(errorCode?: string): Promise<void>;
  fallback(): Promise<void>;
  continue(): Promise<void>;
}

interface TabRoutes {
  readonly rules: RouteRule[];
  handler: ((route: Route) => Promise<void>) | null;
}

const DEFAULT_CONTENT_TYPE = "text/plain; charset=utf-8";

/**
 * Match `url` against a pattern. `substring` is a plain, case-sensitive
 * containment check. `glob` is anchored at both ends (`*` any run, `?` one
 * character) and uses the classic greedy wildcard scan, so a hostile pattern
 * cannot blow up into regex backtracking.
 */
export function matchesPattern(pattern: string, patternType: PatternType, url: string): boolean {
  if (patternType === "substring") return url.includes(pattern);
  let p = 0;
  let u = 0;
  let star = -1;
  let starUrl = 0;
  while (u < url.length) {
    const pc = pattern[p];
    if (pc !== undefined && (pc === "?" || pc === url[u])) {
      p += 1;
      u += 1;
    } else if (pc === "*") {
      star = p;
      starUrl = u;
      p += 1;
    } else if (star !== -1) {
      p = star + 1;
      starUrl += 1;
      u = starUrl;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/** One printable line per rule, for `browse_route list`. Bodies are never shown. */
export function formatRouteRule(rule: RouteRule): string {
  const pattern = sanitizePageText(rule.pattern);
  const shown = pattern.length > 200 ? pattern.slice(0, 199) + "…" : pattern;
  const kind =
    rule.behavior === "fulfill"
      ? `fulfill ${rule.status ?? 200} ${sanitizePageText(rule.contentType ?? DEFAULT_CONTENT_TYPE)}`
      : rule.behavior === "abort"
        ? `abort ${rule.errorCode ?? "failed"}`
        : `delay ${rule.delayMs ?? 0}ms then continue`;
  return `- [${rule.id}] ${shown} (${rule.patternType}) → ${kind}`;
}

function invalid(message: string, hint?: string): InvalidInputError {
  return new InvalidInputError(`browse_route: ${message}`, hint);
}

export class RouteManager {
  private readonly tabs = new Map<Page, TabRoutes>();
  private counter = 0;

  constructor(
    private readonly opts: {
      /** Why a navigation to `url` may not load (SiteGuard), or null. */
      readonly blockedReason?: (url: string) => string | null;
      readonly maxRoutes?: number;
    } = {},
  ) {}

  /** Install one rule on `page` and return it with its id. */
  async add(page: Page, input: RouteRuleInput): Promise<RouteRule> {
    const rule = this.normalize(input);
    if (page.isClosed()) throw invalid("the tab is closed, so no route can be installed on it");
    const state = this.stateFor(page);
    const max = this.opts.maxRoutes ?? MAX_ROUTES_PER_TAB;
    if (state.rules.length >= max) {
      throw invalid(
        `this tab already has ${max} routes (the most allowed)`,
        "clear a route with browse_route clear, or clear them all",
      );
    }
    state.rules.push(rule);
    try {
      await this.ensureHandler(page, state);
    } catch (error) {
      state.rules.splice(state.rules.indexOf(rule), 1);
      throw error;
    }
    return { ...rule };
  }

  /** The tab's rules in installation order (copies; mutating them changes nothing). */
  list(page: Page): RouteRule[] {
    return (this.tabs.get(page)?.rules ?? []).map((rule) => ({ ...rule }));
  }

  /** Remove one rule by id, or every rule on the tab when `id` is omitted. Returns the count removed. */
  async clear(page: Page, id?: string): Promise<number> {
    const state = this.tabs.get(page);
    if (state === undefined) return 0;
    if (id === undefined) {
      const removed = state.rules.length;
      state.rules.length = 0;
      await this.uninstall(page, state);
      return removed;
    }
    const at = state.rules.findIndex((rule) => rule.id === id);
    if (at === -1) return 0;
    state.rules.splice(at, 1);
    if (state.rules.length === 0) await this.uninstall(page, state);
    return 1;
  }

  /** Drop every tab's rules and handlers (browser reset / manager close). */
  async clearAll(): Promise<void> {
    const entries = [...this.tabs.entries()];
    this.tabs.clear();
    await Promise.all(entries.map(([page, state]) => this.uninstall(page, state)));
  }

  private stateFor(page: Page): TabRoutes {
    let state = this.tabs.get(page);
    if (state === undefined) {
      state = { rules: [], handler: null };
      this.tabs.set(page, state);
      page.on("close", () => {
        this.tabs.delete(page);
      });
    }
    return state;
  }

  private async ensureHandler(page: Page, state: TabRoutes): Promise<void> {
    if (state.handler !== null) return;
    const handler = (route: Route): Promise<void> => this.handle(page, route);
    state.handler = handler;
    try {
      await page.route("**/*", handler);
    } catch (error) {
      state.handler = null;
      throw error;
    }
  }

  private async uninstall(page: Page, state: TabRoutes): Promise<void> {
    const handler = state.handler;
    state.handler = null;
    if (handler === null || page.isClosed()) return;
    await page.unroute("**/*", handler).catch(() => undefined);
  }

  private async handle(page: Page, route: Route): Promise<void> {
    try {
      const request = route.request();
      const url = request.url();
      // SiteGuard first: a blocked navigation is never mocked, delayed or
      // continued from here — fallback hands it to SiteGuard's handler.
      if (request.isNavigationRequest() && this.opts.blockedReason?.(url)) {
        await route.fallback();
        return;
      }
      const state = this.tabs.get(page);
      let rule: RouteRule | undefined;
      if (state !== undefined) {
        for (let i = state.rules.length - 1; i >= 0; i -= 1) {
          const candidate = state.rules[i]!;
          if (matchesPattern(candidate.pattern, candidate.patternType, url)) {
            rule = candidate;
            break;
          }
        }
      }
      if (rule === undefined) {
        await route.fallback();
        return;
      }
      if (rule.behavior === "fulfill") {
        await route.fulfill({
          status: rule.status ?? 200,
          contentType: rule.contentType ?? DEFAULT_CONTENT_TYPE,
          body: rule.body ?? "",
        });
      } else if (rule.behavior === "abort") {
        await route.abort(rule.errorCode ?? "failed");
      } else {
        const delayMs = rule.delayMs ?? 0;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        await route.fallback();
      }
    } catch {
      // A request can die under us (tab closed, already handled); never throw
      // back into Playwright's routing.
    }
  }

  private normalize(input: RouteRuleInput): RouteRule {
    if (typeof input.pattern !== "string" || input.pattern.length === 0) {
      throw invalid("`pattern` is required", "pass the URL substring or glob to match");
    }
    if (input.pattern.length > MAX_PATTERN_CHARS) {
      throw invalid(`\`pattern\` is longer than ${MAX_PATTERN_CHARS} characters`);
    }
    if (/[\u0000-\u001f\u007f]/.test(input.pattern)) {
      throw invalid("`pattern` contains control characters");
    }
    const patternType: PatternType = input.patternType ?? "substring";
    if (patternType !== "substring" && patternType !== "glob") {
      throw invalid("`patternType` must be `substring` or `glob`");
    }
    // The id is minted only on success (in nextRule), so a rejected add
    // does not burn a number.
    const base = { pattern: input.pattern, patternType };

    if (input.behavior === "fulfill") {
      const status = input.status ?? 200;
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        throw invalid("`status` must be an integer between 100 and 599");
      }
      const contentType = input.contentType ?? DEFAULT_CONTENT_TYPE;
      if (/[\u0000-\u001f\u007f"]/.test(contentType) || contentType.length > 200) {
        throw invalid("`contentType` is not a usable MIME type");
      }
      const body = input.body ?? "";
      if (body.length > MAX_BODY_CHARS) {
        throw invalid(`\`body\` is longer than ${MAX_BODY_CHARS} characters`);
      }
      return { id: this.nextId(), ...base, behavior: "fulfill", status, contentType, body };
    }
    if (input.behavior === "abort") {
      const errorCode = input.errorCode ?? "failed";
      if (!(ABORT_ERROR_CODES as readonly string[]).includes(errorCode)) {
        throw invalid(
          `\`errorCode\` ${JSON.stringify(errorCode)} is not a Playwright abort code`,
          `use one of: ${ABORT_ERROR_CODES.join(", ")}`,
        );
      }
      return { id: this.nextId(), ...base, behavior: "abort", errorCode };
    }
    if (input.behavior === "delay") {
      const delayMs = input.delayMs ?? 0;
      if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) {
        throw invalid(`\`delayMs\` must be an integer between 0 and ${MAX_DELAY_MS}`);
      }
      return { id: this.nextId(), ...base, behavior: "delay", delayMs };
    }
    throw invalid("`behavior` must be `fulfill`, `abort` or `delay`");
  }

  private nextId(): string {
    this.counter += 1;
    return `route-${this.counter}`;
  }
}
