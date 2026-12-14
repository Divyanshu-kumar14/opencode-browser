/// <reference lib="dom" />
/**
 * browse_network error-body inspection: includeErrorBodies shows bounded,
 * redacted response body snippets for 4xx/5xx requests. Skips when Chromium
 * cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const TRIGGER_ERRORS_HTML = `<!doctype html><title>Error Body</title>
<h1>Error Body Test</h1>
<script>
// Trigger a 404 and a 500 JSON error.
fetch("/api/missing", { method: "GET" }).catch(() => {});
fetch("/api/error500", { method: "POST", body: '{"x":1}' }).catch(() => {});
</script>`;

let server: FixtureServer | null = null;
let env: BrowserHandle | null = null;
let launchError: string | null = null;
let base = "";

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/api/missing") {
        return new Response('{"error":"not found","path":"' + url.pathname + '"}', {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.pathname === "/api/error500") {
        return new Response(
          JSON.stringify({
            message: "Internal error",
            token: "SHOULD_NOT_APPEAR",
            password: "hunter2",
            secret_code: "s3cret",
          }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(TRIGGER_ERRORS_HTML, { headers: { "content-type": "text/html" } });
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

describe("browse_network error bodies", () => {
  test("default does not show body snippets", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base });
    // Wait for fetch calls to complete.
    await env!.session.turn({ kind: "wait", conditions: { ms: 3000 }, timeoutMs: 5000 });

    const out = text(await env!.session.turn({
      kind: "network",
      show: "requests",
      onlyErrors: true,
      includeErrorBodies: false,
      limit: 50,
    }));
    // Without includeErrorBodies, no body snippets should appear.
    expect(out).not.toContain('"error":"not found"');
    expect(out).toContain("/api/missing");
  }, 30000);

  test("includeErrorBodies shows redacted 404 body", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base });
    await env!.session.turn({ kind: "wait", conditions: { ms: 3000 }, timeoutMs: 5000 });

    const out = text(
      await env!.session.turn({
        kind: "network",
        show: "requests",
        onlyErrors: true,
        includeErrorBodies: true,
        limit: 50,
      }),
    );
    expect(out).toContain("/api/missing");
    // Body snippet should show error message (redacted URLs and keys).
    expect(out).toContain("not found");
  }, 30000);

  test("500 JSON secrets are redacted", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base });
    await env!.session.turn({ kind: "wait", conditions: { ms: 3000 }, timeoutMs: 5000 });

    const out = text(
      await env!.session.turn({
        kind: "network",
        show: "requests",
        onlyErrors: true,
        includeErrorBodies: true,
        limit: 50,
      }),
    );
    // Sensitive keys should be redacted.
    expect(out).not.toContain("SHOULD_NOT_APPEAR");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("s3cret");
    // Non-sensitive data should appear.
    expect(out).toContain("Internal error");
  }, 30000);

  test("bugfix network call with includeErrorBodies", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "navigate", action: "goto", url: base });
    await env!.session.turn({ kind: "wait", conditions: { ms: 3000 }, timeoutMs: 5000 });

    // Both requests mode.
    const out1 = text(await env!.session.turn({
      kind: "network",
      show: "both",
      onlyErrors: false,
      includeErrorBodies: false,
      limit: 20,
    }));
    expect(out1).toBeDefined();

    // Console only mode.
    const out2 = text(await env!.session.turn({
      kind: "network",
      show: "console",
      onlyErrors: true,
      includeErrorBodies: false,
      limit: 20,
    }));
    expect(out2).toBeDefined();
  }, 30000);
});
