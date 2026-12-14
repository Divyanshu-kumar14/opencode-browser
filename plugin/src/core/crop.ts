/**
 * Pixel comparison helpers and before/after screenshot capture for detecting
 * visual changes that produce zero DOM mutations (canvas redraws, SVG anims).
 *
 * Screenshots are captured to memory buffers only — no temp files on disk.
 */

import { z } from "zod";
import type { Page } from "playwright";

/** Bounded pixel comparison timeout (ms). */
const PIXEL_CHANGE_TIMEOUT_MS = 500;

/** Resize both screenshots to this for fast byte comparison. */
const COMPARE_WIDTH = 160;
const COMPARE_HEIGHT = 90;

/** Screenshot options shared by before/after captures. */
const SCREENSHOT_OPTS = { type: "jpeg" as const, quality: 20 };

/**
 * Capture a viewport screenshot into memory, bounded to timeoutMs ms.
 * Returns null on timeout or failure.
 */
export async function captureScreenshot(page: Page, timeoutMs: number): Promise<Buffer | null> {
  try {
    return await page.screenshot({ ...SCREENSHOT_OPTS, timeout: Math.max(100, timeoutMs) });
  } catch {
    return null;
  }
}

/**
 * Compare two PNG/JPEG buffers after resizing to a small thumbnail.
 * Returns true when the resized images have identical pixel data.
 */
export async function pixelsMatch(before: Buffer, after: Buffer): Promise<boolean> {
  try {
    const b = await new Bun.Image(before).resize(COMPARE_WIDTH, COMPARE_HEIGHT);
    const a = await new Bun.Image(after).resize(COMPARE_WIDTH, COMPARE_HEIGHT);
    const bytesA = await a.bytes();
    const bytesB = await b.bytes();
    if (bytesA.length !== bytesB.length) return false;
    for (let i = 0; i < bytesA.length; i++) {
      if (bytesA[i] !== bytesB[i]) return false;
    }
    return true;
  } catch {
    // If Bun.Image fails, fall back to raw buffer equality.
    return before.equals(after);
  }
}
