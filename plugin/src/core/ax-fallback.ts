/**
 * Cross-origin iframe controls through the CDP accessibility tree.
 *
 * The DOM annotator reads the top document, open shadow roots and same-origin
 * frames. A cross-origin frame is opaque to it (`contentDocument` is null), so
 * the frame is reported by origin and box only. The browser's accessibility
 * tree is not opaque: CDP reaches every frame target, and each control it
 * returns can be resolved to a remote object and marked with the same
 * `data-opencode-id` attribute the annotator uses. Playwright's locators search
 * every frame, so the existing actions and inspect resolve the id unchanged.
 *
 * The fallback is bounded: visible roots only, 12 root frames, 4 000 AX nodes,
 * 750 ms, and never more than the remaining element budget. Any failure (no
 * CDP session, timeout, navigation, closed frame) drops that frame and leaves
 * the annotator's own output untouched.
 *
 * The accessibility tree is the only source of names, roles and values; the
 * DOM probe behind it reads geometry and form flags, and never `value` (a
 * password's raw attribute is readable through `DOM.describeNode`).
 */

import type { CDPSession, ElementHandle, Frame, Page } from "playwright";
import { isChallengeFrameUrl } from "./challenge.ts";
import { rememberClosedShadowTargets, type ClosedShadowTarget } from "./closed-shadow.ts";
import { SENSITIVE_AUTOCOMPLETE, SOM_ATTRIBUTE, somSelector } from "./som.ts";
import { sanitizePageText, type ElementLine, type UnindexedFrame } from "../utils/formatter.ts";

const AX_BUDGET_MS = 750;
const AX_COMMAND_BOUND_MS = 400;
const AX_FRAME_SCAN = 48;
const AX_MAX_FRAMES = 12;
const AX_MAX_NODES = 4000;
const LABEL_MAX = 60;

/** Roles that are controls on their own. */
const AX_WIDGET_ROLES: ReadonlySet<string> = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
]);

export interface AxNodeLike {
  readonly ignored?: boolean;
  readonly role?: { readonly value?: unknown };
  readonly name?: { readonly value?: unknown };
  readonly value?: { readonly value?: unknown };
  readonly backendDOMNodeId?: number;
  readonly properties?: readonly {
    readonly name?: string;
    readonly value?: { readonly value?: unknown };
  }[];
}

export interface AxElementInput {
  readonly id: number;
  readonly role: string;
  readonly tag: string;
  readonly name: unknown;
  readonly value: unknown;
  readonly href: string;
  readonly disabled: boolean;
  readonly sensitive: boolean;
  /** In a closed shadow root of the main document (acted on by coordinates). */
  readonly closedShadow?: boolean;
}

export interface AxFallbackOptions {
  /** First id the fallback may assign; DOM elements used 1..firstId-1. */
  readonly firstId: number;
  /** Total element cap for the whole map. */
  readonly maxElements: number;
  /** Absolute time (ms since epoch) by which the fallback must stop. */
  readonly deadline: number;
  /** Top viewport size; null skips the viewport check. */
  readonly viewport: { readonly width: number; readonly height: number } | null;
}

export interface AxFallbackResult {
  readonly elements: readonly ElementLine[];
  /** Frames whose controls are now in the map. */
  readonly frames: readonly UnindexedFrame[];
}

/** Flatten and bound AX text the way the annotator bounds labels. */
export function axText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = sanitizePageText(value);
  return text.length > LABEL_MAX ? text.slice(0, LABEL_MAX - 1).trim() + "…" : text;
}

/** A node that is a control: a widget role, or a focusable generic. */
export function isAxControl(node: AxNodeLike): boolean {
  if (node.ignored === true || typeof node.backendDOMNodeId !== "number") return false;
  const role = typeof node.role?.value === "string" ? node.role.value : "";
  if (AX_WIDGET_ROLES.has(role)) return true;
  if (role !== "generic") return false;
  return (node.properties ?? []).some(
    (p) => p.name === "focusable" && p.value?.value === true,
  );
}

/** A form field whose value must not leave the page. */
export function isSensitiveField(type: string, autocomplete: string): boolean {
  if (type.toLowerCase() === "password") return true;
  return autocomplete
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE.includes(token));
}

/** One map line for an AX control, shaped like the annotator's own lines. */
export function axElementLine(input: AxElementInput): ElementLine {
  const label = axText(input.name);
  const value = axText(input.value);
  return {
    id: input.id,
    tag: input.tag,
    role: input.role,
    label,
    value: input.sensitive ? (value === "" ? "" : "[redacted]") : value,
    selectorFallback: somSelector(input.id),
    ...(input.tag === "a" && input.href !== "" ? { href: input.href } : {}),
    ...(input.disabled ? { disabled: true } : {}),
    ...(input.closedShadow ? { closedShadow: true } : { inFrame: true }),
  };
}

/** Whether two rounded boxes overlap; used to pair a frame line with its root. */
function overlapArea(
  a: UnindexedFrame["bbox"],
  b: UnindexedFrame["bbox"],
): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/**
 * Drop one `## Frames not indexed` line per frame whose controls are now in
 * the map. A frame is matched by origin and an overlapping box; a same-origin
 * frame elsewhere on the page keeps its line.
 */
export function withoutIndexedFrames(
  frames: readonly UnindexedFrame[],
  indexed: readonly UnindexedFrame[],
): UnindexedFrame[] {
  const claimed = new Set<number>();
  for (const indexedFrame of indexed) {
    let best = -1;
    let bestArea = 0;
    frames.forEach((frame, i) => {
      if (claimed.has(i) || frame.origin !== indexedFrame.origin) return;
      const area = overlapArea(frame.bbox, indexedFrame.bbox);
      if (area > bestArea) {
        best = i;
        bestArea = area;
      }
    });
    if (best >= 0) claimed.add(best);
  }
  return frames.filter((_, i) => !claimed.has(i));
}

/**
 * Clear markers left by a previous turn in frames the annotator cannot reach.
 * Without this a reused id in another frame can shadow the element it was
 * just assigned to. Frames that are navigating start clean anyway.
 */
export async function clearCrossOriginMarkers(page: Page): Promise<void> {
  const frames = page.frames();
  for (let i = 0; i < frames.length && i < AX_FRAME_SCAN; i++) {
    const frame = frames[i];
    if (!frame || frame === page.mainFrame()) continue;
    await bounded(
      frame
        .evaluate((attribute) => {
          const doc = (globalThis as unknown as { document: Document }).document;
          for (const el of doc.querySelectorAll(`[${attribute}]`)) {
            el.removeAttribute(attribute);
          }
        }, SOM_ATTRIBUTE)
        .catch(() => null),
      AX_COMMAND_BOUND_MS,
    );
  }
}

// Serialized into the frame: must stay self-contained. The closed-shadow
// variant reports nodes inside closed roots instead of rejecting them; those
// are marked but acted on by coordinates (no locator can pierce a closed root).
function makeProbeFunction(allowClosedShadow: boolean): string {
  return `function () {
  const el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return null;
  const tag = String(el.tagName || "").toLowerCase();
  if (tag === "html" || tag === "body") return null;
  const owner = el.ownerDocument;
  const root = el.getRootNode ? el.getRootNode() : owner;
  ${allowClosedShadow ? "" : "if (root && root !== owner && root.host && root.host.shadowRoot === null) return null;"}
  let style = null;
  try { style = getComputedStyle(el); } catch (error) { return null; }
  if (!style) return null;
  if (
    style.display === "none" ||
    style.visibility === "hidden" ||
    Number(style.opacity) === 0 ||
    style.pointerEvents === "none"
  ) return null;
  const rect = el.getBoundingClientRect();
  if (!(rect.width >= 4 && rect.height >= 4)) return null;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return null;
  const where = root && typeof root.elementFromPoint === "function" ? root : owner;
  let hit = null;
  try { hit = where.elementFromPoint(x, y); } catch (error) { hit = null; }
  if (hit && hit !== el && !el.contains(hit)) return null;
  const attr = (name) => (el.getAttribute ? el.getAttribute(name) : null) || "";
  return {
    tag: tag,
    type: String(attr("type")),
    autocomplete: String(attr("autocomplete")),
    href: String(attr("href")),
    disabled: el.disabled === true || attr("aria-disabled") === "true",
    closed: !!(root && root !== owner && root.host && root.host.shadowRoot === null),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}`;
}

const PROBE_FUNCTION = makeProbeFunction(false);
const PROBE_FUNCTION_CLOSED = makeProbeFunction(true);

const MARK_FUNCTION = `function (id) {
  try {
    this.setAttribute(${JSON.stringify(SOM_ATTRIBUTE)}, String(id));
    return this.getAttribute(${JSON.stringify(SOM_ATTRIBUTE)}) === String(id);
  } catch (error) {
    return false;
  }
}`;

const UNMARK_FUNCTION = `function () {
  try {
    this.removeAttribute(${JSON.stringify(SOM_ATTRIBUTE)});
    return true;
  } catch (error) {
    return false;
  }
}`;

interface FramePath {
  readonly offset: { readonly x: number; readonly y: number };
  readonly box: UnindexedFrame["bbox"];
  readonly topIframe: ElementHandle<Element> | null;
}

interface RootFrame {
  readonly frame: Frame;
  readonly origin: string;
  readonly offset: { readonly x: number; readonly y: number };
  readonly box: UnindexedFrame["bbox"];
  readonly topIframe: ElementHandle<Element> | null;
}

interface DomProbe {
  readonly tag?: unknown;
  readonly type?: unknown;
  readonly autocomplete?: unknown;
  readonly href?: unknown;
  readonly disabled?: unknown;
  readonly closed?: unknown;
  readonly rect?: { readonly x?: unknown; readonly y?: unknown; readonly width?: unknown; readonly height?: unknown };
}

interface PendingControl {
  readonly session: CDPSession;
  readonly objectId: string;
  readonly root: RootFrame;
  readonly role: string;
  readonly name: unknown;
  readonly value: unknown;
  readonly tag: string;
  readonly href: string;
  readonly disabled: boolean;
  readonly sensitive: boolean;
  readonly top: number;
  readonly left: number;
}

/** Race a CDP/page call against a deadline; a late rejection stays handled. */
function bounded<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, ms));
  });
  return Promise.race([promise.catch(() => null), expired]).finally(() => clearTimeout(timer));
}

function safeOrigin(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

function intersectsViewport(
  box: UnindexedFrame["bbox"],
  viewport: { readonly width: number; readonly height: number },
): boolean {
  return (
    box.width > 0 &&
    box.height > 0 &&
    box.x < viewport.width &&
    box.x + box.width > 0 &&
    box.y < viewport.height &&
    box.y + box.height > 0
  );
}

/** Walk the iframe chain up to the top document, accumulating content origins. */
async function framePath(frame: Frame, end: number): Promise<FramePath | null> {
  let x = 0;
  let y = 0;
  let box: UnindexedFrame["bbox"] | null = null;
  let topIframe: ElementHandle<Element> | null = null;
  let current: Frame | null = frame;
  for (let guard = 0; guard < 8 && current && Date.now() <= end; guard++) {
    const parent = current.parentFrame();
    if (!parent) break;
    const handle = await bounded(current.frameElement().catch(() => null), AX_COMMAND_BOUND_MS);
    if (!handle) return null;
    const element = handle as unknown as ElementHandle<Element>;
    const rect = await bounded(
      element
        .evaluate((el) => {
          const win = el.ownerDocument.defaultView;
          const style = win ? win.getComputedStyle(el) : null;
          const r = el.getBoundingClientRect();
          const html = el as HTMLElement;
          return {
            x: r.x,
            y: r.y,
            width: r.width,
            height: r.height,
            clientLeft: html.clientLeft || 0,
            clientTop: html.clientTop || 0,
            padLeft: style ? parseFloat(style.paddingLeft) || 0 : 0,
            padTop: style ? parseFloat(style.paddingTop) || 0 : 0,
          };
        })
        .catch(() => null),
      AX_COMMAND_BOUND_MS,
    );
    if (!rect) return null;
    x += rect.x + rect.clientLeft + rect.padLeft;
    y += rect.y + rect.clientTop + rect.padTop;
    if (parent.parentFrame() === null) {
      box = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      topIframe = element;
      break;
    }
    current = parent;
  }
  if (!box) return null;
  return { offset: { x, y }, box, topIframe };
}

/** Content origin of `frame` in the top viewport; null when unreadable. */
export async function frameContentOffset(
  frame: Frame,
): Promise<{ readonly x: number; readonly y: number } | null> {
  const path = await framePath(frame, Date.now() + AX_BUDGET_MS);
  return path?.offset ?? null;
}

/** Cross-origin roots: visible, readable origin, not the challenge widget. */
async function crossOriginRoots(
  page: Page,
  viewport: AxFallbackOptions["viewport"],
  end: number,
): Promise<RootFrame[]> {
  const roots: RootFrame[] = [];
  let scanned = 0;
  for (const frame of page.frames()) {
    if (roots.length >= AX_MAX_FRAMES || Date.now() > end) break;
    if (frame === page.mainFrame()) continue;
    if (++scanned > AX_FRAME_SCAN) break;
    let cross = true;
    try {
      cross = await frame.evaluate(() => {
        const w = globalThis as unknown as { frameElement: unknown };
        return w.frameElement === null;
      });
    } catch {
      // Cannot read its parent: it is cross-origin (or already gone).
    }
    if (!cross) continue;
    if (isChallengeFrameUrl(frame.url())) continue;
    const origin = safeOrigin(frame.url());
    if (origin === null) continue;
    const path = await framePath(frame, end);
    if (path === null) continue;
    if (viewport !== null && !intersectsViewport(path.box, viewport)) continue;
    roots.push({ frame, origin, ...path });
  }
  roots.sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  return roots;
}

interface FrameEntry {
  readonly frameId: string;
  readonly url: string;
  readonly root: boolean;
}

interface FrameTreeLike {
  readonly frameTree: {
    readonly frame: { readonly id: string; readonly url: string };
    readonly childFrames?: readonly FrameTreeLike["frameTree"][];
  };
}

function flattenFrameTree(tree: FrameTreeLike["frameTree"], root: boolean): FrameEntry[] {
  const entries: FrameEntry[] = [{ frameId: tree.frame.id, url: tree.frame.url, root }];
  for (const child of tree.childFrames ?? []) {
    entries.push(...flattenFrameTree(child, false));
  }
  return entries;
}

/** A child frame's content origin relative to its root frame's viewport. */
async function childOffset(
  session: CDPSession,
  frameId: string,
  end: number,
): Promise<{ readonly x: number; readonly y: number } | null> {
  const world = await bounded(
    session
      .send("Page.createIsolatedWorld", { frameId, worldName: "opencode-ax-fallback" })
      .catch(() => null),
    AX_COMMAND_BOUND_MS,
  );
  if (!world || Date.now() > end) return null;
  const geo = await bounded(
    session
      .send("Runtime.evaluate", {
        contextId: world.executionContextId,
        expression: `(() => {
          let x = 0;
          let y = 0;
          let w = window;
          for (let i = 0; i < 8 && w !== window.top; i++) {
            const fe = w.frameElement;
            if (!fe) break;
            const r = fe.getBoundingClientRect();
            const cs = getComputedStyle(fe);
            x += r.x + fe.clientLeft + (parseFloat(cs.paddingLeft) || 0);
            y += r.y + fe.clientTop + (parseFloat(cs.paddingTop) || 0);
            w = fe.ownerDocument.defaultView;
          }
          return { x, y };
        })()`,
        returnByValue: true,
      })
      .catch(() => null),
    AX_COMMAND_BOUND_MS,
  );
  const value = (geo as { result?: { value?: { x?: unknown; y?: unknown } } } | null)?.result?.value;
  if (!value || typeof value.x !== "number" || typeof value.y !== "number") return null;
  return { x: value.x, y: value.y };
}

/** True unless the point in the top document is covered by another element. */
async function reachesIframe(
  page: Page,
  point: { readonly x: number; readonly y: number },
  iframe: ElementHandle<Element> | null,
): Promise<boolean> {
  if (!iframe) return true;
  const hit = await bounded(
    page
      .evaluate(
        (args) => {
          const el = (globalThis as unknown as { document: Document }).document.elementFromPoint(
            args.x,
            args.y,
          );
          return el === args.expected;
        },
        { x: point.x, y: point.y, expected: iframe },
      )
      .catch(() => null),
    AX_COMMAND_BOUND_MS,
  );
  return hit !== false;
}

function sameOriginChild(rootOrigin: string, url: string): boolean {
  if (url === "about:blank" || url === "about:srcdoc") return true;
  return safeOrigin(url) === rootOrigin;
}

/**
 * Index controls inside visible cross-origin iframes. Ids start at
 * `firstId`; results are sorted into the page's reading order. Never throws on
 * a frame failure: that frame is skipped.
 */
export async function indexCrossOriginFrames(
  page: Page,
  opts: AxFallbackOptions,
): Promise<AxFallbackResult> {
  const limit = Math.max(0, opts.maxElements - (opts.firstId - 1));
  if (limit === 0 || page.isClosed()) return { elements: [], frames: [] };
  const end = Math.min(opts.deadline, Date.now() + AX_BUDGET_MS);
  const roots = await crossOriginRoots(page, opts.viewport, end);

  const sessions: CDPSession[] = [];
  const pending: PendingControl[] = [];
  let nodes = 0;
  try {
    for (const root of roots) {
      if (sessions.length >= AX_MAX_FRAMES || Date.now() > end) break;
      const session = await bounded(
        page.context().newCDPSession(root.frame).catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      if (!session) continue;
      sessions.push(session);
      const tree = await bounded(
        session.send("Page.getFrameTree").catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      if (!tree) continue;
      const entries = flattenFrameTree((tree as unknown as FrameTreeLike).frameTree, true);
      for (const entry of entries) {
        if (nodes >= AX_MAX_NODES || Date.now() > end) break;
        if (!entry.root && !sameOriginChild(root.origin, entry.url)) continue;
        const offset = entry.root
          ? { x: 0, y: 0 }
          : await childOffset(session, entry.frameId, end);
        if (offset === null) continue;
        const ax = await bounded(
          session
            .send("Accessibility.getFullAXTree", { frameId: entry.frameId })
            .catch(() => null),
          AX_COMMAND_BOUND_MS,
        );
        if (!ax) continue;
        const room = AX_MAX_NODES - nodes;
        const nodesOfFrame = ax.nodes.slice(0, room);
        nodes += nodesOfFrame.length;
        for (const node of nodesOfFrame) {
          if (Date.now() > end) break;
          if (!isAxControl(node)) continue;
          const backend = node.backendDOMNodeId;
          if (backend === undefined) continue;
          const resolved = await bounded(
            session.send("DOM.resolveNode", { backendNodeId: backend }).catch(() => null),
            AX_COMMAND_BOUND_MS,
          );
          const objectId = resolved?.object?.objectId;
          if (!objectId) continue;
          const probe = await bounded(
            session
              .send("Runtime.callFunctionOn", {
                objectId,
                functionDeclaration: PROBE_FUNCTION,
                returnByValue: true,
              })
              .catch(() => null),
            AX_COMMAND_BOUND_MS,
          );
          const dom = probe?.result?.value as DomProbe | null | undefined;
          if (!dom || typeof dom.tag !== "string") continue;
          const rect = dom.rect;
          if (
            !rect ||
            typeof rect.x !== "number" ||
            typeof rect.y !== "number" ||
            typeof rect.width !== "number" ||
            typeof rect.height !== "number"
          ) {
            continue;
          }
          const x = root.offset.x + offset.x + rect.x;
          const y = root.offset.y + offset.y + rect.y;
          const center = { x: x + rect.width / 2, y: y + rect.height / 2 };
          if (
            opts.viewport !== null &&
            (center.x < 0 ||
              center.y < 0 ||
              center.x > opts.viewport.width ||
              center.y > opts.viewport.height)
          ) {
            continue;
          }
          if (!(await reachesIframe(page, center, root.topIframe))) continue;
          const type = typeof dom.type === "string" ? dom.type : "";
          const autocomplete = typeof dom.autocomplete === "string" ? dom.autocomplete : "";
          pending.push({
            session,
            objectId,
            root,
            role: typeof node.role?.value === "string" ? node.role.value : "",
            name: node.name?.value,
            value: node.value?.value,
            tag: dom.tag,
            href: typeof dom.href === "string" ? dom.href : "",
            disabled: dom.disabled === true,
            sensitive: isSensitiveField(type, autocomplete),
            top: center.y,
            left: center.x,
          });
        }
      }
    }

    pending.sort((a, b) => a.top - b.top || a.left - b.left);
    const chosen = pending.slice(0, limit);
    const elements: ElementLine[] = [];
    const indexedRoots = new Set<RootFrame>();
    let id = opts.firstId;
    for (const control of chosen) {
      if (Date.now() > end) break;
      const marked = await bounded(
        control.session
          .send("Runtime.callFunctionOn", {
            objectId: control.objectId,
            functionDeclaration: MARK_FUNCTION,
            arguments: [{ value: id }],
            returnByValue: true,
          })
          .catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      if (marked?.result?.value !== true) continue;
      elements.push(
        axElementLine({
          id,
          role: control.role === "generic" ? "" : control.role,
          tag: control.tag,
          name: control.name,
          value: control.value,
          href: control.href,
          disabled: control.disabled,
          sensitive: control.sensitive,
        }),
      );
      indexedRoots.add(control.root);
      id += 1;
    }
    return {
      elements,
      frames: [...indexedRoots].map((root) => ({ origin: root.origin, bbox: root.box })),
    };
  } finally {
    for (const session of sessions) {
      void session.detach().catch(() => undefined);
    }
  }
}

/** True when a CDP DOM tree contains a closed shadow root (bounded walk). */
function hasClosedShadowRoot(root: unknown): boolean {
  let budget = 200_000;
  const visit = (node: unknown): boolean => {
    if (typeof node !== "object" || node === null || budget-- < 0) return false;
    const rec = node as Record<string, unknown>;
    if (rec["shadowRootType"] === "closed") return true;
    for (const key of ["children", "shadowRoots"] as const) {
      const list = rec[key];
      if (Array.isArray(list)) {
        for (const child of list) {
          if (visit(child)) return true;
        }
      }
    }
    return false;
  };
  return visit(root);
}

/**
 * Controls inside closed shadow roots of the main document. The annotator
 * cannot reach them and no CSS locator can pierce them (probe-verified), so
 * they are marked through CDP like cross-origin controls but registered by
 * viewport center for coordinate actuation (see core/closed-shadow.ts).
 * Detection is one bounded DOM.getDocument; pages without closed roots cost
 * that one round trip and nothing else. Any failure registers no targets
 * and leaves the map unchanged.
 */
export async function indexClosedShadowControls(
  page: Page,
  opts: AxFallbackOptions,
): Promise<{ elements: readonly ElementLine[] }> {
  const done = (
    elements: ElementLine[] = [],
    targets: ReadonlyMap<number, ClosedShadowTarget> = new Map(),
  ): { elements: readonly ElementLine[] } => {
    rememberClosedShadowTargets(page, targets);
    return { elements };
  };
  if (page.isClosed()) return done();
  const limit = Math.max(0, opts.maxElements - (opts.firstId - 1));
  if (limit === 0) return done();
  const end = Math.min(opts.deadline, Date.now() + AX_BUDGET_MS);
  const session = await bounded(
    page.context().newCDPSession(page.mainFrame()).catch(() => null),
    AX_COMMAND_BOUND_MS,
  );
  if (!session) return done();
  try {
    await bounded(session.send("DOM.enable").catch(() => null), AX_COMMAND_BOUND_MS);
    const doc = await bounded(
      session.send("DOM.getDocument", { depth: -1 }).catch(() => null),
      Math.min(AX_COMMAND_BOUND_MS, Math.max(1, end - Date.now())),
    );
    if (!doc || !hasClosedShadowRoot((doc as { root?: unknown }).root)) return done();
    const tree = await bounded(
      session.send("Page.getFrameTree").catch(() => null),
      AX_COMMAND_BOUND_MS,
    );
    const mainFrameId = (tree as unknown as FrameTreeLike | null)?.frameTree?.frame?.id;
    if (typeof mainFrameId !== "string") return done();
    const ax = await bounded(
      session
        .send("Accessibility.getFullAXTree", { frameId: mainFrameId })
        .catch(() => null),
      AX_COMMAND_BOUND_MS,
    );
    if (!ax) return done();

    interface PendingClosed {
      readonly objectId: string;
      readonly role: string;
      readonly name: unknown;
      readonly value: unknown;
      readonly tag: string;
      readonly href: string;
      readonly disabled: boolean;
      readonly sensitive: boolean;
      readonly top: number;
      readonly left: number;
      readonly cx: number;
      readonly cy: number;
      readonly width: number;
      readonly height: number;
    }
    const pending: PendingClosed[] = [];
    // Object ids proven to live in a closed root (probe-confirmed). Only
    // these may ever be unmarked below: unmarking every resolved candidate
    // would strip the annotator's markers from main-DOM and open-shadow
    // elements that this pass merely inspected.
    const closedObjects: string[] = [];
    for (const node of ((ax as { nodes?: AxNodeLike[] }).nodes ?? []).slice(0, AX_MAX_NODES)) {
      if (Date.now() > end) break;
      if (!isAxControl(node) || node.backendDOMNodeId === undefined) continue;
      const resolved = await bounded(
        session.send("DOM.resolveNode", { backendNodeId: node.backendDOMNodeId }).catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      const objectId = resolved?.object?.objectId;
      if (!objectId) continue;
      const probe = await bounded(
        session
          .send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: PROBE_FUNCTION_CLOSED,
            returnByValue: true,
          })
          .catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      const dom = probe?.result?.value as DomProbe | null | undefined;
      if (!dom || typeof dom.tag !== "string" || dom.closed !== true) continue;
      closedObjects.push(objectId);
      const rect = dom.rect;
      if (
        !rect ||
        typeof rect.x !== "number" ||
        typeof rect.y !== "number" ||
        typeof rect.width !== "number" ||
        typeof rect.height !== "number"
      ) {
        continue;
      }
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      if (
        opts.viewport !== null &&
        (cx < 0 || cy < 0 || cx > opts.viewport.width || cy > opts.viewport.height)
      ) {
        continue;
      }
      const type = typeof dom.type === "string" ? dom.type : "";
      const autocomplete = typeof dom.autocomplete === "string" ? dom.autocomplete : "";
      pending.push({
        objectId,
        role: typeof node.role?.value === "string" ? node.role.value : "",
        name: node.name?.value,
        value: node.value?.value,
        tag: dom.tag,
        href: typeof dom.href === "string" ? dom.href : "",
        disabled: dom.disabled === true,
        sensitive: isSensitiveField(type, autocomplete),
        top: cy,
        left: cx,
        cx,
        cy,
        width: rect.width,
        height: rect.height,
      });
    }

    pending.sort((a, b) => a.top - b.top || a.left - b.left);
    const chosen = pending.slice(0, limit);
    const elements: ElementLine[] = [];
    const targets = new Map<number, ClosedShadowTarget>();
    const markedObjects = new Set<string>();
    let id = opts.firstId;
    for (const control of chosen) {
      if (Date.now() > end) break;
      const marked = await bounded(
        session
          .send("Runtime.callFunctionOn", {
            objectId: control.objectId,
            functionDeclaration: MARK_FUNCTION,
            arguments: [{ value: id }],
            returnByValue: true,
          })
          .catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
      if (marked?.result?.value !== true) continue;
      markedObjects.add(control.objectId);
      const line = axElementLine({
        id,
        role: control.role === "generic" ? "" : control.role,
        tag: control.tag,
        name: control.name,
        value: control.value,
        href: control.href,
        disabled: control.disabled,
        sensitive: control.sensitive,
        closedShadow: true,
      });
      elements.push(line);
      targets.set(id, {
        x: control.cx,
        y: control.cy,
        width: control.width,
        height: control.height,
        tag: control.tag,
        role: line.role,
        label: line.label,
        sensitive: control.sensitive,
      });
      id += 1;
    }
    // Unmark closed-root candidates that did not make this map, so a stale
    // marker can never alias a reused id. Best-effort, same deadline.
    for (const objectId of closedObjects) {
      if (markedObjects.has(objectId) || Date.now() > end) continue;
      await bounded(
        session
          .send("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: UNMARK_FUNCTION,
            returnByValue: true,
          })
          .catch(() => null),
        AX_COMMAND_BOUND_MS,
      );
    }
    return done(elements, targets);
  } catch {
    return done();
  } finally {
    void session.detach().catch(() => undefined);
  }
}
