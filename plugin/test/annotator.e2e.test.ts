/// <reference lib="dom" />
/**
 * Element-map edge cases found on live sites. Skips when Chromium cannot
 * launch unless OPENCODE_BROWSER_E2E=1.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ToolResult } from "../src/core/turn.ts";
import { skipReason, startBrowser, type BrowserHandle, type FixtureServer } from "./harness.ts";

// stackoverflow.com: a custom element whose `value` property is not a string
// broke every turn with "value.trim is not a function".
const ODD_VALUE_HTML = `<!doctype html><title>Odd values</title>
<input id=num><button id=obj></button><button>Plain button</button>
<script>
// Page scripts (UI frameworks) redefine \`value\` on controls they own.
Object.defineProperty(document.getElementById("num"), "value", { get: () => 42 });
Object.defineProperty(document.getElementById("obj"), "value", { get: () => ({ picked: true }) });
</script>`;

const OFFSCREEN_HTML = `<!doctype html><title>Offscreen</title>
<body><button>top</button><div style="height:2000px">spacer</div><button>below</button></body>`;

// A real <button> keeps its UA min-height even at height:0, so the zero-height
// case needs a custom control.
const ZERO_HEIGHT_HTML = `<!doctype html><title>Zero height</title>
<body>
<div role="button" tabindex="0" style="width:200px;height:0;overflow:hidden"></div>
<button>visible</button>
</body>`;

const HIDDEN_HTML = `<!doctype html><title>Hidden</title>
<body>
<button style="visibility:hidden">invisible</button>
<button style="pointer-events:none">no-pointer</button>
<button style="display:none">display-none</button>
<button>visible</button>
</body>`;

const SHADOW_HOST_HTML = `<!doctype html><title>Shadow host</title>
<body>
<div id="host" role="button" tabindex="0" style="width:200px;height:60px">Host</div>
<script>
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
  '<button style="width:120px;height:40px">Inner</button>';
</script>
</body>`;

// A host inside a shadow root that is itself a host: the shadow scan must
// recurse more than one level, including a root whose direct child is a host.
const NESTED_SHADOW_HTML = `<!doctype html><title>Nested shadow</title>
<body>
<div id="outer" role="button" tabindex="0" style="width:220px;height:80px">Outer</div>
<script>
const outer = document.getElementById("outer");
const midRoot = outer.attachShadow({ mode: "open" });
midRoot.innerHTML = '<div id="mid" role="button" tabindex="0" style="width:200px;height:60px">Mid</div>';
midRoot.getElementById("mid").attachShadow({ mode: "open" }).innerHTML =
  '<button style="width:120px;height:40px">Deep</button>';
</script>
</body>`;

const GRID = "width:744px;display:flex;flex-wrap:wrap";
const CELL = "width:60px;height:28px;margin:1px";

// An id holding a quote and a backslash must not be pasted into a selector
// unescaped; the input inside the shadow root has its label in that root.
const ODD_ID_HTML = `<!doctype html><title>Odd ids</title>
<label for="a&quot;b\\c">Quote label</label>
<input id="a&quot;b\\c">
<div id="shadow-label-host"></div>
<script>
document.getElementById("shadow-label-host").attachShadow({ mode: "open" }).innerHTML =
  '<label for="inside">Shadow label</label><input id="inside">';
</script>`;

const LINK_TEXT_HTML = `<!doctype html><title>Link text</title>
<a href="/pricing?token=secret">Pricing</a>
<a href="/pricing?token=secret" style="display:inline-block;width:120px;height:30px"></a>`;

// A label over an unrelated control is an overlay; a label wrapping its own
// control (with a ::before surface above it) is that control's own surface.
const LABEL_OVERLAY_HTML = `<!doctype html><title>Label overlay</title>
<style>
  .wrap { position: relative; width: 220px; height: 44px; margin-bottom: 12px; }
  .wrap button { position: absolute; inset: 0; }
  .wrap label { position: absolute; inset: 0; display: block; background: rgba(255,0,0,.15); }
  label.own { position: relative; display: block; width: 220px; height: 44px; }
  label.own::before { content: ""; position: absolute; inset: 0; z-index: 1; }
  label.own input { position: absolute; left: 10px; top: 10px; width: 20px; height: 20px; }
</style>
<div class="wrap"><button>Hidden target</button><label>Overlay</label></div>
<label class="own">Own control<input type="checkbox"></label>`;

// 5 000 rows below the fold (20 000 interactive candidates) plus 144 visible
// buttons: the map must still be the visible 100, and indexing must not
// resolve style for anything off screen.
const FEED_HTML = `<!doctype html><title>Feed</title>
<style>body{margin:0}.row{height:16px;overflow:hidden;font-size:2px}</style>
<body>
<div style="${GRID}">${Array.from({ length: 144 }, (_, i) => `<button style="${CELL}">G${i}</button>`).join("")}</div>
<div style="padding-top:800px">${Array.from(
  { length: 5000 },
  (_, i) =>
    `<div class="row"><button>Off ${i}</button><a href="/o/${i}">o${i}</a><input placeholder="i${i}"><div role="button" tabindex="0">m${i}</div></div>`,
).join("")}</div>
</body>`;

const LINKS_HTML = `<!doctype html><title>Links</title>
<body><div style="${GRID}">${Array.from({ length: 120 }, (_, i) => `<a href="/l/${i}" style="${CELL}">L${i}</a>`).join("")}</div></body>`;

const FIXTURES = new Map<string, string>([
  ["/odd", ODD_VALUE_HTML],
  ["/offscreen", OFFSCREEN_HTML],
  ["/zero-height", ZERO_HEIGHT_HTML],
  ["/hidden", HIDDEN_HTML],
  ["/shadow-host", SHADOW_HOST_HTML],
  ["/nested-shadow", NESTED_SHADOW_HTML],
  ["/odd-id", ODD_ID_HTML],
  ["/link-text", LINK_TEXT_HTML],
  ["/label-overlay", LABEL_OVERLAY_HTML],
  ["/feed", FEED_HTML],
  ["/links", LINKS_HTML],
]);

let server: FixtureServer | null = null;
let handle: BrowserHandle | null = null;

beforeAll(async () => {
  const s = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => {
      const html = FIXTURES.get(new URL(req.url).pathname);
      if (html === undefined) return new Response("not found", { status: 404 });
      return new Response(html, { headers: { "content-type": "text/html" } });
    },
  });
  server = { url: `http://127.0.0.1:${s.port}/`, stop: () => s.stop(true) };
  try {
    handle = await startBrowser();
  } catch (error) {
    console.warn(`SKIP: ${skipReason(error instanceof Error ? error.message : String(error))}`);
  }
}, 60000);

afterAll(async () => {
  await handle?.close();
  server?.stop();
}, 60000);

const text = (r: ToolResult): string => {
  const part = r.content.find((c) => c.type === "text");
  return part && part.type === "text" ? part.text : "";
};

/** Navigate to a fixture; the turn installs the annotator. */
async function open(name: string): Promise<ToolResult> {
  return handle!.session.turn({
    kind: "navigate",
    action: "goto",
    url: `${server!.url}${name}`,
    screenshot: false,
  });
}

interface Row {
  readonly id: number;
  readonly tag: string;
  readonly label: string;
}

async function elementMap(): Promise<Row[]> {
  return handle!.manager.tabs.active()!.evaluate(() => {
    const som = (globalThis as unknown as Record<string, { indexPage(): { elements: Row[] } }>)[
      "__opencodeSom"
    ]!;
    return som.indexPage().elements.map((e) => ({ id: e.id, tag: e.tag, label: e.label }));
  });
}

describe("element map", () => {
  test("controls whose value is not a string are listed instead of failing the turn", async () => {
    if (!handle) return;
    const body = text(await open("odd"));
    expect(body).toContain("Plain button");
    expect(body).toContain('"42"');
  }, 30000);

  test("a control below the fold is not indexed", async () => {
    if (!handle) return;
    await open("offscreen");
    expect((await elementMap()).map((r) => r.label)).toEqual(["top"]);
  }, 30000);

  test("a control with no on-screen height is not indexed", async () => {
    if (!handle) return;
    await open("zero-height");
    expect((await elementMap()).map((r) => r.label)).toEqual(["visible"]);
  }, 30000);

  test("visibility, pointer-events and display keep a control out of the map", async () => {
    if (!handle) return;
    await open("hidden");
    expect((await elementMap()).map((r) => r.label)).toEqual(["visible"]);
  }, 30000);

  test("a focusable shadow host does not hide its own shadow root", async () => {
    if (!handle) return;
    await open("shadow-host");
    const rows = await elementMap();
    expect(rows.map((r) => r.label)).toEqual(["Host", "Inner"]);
  }, 30000);

  test("shadow roots nested several levels are all indexed", async () => {
    if (!handle) return;
    await open("nested-shadow");
    const rows = await elementMap();
    expect(rows.map((r) => r.label)).toEqual(["Outer", "Mid", "Deep"]);
  }, 30000);

  test("inspect by element id finds a control inside a nested shadow root", async () => {
    if (!handle) return;
    await open("nested-shadow");
    const deep = (await elementMap()).find((r) => r.label === "Deep");
    expect(deep).toBeDefined();
    const body = text(await handle!.session.turn({ kind: "inspect", elementId: deep!.id }));
    expect(body).not.toContain("Element not found");
    expect(body).toContain("tag: <button");
    expect(body).toContain('text: "Deep"');
    expect(body).toContain("bbox: x=8, y=8");
    expect(body).toContain("computed styles:");
    expect(body).toContain("display: inline-block");
  }, 30000);

  test("an id with quotes and backslashes does not break labels, including shadow labels", async () => {
    if (!handle) return;
    await open("odd-id");
    expect((await elementMap()).map((r) => r.label)).toEqual(["Quote label", "Shadow label"]);
  }, 30000);

  test("link labels prefer visible text; only an empty link falls back to its href", async () => {
    if (!handle) return;
    await open("link-text");
    expect((await elementMap()).map((r) => r.label).sort()).toEqual(["/pricing", "Pricing"]);
  }, 30000);

  test("a label over an unrelated control occludes it, but a label around its own control does not", async () => {
    if (!handle) return;
    await open("label-overlay");
    expect((await elementMap()).map((r) => r.label)).toEqual(["Own control"]);
  }, 30000);

  test("off-screen candidates never resolve style, and the visible cap is ordered", async () => {
    if (!handle) return;
    await open("feed");
    const result = await handle!.manager.tabs.active()!.evaluate(() => {
      const w = globalThis as unknown as Record<string, (...args: unknown[]) => unknown>;
      const original = w["getComputedStyle"]!;
      let calls = 0;
      w["getComputedStyle"] = function (this: unknown, ...args: unknown[]) {
        calls += 1;
        return original.apply(this, args);
      };
      try {
        const som = (globalThis as unknown as Record<string, { indexPage(): { count: number; elements: Row[] } }>)[
          "__opencodeSom"
        ]!;
        const r = som.indexPage();
        return { calls, count: r.count, ids: r.elements.map((e) => e.id), labels: r.elements.map((e) => e.label) };
      } finally {
        w["getComputedStyle"] = original;
      }
    });
    expect(result.count).toBe(100);
    expect(result.ids).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(result.labels).toEqual(Array.from({ length: 100 }, (_, i) => `G${i}`));
    expect(result.calls).toBeLessThan(300);
  }, 30000);

  test("the cap stops the map at 100 rows", async () => {
    if (!handle) return;
    await open("links");
    const rows = await elementMap();
    expect(rows).toHaveLength(100);
    expect(rows.map((r) => r.id)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
  }, 30000);
});
