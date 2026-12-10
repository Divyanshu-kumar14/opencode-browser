/**
 * Tab ownership races, no browser: fake pages whose opener lookup resolves
 * when the test says so.
 */
import { describe, expect, test } from "bun:test";
import { TabTracker, type TabPage, type TabSource } from "../src/core/tab-tracker.ts";

interface FakePage extends TabPage {
  readonly name: string;
  resolveOpener(opener: FakePage | null): void;
  close(): void;
}

function fakePage(name: string): FakePage {
  let closed = false;
  let resolve!: (p: FakePage | null) => void;
  const opener = new Promise<FakePage | null>((r) => (resolve = r));
  const onClose: (() => void)[] = [];
  return {
    name,
    on: (_event: "close", fn: () => void) => void onClose.push(fn),
    opener: () => opener as Promise<TabPage | null>,
    isClosed: () => closed,
    url: () => `about:${name}`,
    bringToFront: async () => undefined,
    resolveOpener: (p) => resolve(p),
    close: () => {
      closed = true;
      onClose.forEach((fn) => fn());
    },
  };
}

function setup() {
  let emit: (page: FakePage) => void = () => undefined;
  const source: TabSource<FakePage> = { on: (_e, fn) => void (emit = fn), pages: () => [] };
  const tabs = new TabTracker<FakePage>();
  tabs.watch(source);
  return { tabs, emit: (page: FakePage) => emit(page) };
}

describe("a tab the plugin opens for one session while another session is acting", () => {
  // tabs open for A runs context.newPage(): the page event fires while B's click is running,
  // so B is the only running turn and the opener-less page looks like B's noopener popup.

  test("stays A's when the ownership lookup finishes after A takes the tab", async () => {
    const { tabs, emit } = setup();
    const bTab = fakePage("b");
    tabs.activate(bTab, "B");
    tabs.beginTurn("B");
    const created = fakePage("for-a");
    emit(created); // page event
    tabs.activate(created, "A"); // openTabFor returns and takes it
    created.resolveOpener(null); // the lookup ends later
    await tabs.attributed();
    tabs.endTurn("B");
    expect(tabs.ownerOf(created)).toBe("A");
    expect(tabs.active("A")).toBe(created);
    expect(tabs.active("B")).toBe(bTab);
    expect(tabs.takeNotice("B")).toBeNull();
  });

  test("stays A's, and B gets its own tab back, when the lookup finishes first", async () => {
    const { tabs, emit } = setup();
    const bTab = fakePage("b");
    tabs.activate(bTab, "B");
    tabs.beginTurn("B");
    const created = fakePage("for-a");
    emit(created);
    created.resolveOpener(null);
    await tabs.attributed(); // B was given the tab for a moment
    tabs.activate(created, "A");
    tabs.endTurn("B");
    expect(tabs.ownerOf(created)).toBe("A");
    expect(tabs.active("A")).toBe(created);
    expect(tabs.active("B")).toBe(bTab);
    expect(tabs.takeNotice("B")).toBeNull();
    // A closing its tab does not touch B.
    created.close();
    expect(tabs.active("B")).toBe(bTab);
  });

  test("a real noopener popup from B's click is still B's", async () => {
    const { tabs, emit } = setup();
    const bTab = fakePage("b");
    tabs.activate(bTab, "B");
    tabs.beginTurn("B");
    const popup = fakePage("popup");
    emit(popup);
    popup.resolveOpener(null);
    await tabs.attributed();
    tabs.endTurn("B");
    expect(tabs.ownerOf(popup)).toBe("B");
    expect(tabs.active("B")).toBe(popup);
  });
});
