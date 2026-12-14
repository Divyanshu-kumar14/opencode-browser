/// <reference lib="dom" />
/**
 * AX fallback, in a real browser: a cross-origin iframe's controls join the
 * element map, act and inspect by id, and the frame stops being reported as
 * unindexed. Skips when Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle } from "./harness.ts";

const CHILD = `<!doctype html><title>Child</title>
<body style="margin:0;font:14px sans-serif">
<button id="pay" onclick="parent.postMessage('paid','*')">Pay now</button>
<label>Email <input id="email" type="email"></label>
<input id="pw" type="password" aria-label="Password" value="hunter2-in-frame">
<input id="otp" aria-label="One time code" autocomplete="one-time-code" value="123456">
<input id="card" aria-label="Card number" autocomplete="cc-number" value="4242424242424242">
<button id="dis" disabled>Disabled action</button>
<div style="height:2000px"></div>
<button id="below">Below the frame fold</button>
</body>`;

const PARENT = (child: string) => `<!doctype html><title>Parent</title>
<body style="margin:0;font:14px sans-serif">
<h1>Checkout</h1>
<button id="top">Top button</button>
<iframe id="same" srcdoc="&lt;button&gt;Same origin button&lt;/button&gt;" style="width:300px;height:80px;border:0"></iframe>
<iframe id="cross" src="${child}" style="display:block;width:420px;height:260px;border:0"></iframe>
<script>addEventListener("message", () => { document.title = "frame-clicked"; });</script>
</body>`;

let server: ReturnType<typeof Bun.serve> | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

beforeAll(async () => {
  let port = 0;
  server = Bun.serve({
    port: 0,
    hostname: "0.0.0.0",
    fetch(request) {
      const url = new URL(request.url);
      const html = url.pathname === "/child" ? CHILD : PARENT(`http://localhost:${port}/child`);
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  port = server.port!;
  base = `http://127.0.0.1:${port}/`;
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
const page = () => env!.manager.tabs.active()!;
const line = (out: string, label: string) => out.split("\n").find((l) => l.includes(`"${label}"`));
const idOf = (l: string | undefined) => Number(l?.match(/^\[(\d+)\]/)?.[1]);

async function framedPage(): Promise<string> {
  await env!.session.turn({ kind: "navigate", action: "goto", url: base });
  const child = page().frames().find((frame) => frame.url().includes("/child"));
  await child?.waitForSelector("#pay", { timeout: 10000 }).catch(() => undefined);
  return text(await env!.session.turn({ kind: "observe" }));
}

describe("cross-origin AX fallback", () => {
  test("frame controls join the map, numbered after the DOM elements", async () => {
    if (!ready()) return;
    const out = await framedPage();
    const pay = line(out, "Pay now");
    expect(pay).toBeDefined();
    expect(pay).toContain("(in frame)");
    expect(idOf(pay)).toBeGreaterThan(idOf(line(out, "Top button")));
    expect(line(out, "Email")).toBeDefined();
    expect(line(out, "Disabled action")).toContain("disabled");
    expect(line(out, "Below the frame fold")).toBeUndefined();
    expect(line(out, "Checkout")).toBeUndefined();
    // The frame has listed controls, so its origin-only line is gone.
    expect(out).not.toContain("## Frames not indexed");
    expect(out).not.toContain("cross-origin: contents are not readable");
  }, 60000);

  test("sensitive values never reach the map", async () => {
    if (!ready()) return;
    const out = await framedPage();
    expect(line(out, "Password")).toContain("[redacted]");
    expect(line(out, "One time code")).toContain("[redacted]");
    expect(line(out, "Card number")).toContain("[redacted]");
    expect(out).not.toContain("hunter2-in-frame");
    expect(out).not.toContain("123456");
    expect(out).not.toContain("4242424242424242");
  }, 60000);

  test("a same-origin frame control is indexed once", async () => {
    if (!ready()) return;
    const out = await framedPage();
    expect(out.split("\n").filter((l) => l.includes('"Same origin button"'))).toHaveLength(1);
  }, 60000);

  test("click and type by AX id act inside the frame", async () => {
    if (!ready()) return;
    const out = await framedPage();
    await env!.session.turn({
      kind: "act",
      actions: [{ type: "click", elementId: idOf(line(out, "Pay now")) }],
    });
    expect(await page().title()).toBe("frame-clicked");

    const email = idOf(line(out, "Email"));
    await env!.session.turn({
      kind: "act",
      actions: [
        { type: "click", elementId: email },
        { type: "type", elementId: email, text: "ada@example.test" },
      ],
    });
    const child = page().frames().find((frame) => frame.url().includes("/child"))!;
    expect(await child.locator("#email").inputValue()).toBe("ada@example.test");
  }, 60000);

  test("browse_inspect explains an AX id without leaking secrets", async () => {
    if (!ready()) return;
    const out = await framedPage();
    const pay = text(await env!.session.turn({ kind: "inspect", elementId: idOf(line(out, "Pay now")) }));
    expect(pay).toContain("tag: <button");
    expect(pay).toContain('text: "Pay now"');
    expect(pay).toMatch(/bbox: x=\d+, y=\d+/);

    const password = text(await env!.session.turn({ kind: "inspect", elementId: idOf(line(out, "Password")) }));
    expect(password).toContain("tag: <input");
    expect(password).toContain("[redacted]");
    expect(password).not.toContain("hunter2-in-frame");
  }, 60000);

  test("a parent overlay over the iframe keeps its controls out of the map", async () => {
    if (!ready()) return;
    await framedPage();
    await page().evaluate(() => {
      const overlay = document.createElement("div");
      overlay.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.1);z-index:9999";
      document.body.appendChild(overlay);
    });
    const out = text(await env!.session.turn({ kind: "observe" }));
    expect(line(out, "Pay now")).toBeUndefined();
    expect(out).toContain("## Frames not indexed");
  }, 60000);
});

describe("with OPENCODE_BROWSER_AX_FALLBACK=0", () => {
  test("the frame is back to an origin-only line", async () => {
    if (!ready()) return;
    const off = await startBrowser({ axFallback: false });
    try {
      await off.session.turn({ kind: "navigate", action: "goto", url: base });
      const out = text(await off.session.turn({ kind: "observe" }));
      expect(line(out, "Pay now")).toBeUndefined();
      expect(out).toContain("## Frames not indexed");
      expect(out).toMatch(/http:\/\/localhost:\d+/);
    } finally {
      await off.close();
    }
  }, 60000);
});
