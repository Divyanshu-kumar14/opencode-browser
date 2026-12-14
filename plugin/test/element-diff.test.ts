/**
 * Element-map diffs: the pure comparison, the per-session baseline store, and
 * the payload rendering. No browser.
 */
import { describe, expect, test } from "bun:test";
import { ElementDiffTracker, diffElementMaps } from "../src/core/element-diff.ts";
import { buildPagePayload, type ElementLine, type ElementMapDiff } from "../src/utils/formatter.ts";

function el(overrides: Partial<ElementLine> = {}): ElementLine {
  return {
    id: 1,
    tag: "button",
    role: "button",
    label: "Save",
    value: "",
    selectorFallback: "#save",
    ...overrides,
  };
}

const four = [
  el({ id: 1, label: "One", selectorFallback: "#one" }),
  el({ id: 2, label: "Two", selectorFallback: "#two" }),
  el({ id: 3, label: "Three", selectorFallback: "#three" }),
  el({ id: 4, label: "Four", selectorFallback: "#four" }),
];

describe("diffElementMaps", () => {
  test("identical maps are unchanged", () => {
    const diff = diffElementMaps(four, four);
    expect(diff.mode).toBe("unchanged");
    expect(diff.unchanged).toBe(4);
    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
  });

  test("a changed label at the same id is one added and one removed line", () => {
    const diff = diffElementMaps(four, [
      four[0]!,
      four[1]!,
      four[2]!,
      { ...four[3]!, label: "Fourth" },
    ]);
    expect(diff.mode).toBe("changes");
    expect(diff.added.map((e) => e.label)).toEqual(["Fourth"]);
    expect(diff.removed.map((e) => e.label)).toEqual(["Four"]);
    expect(diff.unchanged).toBe(3);
  });

  test("an appended element keeps every earlier id valid", () => {
    const diff = diffElementMaps(four.slice(0, 3), four);
    expect(diff.mode).toBe("changes");
    expect(diff.added.map((e) => e.id)).toEqual([4]);
    expect(diff.removed).toEqual([]);
    expect(diff.unchanged).toBe(3);
  });

  test("an insertion at the front shifts ids and falls back to the full map", () => {
    const before = [el({ id: 1, label: "A" }), el({ id: 2, label: "B" })];
    const after = [el({ id: 1, label: "X" }), el({ id: 2, label: "A" }), el({ id: 3, label: "B" })];
    const diff = diffElementMaps(before, after);
    expect(diff.mode).toBe("full");
  });

  test("exactly half the map may change; more than half is the full map", () => {
    const half = diffElementMaps(four, [
      four[0]!,
      four[1]!,
      { ...four[2]!, label: "THREE" },
      { ...four[3]!, label: "FOUR" },
    ]);
    expect(half.mode).toBe("changes");

    const more = diffElementMaps(four, [
      four[0]!,
      { ...four[1]!, label: "TWO" },
      { ...four[2]!, label: "THREE" },
      { ...four[3]!, label: "FOUR" },
    ]);
    expect(more.mode).toBe("full");
  });

  test("a scroll position is part of the signature", () => {
    const scrolled: ElementLine[] = [
      { ...four[0]!, scroll: { y: 50, maxY: 100, height: 50, scrollHeight: 150, percent: 50 } },
      four[1]!,
      four[2]!,
      four[3]!,
    ];
    const diff = diffElementMaps(four, scrolled);
    expect(diff.mode).toBe("changes");
    expect(diff.added.map((e) => e.id)).toEqual([1]);
  });

  test("ids and fallback selectors alone never count as changes", () => {
    const diff = diffElementMaps(
      [el({ id: 1, selectorFallback: "[data-opencode-id=1]" })],
      [el({ id: 1, selectorFallback: "#save" })],
    );
    expect(diff.mode).toBe("unchanged");
  });
});

describe("ElementDiffTracker", () => {
  function fresh(seed: number): ElementLine[] {
    return [el({ id: 1, label: `Save ${seed}` })];
  }

  test("the first look is full, the second is a diff", () => {
    const tracker = new ElementDiffTracker(4);
    expect(tracker.compare("s", "tab", "url", fresh(1))).toBeUndefined();
    expect(tracker.compare("s", "tab", "url", fresh(1))?.mode).toBe("unchanged");
  });

  test("a different tab or URL starts over", () => {
    const tracker = new ElementDiffTracker(4);
    tracker.compare("s", "tab1", "url1", fresh(1));
    expect(tracker.compare("s", "tab2", "url1", fresh(1))).toBeUndefined();
    expect(tracker.compare("s", "tab2", "url2", fresh(1))).toBeUndefined();
    // The last comparison became the new baseline for tab2.
    expect(tracker.compare("s", "tab2", "url2", fresh(1))?.mode).toBe("unchanged");
  });

  test("sessions are isolated", () => {
    const tracker = new ElementDiffTracker(4);
    tracker.compare("a", "tab", "url", fresh(1));
    expect(tracker.compare("b", "tab", "url", fresh(1))).toBeUndefined();
    expect(tracker.compare("a", "tab", "url", fresh(1))?.mode).toBe("unchanged");
  });

  test("the oldest session is evicted at the cap", () => {
    const tracker = new ElementDiffTracker(2);
    tracker.compare("a", "tab", "url", fresh(1));
    tracker.compare("b", "tab", "url", fresh(1));
    // Touch a so b becomes the oldest.
    expect(tracker.compare("a", "tab", "url", fresh(1))?.mode).toBe("unchanged");
    tracker.compare("c", "tab", "url", fresh(1));
    // a survived (it was touched); b was evicted.
    expect(tracker.compare("a", "tab", "url", fresh(1))?.mode).toBe("unchanged");
    expect(tracker.compare("b", "tab", "url", fresh(1))).toBeUndefined();
  });
});

const unchanged: ElementMapDiff = { mode: "unchanged", added: [], removed: [], unchanged: 2 };
const changes: ElementMapDiff = {
  mode: "changes",
  added: [el({ id: 2, label: 'Sa"ve' })],
  removed: [el({ id: 1, label: "Old\nline" })],
  unchanged: 3,
};

function payload(elements: readonly ElementLine[], elementDiff?: ElementMapDiff): string {
  return buildPagePayload({
    url: "https://example.test/",
    elements,
    ...(elementDiff === undefined ? {} : { elementDiff }),
    telemetryEvents: [],
  });
}

describe("element diff rendering", () => {
  test("an unchanged map prints one line and no element lines", () => {
    const out = payload(four, unchanged);
    expect(out).toContain("## Interactive elements");
    expect(out).toContain("(unchanged since the last snapshot: 2 elements; ids are still valid)");
    expect(out).not.toContain("[1] <button>");
  });

  test("a changed map prints only the added and removed lines, escaped", () => {
    const out = payload(four, changes);
    expect(out).toContain("(changes since the last snapshot: 1 added, 1 removed; ids not shown are unchanged)");
    expect(out).toContain('+ [2] <button> "Sa\\"ve"');
    expect(out).toContain('- [1] <button> "Old line"');
    expect(out).not.toContain("- [1] <button> \"Old\nline\"");
    expect(out).not.toContain("[3] <button>");
  });

  test("a full mode renders the whole map, as without a diff", () => {
    const out = payload(four, { mode: "full", added: [], removed: [], unchanged: 0 });
    expect(out).toContain("[1] <button> \"One\"");
    expect(out).toContain("[4] <button> \"Four\"");
    expect(out).not.toContain("since the last snapshot");
  });

  test("an empty map keeps the no-elements line", () => {
    expect(payload([], { mode: "unchanged", added: [], removed: [], unchanged: 0 })).toContain(
      "(no interactive elements in viewport)",
    );
  });
});
