/**
 * Screenshots are per-turn files in a temp folder that is often RAM (tmpfs).
 * A launch deletes the old ones, and a byte cap keeps the folder bounded.
 * Skips when Chromium cannot launch unless OPENCODE_BROWSER_E2E=1.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pruneScreenshots } from "../src/core/perception.ts";
import { skipReason, startBrowser, startFixtureServer } from "./harness.ts";

const SHOT_PREFIX = "opencode-som-";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opencode-shots-prune-"));
}

/** A screenshot file of `size` bytes, last modified `ageMs` ago. */
function shot(dir: string, n: number, size: number, ageMs: number): string {
  const file = path.join(dir, `${SHOT_PREFIX}${n}-${String(n).padStart(4, "0")}.png`);
  fs.writeFileSync(file, Buffer.alloc(size, 0x41));
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
  return file;
}

function pngs(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(SHOT_PREFIX) && name.endsWith(".png"))
    .sort();
}

describe("screenshot folder", () => {
  test("a launch deletes screenshots older than a day and keeps newer ones and other files", async () => {
    const dir = tempDir();
    const old = shot(dir, 1, 4, 2 * 24 * 60 * 60 * 1000);
    const fresh = shot(dir, 2, 4, 60 * 1000);
    const foreign = path.join(dir, "notes.txt");
    fs.writeFileSync(foreign, "png");
    const at = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    fs.utimesSync(foreign, at, at);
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

  test("the byte cap deletes the oldest screenshots first", () => {
    const dir = tempDir();
    try {
      const files = [1, 2, 3, 4, 5].map((n) => shot(dir, n, 1024, (6 - n) * 60 * 1000));
      pruneScreenshots(dir, { maxBytes: 3 * 1024 });
      expect(files.slice(0, 2).map((f) => fs.existsSync(f))).toEqual([false, false]);
      expect(files.slice(2).map((f) => fs.existsSync(f))).toEqual([true, true, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the byte cap never touches files it does not own", () => {
    const dir = tempDir();
    try {
      const files = [1, 2, 3, 4, 5].map((n) => shot(dir, n, 1024, (6 - n) * 60 * 1000));
      const foreign = path.join(dir, "notes.txt");
      fs.writeFileSync(foreign, Buffer.alloc(2 * 1024, 0x42));
      pruneScreenshots(dir, { maxBytes: 3 * 1024 });
      expect(fs.existsSync(foreign)).toBe(true);
      expect(files.filter((f) => fs.existsSync(f))).toHaveLength(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("maxBytes 0 disables the cap", () => {
    const dir = tempDir();
    try {
      const files = [1, 2, 3, 4, 5].map((n) => shot(dir, n, 1024, (6 - n) * 60 * 1000));
      pruneScreenshots(dir, { maxBytes: 0 });
      expect(files.every((f) => fs.existsSync(f))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the newest screenshot survives a cap smaller than one file", () => {
    const dir = tempDir();
    try {
      const newest = shot(dir, 1, 2 * 1024, 60 * 1000);
      pruneScreenshots(dir, { maxBytes: 1024 });
      expect(fs.existsSync(newest)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the file just returned is kept even when mtimes tie", () => {
    const dir = tempDir();
    try {
      // Equal mtimes make the filename the only ordering; the keep path is the
      // first file, so without it the cap would delete the screenshot just
      // written on a coarse clock.
      const files = [1, 2, 3].map((n) => shot(dir, n, 1024, 60 * 1000));
      const at = new Date(Date.now() - 60 * 1000);
      for (const file of files) fs.utimesSync(file, at, at);
      pruneScreenshots(dir, { maxBytes: 2 * 1024, keep: files[0] });
      expect(files.map((f) => fs.existsSync(f))).toEqual([true, false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a launch and later turns keep the folder under the configured cap", async () => {
    const dir = tempDir();
    const oldest = shot(dir, 1, 1024, 3 * 60 * 1000);
    const middle = shot(dir, 2, 1024, 2 * 60 * 1000);
    const newest = shot(dir, 3, 1024, 60 * 1000);
    const foreign = path.join(dir, "notes.txt");
    fs.writeFileSync(foreign, "keep");
    const fixture = startFixtureServer();
    let handle;
    try {
      handle = await startBrowser({ screenshotDir: dir, screenshotMaxBytes: 1024 });
    } catch (error) {
      console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
      fixture.stop();
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    }
    try {
      // The launch prune leaves room for one 1 KB file: the newest seeded one.
      expect(fs.existsSync(oldest)).toBe(false);
      expect(fs.existsSync(middle)).toBe(false);
      expect(fs.existsSync(newest)).toBe(true);
      expect(fs.existsSync(foreign)).toBe(true);

      await handle.session.turn({ kind: "navigate", action: "goto", url: fixture.url, screenshot: true });
      const afterFirst = pngs(dir);
      expect(afterFirst).toHaveLength(1);
      expect(afterFirst[0]).not.toBe(path.basename(newest));

      await handle.session.turn({ kind: "navigate", action: "goto", url: fixture.url, screenshot: true });
      // The first capture learned the folder total by pruning; the second one
      // either fits under the cap next to it or prunes it. Both outcomes leave
      // at most two files.
      expect(pngs(dir).length).toBeLessThanOrEqual(2);
      expect(fs.existsSync(foreign)).toBe(true);
    } finally {
      await handle.close();
      fixture.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
