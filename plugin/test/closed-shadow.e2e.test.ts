/// <reference lib="dom" />
/**
 * Closed shadow roots in a real browser: controls inside them join the map
 * marked `(closed shadow)`, act by id (via registered coordinates — no CSS
 * locator can pierce a closed root), inspect by id, and never leak secrets.
 * Skips when Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const PAGE = `<!doctype html><title>Closed</title>
<h1>Closed shadow test</h1>
<button id=mainbtn>MainBtn</button>
<pre id=out>idle</pre>
<div id=host1></div>
<div id=openhost></div>
<div id=host2></div>
<script>
(function () {
  var out = document.getElementById("out");
  document.getElementById("mainbtn").addEventListener("click", function () { out.textContent = "main-clicked"; });
  var r1 = document.getElementById("host1").attachShadow({ mode: "closed" });
  r1.innerHTML =
    '<button id="cb" style="width:170px;height:46px">ClosedBtn</button>' +
    '<input id="ci" placeholder="Closed name" style="width:150px;height:32px">' +
    '<input id="cpw" type="password" aria-label="Closed password" value="closed-secret">';
  r1.getElementById("cb").addEventListener("click", function () { document.title = "closed-clicked"; });
  r1.getElementById("ci").addEventListener("input", function (e) { out.textContent = "typed:" + e.target.value; });

  var r2 = document.getElementById("host2").attachShadow({ mode: "closed" });
  r2.innerHTML = '<div style="height:2000px"></div><button id="far">FarClosedBtn</button>';

  var r3 = document.getElementById("openhost").attachShadow({ mode: "open" });
  r3.innerHTML = '<button id="ob">OpenBtn</button>';
})();
</script>`;

let server: FixtureServer | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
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
const line = (out: string, label: string) => out.split("\n").find((l) => l.includes(`"${label}"`));
const idOf = (l: string | undefined) => Number(l?.match(/^\[(\d+)\]/)?.[1]);
const countLabel = (out: string, label: string) =>
  out.split("\n").filter((l) => l.includes(`"${label}"`)).length;

async function observeClosed(): Promise<string> {
  await page().waitForFunction(() => document.title !== "", undefined, { timeout: 10000 }).catch(() => undefined);
  return text(await env!.session.turn({ kind: "observe" }));
}

describe("closed shadow roots", () => {
  test("controls are indexed once, marked (closed shadow), secrets redacted", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/" });
    const out = await observeClosed();

    const closedBtn = line(out, "ClosedBtn");
    expect(closedBtn).toBeDefined();
    expect(closedBtn).toContain("(closed shadow)");
    expect(idOf(closedBtn)).toBeGreaterThan(idOf(line(out, "MainBtn")));

    expect(line(out, "Closed name")).toBeDefined();
    expect(line(out, "Closed password")).toContain("[redacted]");
    expect(out).not.toContain("closed-secret");

    // Controls the DOM annotator already sees are not duplicated by the AX pass.
    expect(countLabel(out, "OpenBtn")).toBe(1);
    expect(countLabel(out, "MainBtn")).toBe(1);

    // Below the fold inside a closed root: out of the map.
    expect(line(out, "FarClosedBtn")).toBeUndefined();
  }, 60000);

  test("main-frame ids still click and inspect after the closed-shadow pass", async () => {
    if (!ready()) return;
    const out = await observeClosed();
    const mainId = idOf(line(out, "MainBtn"));
    const insp = text(await env!.session.turn({ kind: "inspect", elementId: mainId }));
    expect(insp).toContain("tag: <button");
    expect(insp).toContain('"MainBtn"');
    await env!.session.turn({ kind: "act", actions: [{ type: "click", elementId: mainId }] });
    expect(await page().evaluate(() => document.getElementById("out")?.textContent)).toBe("main-clicked");
  }, 60000);

  test("click by id activates a closed-shadow button", async () => {
    if (!ready()) return;
    const out = await observeClosed();
    await env!.session.turn({
      kind: "act",
      actions: [{ type: "click", elementId: idOf(line(out, "ClosedBtn")) }],
    });
    expect(await page().title()).toBe("closed-clicked");
  }, 60000);

  test("type by id fills a closed-shadow input", async () => {
    if (!ready()) return;
    const out = await observeClosed();
    await env!.session.turn({
      kind: "act",
      actions: [{ type: "type", elementId: idOf(line(out, "Closed name")), text: "hello-closed" }],
    });
    const shown = await page().evaluate(() => document.getElementById("out")?.textContent ?? "");
    expect(shown).toBe("typed:hello-closed");
  }, 60000);

  test("inspect explains a closed-shadow id without leaking the password", async () => {
    if (!ready()) return;
    const out = await observeClosed();
    const btn = text(await env!.session.turn({ kind: "inspect", elementId: idOf(line(out, "ClosedBtn")) }));
    expect(btn).toContain("tag: <button");
    expect(btn).toContain('"ClosedBtn"');
    expect(btn).toMatch(/bbox: x=\d+, y=\d+/);

    const pw = text(await env!.session.turn({ kind: "inspect", elementId: idOf(line(out, "Closed password")) }));
    expect(pw).toContain("tag: <input");
    expect(pw).toContain("[redacted]");
    expect(pw).not.toContain("closed-secret");
  }, 60000);

  test("with the AX fallback off, closed controls stay out of the map", async () => {
    if (!ready()) return;
    const off = await startBrowser({ axFallback: false });
    try {
      await off.session.turn({ kind: "navigate", action: "goto", url: base + "/" });
      const out = text(await off.session.turn({ kind: "observe" }));
      expect(line(out, "ClosedBtn")).toBeUndefined();
      expect(line(out, "OpenBtn")).toBeDefined();
    } finally {
      await off.close();
    }
  }, 60000);
});
