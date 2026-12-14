/**
 * Cloudflare bot checks, in the three forms seen on live sites:
 *
 *   - interstitial: the whole page is "Just a moment…" / "Performing security
 *     verification", with a Turnstile box, until the check passes.
 *   - widget: a normal page (often a sign-in or contact form) with a
 *     "Verify you are human" Turnstile box that has not been ticked.
 *   - denied: "Sorry, you have been blocked" / "Access denied". Nobody can
 *     clear this from the page.
 *
 * The agent cannot get past a check and must not try: the box sits in a
 * cross-origin iframe that is never indexed, and every reload starts the
 * check over. In a visible browser the check often passes by itself
 * within a few seconds. So a turn that lands on one waits for it to clear; if
 * it does not, the tab is handed to the user. A denial is reported at once.
 *
 * Nothing here hides automation or solves the check. Detection only reads the
 * page's own markers.
 */
import type { Page } from "playwright";
import { hud } from "./page-agent.ts";

export type ChallengeKind = "interstitial" | "widget" | "denied";

export type ChallengeOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "passed"; readonly challenge: ChallengeKind; readonly waitedMs: number }
  | { readonly kind: "blocked"; readonly challenge: "interstitial" | "widget"; readonly waitedMs: number }
  | { readonly kind: "denied" };

/** What the user is asked to do when a check does not clear. */
export const HANDOFF_REASON: Record<"interstitial" | "widget", string> = {
  interstitial: "Complete the Cloudflare security check (\"Verify you are human\").",
  widget: "Tick the Cloudflare \"Verify you are human\" box on this page.",
};

const POLL_MS = 400;
const DETECT_BOUND_MS = 1500;
const TURNSTILE_HOST = "challenges.cloudflare.com";

/** True when `url` is the Cloudflare check widget the agent must not touch. */
export function isChallengeFrameUrl(url: string): boolean {
  try {
    return new URL(url).host === TURNSTILE_HOST;
  } catch {
    return false;
  }
}

/**
 * Which check `page` shows, if any. A navigation mid-check destroys the
 * context; that reads as no check here and is retried by the caller's poll.
 */
export async function detectChallenge(page: Page): Promise<ChallengeKind | null> {
  // A tab with a pending navigation cannot run page scripts until it settles.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), DETECT_BOUND_MS);
  });
  try {
    return await Promise.race([detectUnbounded(page), bound]);
  } finally {
    clearTimeout(timer);
  }
}

async function detectUnbounded(page: Page): Promise<ChallengeKind | null> {
  if (page.isClosed()) return null;
  // Serialized into the page: must stay self-contained.
  const probe = await page
    .evaluate(() => {
      const w = globalThis as unknown as Record<string, any>;
      const doc = w.document;
      if (!doc || !doc.documentElement) return null;
      const title = String(doc.title || "").trim().toLowerCase();
      // The options object stays on the page after a check clears (stackoverflow.com
      // keeps it on a full page of content), so it only counts on a near-empty page.
      const bodyChars = String(doc.body ? doc.body.innerText : "").length;
      const interstitial =
        !!doc.querySelector("#challenge-form, #challenge-stage, #challenge-running, #cf-challenge-running") ||
        title.startsWith("just a moment") ||
        (w._cf_chl_opt !== undefined && bodyChars < 1500);
      // The block page ("Sorry, you have been blocked", 1020 access denied).
      // Cloudflare's 5xx pages (521, 522: the site is down) share its wrapper
      // markup, so only the block headline or the block title counts.
      const denied =
        !interstitial &&
        (!!doc.querySelector('[data-translate="block_headline"]') || title.startsWith("attention required! | cloudflare"));
      let unsolved = 0;
      for (const input of doc.querySelectorAll('input[name="cf-turnstile-response"]')) {
        if (!String((input as { value?: string }).value ?? "")) unsolved += 1;
      }
      return { interstitial, denied, unsolved };
    })
    .catch(() => null);
  if (probe === null || typeof probe !== "object") return null;
  if (probe.interstitial) return "interstitial";
  if (probe.denied) return "denied";
  if (probe.unsolved === 0) return null;
  // An unticked response field alone is not enough: invisible widgets have
  // one too and solve themselves. Only a box the user can see counts.
  return (await visibleTurnstile(page)) ? "widget" : null;
}

async function visibleTurnstile(page: Page): Promise<boolean> {
  const frames = page.frames().filter((frame) => isChallengeFrameUrl(frame.url()));
  for (const frame of frames) {
    const box = await frame
      .frameElement()
      .then((el) => el.boundingBox())
      .catch(() => null);
    if (box !== null && box.width >= 100 && box.height >= 40) return true;
  }
  return false;
}

/**
 * After an action: if `page` shows a check, wait up to `waitMs` for it to
 * clear by itself. `resettle` runs once it clears, so the turn perceives the
 * page the check let through instead of a half-loaded one. `waitMs` 0 only
 * reports what the page shows now.
 */
export async function awaitChallenge(
  page: Page,
  waitMs: number,
  resettle: () => Promise<unknown>,
): Promise<ChallengeOutcome> {
  const first = await detectChallenge(page);
  if (first === null) return { kind: "none" };
  if (first === "denied") return { kind: "denied" };
  const started = Date.now();
  if (waitMs > 0) await hud.status(page, "Waiting for the Cloudflare check");
  const deadline = started + waitMs;
  let current: "interstitial" | "widget" = first;
  // Two clean reads in a row: the reload that follows a pass briefly shows a
  // document with no markers before the next one parses.
  let clean = 0;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (page.isClosed()) return { kind: "none" };
    const now = await detectChallenge(page);
    if (now === "denied") return { kind: "denied" };
    if (now !== null) {
      current = now;
      clean = 0;
      continue;
    }
    clean += 1;
    if (clean >= 2) {
      await page.waitForLoadState("load", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined);
      await resettle();
      return { kind: "passed", challenge: current, waitedMs: Date.now() - started };
    }
  }
  return { kind: "blocked", challenge: current, waitedMs: Date.now() - started };
}

/** The note the agent reads for a check that did not clear. */
export function blockedNotice(challenge: "interstitial" | "widget", waitedMs: number, visible: boolean): string {
  const seconds = Math.round(waitedMs / 1000);
  const lines =
    challenge === "interstitial"
      ? [
        `This page is a Cloudflare security check ("Verify you are human")` +
        (seconds > 0 ? `. It did not pass on its own in ${seconds}s.` : ", still waiting for a person."),
        "You cannot complete it and must not try. Do not click the checkbox, reload, or navigate away: each retry starts the check over.",
      ]
      : [
        `This page has a Cloudflare "Verify you are human" box that is not ticked` +
        (seconds > 0 ? ` after ${seconds}s.` : "."),
        "It is in a frame you cannot act on, and you must not try. You can still fill other fields on this page, but do not submit the form or reload until the user ticks the box.",
      ];
  if (visible) {
    lines.push(
      "Handed this tab to the user. Stop using the browser now. Ask the user to " +
      (challenge === "interstitial" ? "complete the check" : "tick the box") +
      " in this tab and reply when done; then continue on the same tab.",
    );
  } else {
    lines.push(
      "The browser is headless, so the user cannot see this tab. Tell the user the site needs a human check, and that a visible browser " +
      "(OPENCODE_BROWSER_HEADLESS=false) or their own Chrome attached over CDP lets them complete it.",
    );
  }
  return lines.join("\n");
}

export function passedNotice(waitedMs: number): string {
  return `Cloudflare security check passed on its own after ${(waitedMs / 1000).toFixed(1)}s; this is the page behind it.`;
}

export const DENIED_NOTICE =
  'Cloudflare blocked this request ("Sorry, you have been blocked" / access denied). There is no check to complete: ' +
  "nobody can clear it from this page, and reloading or retrying will not help. Tell the user. The same page may open " +
  "in the user's own browser (attached over CDP); otherwise use another source.";
