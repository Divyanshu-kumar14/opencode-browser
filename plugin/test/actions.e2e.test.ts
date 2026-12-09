/// <reference lib="dom" />
/**
 * Actions that cannot happen fail fast instead of hanging the turn. Skips
 * when Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

// A cookie banner covers the button for good.
const COVERED_HTML = `<!doctype html><title>Covered</title>
<button id=go style="position:fixed;top:40px;left:40px">Continue</button>
<div style="position:fixed;inset:0;background:rgba(0,0,0,.4)">Accept cookies?</div>`;

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(COVERED_HTML, { headers: { "content-type": "text/html" } }),
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  try {
    handle = await startBrowser();
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
  }
}, 60000);

afterAll(async () => {
  await handle?.close();
  server?.stop();
}, 60000);

describe("actions", () => {
  test("a click on a covered element fails within seconds, naming what covers it", async () => {
    if (!handle) return;
    const ctx = { sessionId: "ses_covered" };
    await handle.session.turn({ kind: "navigate", action: "goto", url: server!.url, screenshot: false }, ctx);
    const started = Date.now();
    const error = await handle.session
      .turn({ kind: "act", actions: [{ type: "click", selector: "#go" }], screenshot: false }, ctx)
      .then(() => null, (e: unknown) => e as Error);
    expect(error).not.toBeNull();
    expect(error!.message).toContain("intercepts pointer events");
    expect(Date.now() - started).toBeLessThan(15000);
  }, 45000);
});
