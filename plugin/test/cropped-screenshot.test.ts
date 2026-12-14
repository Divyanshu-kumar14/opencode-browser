/**
 * browse_snapshot crop fields and pixel-change helpers — schema + pure logic.
 * Runs without a browser.
 */
import { describe, expect, test } from "bun:test";
import { schema } from "../src/tools/snapshot.ts";

const parse = (input: unknown) => {
  try {
    return { ok: true as const, data: schema.parse(input) };
  } catch (e) {
    return { ok: false as const, error: (e as Error).message };
  }
};

describe("snapshot schema — crop", () => {
  test("crop.elementId alone is valid", () => {
    expect(parse({ crop: { elementId: 3 } })).toEqual({
      ok: true,
      data: { crop: { elementId: 3 }, annotate: true, fullPage: false, screenshot: undefined },
    });
  });

  test("crop.selector alone is valid", () => {
    expect(parse({ crop: { selector: "#chart" } })).toEqual({
      ok: true,
      data: { crop: { selector: "#chart" }, annotate: true, fullPage: false, screenshot: undefined },
    });
  });

  test("crop with neither elementId nor selector is invalid", () => {
    expect(parse({ crop: {} }).ok).toBe(false);
  });

  test("fullPage: true with crop is invalid", () => {
    expect(parse({ fullPage: true, crop: { elementId: 1 } }).ok).toBe(false);
    expect(parse({ fullPage: true, crop: { selector: ".btn" } }).ok).toBe(false);
  });

  test("fullPage alone is valid", () => {
    expect(parse({ fullPage: true })).toEqual({
      ok: true,
      data: { annotate: true, fullPage: true, screenshot: undefined },
    });
  });

  test("no crop at all is valid", () => {
    const r = parse({});
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.crop).toBeUndefined();
  });

  test("annotate and screenshot fields still work with crop", () => {
    expect(parse({ crop: { elementId: 1 }, annotate: false, screenshot: true })).toEqual({
      ok: true,
      data: { crop: { elementId: 1 }, annotate: false, fullPage: false, screenshot: true },
    });
  });
});
