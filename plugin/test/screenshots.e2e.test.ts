/**
 * Screenshots are per-turn files in a temp folder that is often RAM (tmpfs).
 * A launch deletes the old ones. Skips when Chromium cannot launch unless
 * OPENCODE_BROWSER_E2E=1.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { skipReason, startBrowser } from "./harness.ts";

describe("screenshot folder", () => {
  test("a launch deletes screenshots older than a day and keeps newer ones and other files", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-shots-prune-"));
    const write = (name: string, ageMs: number): string => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, "png");
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(file, at, at);
      return file;
    };
    const day = 24 * 60 * 60 * 1000;
    const old = write("opencode-som-1-aaaa.png", 2 * day);
    const fresh = write("opencode-som-2-bbbb.png", 60 * 1000);
    const foreign = write("notes.txt", 2 * day);
    let handle;
    try {
      handle = await startBrowser({ screenshotDir: dir });
    } catch (error) {
      console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    }
    try {
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
      expect(fs.existsSync(foreign)).toBe(true);
    } finally {
      await handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
