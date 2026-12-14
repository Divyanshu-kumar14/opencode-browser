/// <reference lib="dom" />
/**
 * browse_route in a real browser: fulfill, abort and delay rules on the
 * session's own tab, list/clear lifecycle, session isolation, tab-close
 * cleanup, and SiteGuard precedence for blocked navigations. Skips when
 * Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const PAGE = `<!doctype html><title>Routes</title><pre id=out>pending</pre>
<script>
fetch("/api/data")
  .then((r) => r.text().then((t) => { document.getElementById("out").textContent = "status:" + r.status + " " + t; }))
  .catch(() => { document.getElementById("out").textContent = "fetch-failed"; });
</script>`;

let server: FixtureServer | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";
const extraHandles: BrowserHandle[] = [];

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/data") {
        return new Response("real-data", { headers: { "content-type": "text/plain" } });
      }
      if (url.pathname === "/target") {
        return new Response("<!doctype html><title>Target</title><h1>real-target</h1>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (url.pathname === "/nav") {
        const host = url.host.replace("127.0.0.1", "localhost");
        return new Response(
          `<!doctype html><title>Nav</title><a id=out-link href="http://${host}/target">Leave</a>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response(PAGE, { headers: { "content-type": "text/html" } });
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  base = server.url.replace(/\/$/, "");
  try {
    env = await startBrowser();
  } catch (error) {
    launchError = error instanceof Error ? error.message : String(error);
  }
}, 60000);

afterAll(async () => {
  await env?.close();
  for (const h of extraHandles) await h.close();
  server?.stop();
}, 60000);

function ready(): boolean {
  if (env) return true;
  console.warn(`SKIP: ${skipReason(launchError)}`);
  return false;
}

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};
const page = () => env!.manager.tabs.active()!;
const outText = async (): Promise<string> =>
  page().evaluate(() => document.getElementById("out")?.textContent ?? "");
const waitOut = async (needle: string) => {
  await page().waitForFunction(
    (t: string) => document.getElementById("out")?.textContent?.includes(t) ?? false,
    needle,
    { timeout: 15000 },
  );
};
const reload = () => env!.session.turn({ kind: "navigate", action: "reload" });

describe("browse_route", () => {
  test("fulfill answers a matching request with the mocked 500 JSON", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/" });
    await waitOut("real-data");

    const added = text(
      await env!.session.turn({
        kind: "route",
        action: "add",
        pattern: "/api/data",
        patternType: "substring",
        behavior: "fulfill",
        status: 500,
        contentType: "application/json",
        body: '{"error":"mocked","key":"LISTSECRET"}',
      }),
    );
    expect(added).toContain("route-");
    expect(urlOf(added)).toBe(base + "/");

    await reload();
    await waitOut("mocked");
    expect(await outText()).toContain("status:500");
    expect(await outText()).not.toContain("real-data");
  }, 60000);

  test("list shows the rule without echoing the body", async () => {
    if (!ready()) return;
    const out = text(await env!.session.turn({ kind: "route", action: "list" }));
    expect(out).toContain("/api/data");
    expect(out).toContain("500");
    expect(out).toContain("application/json");
    expect(out).not.toContain("LISTSECRET");
  }, 60000);

  test("abort fails the fetch; clearing all restores the real response", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "route", action: "clear" });
    await reload();
    await waitOut("real-data");

    await env!.session.turn({
      kind: "route",
      action: "add",
      pattern: "/api/data",
      behavior: "abort",
      errorCode: "failed",
    });
    await reload();
    await waitOut("fetch-failed");
    expect(await outText()).toBe("fetch-failed");
  }, 60000);

  test("delay holds the request for the configured latency", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "route", action: "clear" });
    await env!.session.turn({
      kind: "route",
      action: "add",
      pattern: "/api/data",
      behavior: "delay",
      delayMs: 1200,
    });
    const started = Date.now();
    await reload();
    await waitOut("real-data");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1100);
  }, 60000);

  test("clear by id removes just that route; unknown ids are reported", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "route", action: "clear" });
    await env!.session.turn({ kind: "route", action: "add", pattern: "/api/data", behavior: "abort" });

    const listed = text(await env!.session.turn({ kind: "route", action: "list" }));
    const id = listed.match(/route-\d+/)?.[0];
    expect(id).toBeDefined();

    const unknown = text(await env!.session.turn({ kind: "route", action: "clear", id: "route-999999" }));
    expect(unknown).toContain("No route route-999999");

    const removed = text(await env!.session.turn({ kind: "route", action: "clear", id: id! }));
    expect(removed).toContain(`Removed route ${id}`);
    await reload();
    await waitOut("real-data");
  }, 60000);

  test("routes never leak into another session's tab", async () => {
    if (!ready()) return;
    const otherCtx = { sessionId: "ses_route_other" };
    await env!.session.turn({
      kind: "route",
      action: "add",
      pattern: "/api/data",
      behavior: "fulfill",
      body: "main-mock",
    });
    await reload();
    await waitOut("main-mock");

    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/" }, otherCtx);
    const otherPage = env!.manager.tabs.active("ses_route_other")!;
    await otherPage.waitForFunction(
      (t: string) => document.getElementById("out")?.textContent?.includes(t) ?? false,
      "real-data",
      { timeout: 15000 },
    );
    const otherList = text(await env!.session.turn({ kind: "route", action: "list" }, otherCtx));
    expect(otherList).toContain("No network routes on this tab");
    await env!.session.turn({ kind: "route", action: "clear" });
  }, 60000);

  test("closing the tab drops its routes", async () => {
    if (!ready()) return;
    await env!.session.turn({
      kind: "route",
      action: "add",
      pattern: "/api/data",
      behavior: "fulfill",
      body: "closed-tab-mock",
    });
    const closedPage = page();
    await closedPage.close();
    // The manager drops the entry on the close event; poll briefly for it.
    for (let i = 0; i < 30 && env!.manager.routes.list(closedPage).length > 0; i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(env!.manager.routes.list(closedPage)).toEqual([]);
    const out = text(await env!.session.turn({ kind: "route", action: "list" }));
    expect(out).toContain("No network routes on this tab");
  }, 60000);
});

describe("browse_route with site rules", () => {
  test("a fulfill rule cannot unblock a denied navigation", async () => {
    if (!ready()) return;
    let denied: BrowserHandle | null = null;
    try {
      denied = await startBrowser({ denyOrigins: "localhost" });
      extraHandles.push(denied);
    } catch {
      return;
    }
    await denied.session.turn({ kind: "navigate", action: "goto", url: base + "/nav" });
    await denied.session.turn({
      kind: "route",
      action: "add",
      pattern: "localhost",
      behavior: "fulfill",
      status: 200,
      contentType: "text/html",
      body: "<!doctype html><title>Mock</title><h1>MOCKED-NAV</h1>",
    });
    const r = await denied.session.turn({ kind: "act", actions: [{ type: "click", selector: "#out-link" }] });
    const out = text(r);
    expect(out).toContain("Blocked: localhost is blocked by OPENCODE_BROWSER_DENY_ORIGINS");
    expect(out).not.toContain("MOCKED-NAV");
    const body = await denied.manager.tabs.active()!.evaluate(() => document.body.innerText);
    expect(body).toContain("Blocked by the OpenCode browser site rules");
    expect(body).not.toContain("MOCKED-NAV");
    expect(body).not.toContain("real-target");
  }, 60000);
});

function urlOf(out: string): string {
  return out.split("\n")[0]?.replace("URL: ", "").split(" — ")[0] ?? "";
}
