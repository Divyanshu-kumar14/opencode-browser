/// <reference lib="dom" />
/**
 * Scroll telemetry in a real browser: a tall page reports its position before
 * and after a scroll, a sidebar with its own overflow is marked, and a plain
 * scroll container outside the element map is listed. Skips when Chromium
 * cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle } from "./harness.ts";

let server: ReturnType<typeof Bun.serve> | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

const tall = `<!doctype html><title>Tall</title><body style="margin:0">
<button id="top" style="margin:16px">Top button</button>
<div style="height:3000px;background:linear-gradient(#fff,#ddd)"></div>
<button id="bottom">Bottom button</button></body>`;

const nested = `<!doctype html><title>Nested scroll</title><body style="margin:0;display:flex;gap:24px">
<div id="sidebar" role="region" aria-label="Filters" style="width:220px;height:300px;overflow-y:auto;border:1px solid #000">
  <button>All</button><button>Open</button><button>Closed</button>
  <div style="height:1200px"></div><button>Last filter</button>
</div>
<div id="plain" style="width:220px;height:120px;overflow-y:auto;border:1px solid #000">
  <p>One</p><p>Two</p><div style="height:600px"></div><p>End</p>
</div></body>`;

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      const html = path === "/nested" ? nested : tall;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  base = `http://127.0.0.1:${server.port}/`;
  try {
    env = await startBrowser();
  } catch (error) {
    launchError = error instanceof Error ? error.message : String(error);
  }
}, 60000);
afterAll(async () => {
  await env?.close();
  server?.stop(true);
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

describe("scroll telemetry", () => {
  test("a tall page reports 0% first and 100% after scrolling to the bottom", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "tall" });
    const first = text(await env!.session.turn({ kind: "observe" }));
    expect(first).toMatch(/Scroll: y=0\/\d+ \(0%\)/);

    const scrolled = text(
      await env!.session.turn({
        kind: "act",
        actions: [{ type: "scroll", scrollDirection: "down", scrollAmount: 10000 }],
        screenshot: false,
      }),
    );
    expect(scrolled).toMatch(/Scroll: y=[1-9]\d*\/\d+ \(100%\)/);
  }, 60000);

  test("an indexed sidebar is marked and a plain scroll container is listed", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "nested" });
    const out = text(await env!.session.turn({ kind: "observe", screenshot: false }));

    const sidebar = out.split("\n").find((line) => line.includes('"Filters"'));
    expect(sidebar).toBeDefined();
    expect(sidebar).toContain("scroll=");

    expect(out).toContain("## Scrollable containers");
    expect(out).toContain("#plain");
    // The selector, an optional quoted label, then the position.
    expect(out).toMatch(/#plain(?: "[^"]*")? y=\d+\/\d+ \(\d+%\)/);
  }, 60000);
});
