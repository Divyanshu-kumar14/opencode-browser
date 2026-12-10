/// <reference lib="dom" />
/**
 * The HUD's motion in a real Chromium page: the click ripple is visible and
 * lands with the cursor, the cursor never flies in from a corner, the Stop
 * button glides and never intercepts the agent's click, the hand-off panel
 * rises in, and reduced motion is respected. Skips when Chromium cannot launch
 * unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { hud, pageScripts } from "../src/core/page-agent.ts";
import { PAGE_GLOBALS } from "../src/core/som.ts";
import { loadConfig } from "../src/config.ts";
import { skipReason } from "./harness.ts";

let browser: Browser | null = null;
let context: BrowserContext | null = null;
let launchError: string | null = null;
let stops = 0;

beforeAll(async () => {
  try {
    browser = await chromium.launch({
      executablePath: loadConfig().executablePath,
      args: process.getuid?.() === 0 ? ["--no-sandbox"] : [],
    });
    context = await browser.newContext({ viewport: { width: 900, height: 600 } });
    await context.exposeBinding(PAGE_GLOBALS.stop, () => {
      stops += 1;
    });
    for (const script of pageScripts(100)) await context.addInitScript(script);
  } catch (error) {
    launchError = error instanceof Error ? error.message : String(error);
    browser = null;
  }
}, 60000);

afterAll(async () => {
  await browser?.close();
}, 30000);

function ready(): boolean {
  if (browser) return true;
  console.warn(`SKIP: ${skipReason(launchError)}`);
  return false;
}

/** A presented tab: a real navigation, so the init scripts run as in production. */
async function freshPage(html = "<body style='margin:0'>"): Promise<Page> {
  const page = await context!.newPage();
  await page.goto("data:text/html;charset=utf-8," + encodeURIComponent(html));
  await hud.present(page, true);
  stops = 0;
  return page;
}

const SR = 'document.querySelector("opencode-agent-hud").shadowRoot';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Evaluate `expression` at each time (ms) after now; returns the results in order. */
async function sampleAt<T>(page: Page, expression: string, times: number[]): Promise<T[]> {
  const started = Date.now();
  const out: T[] = [];
  for (const at of times) {
    const wait = at - (Date.now() - started);
    if (wait > 0) await sleep(wait);
    out.push((await page.evaluate(expression)) as T);
  }
  return out;
}

const cursorBox = `(() => { const r = ${SR}.querySelector(".cursor").getBoundingClientRect(); return { x: r.x, y: r.y, opacity: Number(getComputedStyle(${SR}.querySelector(".cursor")).opacity) }; })()`;
const distance = (p: { x: number; y: number }, x: number, y: number) => Math.hypot(p.x - x, p.y - y);

describe("click ripple", () => {
  test("is visible: it has size and opacity while it plays", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await hud.ripple(page, 300, 300);
    const seen = await sampleAt<{ opacity: number; width: number } | null>(
      page,
      `(() => { const e = ${SR}.querySelector(".ripple"); if (!e) return null; const r = e.getBoundingClientRect(); return { opacity: Number(getComputedStyle(e).opacity), width: r.width }; })()`,
      [20, 60, 120, 200],
    );
    const live = seen.filter((s): s is { opacity: number; width: number } => s !== null);
    expect(live.length).toBeGreaterThan(0);
    expect(Math.max(...live.map((s) => s.opacity))).toBeGreaterThanOrEqual(0.4);
    expect(Math.max(...live.map((s) => s.width))).toBeGreaterThanOrEqual(24);
    await page.close();
  });

  test("lands when the cursor does, not before", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await hud.cursor(page, 100, 100); // first appearance
    await sleep(60);
    await hud.cursor(page, 800, 500); // a long hop
    await hud.ripple(page, 800, 500);
    const count = `${SR}.querySelectorAll(".ripple").length`;
    const [early, late] = await sampleAt<number>(page, count, [40, 400]);
    expect(early).toBe(0); // the cursor is still travelling
    expect(late).toBe(1); // it has arrived and the ripple is playing
    await page.close();
  });
});

describe("cursor", () => {
  test("appears at its target and fades in; it never flies in from the corner", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await hud.cursor(page, 700, 400);
    const boxes = await sampleAt<{ x: number; y: number; opacity: number }>(page, cursorBox, [8, 40, 100]);
    for (const box of boxes) expect(distance(box, 700, 400)).toBeLessThanOrEqual(2);
    expect(boxes[1]!.opacity).toBeGreaterThanOrEqual(boxes[0]!.opacity);
    expect(boxes[2]!.opacity).toBeGreaterThanOrEqual(boxes[1]!.opacity);
    await page.close();
  });

  test("a long hop takes longer than a short one", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await hud.cursor(page, 40, 40);
    await sleep(250);
    await hud.cursor(page, 850, 550); // about 1,100 px
    const [mid, end] = await sampleAt<{ x: number; y: number }>(page, cursorBox, [120, 420]);
    expect(distance(mid!, 850, 550)).toBeGreaterThan(20); // still on its way at 120 ms
    expect(distance(end!, 850, 550)).toBeLessThanOrEqual(2); // arrived
    await sleep(100);
    await hud.cursor(page, 870, 560); // a short hop of about 11 px
    const [short] = await sampleAt<{ x: number; y: number }>(page, cursorBox, [220]);
    expect(distance(short!, 870, 560)).toBeLessThanOrEqual(2);
    await page.close();
  });
});

describe("Stop button", () => {
  test("glides to the other corner and never intercepts the agent's click on the way", async () => {
    if (!ready()) return;
    const page = await freshPage();
    const before = (await page.evaluate(
      `(() => { const stop = ${SR}.querySelector(".stop"); const r = stop.getBoundingClientRect();
        const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
        window[${JSON.stringify(PAGE_GLOBALS.hud)}].moveCursor(cx, cy);   // the agent heads for a point under the button
        const hit = ${SR}.elementFromPoint(cx, cy);                       // right after the swap starts
        return { startX: r.x, overStop: hit === stop }; })()`,
    )) as { startX: number; overStop: boolean };
    expect(before.overStop).toBe(false);
    const xs = await sampleAt<number>(
      page,
      `Math.round(${SR}.querySelector(".stop").getBoundingClientRect().x)`,
      [30, 400],
    );
    expect(xs[0]!).toBeLessThan(before.startX - 40); // under way
    expect(xs[0]!).toBeGreaterThan(40); // not there yet
    expect(Math.abs(xs[1]! - 20)).toBeLessThanOrEqual(2); // arrived at the left edge
    expect(stops).toBe(0);
    await page.close();
  });
});

describe("hand-off panel", () => {
  test("rises in, and is out of the click path once cleared", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await hud.handoff(page, "Sign in.");
    const state = `(() => { const e = ${SR}.querySelector(".handoff"); const c = getComputedStyle(e); return { opacity: Number(c.opacity), pointer: c.pointerEvents, visibility: c.visibility }; })()`;
    const [first, settled] = await sampleAt<{ opacity: number; pointer: string; visibility: string }>(page, state, [4, 300]);
    expect(first!.opacity).toBeLessThan(0.5);
    expect(settled!.opacity).toBe(1);
    expect(settled!.pointer).toBe("auto");
    await hud.handoff(page, null);
    const [cleared] = await sampleAt<{ opacity: number; pointer: string; visibility: string }>(page, state, [300]);
    expect(cleared!.visibility).toBe("hidden");
    expect(cleared!.pointer).toBe("none");
    await page.close();
  });
});

describe("reduced motion", () => {
  test("nothing pulses, travels or ripples, and feedback remains", async () => {
    if (!ready()) return;
    const page = await freshPage();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await hud.status(page, "Acting on [1]");
    await hud.cursor(page, 300, 300);
    await hud.ripple(page, 300, 300);
    await sleep(60);
    const seen = await page.evaluate(
      `(() => { const q = (s) => ${SR}.querySelector(s);
        return { dot: getComputedStyle(q(".dot")).animationName,
                 ripple: q(".ripple") ? getComputedStyle(q(".ripple")).display : "none",
                 cursorTransition: getComputedStyle(q(".cursor")).transitionProperty,
                 pillOpacity: Number(getComputedStyle(q(".pill")).opacity) }; })()`,
    ) as { dot: string; ripple: string; cursorTransition: string; pillOpacity: number };
    expect(seen.dot).toBe("none");
    expect(seen.ripple).toBe("none");
    expect(seen.cursorTransition).not.toContain("transform");
    await sleep(200);
    const pill = await page.evaluate(`Number(getComputedStyle(${SR}.querySelector(".pill")).opacity)`);
    expect(pill).toBe(1); // the status still shows
    await page.close();
  });
});

describe("frame pacing", () => {
  test("cursor hops on a busy page keep frames close to 60 fps", async () => {
    if (!ready()) return;
    const rows = Array.from({ length: 400 }, (_, i) => `<div><a href="/p${i}">Link ${i}</a> <button>Act ${i}</button></div>`).join("");
    const page = await freshPage(`<body style="margin:0">${rows}`);
    await page.evaluate(`window.__frames = []; window.__run = true; let last = performance.now();
      const tick = (t) => { window.__frames.push(t - last); last = t; if (window.__run) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);`);
    const spots = [[60, 60], [840, 540], [60, 540], [840, 60], [450, 300]];
    for (let i = 0; i < 10; i++) {
      const [x, y] = spots[i % spots.length]!;
      await hud.cursor(page, x!, y!);
      await hud.ripple(page, x!, y!);
      await sleep(350);
    }
    const frames = (await page.evaluate("window.__run = false; window.__frames")) as number[];
    const sorted = [...frames.slice(2)].sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)]!;
    const p95 = sorted[Math.floor(sorted.length * 0.95)]!;
    console.log(`HUD frame pacing over ${sorted.length} frames: p50 ${p50.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
    expect(p95).toBeLessThanOrEqual(34); // no more than two frames late at the 95th percentile
    await page.close();
  }, 30000);
});
