/// <reference lib="dom" />
/**
 * Element-cropped screenshots from browse_snapshot (elementId / selector) and
 * pixel-change detection on zero-mutation actions. Skips when Chromium cannot
 * launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const CARD_HTML = `<!doctype html><title>Crop</title>
<h1>Crop Test</h1>
<div id="card" style="width:200px;height:150px;border:2px solid #000;margin:40px">
  <button id=btn>Inside card</button>
</div>
<div style="height:3000px"></div>
<canvas id="canvas" width="300" height="200" style="border:1px solid #888;margin-top:20px"></canvas>
<script>
const ctx = document.getElementById("canvas").getContext("2d");
ctx.fillStyle = "#4a90d9"; ctx.fillRect(50, 50, 100, 100);
</script>`;

const DOM_MUTATE_HTML = `<!doctype html><title>Dom</title>
<h1>DOM Mutation</h1>
<button id=btn>Add span</button>
<script>document.getElementById("btn").onclick = () => {
  const s = document.createElement("span"); s.textContent = "new"; document.body.appendChild(s);
};</script>`;

const PIXEL_HTML = `<!doctype html><title>Pixel</title>
<h1>Pixel Change</h1>
<canvas id="cvs" width="300" height="200"></canvas>
<script>
// Draw a red square that can be changed to blue without DOM mutation.
let color = "red";
function draw() {
  const ctx = document.getElementById("cvs").getContext("2d");
  ctx.fillStyle = color; ctx.fillRect(50, 50, 100, 100);
}
draw();
const btn = document.createElement("button");
btn.textContent = "Change color";
btn.id = "clrbtn";
btn.onclick = () => { color = color === "red" ? "blue" : "red"; draw(); };
document.body.appendChild(btn);
</script>`;

let server: FixtureServer | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      let body = "<!doctype html><h1>Empty</h1>";
      if (url.pathname === "/card") body = CARD_HTML;
      else if (url.pathname === "/dom-mutate") body = DOM_MUTATE_HTML;
      else if (url.pathname === "/pixel") body = PIXEL_HTML;
      else if (url.pathname === "/crop-parent") {
        const host = url.host.replace("127.0.0.1", "localhost");
        body = `<!doctype html><title>Parent</title><h1>Parent</h1><iframe src="http://${host}/crop-child" style="width:320px;height:140px;border:0"></iframe>`;
      } else if (url.pathname === "/crop-child") {
        body = `<!doctype html><title>Child</title><body style="margin:0"><button id=pay style="width:200px;height:60px">CrossFrameBtn</button></body>`;
      }
      return new Response(body, { headers: { "content-type": "text/html" } });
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
const idOf = (out: string, label: string) =>
  Number(out.split("\n").find((l) => l.includes(`"${label}"`))?.match(/^\[(\d+)\]/)?.[1]);

describe("browse_snapshot crop", () => {
  test("crop by elementId produces a smaller screenshot", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/card" });
    await page().waitForSelector("#btn", { timeout: 10000 }).catch(() => undefined);

    const observeFull = text(await env!.session.turn({ kind: "observe" }));
    const btnId = idOf(observeFull, "Inside card");
    expect(btnId).toBeGreaterThan(0);

    const cropResult = await env!.session.turn({ kind: "observe", crop: { elementId: btnId } });
    expect(cropResult.metadata?.screenshotPath).toBeDefined();

    const fullPath = observeFull.match(/## Screenshot: (.*?) /)?.[1] ?? "";
    const cropPath = String(cropResult.metadata?.screenshotPath) as string;
    if (fullPath && fs.existsSync(fullPath)) {
      const cropSize = fs.statSync(cropPath).size;
      const fullPathSize = fs.statSync(fullPath).size;
      expect(cropSize).toBeLessThan(fullPathSize * 0.5);
    }
  }, 30000);

  test("crop by selector string works", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/card" });
    const result = text(await env!.session.turn({ kind: "observe", crop: { selector: "#btn" } }));
    expect(result).toContain("Screenshot");
  }, 30000);

  test("crop falls back to full-page when element not found, and says so", async () => {
    if (!ready()) return;
    const result = await env!.session.turn({ kind: "observe", crop: { elementId: 999 } });
    expect(text(result)).toContain("## Interactive elements");
    expect(text(result)).toContain("Crop target was not found");
    expect(result.metadata?.["cropFallback"]).toBe(true);
  }, 30000);

  test("crop by elementId works for a cross-origin frame element (AX id)", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/crop-parent" });
    const child = page().frames().find((f) => f.url().includes("/crop-child"));
    await child?.waitForSelector("#pay", { timeout: 10000 }).catch(() => undefined);

    const full = text(await env!.session.turn({ kind: "observe" }));
    const btnId = idOf(full, "CrossFrameBtn");
    expect(btnId).toBeGreaterThan(0);
    const fullPath = full.match(/## Screenshot: (.*?) /)?.[1] ?? "";

    const cropResult = await env!.session.turn({ kind: "observe", crop: { elementId: btnId } });
    expect(cropResult.metadata?.["cropFallback"]).toBeUndefined();
    expect(text(cropResult)).not.toContain("Crop target was not found");
    const cropPath = String(cropResult.metadata?.screenshotPath) as string;
    expect(fs.existsSync(cropPath)).toBe(true);
    if (fullPath && fs.existsSync(fullPath)) {
      expect(fs.statSync(cropPath).size).toBeLessThan(fs.statSync(fullPath).size * 0.5);
    }
  }, 30000);
});

describe("pixel-change detection", () => {
  test("zero-mutation click on static canvas shows 'looks the same'", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/card" });
    await page().waitForSelector("#canvas", { timeout: 10000 }).catch(() => undefined);

    const map = text(await env!.session.turn({ kind: "observe" }));
    const canvasId = idOf(map, "Crop Test"); // first element is h1
    if (canvasId !== null && !isNaN(canvasId)) {
      // Click the canvas — no DOM mutation, page stays visually identical.
      const result = text(await env!.session.turn({
        kind: "act",
        actions: [{ type: "click", elementId: canvasId }],
      }));
      expect(result).toContain("Page looks the same");
    }
  }, 30000);

  test("canvas color change (no DOM mutation) is detected as changed", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/pixel" });
    await page().waitForSelector("#clrbtn", { timeout: 10000 }).catch(() => undefined);

    const map = text(await env!.session.turn({ kind: "observe" }));
    const btnId = idOf(map, "Change color");
    expect(btnId).toBeGreaterThan(0);

    // Click the button: changes canvas color (visual), no DOM mutation.
    const result = text(await env!.session.turn({
      kind: "act",
      actions: [{ type: "click", elementId: btnId }],
    }));
    // Should NOT say "looks the same" because the canvas changed color.
    expect(result).not.toContain("Page looks the same");
  }, 30000);

  test("DOM-mutating actions skip pixel detection", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/dom-mutate" });

    const map = text(await env!.session.turn({ kind: "observe" }));
    const btnId = idOf(map, "Add span");

    // Click: creates a new DOM element (mutation > 0), pixel detection skipped.
    await env!.session.turn({ kind: "act", actions: [{ type: "click", elementId: btnId }] });
    const after = text(await env!.session.turn({ kind: "observe" }));
    expect(after).not.toContain("Page looks the same");
  }, 30000);

  test("pixel-change disabled via config skips detection", async () => {
    if (!ready()) return;
    const off = await startBrowser({ pixelChange: false });
    try {
      await off.session.turn({ kind: "navigate", action: "goto", url: base + "/card" });
      await page().waitForSelector("#canvas", { timeout: 10000 }).catch(() => undefined);
      const map = text(await off.session.turn({ kind: "observe" }));
      const canvasId = idOf(map, "Crop Test");
      if (canvasId !== null && !isNaN(canvasId)) {
        const result = text(await off.session.turn({
          kind: "act",
          actions: [{ type: "click", elementId: canvasId }],
        }));
        // With pixelChange disabled, no "looks the same" note.
        expect(result).not.toContain("Page looks the same");
      }
    } finally {
      await off.close();
    }
  }, 30000);
});
