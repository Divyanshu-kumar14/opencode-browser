/// <reference lib="dom" />
/**
 * browse_state in a real browser: save cookies/localStorage under a name,
 * clear them, restore them, switch between two accounts, and check that
 * secrets never reach tool output and files stay owner-only. Skips when
 * Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const PAGE = `<!doctype html><title>State</title><h1>State Test</h1><pre id=out>idle</pre>`;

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

async function setAccount(cookieValue: string, user: string): Promise<void> {
  await page().evaluate(
    ({ cookieValue, user }) => {
      document.cookie = `sess=${cookieValue}; path=/`;
      localStorage.setItem("user", user);
    },
    { cookieValue, user },
  );
}

async function readAccount(): Promise<{ cookie: string; user: string | null }> {
  return page().evaluate(() => ({ cookie: document.cookie, user: localStorage.getItem("user") }));
}

async function clearAccount(): Promise<void> {
  await page().context().clearCookies();
  await page().evaluate(() => localStorage.clear());
}

async function gotoAndSettle(): Promise<void> {
  await env!.session.turn({ kind: "navigate", action: "goto", url: base + "/" });
}

describe("browse_state", () => {
  test("save, clear, then load restores cookie and localStorage", async () => {
    if (!ready()) return;
    await gotoAndSettle();
    await setAccount("SECRET-A", "ada-secret");

    const saved = text(await env!.session.turn({ kind: "state", action: "save", name: "acct-a" }));
    expect(saved).toContain('Saved storage state "acct-a"');
    expect(saved).not.toContain("SECRET-A");
    expect(saved).not.toContain("ada-secret");

    await clearAccount();
    expect(await readAccount()).toEqual({ cookie: "", user: null });

    const loaded = text(await env!.session.turn({ kind: "state", action: "load", name: "acct-a" }));
    expect(loaded).toContain('Loaded storage state "acct-a"');
    expect(loaded).not.toContain("SECRET-A");

    await env!.session.turn({ kind: "navigate", action: "reload" });
    const back = await readAccount();
    expect(back.cookie).toContain("sess=SECRET-A");
    expect(back.user).toBe("ada-secret");
  }, 60000);

  test("switching between two saved accounts", async () => {
    if (!ready()) return;
    await setAccount("SECRET-B", "bob-secret");
    // setAccount overwrote the cookie value and user; save as acct-b.
    const savedB = text(await env!.session.turn({ kind: "state", action: "save", name: "acct-b" }));
    expect(savedB).toContain('Saved storage state "acct-b"');
    expect(savedB).not.toContain("bob-secret");

    await env!.session.turn({ kind: "state", action: "load", name: "acct-a" });
    await env!.session.turn({ kind: "navigate", action: "reload" });
    let now = await readAccount();
    expect(now.cookie).toContain("sess=SECRET-A");
    expect(now.user).toBe("ada-secret");

    await env!.session.turn({ kind: "state", action: "load", name: "acct-b" });
    await env!.session.turn({ kind: "navigate", action: "reload" });
    now = await readAccount();
    expect(now.cookie).toContain("sess=SECRET-B");
    expect(now.user).toBe("bob-secret");
  }, 60000);

  test("list shows names and sizes only; files are owner-only", async () => {
    if (!ready()) return;
    const out = text(await env!.session.turn({ kind: "state", action: "list" }));
    expect(out).toContain("acct-a");
    expect(out).toContain("acct-b");
    for (const secret of ["SECRET-A", "SECRET-B", "ada-secret", "bob-secret"]) {
      expect(out).not.toContain(secret);
    }
    const dir = path.join(env!.profileDir, "state");
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(dir, "acct-a.json")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, "acct-b.json")).mode & 0o777).toBe(0o600);
  }, 60000);

  test("delete removes a state; missing and invalid names error cleanly", async () => {
    if (!ready()) return;
    const removed = text(await env!.session.turn({ kind: "state", action: "delete", name: "acct-b" }));
    expect(removed).toContain('Deleted saved storage state "acct-b"');

    const again = text(await env!.session.turn({ kind: "state", action: "delete", name: "acct-b" }));
    expect(again).toContain('No saved storage state named "acct-b"');

    await expect(env!.session.turn({ kind: "state", action: "load", name: "acct-b" })).rejects.toThrow(
      /no saved storage state/i,
    );
    await expect(env!.session.turn({ kind: "state", action: "save", name: "../evil" })).rejects.toThrow(/name/);
    expect(fs.existsSync(path.join(env!.profileDir, "evil.json"))).toBe(false);

    const listed = text(await env!.session.turn({ kind: "state", action: "list" }));
    expect(listed).toContain("acct-a");
    expect(listed).not.toContain("acct-b");
  }, 60000);
});
