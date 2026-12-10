/// <reference lib="dom" />
/**
 * Soak: four sessions run a seeded random mix of turns at the same time, as
 * parallel OpenCode sessions and subagents would. It checks that nothing
 * stalls, tabs do not pile up and memory stays flat.
 *
 * Gated, because it takes minutes: OPENCODE_BROWSER_SOAK=1 bun test test/soak.e2e.test.ts
 * OPENCODE_BROWSER_SOAK_TURNS (default 150 per session) and
 * OPENCODE_BROWSER_SOAK_SEED (default 1) tune and replay a run.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { TurnRequest } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const SOAK = process.env["OPENCODE_BROWSER_SOAK"] === "1";
const TURNS = Number(process.env["OPENCODE_BROWSER_SOAK_TURNS"] ?? 150);
const SEED = Number(process.env["OPENCODE_BROWSER_SOAK_SEED"] ?? 1);
const SESSIONS = 4;
/** No single call may take longer than this, success or failure. */
const STALL_MS = 20_000;

const soak = SOAK ? test : test.skip;

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;
let base = "";

beforeAll(async () => {
  if (!SOAK) return;
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    fetch(req) {
      const url = new URL(req.url);
      const html = (body: string, headers: Record<string, string> = {}) =>
        new Response(body, { headers: { "content-type": "text/html", ...headers } });
      if (url.pathname === "/never") return new Promise<Response>(() => undefined);
      if (url.pathname === "/cf-stuck") {
        return html(
          `<!doctype html><title>Just a moment...</title><div id="challenge-stage">Verify you are human</div><script>window._cf_chl_opt={}</script>`,
          { "cf-mitigated": "challenge" },
        );
      }
      const n = Number(url.pathname.split("/").pop()) || 0;
      return html(
        `<!doctype html><title>Page ${n}</title><h1>Page ${n}</h1>
<a href="/p/${n + 1}">Next page</a> <button onclick="document.getElementById('o').textContent='clicked ${n}'">Act</button>
<input id=field placeholder="Type here"><p id=o>idle</p>${"<p>Filler text for reading. </p>".repeat(30)}`,
      );
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  base = server.url;
  try {
    // Short bounds so a stuck page costs seconds, not the production defaults.
    handle = await startBrowser({ cdpAutoDetect: false, navigationTimeoutMs: 3000, challengeWaitMs: 1500 });
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
  }
}, 60000);

afterAll(async () => {
  await handle?.close();
  server?.stop();
}, 60000);

/** Small seeded generator: a failing run can be replayed with the same seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function choose(r: () => number, step: number, tabs: number): { label: string; request: TurnRequest } {
  const x = r();
  const page = () => `${base}p/${Math.floor(r() * 20)}`;
  if (x < 0.26) return { label: "navigate", request: { kind: "navigate", action: "goto", url: page(), screenshot: r() < 0.3 } };
  if (x < 0.44) return { label: "click", request: { kind: "act", actions: [{ type: "click", elementId: 1 + Math.floor(r() * 3) }], screenshot: false } };
  if (x < 0.54) return { label: "type", request: { kind: "act", actions: [{ type: "clear_and_type", selector: "#field", text: `value ${step}` }], screenshot: false } };
  if (x < 0.64) return { label: "read", request: { kind: "read", links: false, maxChars: 4000, offset: 0 } };
  if (x < 0.74) return { label: "snapshot", request: { kind: "observe", screenshot: r() < 0.5 } };
  if (x < 0.80) {
    return tabs >= 2
      ? { label: "tabs close", request: { kind: "tabs", action: "close" } }
      : { label: "tabs open", request: { kind: "tabs", action: "open", url: page() } };
  }
  if (x < 0.84) return { label: "cloudflare check", request: { kind: "navigate", action: "goto", url: base + "cf-stuck", screenshot: false } };
  if (x < 0.87) return { label: "server never answers", request: { kind: "navigate", action: "goto", url: base + "never", screenshot: false } };
  if (x < 0.91) return { label: "eval", request: { kind: "evaluate", expression: "document.title", screenshot: false } };
  return { label: "scroll", request: { kind: "act", actions: [{ type: "scroll", scrollDirection: "down", scrollAmount: 400 }], screenshot: false } };
}

describe("soak", () => {
  soak("four parallel sessions: nothing stalls, tabs stay bounded, memory stays flat", async () => {
    if (!handle) return;
    const h = handle;
    const durations: number[] = [];
    const failures: string[] = [];
    const errorKinds = new Map<string, number>();
    let completed = 0;
    let maxTabs = 0;
    let baselineRss = 0;

    const rss = (): number => {
      Bun.gc(true);
      return process.memoryUsage().rss;
    };

    async function run(index: number): Promise<void> {
      const r = rng(SEED * 1000 + index);
      const ctx = { sessionId: `ses_soak_${index}` };
      let previous = "(none)";
      for (let step = 0; step < TURNS; step++) {
        const own = h.manager.tabs.list(ctx.sessionId).length;
        const { label, request } = choose(r, step, own);
        const started = Date.now();
        const outcome = await Promise.race([
          h.session.turn(request, ctx).then(() => "ok", (error: unknown) => error),
          new Promise<string>((resolve) => setTimeout(() => resolve("STALL"), STALL_MS)),
        ]);
        const took = Date.now() - started;
        durations.push(took);
        if (outcome === "STALL") failures.push(`session ${index} step ${step} (${label}) did not finish in ${STALL_MS / 1000} s`);
        else if (outcome !== "ok") {
          const error = outcome as Error & { code?: string };
          errorKinds.set(`${label}: ${error.code ?? error.name}`, (errorKinds.get(`${label}: ${error.code ?? error.name}`) ?? 0) + 1);
          if (error.code === "TURN_TIMEOUT") failures.push(`session ${index} step ${step} (${label}) hit the turn deadline`);
          if (/has been closed|disconnected|Target page, context or browser/i.test(error.message)) {
            failures.push(`session ${index} step ${step} (${label}): the browser went away: ${error.message.split("\n")[0]}`);
            console.log(`soak: closed-target stack, session ${index} step ${step} (${label}), previous ${previous}:\n${(error.stack ?? "").split("\n").slice(0, 12).join("\n")}`);
          }
        }
        maxTabs = Math.max(maxTabs, h.manager.tabs.list().length);
        previous = `${label} (${outcome === "ok" ? "ok" : "error"})`;
        completed += 1;
        if (baselineRss === 0 && completed >= SESSIONS * Math.min(50, TURNS / 3)) baselineRss = rss();
      }
    }

    await Promise.all(Array.from({ length: SESSIONS }, (_, i) => run(i)));

    const sorted = [...durations].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)]!;
    const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
    const finalRss = rss();
    const growthMb = Math.round((finalRss - baselineRss) / 1024 / 1024);
    console.log(
      `soak: ${completed} turns, p50 ${p50} ms, p95 ${p95} ms, max ${sorted.at(-1)} ms, ` +
        `max tabs ${maxTabs}, rss growth ${growthMb} MB (seed ${SEED})`,
    );
    console.log(`soak: expected tool errors by kind: ${JSON.stringify(Object.fromEntries(errorKinds))}`);

    expect(failures).toEqual([]);
    expect(maxTabs).toBeLessThanOrEqual(SESSIONS * 3);
    expect(growthMb).toBeLessThan(150);
    // Every session still works at the end.
    for (let i = 0; i < SESSIONS; i++) {
      const last = await h.session.turn({ kind: "navigate", action: "goto", url: `${base}p/1`, screenshot: false }, { sessionId: `ses_soak_${i}` });
      expect(last.content.length).toBeGreaterThan(0);
    }
  }, 900_000);
});
