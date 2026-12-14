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

interface IdlePage {
  readonly page: Page;
  readonly state: { closed: boolean; closeCalls: number };
}

/** A page double whose close can be held open while a test acts. */
function idlePage(name: string, gate?: Promise<void>): IdlePage {
  const state = { closed: false, closeCalls: 0 };
  const page = {
    on: (_event: string, _fn: (arg: unknown) => void) => undefined,
    mainFrame: () => ({}),
    evaluate: async () => undefined,
    route: async () => undefined,
    url: () => `https://${name}.test/`,
    isClosed: () => state.closed,
    close: async () => {
      state.closeCalls += 1;
      if (gate !== undefined) await gate;
      state.closed = true;
    },
    goto: async () => undefined,
  };
  return { page: page as unknown as Page, state };
}

/** A manager with a fake context and direct access to its idle bookkeeping. */
function managerWithContext(pages: readonly Page[], tabIdleMs: number) {
  const manager = new BrowserSessionManager({ headless: true, tabIdleMs });
  const internals = manager as unknown as {
    context: { pages(): Page[] };
    lastUsed: Map<string, number>;
    attached: boolean;
  };
  internals.context = { pages: () => [...pages] };
  internals.attached = true;
  return { manager, internals };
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

describe("closeIdleTabs", () => {
  const limit = 1000;

  test("a session that becomes active during an earlier close keeps its tab", async () => {
    const gate = deferred<void>();
    const a = idlePage("a", gate.promise);
    const b = idlePage("b");
    const { manager, internals } = managerWithContext([a.page, b.page], limit);
    manager.tabs.activate(a.page, "A");
    manager.tabs.activate(b.page, "B");
    const now = Date.now();
    internals.lastUsed.set("A", now - limit - 1);
    internals.lastUsed.set("B", now - limit - 1);

    const sweep = manager.closeIdleTabs(now);
    // B started and finished a turn while A's tab was still closing.
    await manager.runExclusive(async () => undefined, "B");
    gate.resolve();
    await sweep;

    expect(a.state.closed).toBe(true);
    expect(b.state.closeCalls).toBe(0);
    expect(b.state.closed).toBe(false);
  });

  test("overlapping sweeps close a tab only once", async () => {
    const gate = deferred<void>();
    const a = idlePage("a", gate.promise);
    const { manager, internals } = managerWithContext([a.page], limit);
    manager.tabs.activate(a.page, "A");
    const now = Date.now();
    internals.lastUsed.set("A", now - limit - 1);

    const first = manager.closeIdleTabs(now);
    const second = manager.closeIdleTabs(now);
    await new Promise((r) => setTimeout(r, 10));
    expect(a.state.closeCalls).toBe(1);

    gate.resolve();
    await Promise.all([first, second]);
    expect(a.state.closed).toBe(true);
  });
});
