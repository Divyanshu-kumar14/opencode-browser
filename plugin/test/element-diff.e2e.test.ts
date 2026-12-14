/// <reference lib="dom" />
/**
 * Element-map diffs in a real browser: the second look at an unchanged page is
 * one line, an appended link becomes a `+` line, and a navigation prints the
 * full map again. Skips when Chromium cannot launch unless
 * OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle } from "./harness.ts";

let server: ReturnType<typeof Bun.serve> | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

const page = `<!doctype html><title>Diff</title><body style="margin:0">
<button id="add" style="margin:12px">Add link</button>
<ul id="list" style="margin:12px"><li><a href="/one">One</a></li></ul>
<script>
document.getElementById("add").addEventListener("click", () => {
  const li = document.createElement("li");
  li.innerHTML = '<a href="/two">Two</a>';
  document.getElementById("list").appendChild(li);
});
</script>
</body>`;

const other = `<!doctype html><title>Other</title><body><h1>Other page</h1><a href="/">Home</a></body>`;

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      const html = path === "/other" ? other : page;
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  base = `http://127.0.0.1:${server.port}/`;
  try {
    env = await startBrowser({ elementDiff: true });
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

describe("element diffs", () => {
  test("a repeated look is one line, an appended link is a + line, and a navigation is full", async () => {
    if (!ready()) return;
    const first = text(
      await env!.session.turn({ kind: "navigate", action: "goto", url: base, screenshot: false }),
    );
    expect(first).toContain('## Interactive elements');
    expect(first).toContain('[1] <button> "Add link"');
    expect(first).toContain('[2] <a href="/one"> "One"');

    const second = text(await env!.session.turn({ kind: "observe", screenshot: false }));
    expect(second).toContain("(unchanged since the last snapshot: 2 elements; ids are still valid)");
    expect(second).not.toContain('[1] <button> "Add link"');

    const clicked = text(
      await env!.session.turn({
        kind: "act",
        actions: [{ type: "click", elementId: 1 }],
        screenshot: false,
      }),
    );
    expect(clicked).toContain("(changes since the last snapshot: 1 added, 0 removed; ids not shown are unchanged)");
    expect(clicked).toContain('+ [3] <a href="/two"> "Two"');
    expect(clicked).not.toContain('[2] <a href="/one"> "One"');

    const moved = text(
      await env!.session.turn({ kind: "navigate", action: "goto", url: base + "other", screenshot: false }),
    );
    expect(moved).toContain('## Interactive elements');
    expect(moved).toContain('[1] <a href="/"> "Home"');
    expect(moved).not.toContain("since the last snapshot");
  }, 60000);
});
