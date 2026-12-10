/// <reference lib="dom" />
/**
 * A turn can never stall: every wait is bounded, and a whole turn has a
 * deadline that frees its session. Skips when Chromium cannot launch unless
 * OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PlaywrightBrowserSession } from "../src/core/browser-session.ts";
import { perceive } from "../src/core/perception.ts";
import { schema as interactSchema } from "../src/tools/interact.ts";
import { fingerprintUrl, redactUrl } from "../src/core/url-policy.ts";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

let server: FixtureServer | null = null;
let base = "";
const handles: BrowserHandle[] = [];

beforeAll(() => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // /never holds its connection; Bun's default would drop it after 10 s and hide a stall.
    idleTimeout: 60,
    fetch(req) {
      const url = new URL(req.url);
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/never") return new Promise<Response>(() => undefined);
      if (url.pathname === "/ok") return html("<!doctype html><title>OK</title><h1>fine</h1><button>Still here</button>");
      if (url.pathname === "/closer") return html("<!doctype html><title>Closer</title><button id=bye onclick='window.close()'>Done, close this window</button>");
      return html(
        "<!doctype html><title>Start</title><a id=slow href='/never'>A slow site</a><button id=b>Button</button>",
      );
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  base = server.url;
});

afterAll(async () => {
  for (const h of handles) await h.close();
  server?.stop();
}, 60000);

async function launch(overrides: Record<string, unknown> = {}): Promise<BrowserHandle | null> {
  try {
    const h = await startBrowser({ cdpAutoDetect: false, ...overrides });
    handles.push(h);
    return h;
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
    return null;
  }
}

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};

describe("a click that starts a navigation to a server that never answers", () => {
  test("returns within the perception budget instead of waiting on the tab, and the session carries on", async () => {
    const h = await launch({ perceptionTimeoutMs: 4000 });
    if (!h) return;
    const ctx = { sessionId: "ses_slow_link" };
    await h.session.turn({ kind: "navigate", action: "goto", url: base, screenshot: false }, ctx);
    const started = Date.now();
    const result = await h.session.turn({ kind: "act", actions: [{ type: "click", selector: "#slow" }], screenshot: false }, ctx);
    const took = Date.now() - started;
    console.log(`click on a link to a server that never answers: ${took} ms`);
    // settle (at most 2.5 s) + bounded probes + the 1 s budget for a tab that is still loading.
    expect(took).toBeLessThan(7000);
    expect(text(result)).toContain("URL:");
    expect(text(result)).toContain("still loading");
    expect(text(result)).toContain("/never");
    const next = await h.session.turn({ kind: "navigate", action: "goto", url: base + "ok", screenshot: false }, ctx);
    expect(text(next)).toContain("Still here");
  }, 60000);
});

describe("a navigation that never gets an answer does not wedge the tab", () => {
  test("after a goto times out, the tab can still be read and acted on", async () => {
    const h = await launch({ navigationTimeoutMs: 3000 });
    if (!h) return;
    const ctx = { sessionId: "ses_goto_timeout" };
    await h.session.turn({ kind: "navigate", action: "goto", url: base + "ok", screenshot: false }, ctx);
    const error = await h.session
      .turn({ kind: "navigate", action: "goto", url: base + "never", screenshot: false }, ctx)
      .then(() => null, (e: unknown) => e as Error);
    expect(error?.message).toMatch(/Timeout/);
    // Before the fix each of these waited on the dead navigation until the server let go (60 s here).
    for (const turn of [
      { kind: "read", links: false, maxChars: 2000, offset: 0 },
      { kind: "observe", screenshot: false },
      { kind: "evaluate", expression: "document.title", screenshot: false },
    ] as const) {
      const started = Date.now();
      const result = await h.session.turn(turn, ctx);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(text(result)).toContain("OK");
    }
  }, 60000);

  test("a click-started navigation that stays unanswered is cancelled once it is 5 s old, and the agent is told", async () => {
    const h = await launch({ perceptionTimeoutMs: 4000 });
    if (!h) return;
    const ctx = { sessionId: "ses_stale_nav" };
    await h.session.turn({ kind: "navigate", action: "goto", url: base, screenshot: false }, ctx);
    const clicked = await h.session.turn({ kind: "act", actions: [{ type: "click", selector: "#slow" }], screenshot: false }, ctx);
    expect(text(clicked)).toContain("still loading");
    await new Promise((resolve) => setTimeout(resolve, 5500)); // the load is now older than 5 s
    const started = Date.now();
    const read = await h.session.turn({ kind: "read", links: false, maxChars: 2000, offset: 0 }, ctx);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(text(read)).toContain("A slow site"); // the previous page is readable again
    expect(text(read)).toContain("load was cancelled");
    expect(text(read)).toContain("/never");
  }, 60000);
});

describe("sessions that start at the same moment", () => {
  test("each gets a tab of its own, never one another session just created", async () => {
    const h = await launch();
    if (!h) return;
    for (let round = 0; round < 6; round++) {
      const pages = await Promise.all(
        Array.from({ length: 10 }, (_, i) => h.manager.ensureActivePage(`race_${round}_${i}`)),
      );
      expect(new Set(pages).size).toBe(10);
      for (let i = 0; i < pages.length; i++) expect(h.manager.tabs.ownerOf(pages[i]!)).toBe(`race_${round}_${i}`);
    }
  }, 60000);
});

describe("a session whose tab closes by itself", () => {
  test("the next call does not fail with 'Target page has been closed'; it gets a fresh tab", async () => {
    const h = await launch();
    if (!h) return;
    const ctx = { sessionId: "ses_self_close" };
    await h.session.turn({ kind: "navigate", action: "goto", url: base, screenshot: false }, ctx);
    const page = h.manager.tabs.active(ctx.sessionId)!;
    // The page closes its own window in the middle of the agent's work (or the tab crashes).
    await page.evaluate("window.close()").catch(() => undefined);
    await page.close().catch(() => undefined);
    const result = await h.session.turn({ kind: "act", actions: [{ type: "scroll", scrollDirection: "down", scrollAmount: 200 }], screenshot: false }, ctx);
    expect(text(result)).toContain("URL:");
    expect(h.manager.tabs.active(ctx.sessionId)).not.toBe(page);
  }, 30000);

  test("a call queued behind another call of the same session survives that call closing the tab", async () => {
    const h = await launch();
    if (!h) return;
    const ctx = { sessionId: "ses_close_queued" };
    await h.session.turn({ kind: "navigate", action: "goto", url: base, screenshot: false }, ctx);
    // Two calls arrive together; the first closes the session's only tab.
    const [closed, next] = await Promise.allSettled([
      h.session.turn({ kind: "tabs", action: "close" }, ctx),
      h.session.turn({ kind: "act", actions: [{ type: "click", selector: "#b" }], screenshot: false }, ctx),
    ]);
    expect(closed.status).toBe("fulfilled");
    if (next.status === "rejected") expect(String((next.reason as Error).message)).not.toMatch(/has been closed/);
  }, 30000);
});

describe("a new session never takes another session's tab", () => {
  test("a session that starts while another is still on the launch tab gets a tab of its own", async () => {
    const h = await launch();
    if (!h) return;
    // Session A's first call lands on the blank launch tab and is still on about:blank when B starts.
    await h.session.turn({ kind: "read", links: false, maxChars: 500, offset: 0 }, { sessionId: "ses_first" });
    const first = h.manager.tabs.active("ses_first")!;
    expect(first.url()).toBe("about:blank");
    await h.session.turn({ kind: "read", links: false, maxChars: 500, offset: 0 }, { sessionId: "ses_second" });
    const second = h.manager.tabs.active("ses_second")!;
    expect(second).not.toBe(first);
    expect(h.manager.tabs.ownerOf(first)).toBe("ses_first");
    expect(h.manager.tabs.active("ses_first")).toBe(first);
  }, 30000);
});

describe("an action on an element that is not there", () => {
  test("fails at once with a clear message instead of waiting 10 s", async () => {
    const h = await launch();
    if (!h) return;
    const ctx = { sessionId: "ses_missing_target" };
    await h.session.turn({ kind: "read", links: false, maxChars: 500, offset: 0 }, ctx); // a blank tab
    for (const action of [
      { type: "clear_and_type", selector: "#field", text: "hi" },
      { type: "click", selector: "#nothing-here" },
      { type: "hover", selector: "#nothing-here" },
    ] as const) {
      const started = Date.now();
      const error = await h.session
        .turn({ kind: "act", actions: [action], screenshot: false }, ctx)
        .then(() => null, (e: unknown) => e as Error & { code?: string });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(error).not.toBeNull();
      expect(error!.message).toContain("no element matches");
      expect(error!.code).toBe("INVALID_INPUT");
    }
  }, 30000);
});

describe("a click that closes its own tab", () => {
  test("is a success, and the session carries on in a tab of its own", async () => {
    const h = await launch();
    if (!h) return;
    const ctx = { sessionId: "ses_click_closes" };
    // The agent's popup: opened by the agent's own page, so it is the agent's tab.
    await h.session.turn({ kind: "navigate", action: "goto", url: base + "ok", screenshot: false }, ctx);
    await h.session.turn({ kind: "evaluate", expression: `window.open(${JSON.stringify(base + "closer")}); 1`, screenshot: false }, ctx);
    const popup = h.manager.tabs.active(ctx.sessionId)!;
    await popup.waitForLoadState("domcontentloaded");
    expect(popup.url()).toContain("/closer");
    const result = await h.session.turn({ kind: "act", actions: [{ type: "click", selector: "#bye" }], screenshot: false }, ctx);
    expect(popup.isClosed()).toBe(true);
    // The opener is the session's tab again, and the agent is told what happened.
    expect(text(result)).toContain("Still here");
    expect(text(result)).toContain("closed");
  }, 30000);
});

describe("a turn deadline", () => {
  test("frees the session when a turn hangs, with a typed error, and the next call works", async () => {
    const h = await launch({ evalTimeoutMs: 120_000 });
    if (!h) return;
    const session = new PlaywrightBrowserSession(h.manager, perceive, { turnDeadlineMs: 2000 });
    const ctx = { sessionId: "ses_deadline" };
    await session.turn({ kind: "navigate", action: "goto", url: base + "ok", screenshot: false }, ctx);
    const started = Date.now();
    const error = await session
      .turn({ kind: "evaluate", expression: "new Promise(() => {})", screenshot: false }, ctx)
      .then(() => null, (e: unknown) => e as Error & { code?: string });
    expect(error).not.toBeNull();
    expect(error!.code).toBe("TURN_TIMEOUT");
    expect(error!.message).toContain("browse_snapshot");
    expect(Date.now() - started).toBeLessThan(4000);
    // The session's queue is free again.
    const next = await session.turn({ kind: "observe", screenshot: false }, ctx);
    expect(text(next)).toContain("Still here");
  }, 60000);
});

describe("browse_eval approval", () => {
  test("is refused when the page changed only in its query string since approval", async () => {
    const h = await launch();
    if (!h) return;
    const ctx = { sessionId: "ses_eval_query" };
    const approved = base + "ok?account=alice";
    const now = base + "ok?account=bob";
    await h.session.turn({ kind: "navigate", action: "goto", url: now, screenshot: false }, ctx);
    const error = await h.session
      .turn(
        { kind: "evaluate", expression: "document.title", approvedUrl: redactUrl(approved), approvedHash: fingerprintUrl(approved), screenshot: false },
        ctx,
      )
      .then(() => null, (e: unknown) => e as Error);
    expect(error).not.toBeNull();
    expect(error!.message).toContain("page changed since browse_eval was approved");
    // Nothing of the query string is shown.
    expect(error!.message).not.toContain("alice");
    expect(error!.message).not.toContain("bob");
    // The same page is still allowed.
    const same = await h.session.turn(
      { kind: "evaluate", expression: "document.title", approvedUrl: redactUrl(now), approvedHash: fingerprintUrl(now), screenshot: false },
      ctx,
    );
    expect(text(same)).toContain("OK");
  }, 30000);
});

describe("tool limits", () => {
  test("a scroll amount is capped, so one call cannot ask for an absurd distance", () => {
    expect(interactSchema.safeParse({ type: "scroll", scrollAmount: 500 }).success).toBe(true);
    expect(interactSchema.safeParse({ type: "scroll", scrollAmount: -10000 }).success).toBe(true);
    expect(interactSchema.safeParse({ type: "scroll", scrollAmount: 1e9 }).success).toBe(false);
    expect(interactSchema.safeParse({ type: "scroll", scrollAmount: -1e9 }).success).toBe(false);
  });
});
