/// <reference lib="dom" />
/**
 * Tabs of sessions that stopped using the browser are closed, so a long-lived
 * OpenCode server does not keep one tab (about 140 MB) per session it ever
 * ran. Skips when Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

/** Short limit so the tests run in seconds; production default is 30 minutes. */
const IDLE_MS = 600;

let server: FixtureServer | null = null;
let base = "";
const handles: BrowserHandle[] = [];

beforeAll(() => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new Response(`<!doctype html><title>${new URL(req.url).pathname}</title><h1>page</h1><button>Act</button>`, {
        headers: { "content-type": "text/html" },
      }),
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
    const h = await startBrowser({ cdpAutoDetect: false, tabIdleMs: IDLE_MS, ...overrides });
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const goto = (h: BrowserHandle, sessionId: string, path: string) =>
  h.session.turn({ kind: "navigate", action: "goto", url: base + path, screenshot: false }, { sessionId });
/** Open pages in the browser, closed ones excluded. */
const openPages = (h: BrowserHandle) => h.manager.tabs.list().map((t) => t.page).filter((p) => !p.isClosed());

describe("idle session tabs", () => {
  test("a session that stopped using the browser loses its tabs; a busy session keeps its own", async () => {
    const h = await launch();
    if (!h) return;
    await goto(h, "ses_done", "a");
    await h.session.turn({ kind: "tabs", action: "open", url: base + "b" }, { sessionId: "ses_done" });
    const doneTabs = h.manager.tabs.list("ses_done").map((t) => t.page);
    expect(doneTabs).toHaveLength(2);
    // Another session keeps working the whole time.
    for (let i = 0; i < 6; i++) {
      await goto(h, "ses_busy", `busy${i}`);
      await sleep(250);
    }
    await sleep(IDLE_MS);
    await goto(h, "ses_busy", "busy-last");
    await sleep(400); // let the background sweep run
    for (const page of doneTabs) expect(page.isClosed()).toBe(true);
    expect(h.manager.tabs.list("ses_done")).toHaveLength(0);
    expect(h.manager.tabs.list("ses_busy").length).toBeGreaterThan(0);
  }, 30000);

  test("the session's next call gets a fresh tab and is told its old tabs were closed", async () => {
    const h = await launch();
    if (!h) return;
    await goto(h, "ses_back", "a");
    await goto(h, "ses_other", "x"); // keeps another tab open, so the session's own tab can close
    const old = h.manager.tabs.active("ses_back")!;
    await sleep(IDLE_MS + 500);
    expect(old.isClosed()).toBe(true);
    const result = await goto(h, "ses_back", "again");
    expect(text(result)).toContain("/again");
    expect(text(result)).toContain("closed after");
    // Said once, not on every call.
    expect(text(await goto(h, "ses_back", "twice"))).not.toContain("closed after");
  }, 30000);

  test("the browser's last tab is blanked and kept, so the browser stays open and is reused", async () => {
    const h = await launch();
    if (!h) return;
    await goto(h, "ses_only", "a");
    const only = h.manager.tabs.active("ses_only")!;
    // The harness opened a tab of its own at launch; close it so this tab is the browser's last.
    for (const page of openPages(h)) if (page !== only) await page.close();
    expect(openPages(h)).toEqual([only]);
    await sleep(IDLE_MS + 500);
    expect(only.isClosed()).toBe(false);
    expect(only.url()).toBe("about:blank");
    expect(h.manager.tabs.ownerOf(only)).toBeNull();
    // A new session takes that blank tab instead of opening another one.
    await goto(h, "ses_new", "b");
    expect(h.manager.tabs.active("ses_new")).toBe(only);
    expect(openPages(h)).toHaveLength(1);
  }, 30000);

  test("a session with a call running is never cleaned up, however long the call takes", async () => {
    const h = await launch();
    if (!h) return;
    await goto(h, "ses_long", "a");
    await goto(h, "ses_other", "x");
    const tab = h.manager.tabs.active("ses_long")!;
    // A wait longer than the idle limit.
    await h.session.turn({ kind: "wait", conditions: { ms: IDLE_MS + 600 }, timeoutMs: 5000, screenshot: false }, { sessionId: "ses_long" });
    expect(tab.isClosed()).toBe(false);
  }, 30000);

  test("a tab handed to the user is kept while the user works in it", async () => {
    const h = await launch();
    if (!h) return;
    h.manager.presence.enabled = true; // headless never presents the HUD; hand-offs need it
    try {
      await goto(h, "ses_handoff", "signin");
      await goto(h, "ses_other", "x");
      const tab = h.manager.tabs.active("ses_handoff")!;
      await h.session.turn({ kind: "handoff", reason: "Sign in." }, { sessionId: "ses_handoff" });
      await sleep(IDLE_MS + 600);
      expect(tab.isClosed()).toBe(false);
    } finally {
      h.manager.presence.enabled = false;
    }
  }, 30000);

  test("a limit of 0 turns the clean-up off", async () => {
    const h = await launch({ tabIdleMs: 0 });
    if (!h) return;
    await goto(h, "ses_keep", "a");
    await goto(h, "ses_other", "x");
    const tab = h.manager.tabs.active("ses_keep")!;
    await sleep(IDLE_MS + 500);
    expect(tab.isClosed()).toBe(false);
  }, 30000);
});
