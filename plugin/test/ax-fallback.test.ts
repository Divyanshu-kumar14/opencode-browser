/**
 * Unit half of the AX fallback: the pure rules that decide what is a control,
 * how its text is bounded and redacted, and which frame lines an indexed
 * frame removes. The browser half lives in ax-fallback.e2e.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { isChallengeFrameUrl } from "../src/core/challenge.ts";
import {
  axElementLine,
  axText,
  isAxControl,
  isSensitiveField,
  withoutIndexedFrames,
} from "../src/core/ax-fallback.ts";
import { formatElementLine, type UnindexedFrame } from "../src/utils/formatter.ts";
import { diffElementMaps } from "../src/core/element-diff.ts";
import {
  clearClosedShadowTargets,
  closedShadowTarget,
  rememberClosedShadowTargets,
} from "../src/core/closed-shadow.ts";

const node = (role: string, extra: Record<string, unknown> = {}) => ({
  ignored: false,
  backendDOMNodeId: 12,
  role: { value: role },
  ...extra,
});

const focusable = {
  properties: [{ name: "focusable", value: { value: true } }],
};

const frame = (origin: string, x: number, y: number): UnindexedFrame => ({
  origin,
  bbox: { x, y, width: 300, height: 120 },
});

describe("isAxControl", () => {
  test("widget roles are controls", () => {
    for (const role of ["button", "link", "textbox", "checkbox", "combobox", "tab"]) {
      expect(isAxControl(node(role))).toBe(true);
    }
  });

  test("a focusable generic is a control", () => {
    expect(isAxControl(node("generic", focusable))).toBe(true);
  });

  test("a generic without focus is not", () => {
    expect(isAxControl(node("generic"))).toBe(false);
  });

  test("document roots and frames are never controls, even focusable", () => {
    expect(isAxControl(node("RootWebArea", focusable))).toBe(false);
    expect(isAxControl(node("Iframe", focusable))).toBe(false);
    expect(isAxControl(node("document", focusable))).toBe(false);
  });

  test("ignored nodes and nodes without a backend id are not", () => {
    expect(isAxControl({ ...node("button"), ignored: true })).toBe(false);
    expect(isAxControl({ ...node("button"), backendDOMNodeId: undefined })).toBe(false);
  });

  test("a focusable non-generic role (heading) is not a control", () => {
    expect(isAxControl(node("heading", focusable))).toBe(false);
  });
});

describe("axText", () => {
  test("flattens control characters and whitespace", () => {
    expect(axText("Pay\n  now\tplease")).toBe("Pay now please");
    expect(axText("  padded  ")).toBe("padded");
  });

  test("non-strings are empty", () => {
    expect(axText(undefined)).toBe("");
    expect(axText(true)).toBe("");
    expect(axText(42)).toBe("");
    expect(axText({ text: "x" })).toBe("");
  });

  test("bounds long text to 60 characters with an ellipsis", () => {
    const out = axText("x".repeat(200));
    expect(out.length).toBe(60);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("isSensitiveField", () => {
  test("passwords and sensitive autocomplete tokens are redacted", () => {
    expect(isSensitiveField("PASSWORD", "")).toBe(true);
    expect(isSensitiveField("text", "one-time-code")).toBe(true);
    expect(isSensitiveField("text", "cc-number")).toBe(true);
    expect(isSensitiveField("text", "cc-csc")).toBe(true);
    expect(isSensitiveField("text", "billing cc-csc")).toBe(true);
  });

  test("ordinary fields and lookalike tokens are not", () => {
    expect(isSensitiveField("text", "")).toBe(false);
    expect(isSensitiveField("email", "email")).toBe(false);
    expect(isSensitiveField("text", "one-time-codes")).toBe(false);
  });
});

describe("axElementLine", () => {
  const base = {
    id: 7,
    role: "button",
    tag: "button",
    name: "Pay now",
    value: undefined,
    href: "",
    disabled: false,
    sensitive: false,
  };

  test("is a frame line with the AX name and a marker selector", () => {
    const line = axElementLine(base);
    expect(line).toEqual({
      id: 7,
      tag: "button",
      role: "button",
      label: "Pay now",
      value: "",
      selectorFallback: '[data-opencode-id="7"]',
      inFrame: true,
    });
    expect(line.inFrame).toBe(true);
  });

  test("a non-empty sensitive value is redacted; an empty one stays empty", () => {
    expect(axElementLine({ ...base, value: "123456", sensitive: true }).value).toBe("[redacted]");
    expect(axElementLine({ ...base, value: "", sensitive: true }).value).toBe("");
    expect(axElementLine({ ...base, value: "Ada", sensitive: false }).value).toBe("Ada");
  });

  test("href is kept for a link and dropped elsewhere", () => {
    const link = axElementLine({ ...base, tag: "a", role: "link", href: "https://x.test/pay" });
    expect(link.href).toBe("https://x.test/pay");
    expect(axElementLine({ ...base, href: "https://x.test/pay" }).href).toBeUndefined();
  });

  test("disabled is carried only when set", () => {
    expect(axElementLine({ ...base, disabled: true }).disabled).toBe(true);
    expect(axElementLine(base).disabled).toBeUndefined();
  });

  test("a closed-shadow line is marked as such, not in-frame", () => {
    const line = axElementLine({ ...base, closedShadow: true });
    expect(line.closedShadow).toBe(true);
    expect(line.inFrame).toBeUndefined();
    expect(formatElementLine(line)).toContain("(closed shadow)");
    expect(formatElementLine(line)).not.toContain("(in frame)");
  });

  test("a closed-shadow change counts as a changed element in diffs", () => {
    const mk = (id: number, closedShadow = false) =>
      axElementLine({ ...base, id, name: `Btn ${id}`, closedShadow });
    const before = [mk(1), mk(2), mk(3), mk(4)];
    const after = [mk(1, true), mk(2), mk(3), mk(4)];
    const diff = diffElementMaps(before, after);
    expect(diff.mode).toBe("changes");
    expect(diff.added).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
    expect(diff.unchanged).toBe(3);
  });
});

describe("closed-shadow target registry", () => {
  test("remember, look up, replace, clear", () => {
    const page = {};
    const target = {
      x: 10, y: 20, width: 30, height: 40,
      tag: "button", role: "button", label: "ClosedBtn", sensitive: false,
    };
    expect(closedShadowTarget(page, 3)).toBeUndefined();
    rememberClosedShadowTargets(page, new Map([[3, target]]));
    expect(closedShadowTarget(page, 3)).toEqual(target);
    // A new perception replaces the map wholesale (stale ids are gone).
    rememberClosedShadowTargets(page, new Map());
    expect(closedShadowTarget(page, 3)).toBeUndefined();
    rememberClosedShadowTargets(page, new Map([[4, target]]));
    expect(closedShadowTarget(page, 4)).toEqual(target);
    clearClosedShadowTargets(page);
    expect(closedShadowTarget(page, 4)).toBeUndefined();
  });
});

describe("withoutIndexedFrames", () => {
  test("removes the same-origin frame line it indexed", () => {
    const frames = [frame("https://a.test", 10, 10), frame("https://b.test", 10, 300)];
    expect(withoutIndexedFrames(frames, [frame("https://a.test", 10, 10)])).toEqual([
      frame("https://b.test", 10, 300),
    ]);
  });

  test("keeps a different origin", () => {
    expect(withoutIndexedFrames([frame("https://a.test", 10, 10)], [frame("https://b.test", 10, 10)]))
      .toEqual([frame("https://a.test", 10, 10)]);
  });

  test("keeps the same origin at a different place on the page", () => {
    expect(withoutIndexedFrames([frame("https://a.test", 10, 900)], [frame("https://a.test", 10, 10)]))
      .toEqual([frame("https://a.test", 10, 900)]);
  });

  test("removes only as many duplicates as were indexed", () => {
    const frames = [
      frame("https://a.test", 10, 10),
      frame("https://a.test", 400, 10),
      frame("https://b.test", 10, 300),
    ];
    expect(withoutIndexedFrames(frames, [frame("https://a.test", 10, 10)])).toEqual([
      frame("https://a.test", 400, 10),
      frame("https://b.test", 10, 300),
    ]);
  });
});

describe("isChallengeFrameUrl", () => {
  test("matches the Turnstile host only", () => {
    expect(isChallengeFrameUrl("https://challenges.cloudflare.com/turnstile/v0/x")).toBe(true);
    expect(isChallengeFrameUrl("https://widget.example/turnstile")).toBe(false);
    expect(isChallengeFrameUrl("not a url")).toBe(false);
  });
});

describe("config", () => {
  const withEnv = <T,>(env: Record<string, string | undefined>, fn: () => T): T => {
    const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      return fn();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  test("the AX fallback is on by default and can be turned off", () => {
    expect(withEnv({ OPENCODE_BROWSER_AX_FALLBACK: undefined }, loadConfig).axFallback).toBe(true);
    expect(withEnv({ OPENCODE_BROWSER_AX_FALLBACK: "0" }, loadConfig).axFallback).toBe(false);
    expect(withEnv({ OPENCODE_BROWSER_AX_FALLBACK: "1" }, loadConfig).axFallback).toBe(true);
  });
});
