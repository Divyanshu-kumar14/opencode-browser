/**
 * Scroll telemetry formatting: the top-level position line, the marker on an
 * indexed scroll container, and the list of containers outside the element map.
 * No browser.
 */
import { describe, expect, test } from "bun:test";
import {
  buildPagePayload,
  formatElementMap,
  type ElementLine,
  type ScrollState,
} from "../src/utils/formatter.ts";
import { indexPage } from "../src/core/page-agent.ts";

const telemetryEvents: never[] = [];

function payload(scroll?: ScrollState): string {
  return buildPagePayload({
    url: "https://example.test/",
    elements: [],
    telemetryEvents,
    ...(scroll === undefined ? {} : { scroll }),
  });
}

function element(extra: Partial<ElementLine> = {}): ElementLine {
  return {
    id: 1,
    tag: "button",
    role: "button",
    label: "Save",
    value: "",
    selectorFallback: "#save",
    ...extra,
  };
}

describe("scroll formatting", () => {
  test("prints the top-level position as y / max and a percentage", () => {
    const out = payload({
      y: 0,
      maxY: 2400,
      height: 600,
      scrollHeight: 3000,
      percent: 0,
    });
    expect(out).toContain("Scroll: y=0/2400 (0%)");
  });

  test("clamps a stale or overscrolled position and treats max 0 as 100%", () => {
    expect(
      payload({ y: 9999, maxY: 2400, height: 600, scrollHeight: 3000, percent: 150 }),
    ).toContain("Scroll: y=2400/2400 (100%)");
    expect(
      payload({ y: -12, maxY: 0, height: 600, scrollHeight: 600, percent: 0 }),
    ).toContain("Scroll: y=0/0 (100%)");
  });

  test("marks an indexed element that scrolls vertically", () => {
    const out = formatElementMap([
      element({
        tag: "div",
        role: "region",
        label: "Filters",
        scroll: { y: 120, maxY: 900, height: 600, scrollHeight: 1500, percent: 13 },
      }),
    ]);
    expect(out).toContain("scroll=120/900 (13%)");
  });

  test("lists containers outside the element map, sanitized and capped", () => {
    const containers = Array.from({ length: 8 }, (_, i) => ({
      selector: `#box-${i}\nforged`,
      label: i === 0 ? "Side\nbar" : undefined,
      y: i,
      maxY: 100,
      height: 50,
      scrollHeight: 150,
      percent: i,
      width: 200,
      boxHeight: 80,
    }));
    const out = payload({
      y: 0,
      maxY: 100,
      height: 50,
      scrollHeight: 150,
      percent: 0,
      containers,
    });
    expect(out).toContain("## Scrollable containers");
    expect(out).toContain('- #box-0 forged "Side bar"');
    expect(out).not.toContain("\nforged");
    // Bounded: only the first six are listed.
    expect(out).toContain("#box-5");
    expect(out).not.toContain("#box-6");
  });
});

function pageReturning(value: unknown) {
  return { evaluate: async () => value } as unknown as Parameters<typeof indexPage>[0];
}

describe("page-side scroll normalization", () => {
  test("re-types numbers, truncates text, drops nameless containers and caps the list", async () => {
    const long = "x".repeat(300);
    const containers = Array.from({ length: 9 }, (_, i) => ({
      selector: i === 0 ? "" : i === 1 ? `#c1${long}` : `#c${i}`,
      label: i === 1 ? "Filters" : i === 2 ? 42 : undefined,
      y: i === 2 ? "12" : i,
      maxY: i === 3 ? Number.POSITIVE_INFINITY : 100,
      height: 50,
      scrollHeight: 150,
      percent: 0,
      width: 200,
      boxHeight: 80,
    }));
    const result = await indexPage(
      pageReturning({
        elements: [],
        frames: [],
        scroll: {
          y: Number.NaN,
          maxY: "100",
          height: 600,
          scrollHeight: 3000,
          percent: Number.POSITIVE_INFINITY,
          containers,
        },
      }),
    );
    expect(result.scroll?.y).toBe(0);
    expect(result.scroll?.maxY).toBe(0);
    expect(result.scroll?.percent).toBe(0);
    const listed = result.scroll?.containers ?? [];
    // #c0 (empty selector) is dropped, the rest capped at six.
    expect(listed).toHaveLength(6);
    expect(listed[0]?.selector.startsWith("#c1")).toBe(true);
    expect(listed[0]?.selector).toHaveLength(200);
    expect(listed[0]?.label).toBe("Filters");
    // A non-string label is dropped, a non-number y becomes 0.
    expect(listed[1]?.label).toBeUndefined();
    expect(listed[1]?.y).toBe(0);
    // Infinity is not a usable measurement.
    expect(listed[2]?.maxY).toBe(0);
  });

  test("a page without scroll data leaves the snapshot without it", async () => {
    const result = await indexPage(pageReturning({ elements: [], frames: [] }));
    expect(result.scroll).toBeUndefined();
  });
});
