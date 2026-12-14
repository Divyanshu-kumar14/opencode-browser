/**
 * browse_route: schema, pattern matching, and the route manager's lifecycle
 * against a fake page/route. No browser needed; the E2E half is routes.e2e.test.ts.
 */
import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import {
  ABORT_ERROR_CODES,
  MAX_DELAY_MS,
  MAX_ROUTES_PER_TAB,
  RouteManager,
  formatRouteRule,
  matchesPattern,
  type RouteLike,
} from "../src/core/routes.ts";
import { schema } from "../src/tools/route.ts";
import { FakeBrowserSession } from "./fake-session.ts";
import { execute } from "../src/tools/route.ts";

const parse = (input: unknown) => {
  try {
    return { ok: true as const, data: schema.parse(input) };
  } catch (e) {
    return { ok: false as const, error: (e as Error).message };
  }
};

describe("route tool schema", () => {
  test("add fulfill is valid with defaults", () => {
    const r = parse({ action: "add", pattern: "/api/", behavior: "fulfill", body: "{}" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.patternType).toBe("substring");
      expect(r.data.behavior).toBe("fulfill");
    }
  });

  test("add glob abort with an error code is valid", () => {
    expect(parse({ action: "add", pattern: "**/api/*", patternType: "glob", behavior: "abort", errorCode: "timedout" }).ok).toBe(true);
  });

  test("add delay requires delayMs", () => {
    expect(parse({ action: "add", pattern: "/slow", behavior: "delay" }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/slow", behavior: "delay", delayMs: 500 }).ok).toBe(true);
  });

  test("add requires pattern and behavior", () => {
    expect(parse({ action: "add", behavior: "abort" }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/x" }).ok).toBe(false);
  });

  test("list and clear need no pattern", () => {
    expect(parse({ action: "list" }).ok).toBe(true);
    expect(parse({ action: "clear" }).ok).toBe(true);
    expect(parse({ action: "clear", id: "route-3" }).ok).toBe(true);
  });

  test("bounds are enforced", () => {
    expect(parse({ action: "add", pattern: "x".repeat(501), behavior: "abort" }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/x", behavior: "fulfill", status: 99 }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/x", behavior: "fulfill", status: 600 }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/x", behavior: "delay", delayMs: MAX_DELAY_MS + 1 }).ok).toBe(false);
    expect(parse({ action: "add", pattern: "/x", behavior: "fulfill", body: "y".repeat(65537) }).ok).toBe(false);
  });

  test("unknown abort codes are rejected", () => {
    expect(parse({ action: "add", pattern: "/x", behavior: "abort", errorCode: "bogus" }).ok).toBe(false);
    expect(ABORT_ERROR_CODES).toContain("timedout");
  });

  test("execute maps input onto a route turn", async () => {
    const fake = new FakeBrowserSession();
    await execute(
      { action: "add", pattern: "/api/", patternType: "substring", behavior: "fulfill", status: 500, contentType: "application/json", body: "{}", screenshot: false },
      { session: fake },
      { sessionID: "ses_route", messageID: "m1", id: "t1" },
    );
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      kind: "route",
      action: "add",
      pattern: "/api/",
      behavior: "fulfill",
      status: 500,
    });
    expect(fake.contexts[0]).toEqual({ sessionId: "ses_route" });
  });

  test("execute maps list without a pattern", async () => {
    const fake = new FakeBrowserSession();
    await execute({ action: "list", patternType: "substring", screenshot: undefined }, { session: fake }, undefined);
    expect(fake.requests[0]).toMatchObject({ kind: "route", action: "list" });
  });
});

describe("matchesPattern", () => {
  test("substring matching", () => {
    expect(matchesPattern("/api/er", "substring", "https://x.test/api/errors?y=1")).toBe(true);
    expect(matchesPattern("/nope", "substring", "https://x.test/api")).toBe(false);
  });

  test("glob is anchored at both ends", () => {
    expect(matchesPattern("*/api/*", "glob", "https://x.test/api/users")).toBe(true);
    expect(matchesPattern("api/*", "glob", "https://x.test/api/users")).toBe(false);
    expect(matchesPattern("https://x.test/api/*", "glob", "https://x.test/api/users")).toBe(true);
  });

  test("glob * matches empty and ?, and ? matches exactly one char", () => {
    expect(matchesPattern("a*c", "glob", "ac")).toBe(true);
    expect(matchesPattern("a?c", "glob", "abc")).toBe(true);
    expect(matchesPattern("a?c", "glob", "ac")).toBe(false);
    expect(matchesPattern("a?c", "glob", "abbc")).toBe(false);
  });

  test("glob treats regex characters literally", () => {
    expect(matchesPattern("https://x.test/a.b?c=d", "glob", "https://x.test/a.bXc=d")).toBe(true);
    expect(matchesPattern("https://x.test/a.b", "glob", "https://x.test/aXb")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fake page/route plumbing for the manager lifecycle tests.
// ---------------------------------------------------------------------------

class FakeRoute implements RouteLike {
  fulfilled: { status?: number; contentType?: string; body?: string } | null = null;
  abortedWith: string | null = null;
  fellBack = false;
  continued = false;
  constructor(
    private readonly url: string,
    private readonly navigation: boolean,
  ) {}
  request() {
    return { url: () => this.url, isNavigationRequest: () => this.navigation };
  }
  async fulfill(opts: { status?: number; contentType?: string; body?: string }) {
    this.fulfilled = opts;
  }
  async abort(errorCode?: string) {
    this.abortedWith = errorCode ?? null;
  }
  async fallback() {
    this.fellBack = true;
  }
  async continue() {
    this.continued = true;
  }
}

type RouteHandler = (route: RouteLike) => Promise<void>;

class FakePage {
  closed = false;
  routeCalls = 0;
  unrouteCalls = 0;
  handler: RouteHandler | null = null;
  private readonly closeHandlers: (() => void)[] = [];
  isClosed() {
    return this.closed;
  }
  on(event: string, fn: () => void) {
    if (event === "close") this.closeHandlers.push(fn);
    return this;
  }
  async route(_pattern: string, handler: RouteHandler) {
    this.routeCalls += 1;
    this.handler = handler;
  }
  async unroute(_pattern: string, _handler?: RouteHandler) {
    this.unrouteCalls += 1;
  }
  emitClose() {
    this.closed = true;
    for (const fn of this.closeHandlers) fn();
  }
  async dispatch(url: string, navigation = false): Promise<FakeRoute> {
    const route = new FakeRoute(url, navigation);
    if (this.handler === null) throw new Error("no handler registered");
    await this.handler(route);
    return route;
  }
  asPage(): Page {
    return this as unknown as Page;
  }
}

describe("RouteManager", () => {
  test("registers one catch-all handler and unroutes when the last rule goes", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    const a = await manager.add(page.asPage(), { pattern: "/a", behavior: "abort" });
    const b = await manager.add(page.asPage(), { pattern: "/b", behavior: "abort" });
    expect(page.routeCalls).toBe(1);
    expect(a.id).not.toBe(b.id);
    expect(manager.list(page.asPage()).map((r) => r.id)).toEqual([a.id, b.id]);

    expect(await manager.clear(page.asPage(), a.id)).toBe(1);
    expect(page.unrouteCalls).toBe(0);
    expect(await manager.clear(page.asPage())).toBe(1);
    expect(page.unrouteCalls).toBe(1);
    expect(manager.list(page.asPage())).toEqual([]);
  });

  test("the newest matching rule wins; non-matches fall back", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    await manager.add(page.asPage(), { pattern: "/api/", behavior: "fulfill", status: 500, body: "old" });
    await manager.add(page.asPage(), { pattern: "/api/x", behavior: "fulfill", status: 201, body: "new" });

    const hit = await page.dispatch("https://x.test/api/x");
    expect(hit.fulfilled).toMatchObject({ status: 201, body: "new" });
    const older = await page.dispatch("https://x.test/api/y");
    expect(older.fulfilled).toMatchObject({ status: 500, body: "old" });
    const miss = await page.dispatch("https://x.test/other");
    expect(miss.fellBack).toBe(true);
    expect(miss.fulfilled).toBeNull();
  });

  test("abort dispatch uses the configured error code", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    await manager.add(page.asPage(), { pattern: "/dead", behavior: "abort", errorCode: "timedout" });
    const route = await page.dispatch("https://x.test/dead");
    expect(route.abortedWith).toBe("timedout");
    expect(route.fellBack).toBe(false);
  });

  test("delay waits, then falls back (never continue)", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    await manager.add(page.asPage(), { pattern: "/slow", behavior: "delay", delayMs: 80 });
    const started = Date.now();
    const route = await page.dispatch("https://x.test/slow");
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    expect(route.fellBack).toBe(true);
    expect(route.continued).toBe(false);
  });

  test("a SiteGuard-blocked navigation is never mocked", async () => {
    const manager = new RouteManager({
      blockedReason: (url) => (url.includes("denied.test") ? "denied" : null),
    });
    const page = new FakePage();
    await manager.add(page.asPage(), { pattern: "denied.test", behavior: "fulfill", body: "MOCKED" });

    const nav = await page.dispatch("https://denied.test/page", true);
    expect(nav.fellBack).toBe(true);
    expect(nav.fulfilled).toBeNull();

    // Subresources keep SiteGuard's not-filtered semantics: mocking applies.
    const sub = await page.dispatch("https://denied.test/api", false);
    expect(sub.fulfilled).toMatchObject({ body: "MOCKED" });
  });

  test("invalid rules are rejected before the page is touched", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    await expect(manager.add(page.asPage(), { pattern: "", behavior: "abort" })).rejects.toThrow();
    await expect(manager.add(page.asPage(), { pattern: "/x", behavior: "fulfill", status: 99 })).rejects.toThrow();
    await expect(manager.add(page.asPage(), { pattern: "/x", behavior: "delay", delayMs: MAX_DELAY_MS + 1 })).rejects.toThrow();
    await expect(manager.add(page.asPage(), { pattern: "/x", behavior: "abort", errorCode: "nope" })).rejects.toThrow();
    expect(page.routeCalls).toBe(0);
  });

  test("the per-tab cap is enforced", async () => {
    const manager = new RouteManager({ maxRoutes: 2 });
    const page = new FakePage();
    await manager.add(page.asPage(), { pattern: "/1", behavior: "abort" });
    await manager.add(page.asPage(), { pattern: "/2", behavior: "abort" });
    await expect(manager.add(page.asPage(), { pattern: "/3", behavior: "abort" })).rejects.toThrow(
      "already has 2 routes",
    );
    expect(MAX_ROUTES_PER_TAB).toBe(20);
  });

  test("closing the tab drops its rules; clearAll unroutes everything", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    const other = new FakePage();
    await manager.add(page.asPage(), { pattern: "/a", behavior: "abort" });
    await manager.add(other.asPage(), { pattern: "/b", behavior: "abort" });
    page.emitClose();
    expect(manager.list(page.asPage())).toEqual([]);
    expect(manager.list(other.asPage())).toHaveLength(1);
    await manager.clearAll();
    expect(other.unrouteCalls).toBe(1);
    expect(manager.list(other.asPage())).toEqual([]);
  });

  test("defaults are normalized per behavior", async () => {
    const manager = new RouteManager();
    const page = new FakePage();
    const rule = await manager.add(page.asPage(), { pattern: "/x", behavior: "fulfill", body: "hi" });
    expect(rule.status).toBe(200);
    expect(rule.contentType).toContain("text/plain");
    expect(rule.patternType).toBe("substring");
    const hit = await page.dispatch("https://x.test/x");
    expect(hit.fulfilled).toMatchObject({ status: 200, body: "hi" });
  });
});

describe("formatRouteRule", () => {
  test("shows id, pattern and behavior summary, never the body", () => {
    const line = formatRouteRule({
      id: "route-7",
      pattern: "/api/err",
      patternType: "substring",
      behavior: "fulfill",
      status: 500,
      contentType: "application/json",
      body: "SECRET-BODY",
    });
    expect(line).toContain("route-7");
    expect(line).toContain("/api/err");
    expect(line).toContain("500");
    expect(line).not.toContain("SECRET-BODY");
  });

  test("flattens hostile pattern text", () => {
    const line = formatRouteRule({
      id: "route-1",
      pattern: "/api/\nforged line",
      patternType: "glob",
      behavior: "delay",
      delayMs: 250,
    });
    expect(line).not.toContain("\nforged");
    expect(line).toContain("250");
  });
});
