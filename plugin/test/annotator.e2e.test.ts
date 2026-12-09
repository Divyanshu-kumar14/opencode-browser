/// <reference lib="dom" />
/**
 * Element-map edge cases found on live sites. Skips when Chromium cannot
 * launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

// stackoverflow.com: a custom element whose `value` property is not a string
// broke every turn with "value.trim is not a function".
const ODD_VALUE_HTML = `<!doctype html><title>Odd values</title>
<input id=num><button id=obj></button><button>Plain button</button>
<script>
// Page scripts (UI frameworks) redefine \`value\` on controls they own.
Object.defineProperty(document.getElementById("num"), "value", { get: () => 42 });
Object.defineProperty(document.getElementById("obj"), "value", { get: () => ({ picked: true }) });
</script>`;

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(ODD_VALUE_HTML, { headers: { "content-type": "text/html" } }),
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

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};

describe("element map", () => {
  test("controls whose value is not a string are listed instead of failing the turn", async () => {
    if (!handle) return;
    const result = await handle.session.turn({ kind: "navigate", action: "goto", url: server!.url, screenshot: false });
    const body = text(result);
    expect(body).toContain("Plain button");
    expect(body).toContain('"42"');
  }, 30000);
});
