/// <reference lib="dom" />
/**
 * browse_trace in a real browser: start/status/stop around a navigation and
 * a click, owner-only zip output, double-start refusal, and the timeout
 * auto-save (a turn that exceeds its deadline saves the recording and names
 * it in the error hint). Skips when Chromium cannot launch unless
 * OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { PlaywrightBrowserSession } from "../src/core/browser-session.ts";
import { TurnTimeoutError } from "../src/core/errors.ts";
import { perceive } from "../src/core/perception.ts";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const PAGE = `<!doctype html><title>Trace</title><h1>Trace Test</h1>
<button id=btn onclick="document.getElementById('out').textContent='clicked'">Trace button</button>
<pre id=out>idle</pre>`;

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
      if (url.pathname === "/slow") {
        await new Promise((r) => setTimeout(r, 8000));
        return new Response("<!doctype html><title>Slow</title><h1>slow</h1>", {
          headers: { "content-type": "text/html" },
        });
      }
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

describe("browse_trace", () => {
  test("start, navigate and click, stop: a valid owner-only zip is saved", async () => {
    if (!ready()) return;
    const started = text(await env!.session.turn({ kind: "trace", action: "start" }));
    expect(started).toContain("Trace recording started");

    await expect(env!.session.turn({ kind: "trace", action: "start" })).rejects.toThrow(/already recording/);

    const recording = text(await env!.session.turn({ kind: "trace", action: "status" }));
    expect(recording).toContain("Recording since");

    await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/" });
    await env!.session.turn({ kind: "act", actions: [{ type: "click", selector: "#btn" }] });

    const stopped = await env!.session.turn({ kind: "trace", action: "stop" });
    expect(text(stopped)).toContain("Trace saved to");
    const tracePath = String(stopped.metadata?.["tracePath"] ?? "");
    expect(tracePath.endsWith(".zip")).toBe(true);
    const bytes = fs.readFileSync(tracePath);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(fs.statSync(tracePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(tracePath)).mode & 0o777).toBe(0o700);

    const idle = text(await env!.session.turn({ kind: "trace", action: "status" }));
    expect(idle).toContain("No trace is recording.");
    expect(idle).toContain(path.basename(tracePath));

    await expect(env!.session.turn({ kind: "trace", action: "stop" })).rejects.toThrow(/no trace is recording/);
  }, 90000);

  test("a turn that times out auto-saves the trace and names it in the hint", async () => {
    if (!ready()) return;
    await env!.session.turn({ kind: "trace", action: "start" });

    const impatient = new PlaywrightBrowserSession(env!.manager, perceive, { turnDeadlineMs: 2000 });
    let error: unknown = null;
    try {
      await impatient.turn(
        { kind: "navigate", action: "goto", url: base + "/slow" },
        { sessionId: "ses_trace_slow" },
      );
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(TurnTimeoutError);
    const hint = (error as TurnTimeoutError).hint;
    expect(hint).toContain("trace");
    expect(hint).toContain(".zip");
    const tracePath = hint.match(/saved to (\S+?\.zip)/)?.[1];
    expect(tracePath).toBeDefined();
    const bytes = fs.readFileSync(tracePath!);
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(fs.statSync(tracePath!).mode & 0o777).toBe(0o600);

    const status = text(await env!.session.turn({ kind: "trace", action: "status" }));
    expect(status).toContain("No trace is recording.");
  }, 90000);
});
