/// <reference lib="dom" />
/**
 * Cloudflare bot checks in a real browser. The fixtures copy the markers of
 * the three forms seen on live sites (interstitial, Turnstile widget, block
 * page); nothing here talks to Cloudflare. Skips when Chromium cannot launch
 * unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { BrowserContext, Page } from "playwright";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

const WAIT_MS = 3000;

/** Cloudflare's interstitial, reduced to what detection reads. */
function interstitialHtml(script = ""): string {
  return `<!doctype html><html><head><title>Just a moment...</title></head><body>
<div id="challenge-stage"><h1>127.0.0.1</h1><p>Verify you are human by completing the action below.</p>
<div style="width:300px;height:65px;border:1px solid #ccc"></div></div>
<script>window._cf_chl_opt = { cType: "managed" };${script}</script></body></html>`;
}

/** A form with a Turnstile box. `size` 0 makes it invisible, as invisible widgets are. */
function widgetHtml(opts: { size?: [number, number]; solveAfterMs?: number } = {}): string {
  const [w, h] = opts.size ?? [300, 65];
  const solve =
    opts.solveAfterMs === undefined
      ? ""
      : `setTimeout(() => { document.querySelector('[name=cf-turnstile-response]').value = 'token'; }, ${opts.solveAfterMs});`;
  return `<!doctype html><title>Contact us</title>
<form><label>Email <input name=email></label>
<div class="cf-turnstile"><iframe src="https://challenges.cloudflare.com/turnstile/f/fixture" style="width:${w}px;height:${h}px;border:0"></iframe>
<input type=hidden name="cf-turnstile-response" value=""></div>
<button type=submit>Send</button></form><script>${solve}</script>`;
}

const DENIED_HTML = `<!doctype html><title>Attention Required! | Cloudflare</title>
<div id="cf-wrapper"><div id="cf-error-details"><h1>Sorry, you have been blocked</h1>
<h2>You are unable to access 127.0.0.1</h2></div></div>`;

// Cloudflare's 5xx pages share the block page's wrapper markup.
const ORIGIN_DOWN_HTML = `<!doctype html><title>127.0.0.1 | 522: Connection timed out</title>
<div id="cf-wrapper"><div id="cf-error-details" class="cf-error-details-wrapper">
<div class="cf-wrapper cf-header cf-error-overview"><h1><span class="cf-error-type">Connection timed out</span>
<span class="cf-error-code">522</span></h1></div></div></div>`;

// After a check clears, real sites (stackoverflow.com) still carry Cloudflare's
// options object on an ordinary page full of content.
const CLEARED_HTML = `<!doctype html><title>Newest Questions - Real Site</title>
<script>window._cf_chl_opt = { cType: "managed" };</script>
<main><h1>Newest Questions</h1>${"<p>An ordinary paragraph of real page content that a person came to read.</p>".repeat(60)}
<a href="/">Home</a></main>`;

const html = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(body, { headers: { "content-type": "text/html", ...headers } });

function startChallengeServer(): FixtureServer {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // The /never route holds its connection; Bun's default would drop it after
    // 10 s, which would hide a turn that waits on it.
    idleTimeout: 60,
    fetch(req) {
      const url = new URL(req.url);
      const cleared = (req.headers.get("cookie") ?? "").includes("cf_clearance=ok");
      const real = (title: string) => html(`<!doctype html><title>${title}</title><h1>Real content</h1><a href='/'>Home</a>`);
      switch (url.pathname) {
        // Passes on its own: sets the clearance cookie, then reloads, like the real flow.
        case "/passes":
          if (cleared) return real("Welcome");
          return html(
            interstitialHtml("setTimeout(() => { document.cookie = 'cf_clearance=ok; path=/'; location.reload(); }, 700);"),
            { "cf-mitigated": "challenge" },
          );
        // Never passes by itself; a person "solving" it sets the cookie.
        case "/stuck":
          if (cleared) return real("Protected");
          return html(interstitialHtml(), { "cf-mitigated": "challenge" });
        case "/widget":
          return html(widgetHtml());
        case "/widget-solves":
          return html(widgetHtml({ solveAfterMs: 800 }));
        case "/widget-invisible":
          return html(widgetHtml({ size: [0, 0] }));
        case "/denied":
          return new Response(DENIED_HTML, { status: 403, headers: { "content-type": "text/html" } });
        case "/origin-down":
          return new Response(ORIGIN_DOWN_HTML, { status: 522, headers: { "content-type": "text/html" } });
        case "/cleared-leftover":
          return html(CLEARED_HTML);
        // A check page whose load never finishes: a script that never answers.
        case "/hangs":
          return html(interstitialHtml().replace("</body>", '<script src="/never"></script></body>'), { "cf-mitigated": "challenge" });
        case "/never":
          return new Promise<Response>(() => undefined);
        case "/links":
          return html(
            "<!doctype html><title>Links</title><a href='/stuck'>Open protected page</a>" +
            "<button onclick=\"window.open('/stuck', '_blank')\">Open in popup</button>",
          );
        default:
          return html("<!doctype html><title>Plain</title><h1>No check here</h1><a href='/links'>Links</a>");
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => server.stop(true) };
}

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;
let base = "";

beforeAll(async () => {
  server = startChallengeServer();
  base = server.url;
  try {
    handle = await startBrowser({ challengeWaitMs: WAIT_MS, navigationTimeoutMs: 3000 });
    // The widget frame's host, served locally so the suite never goes online.
    const context = (handle.manager as unknown as { context: BrowserContext }).context;
    await context.route("https://challenges.cloudflare.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<label><input type=checkbox> Verify you are human</label>" }),
    );
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
  }
}, 60000);

// A clearance cookie from one test must not let the next one through.
beforeEach(async () => {
  await (handle?.manager as unknown as { context: BrowserContext } | undefined)?.context.clearCookies();
});

afterAll(async () => {
  await handle?.close();
  server?.stop();
}, 60000);

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};

// Each test gets its own session so its tab starts clean.
let n = 0;
const newSession = () => `ses_challenge_${++n}`;
const goto = (url: string, sessionId = newSession()) =>
  handle!.session.turn({ kind: "navigate", action: "goto", url, screenshot: false }, { sessionId });
const snapshot = (sessionId: string) =>
  handle!.session.turn({ kind: "observe", screenshot: false }, { sessionId });
const tabOf = (sessionId: string): Page => handle!.manager.tabs.active(sessionId)!;

async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  const value = await run();
  return { value, ms: Date.now() - started };
}

describe("interstitial", () => {
  test("a check that clears on its own is waited out and the real page is returned", async () => {
    if (!handle) return;
    const result = await goto(base + "passes");
    expect(text(result)).toContain("Welcome");
    expect(text(result)).toContain("Cloudflare security check passed");
    expect(result.metadata["challenge"]).toBe("passed");
    expect(result.metadata["handedOff"]).toBeUndefined();
  }, 30000);

  test("a check that does not clear is handed to the user and the agent is told not to retry", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base + "stuck"));
    const body = text(result);
    expect(ms).toBeGreaterThanOrEqual(WAIT_MS);
    expect(ms).toBeLessThan(WAIT_MS + 5000);
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(result.metadata["challengeType"]).toBe("interstitial");
    expect(result.metadata["handedOff"]).toBe(true);
    expect(body).toContain("Cloudflare security check");
    expect(body).toContain("Do not click the checkbox, reload, or navigate away");
    // The test browser is headless, so the user cannot see the tab.
    expect(body).toContain("headless");
  }, 30000);

  test("an agent that retries anyway is answered at once, not made to wait again", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "stuck", sessionId);
    for (const turn of [
      () => goto(base + "stuck", sessionId),
      () => handle!.session.turn({ kind: "navigate", action: "reload", screenshot: false }, { sessionId }),
      () => snapshot(sessionId),
      () => handle!.session.turn({ kind: "read", links: false, maxChars: 2000, offset: 0 }, { sessionId }),
      () => handle!.session.turn({ kind: "wait", conditions: { ms: 100 }, timeoutMs: 1000, screenshot: false }, { sessionId }),
    ]) {
      const { value: result, ms } = await timed(turn);
      expect(ms).toBeLessThan(2500);
      expect(result.metadata["challenge"]).toBe("blocked");
      expect(text(result)).toContain("Cloudflare security check");
    }
  }, 60000);

  test("after the user completes the check, the agent continues on the same tab", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "stuck", sessionId);
    // The user solves it: Cloudflare sets the clearance cookie and reloads.
    const tab = tabOf(sessionId);
    await tab.evaluate(() => {
      document.cookie = "cf_clearance=ok; path=/";
      location.reload();
    });
    await tab.waitForLoadState("load");
    const { value: result, ms } = await timed(() => snapshot(sessionId));
    expect(ms).toBeLessThan(2500);
    expect(text(result)).toContain("Protected");
    expect(result.metadata["challenge"]).toBeUndefined();
    // And the next action works normally.
    const next = await handle.session.turn(
      { kind: "act", actions: [{ type: "click", elementId: 1 }], screenshot: false },
      { sessionId },
    );
    expect(text(next)).toContain("Plain");
    expect(next.metadata["challenge"]).toBeUndefined();
  }, 30000);

  test("a click that lands on a check is handled the same way", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "links", sessionId);
    const result = await handle.session.turn(
      { kind: "act", actions: [{ type: "click", elementId: 1 }], screenshot: false },
      { sessionId },
    );
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(text(result)).toContain("Cloudflare security check");
  }, 30000);

  test("a popup that opens on a check is handled on the popup", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "links", sessionId);
    const result = await handle.session.turn(
      { kind: "act", actions: [{ type: "click", elementId: 2 }], screenshot: false },
      { sessionId },
    );
    expect(tabOf(sessionId).url()).toContain("/stuck");
    expect(result.metadata["challenge"]).toBe("blocked");
  }, 30000);
});

describe("a check page that never finishes loading", () => {
  test("a navigation timeout on a check is a hand-off, not an error", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base + "hangs"));
    // 3 s navigation timeout + 3 s wait for the check, with room for settle and perception.
    expect(ms).toBeGreaterThanOrEqual(3000);
    expect(ms).toBeLessThan(15000);
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(result.metadata["handedOff"]).toBe(true);
    expect(text(result)).toContain("Do not click the checkbox, reload, or navigate away");
  }, 40000);

  test("after a load timeout the check gets at most 5 s more, not the whole wait", async () => {
    if (!handle) return;
    // The default wait is 15 s; a check page that already had the whole load timeout to clear
    // is handed over after 5 s more.
    const own = await startBrowser({ challengeWaitMs: 15000, navigationTimeoutMs: 3000 });
    try {
      const started = Date.now();
      const result = await own.session.turn(
        { kind: "navigate", action: "goto", url: base + "hangs", screenshot: false },
        { sessionId: "ses_short_wait" },
      );
      expect(result.metadata["challenge"]).toBe("blocked");
      expect(Date.now() - started).toBeLessThan(13000); // 3 s load + 5 s wait + settle and perception
    } finally {
      await own.close();
    }
  }, 40000);

  test("opening a tab on such a check reports the load timeout and hands it over", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "plain", sessionId);
    const result = await handle.session.turn(
      { kind: "tabs", action: "open", url: base + "hangs", screenshot: false },
      { sessionId },
    );
    expect(result.metadata["opened"]).toBeDefined();
    expect(result.metadata["loadTimedOut"]).toBe(true);
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(result.metadata["handedOff"]).toBe(true);
    expect(text(result)).toContain("Do not click the checkbox, reload, or navigate away");
  }, 40000);

  test("an opened tab's check also gets at most 5 s more after a load timeout", async () => {
    if (!handle) return;
    const own = await startBrowser({ challengeWaitMs: 15000, navigationTimeoutMs: 3000 });
    try {
      const started = Date.now();
      const result = await own.session.turn(
        { kind: "tabs", action: "open", url: base + "hangs", screenshot: false },
        { sessionId: "ses_open_short_wait" },
      );
      expect(result.metadata["challenge"]).toBe("blocked");
      expect(Date.now() - started).toBeLessThan(13000); // 3 s load + 5 s wait + settle and perception
    } finally {
      await own.close();
    }
  }, 40000);

  test("a navigation timeout on an ordinary page is still an error, returned when the timeout ends", async () => {
    if (!handle) return;
    const started = Date.now();
    await expect(goto(base + "never")).rejects.toThrow(/Timeout/);
    // 3 s navigation timeout + bounded cleanup (about 7 s in all). The tab cannot
    // answer page.evaluate while the navigation is pending, and the fixture
    // server holds it for 60 s, so a cleanup that waits on it takes far longer.
    expect(Date.now() - started).toBeLessThan(12000);
  }, 30000);
});

describe("Turnstile widget on a normal page", () => {
  test("an unticked visible box is handed to the user", async () => {
    if (!handle) return;
    const result = await goto(base + "widget");
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(result.metadata["challengeType"]).toBe("widget");
    expect(text(result)).toContain('"Verify you are human" box that is not ticked');
    // The form can still be filled; only submitting and reloading are the problem.
    expect(text(result)).toContain("You can still fill other fields");
    expect(text(result)).toContain("do not submit the form or reload");
  }, 30000);

  test("a box that ticks itself is waited out", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base + "widget-solves"));
    expect(ms).toBeLessThan(WAIT_MS);
    expect(result.metadata["challenge"]).toBe("passed");
    expect(text(result)).toContain("Contact us");
  }, 30000);

  test("an invisible widget is not a check", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base + "widget-invisible"));
    expect(ms).toBeLessThan(2500);
    expect(result.metadata["challenge"]).toBeUndefined();
  }, 30000);

  test("typing into the form on a handed-off page is not slowed down", async () => {
    if (!handle) return;
    const sessionId = newSession();
    await goto(base + "widget", sessionId);
    const { value: result, ms } = await timed(() =>
      handle!.session.turn(
        { kind: "act", actions: [{ type: "type", elementId: 1, text: "me@example.com" }], screenshot: false },
        { sessionId },
      ),
    );
    expect(ms).toBeLessThan(2500);
    expect(result.metadata["challenge"]).toBe("blocked");
    expect(await tabOf(sessionId).inputValue("input[name=email]")).toBe("me@example.com");
  }, 30000);
});

describe("block page and ordinary pages", () => {
  test("a Cloudflare block is reported at once and not handed off", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base + "denied"));
    expect(ms).toBeLessThan(2500);
    expect(result.metadata["challenge"]).toBe("denied");
    expect(result.metadata["handedOff"]).toBeUndefined();
    expect(text(result)).toContain("Cloudflare blocked this request");
    expect(text(result)).toContain("reloading or retrying will not help");
  }, 30000);

  test("a Cloudflare server error (522) is not reported as a block", async () => {
    if (!handle) return;
    const result = await goto(base + "origin-down");
    expect(result.metadata["challenge"]).toBeUndefined();
    expect(text(result)).not.toContain("Cloudflare blocked this request");
  }, 30000);

  test("a page that kept Cloudflare's options object after the check cleared is not a check", async () => {
    if (!handle) return;
    const sessionId = newSession();
    const { value: result, ms } = await timed(() => goto(base + "cleared-leftover", sessionId));
    expect(ms).toBeLessThan(2500);
    expect(result.metadata["challenge"]).toBeUndefined();
    expect(text(result)).toContain("Newest Questions");
    // Later turns on it stay unflagged too (this is where the agent kept being told "blocked").
    const again = await snapshot(sessionId);
    expect(again.metadata["challenge"]).toBeUndefined();
  }, 30000);

  test("an ordinary page is not delayed or flagged", async () => {
    if (!handle) return;
    const { value: result, ms } = await timed(() => goto(base));
    expect(ms).toBeLessThan(2500);
    expect(result.metadata["challenge"]).toBeUndefined();
    expect(text(result)).not.toContain("Cloudflare");
  }, 30000);
});

describe("hand-off banner", () => {
  test("shows on the tab when the agent is visible, and clears when the agent acts again", async () => {
    if (!handle) return;
    // Headless never presents the HUD; turn presence on to see the banner.
    handle.manager.presence.enabled = true;
    try {
      const sessionId = newSession();
      const result = await goto(base + "stuck", sessionId);
      expect(text(result)).toContain("Handed this tab to the user");
      const banner = (page: Page) =>
        page.evaluate(() => {
          const el = document.querySelector("opencode-agent-hud")?.shadowRoot?.querySelector(".handoff");
          return el ? { visible: el.classList.contains("visible"), text: el.textContent ?? "" } : null;
        });
      const shown = await banner(tabOf(sessionId));
      expect(shown?.visible).toBe(true);
      expect(shown?.text).toContain("Complete the Cloudflare security check");
      // The user solves it and the agent goes on: the banner is gone.
      await tabOf(sessionId).evaluate(() => {
        document.cookie = "cf_clearance=ok; path=/";
        location.reload();
      });
      await tabOf(sessionId).waitForLoadState("load");
      await snapshot(sessionId);
      expect((await banner(tabOf(sessionId)))?.visible).toBe(false);
    } finally {
      handle.manager.presence.enabled = false;
    }
  }, 30000);
});
