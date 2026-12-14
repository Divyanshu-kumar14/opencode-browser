/**
 * Environment / configuration loader for the perception-action engine.
 *
 * Defaults follow the task spec: persistent profile launch, headful (visible)
 * browser by default, element cap 100, telemetry ring 200, settle max 2500 ms
 * with a 250 ms quiet window.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ResolvedConfig {
  /** Launch Chromium headless (true) or headful/visible (false default). */
  readonly headless: boolean;
  /** CDP URL for attach mode (OPENCODE_BROWSER_CDP_URL). */
  readonly cdpUrl: string | undefined;
  /**
   * When no explicit CDP URL is set, probe the conventional local DevTools
   * endpoint (127.0.0.1:9222) and attach to that browser
   * (OPENCODE_BROWSER_CDP_AUTODETECT, default true).
   */
  readonly cdpAutoDetect: boolean;
  /**
   * Show the agent's presence (HUD with a Stop button) on tabs it uses when
   * the browser is headful or attached (OPENCODE_BROWSER_INDICATORS, default true).
   */
  readonly indicators: boolean;
  /**
   * Hide the HUD this long after the last browser call when the host sends no
   * idle signal, e.g. after an interrupt or failure (OPENCODE_BROWSER_HUD_TIMEOUT_MS).
   */
  readonly hudTimeoutMs: number;
  /**
   * Attach a screenshot to every result (OPENCODE_BROWSER_SCREENSHOTS, default
   * true). A call can still opt out with `screenshot: false`.
   */
  readonly screenshots: boolean;
  /**
   * Print only what changed in the element map instead of the whole map when
   * the previous look at the same tab and URL is still mostly valid
   * (OPENCODE_BROWSER_ELEMENT_DIFF, default false).
   */
  readonly elementDiff: boolean;
  /**
   * Index controls inside visible cross-origin iframes through the browser's
   * accessibility tree, so embedded widgets are in the map and actable by id
   * (OPENCODE_BROWSER_AX_FALLBACK, default true).
   */
  readonly axFallback: boolean;
  /**
   * Folder uploads may read from, besides the download folder
   * (OPENCODE_BROWSER_UPLOAD_DIR, default the folder OpenCode runs in).
   */
  readonly uploadDir: string;
  /** Where downloads are saved, owner-only (OPENCODE_BROWSER_DOWNLOAD_DIR). */
  readonly downloadDir: string;
  /** Hosts agent tabs may never load (OPENCODE_BROWSER_DENY_ORIGINS, comma-separated). */
  readonly denyOrigins: string;
  /** When set, the only hosts agent tabs may load (OPENCODE_BROWSER_ALLOW_ORIGINS). */
  readonly allowOrigins: string;
  /** Chromium executable override (OPENCODE_BROWSER_EXECUTABLE_PATH, auto-detected). */
  readonly executablePath: string | undefined;
  /** Persistent user-data-dir for profile launch. */
  readonly profileDir: string;
  /** Max interactive elements indexed per page (default 100). */
  readonly maxElements: number;
  /** Pass --no-sandbox (default: only when root, or OPENCODE_BROWSER_NO_SANDBOX=1). */
  readonly noSandbox: boolean;
  /** Max telemetry events in the ring buffer (default 200). */
  readonly maxTelemetry: number;
  /** waitForSettled hard deadline (default 2500 ms). */
  readonly settleMaxTimeoutMs: number;
  /** waitForSettled quiet window after the page reacted (default 250 ms). */
  readonly settleQuietWindowMs: number;
  /**
   * Quiet time that settles a page that has not reacted to the action at all
   * (OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS, default 120 ms; 250 restores the old
   * behaviour for such pages).
   */
  readonly settleIdleWindowMs: number;
  /** Navigation timeout (default 30000 ms). */
  readonly navigationTimeoutMs: number;
  /** Directory for saved screenshot PNGs. */
  readonly screenshotDir: string;
  /**
   * Byte cap on the screenshot folder (OPENCODE_BROWSER_SCREENSHOT_MAX_MB,
   * default 128 MB; 0 disables it). The oldest files are deleted first.
   */
  readonly screenshotMaxBytes: number;
  /** Allow `file:` URLs in browse_navigate (OPENCODE_BROWSER_ALLOW_FILE_URLS, default false). */
  readonly allowFileUrls: boolean;
  /**
   * Upgrade browse_eval's permission effect from allow to ask, so the user is
   * prompted even with no rules (OPENCODE_BROWSER_EVAL_PROMPT, default true).
   */
  readonly evalPrompt: boolean;
  /** browse_eval deadline (OPENCODE_BROWSER_EVAL_TIMEOUT_MS, default 30000 ms). */
  readonly evalTimeoutMs: number;
  /**
   * How long a turn that lands on a Cloudflare check waits for it to pass by
   * itself before handing the tab to the user (OPENCODE_BROWSER_CHALLENGE_WAIT_MS,
   * default 15000 ms; 0 hands off at once).
   */
  readonly challengeWaitMs: number;
  /**
   * Close a session's tabs after it has not used the browser for this long, to
   * free memory (OPENCODE_BROWSER_TAB_IDLE_MS, default 30 minutes; 0 keeps them).
   */
  readonly tabIdleMs: number;
  /** Perception budget per turn (no env var, default 15000 ms). */
  readonly perceptionTimeoutMs: number;
  /**
   * Detect visual changes that produce zero DOM mutations by comparing
   * before/after screenshots (OPENCODE_BROWSER_PIXEL_CHANGE, default true).
   */
  readonly pixelChange: boolean;
}

function envBool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined) return def;
  return v === "1" || v === "true" || v === "yes";
}

function envNum(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined) return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

/** A megabyte budget. A negative value is a typo, not "off": keep the default. */
function envMb(name: string, defMb: number): number {
  const mb = envNum(name, defMb);
  return (mb < 0 ? defMb : Math.trunc(mb)) * 1024 * 1024;
}

/** `--no-sandbox` only where it is needed (root/containers) or opted in. */
function defaultNoSandbox(): boolean {
  if (process.env["OPENCODE_BROWSER_NO_SANDBOX"] !== undefined) {
    return envBool("OPENCODE_BROWSER_NO_SANDBOX", false);
  }
  try {
    return typeof process.getuid === "function" && process.getuid() === 0;
  } catch {
    return false;
  }
}

/** Auto-detect a system Chromium when Playwright ships no bundled browser. */
function detectChromium(): string | undefined {
  const explicit = process.env["CHROME_PATH"];
  const home = process.env["HOME"] ?? "";
  const candidates = [
    explicit,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    home ? home + "/.local/bin/google-chrome" : undefined,
  ].filter((c): c is string => !!c);
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {
      // not executable — keep scanning
    }
  }
  return undefined;
}

export function loadConfig(): ResolvedConfig {
  const profileDir =
    process.env["OPENCODE_BROWSER_PROFILE_DIR"] ?? ".opencode/browser-profile";
  return {
    headless: envBool("OPENCODE_BROWSER_HEADLESS", false),
    cdpUrl: process.env["OPENCODE_BROWSER_CDP_URL"] ?? undefined,
    cdpAutoDetect: envBool("OPENCODE_BROWSER_CDP_AUTODETECT", true),
    indicators: envBool("OPENCODE_BROWSER_INDICATORS", true),
    hudTimeoutMs: envNum("OPENCODE_BROWSER_HUD_TIMEOUT_MS", 30000),
    screenshots: envBool("OPENCODE_BROWSER_SCREENSHOTS", true),
    elementDiff: envBool("OPENCODE_BROWSER_ELEMENT_DIFF", false),
    axFallback: envBool("OPENCODE_BROWSER_AX_FALLBACK", true),
    uploadDir: path.resolve(process.env["OPENCODE_BROWSER_UPLOAD_DIR"] ?? process.cwd()),
    downloadDir: path.resolve(
      process.env["OPENCODE_BROWSER_DOWNLOAD_DIR"] ?? path.join(os.tmpdir(), "opencode", "browser-downloads"),
    ),
    denyOrigins: process.env["OPENCODE_BROWSER_DENY_ORIGINS"] ?? "",
    allowOrigins: process.env["OPENCODE_BROWSER_ALLOW_ORIGINS"] ?? "",
    executablePath: process.env["OPENCODE_BROWSER_EXECUTABLE_PATH"] ?? detectChromium(),
    profileDir: path.resolve(profileDir),
    maxElements: envNum("OPENCODE_BROWSER_MAX_ELEMENTS", 100),
    noSandbox: defaultNoSandbox(),
    maxTelemetry: envNum("OPENCODE_BROWSER_MAX_TELEMETRY", 200),
    settleMaxTimeoutMs: envNum("OPENCODE_BROWSER_SETTLE_MAX_TIMEOUT_MS", 2500),
    settleQuietWindowMs: envNum("OPENCODE_BROWSER_SETTLE_QUIET_WINDOW_MS", 250),
    settleIdleWindowMs: Math.max(0, envNum("OPENCODE_BROWSER_SETTLE_IDLE_WINDOW_MS", 120)),
    navigationTimeoutMs: envNum("OPENCODE_BROWSER_NAVIGATION_TIMEOUT_MS", 30000),
    // Temporary by default: screenshots are per-turn artifacts, not state.
    // The OS clears the temp directory on reboot.
    screenshotDir:
      process.env["OPENCODE_BROWSER_SCREENSHOT_DIR"] ??
      path.join(os.tmpdir(), "opencode", "browser-screenshots"),
    screenshotMaxBytes: envMb("OPENCODE_BROWSER_SCREENSHOT_MAX_MB", 128),
    allowFileUrls: envBool("OPENCODE_BROWSER_ALLOW_FILE_URLS", false),
    evalPrompt: envBool("OPENCODE_BROWSER_EVAL_PROMPT", true),
    evalTimeoutMs: envNum("OPENCODE_BROWSER_EVAL_TIMEOUT_MS", 30000),
    challengeWaitMs: Math.max(0, envNum("OPENCODE_BROWSER_CHALLENGE_WAIT_MS", 15000)),
    tabIdleMs: Math.max(0, envNum("OPENCODE_BROWSER_TAB_IDLE_MS", 30 * 60 * 1000)),
    perceptionTimeoutMs: 15000,
    pixelChange: envBool("OPENCODE_BROWSER_PIXEL_CHANGE", true),
  };
}
