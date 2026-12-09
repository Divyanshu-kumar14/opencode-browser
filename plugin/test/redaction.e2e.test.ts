/// <reference lib="dom" />
/**
 * Secrets never reach the agent: field values, tokens in URLs, console text.
 * Checked on what a turn returns, in a real browser. Skips when Chromium
 * cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const PAGES: Record<string, string> = {
  // React-style controlled inputs keep the `value` attribute in sync with what was typed.
  "/login": `<!doctype html><title>Login</title>
<input id=pw type=password oninput="this.setAttribute('value', this.value)">
<input autocomplete="cc-number" value="4111111111111111">
<input id=name value="Ada">`,
  "/links": `<!doctype html><title>Links</title>
<a href="/next?session=HREFSECRET#frag">Next page</a>
<button onclick="window.open('/popup?code=POPSECRET')">Open popup</button>`,
};

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;
let base = "";

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const body = PAGES[new URL(req.url).pathname] ?? "<!doctype html><title>Home</title>";
      return new Response(body, { headers: { "content-type": "text/html" } });
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  base = server.url.replace(/\/$/, "");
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

let n = 0;
const session = () => ({ sessionId: `ses_redact_${++n}` });

describe("browse_inspect", () => {
  test("never shows a password or card number, even from the value attribute", async () => {
    if (!handle) return;
    const ctx = session();
    await handle.session.turn({ kind: "navigate", action: "goto", url: base + "/login", screenshot: false }, ctx);
    await handle.session.turn({ kind: "act", actions: [{ type: "type", elementId: 1, text: "hunter2" }], screenshot: false }, ctx);
    const password = text(await handle.session.turn({ kind: "inspect", elementId: 1 }, ctx));
    const card = text(await handle.session.turn({ kind: "inspect", elementId: 2 }, ctx));
    const name = text(await handle.session.turn({ kind: "inspect", elementId: 3 }, ctx));
    expect(password).not.toContain("hunter2");
    expect(password).toContain('value="[redacted]"');
    expect(card).not.toContain("4111111111111111");
    // Ordinary fields keep their value: it is what inspect is for.
    expect(name).toContain('value="Ada"');
  }, 30000);
});

describe("URLs", () => {
  test("the page URL, link targets and tab notices lose their query string", async () => {
    if (!handle) return;
    const ctx = session();
    const result = await handle.session.turn(
      { kind: "navigate", action: "goto", url: base + "/links?token=URLSECRET#frag", screenshot: false },
      ctx,
    );
    const body = text(result);
    expect(body).toContain(`URL: ${base}/links — Links`);
    expect(body).not.toContain("URLSECRET");
    expect(String(result.metadata["url"])).not.toContain("URLSECRET");
    expect(body).not.toContain("HREFSECRET");
    expect(body).toContain('href="/next"');
    const popup = await handle.session.turn({ kind: "act", actions: [{ type: "click", elementId: 1 }], screenshot: false }, ctx);
    expect(text(popup)).toContain("Switched to new tab");
    expect(text(popup)).not.toContain("POPSECRET");
    expect(String(popup.metadata["url"])).not.toContain("POPSECRET");
  }, 30000);
});

describe("browser profile", () => {
  test("git never picks up the profile, even inside a project whose .opencode/ is committed", async () => {
    if (!handle) return;
    // The default profile is .opencode/browser-profile in the project folder.
    const project = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "opencode-proj-"));
    const profileDir = path.join(project, ".opencode", "browser-profile");
    spawnSync("git", ["init", "-q", project]);
    const own = await startBrowser({ profileDir });
    try {
      const status = spawnSync("git", ["-C", project, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
      expect(status.stdout.trim()).toBe("");
    } finally {
      await own.close();
      fs.rmSync(project, { recursive: true, force: true });
    }
  }, 60000);
});
