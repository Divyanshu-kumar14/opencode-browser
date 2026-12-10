/// <reference lib="dom" />
/**
 * Settle after an action, in a real browser: fast when the page does not react,
 * unchanged when it does. Skips when Chromium cannot launch unless
 * OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const STATE = "document.getElementById('state')";
/** What the Go button does when clicked, by page key. */
const SCRIPTS: Record<string, string> = {
  idle: "",
  a: `${STATE}.textContent='A'`,
  chain120: `${STATE}.textContent='A';setTimeout(function(){${STATE}.textContent='B'},120);setTimeout(function(){${STATE}.textContent='C'},240)`,
  chain200: `${STATE}.textContent='A';setTimeout(function(){${STATE}.textContent='B'},200);setTimeout(function(){${STATE}.textContent='C'},400)`,
  fetch: `fetch('/slow').then(function(){${STATE}.textContent='DONE'})`,
  late80: `setTimeout(function(){${STATE}.textContent='LATE'},80)`,
  late200: `setTimeout(function(){${STATE}.textContent='LATE'},200)`,
  late300: `setTimeout(function(){${STATE}.textContent='LATE'},300)`,
  nav: "location.href='/other'",
  busy: `setInterval(function(){${STATE}.textContent=String(Math.random())},20)`,
};

let server: FixtureServer | null = null;
let base = "";
const handles: BrowserHandle[] = [];
let main: BrowserHandle | null = null;

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 30,
    async fetch(req) {
      const url = new URL(req.url);
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
      if (url.pathname === "/slow") {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return new Response("ok");
      }
      if (url.pathname === "/other") return html("<!doctype html><title>Other</title><button id=state>NEW</button>");
      const script = SCRIPTS[url.searchParams.get("s") ?? "idle"] ?? "";
      return html(
        `<!doctype html><title>Settle</title><button id=b onclick="${script.replace(/"/g, "&quot;")}">Go</button>` +
          "<button id=state>idle</button>",
      );
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  base = server.url;
  try {
    main = await launch({});
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
  }
}, 60000);

afterAll(async () => {
  for (const h of handles) await h.close();
  server?.stop();
}, 60000);

async function launch(overrides: Record<string, unknown>): Promise<BrowserHandle> {
  const h = await startBrowser({ cdpAutoDetect: false, ...overrides });
  handles.push(h);
  return h;
}

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};
const settleMs = (t: string): number | null => {
  const m = /Settled: (?:yes|no) \((\d+)ms\)/.exec(t);
  return m ? Number(m[1]) : null;
};
const median = (xs: number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

let n = 0;
/** Load the page, click Go, and report what the agent saw. */
async function clickGo(handle: BrowserHandle, key: string): Promise<{ text: string; settle: number | null; total: number }> {
  const ctx = { sessionId: `ses_settle_${++n}` };
  await handle.session.turn({ kind: "navigate", action: "goto", url: `${base}?s=${key}`, screenshot: false }, ctx);
  const started = Date.now();
  const result = await handle.session.turn({ kind: "act", actions: [{ type: "click", selector: "#b" }], screenshot: false }, ctx);
  const body = text(result);
  return { text: body, settle: settleMs(body), total: Date.now() - started };
}

describe("settle: a page that does not react", () => {
  test("an idle click is settled in about a fifth of a second, not half a second", async () => {
    if (!main) return;
    const runs = [];
    for (let i = 0; i < 8; i++) runs.push(await clickGo(main, "idle"));
    expect(median(runs.map((r) => r.settle!))).toBeLessThanOrEqual(220);
    expect(median(runs.map((r) => r.total))).toBeLessThanOrEqual(300);
  }, 60000);
});

describe("settle: a page that reacts", () => {
  test("a click that re-renders at once is settled within about a third of a second and shows the result", async () => {
    if (!main) return;
    const runs = [];
    for (let i = 0; i < 6; i++) runs.push(await clickGo(main, "a"));
    for (const run of runs) expect(run.text).toContain('"A"');
    expect(median(runs.map((r) => r.settle!))).toBeLessThanOrEqual(340);
  }, 60000);

  test("a re-render in steps 120 ms apart is seen to the end", async () => {
    if (!main) return;
    expect((await clickGo(main, "chain120")).text).toContain('"C"');
  }, 30000);

  test("a re-render in steps 200 ms apart is seen to the end", async () => {
    if (!main) return;
    expect((await clickGo(main, "chain200")).text).toContain('"C"');
  }, 30000);

  test("a request that takes 400 ms is waited for", async () => {
    if (!main) return;
    const run = await clickGo(main, "fetch");
    expect(run.text).toContain('"DONE"');
    expect(run.settle!).toBeGreaterThanOrEqual(400);
  }, 30000);

  test("a navigation shows the new page, never the old one", async () => {
    if (!main) return;
    const run = await clickGo(main, "nav");
    expect(run.text).toContain('"NEW"');
    expect(run.text).toContain("/other");
  }, 30000);

  test("a reaction 80 ms after the click is seen", async () => {
    if (!main) return;
    expect((await clickGo(main, "late80")).text).toContain('"LATE"');
  }, 30000);
});

describe("settle: the documented cost of the fast path", () => {
  test("a first reaction 300 ms after the click is missed by default; with the idle window at 250 ms one at 200 ms is caught", async () => {
    if (!main) return;
    expect((await clickGo(main, "late300")).text).not.toContain('"LATE"');
    const slow = await launch({ settleIdleWindowMs: 250 });
    expect((await clickGo(slow, "late200")).text).toContain('"LATE"');
  }, 60000);
});

describe("settle: a page that never goes quiet", () => {
  test("a page that changes every 20 ms is given up on well before the hard cap, and reported as not settled", async () => {
    const busy = await launch({ settleMaxTimeoutMs: 1000 }).catch(() => null);
    if (!busy) return;
    const run = await clickGo(busy, "busy");
    expect(run.text).toContain("Settled: no");
    expect(run.total).toBeLessThan(1000);
  }, 30000);
});
