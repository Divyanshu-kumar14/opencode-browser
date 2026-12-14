/**
 * BrowserSessionManager lifecycle races, no browser: fake pages whose site
 * guard (or tab close) resolves when the test says so.
 */
import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { BrowserSessionManager } from "../src/core/session-manager.ts";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A page double with the methods tracking and the site guard touch. */
function fakePage(route: Promise<void>, url = "https://example.com/") {
  const page = {
    on: (_event: string, _fn: (arg: unknown) => void) => undefined,
    mainFrame: () => ({}),
    evaluate: async () => undefined,
    route: async () => route,
    url: () => url,
    isClosed: () => false,
    close: async () => undefined,
  };
  return page as unknown as Page;
}

describe("sitesReady", () => {
  test("two concurrent callers both wait for an in-flight site guard", async () => {
    const manager = new BrowserSessionManager({ headless: true, allowOrigins: "example.com" });
    const gate = deferred<void>();
    manager.tabs.activate(fakePage(gate.promise), "session-a");

    let firstDone = false;
    let secondDone = false;
    const first = manager.sitesReady().then(() => void (firstDone = true));
    const second = manager.sitesReady().then(() => void (secondDone = true));

    await new Promise((r) => setTimeout(r, 10));
    expect(firstDone).toBe(false);
    expect(secondDone).toBe(false);

    gate.resolve();
    await Promise.all([first, second]);
    expect(firstDone).toBe(true);
    expect(secondDone).toBe(true);
    // The guard leaves the pending set after settling: a later call resolves.
    await manager.sitesReady();
  });
});
