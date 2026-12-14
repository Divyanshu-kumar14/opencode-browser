/**
 * Element diagnostics for `browse_inspect`.
 *
 * The page-side probe lives here, next to its formatting, so the tool handler
 * stays a pure intent mapper. The serialized callback receives the SoM
 * attribute as an argument instead of closing over a host-side constant.
 */

import type { Page } from "playwright";
import { InvalidInputError } from "./errors.ts";
import { SENSITIVE_AUTOCOMPLETE, SOM_ATTRIBUTE, somSelector } from "./som.ts";
import { frameContentOffset } from "./ax-fallback.ts";
import { closedShadowTarget } from "./closed-shadow.ts";
import { sanitizePageText } from "../utils/formatter.ts";

const DEFAULT_COMPUTED_PROPS = [
  "display", "position", "zIndex", "color", "backgroundColor", "fontSize",
  "padding", "margin", "overflow", "flexDirection", "flexWrap",
  "gridTemplateColumns", "gridTemplateRows", "alignItems", "justifyContent",
  "border", "borderRadius", "boxShadow",
] as const;

export interface InspectInput {
  readonly elementId?: number;
  readonly selector?: string;
  readonly cssProperties?: readonly string[];
}

export interface InspectResult {
  readonly lines: string[];
  readonly found: boolean;
}

interface InspectInfo {
  /** Set when `querySelector` rejected the selector. */
  invalidSelector?: string;
  tag?: string;
  role?: string;
  classes?: string;
  attributes?: Record<string, string>;
  innerText?: string;
  bbox?: { x: number; y: number; width: number; height: number };
  visibility?: Record<string, string>;
  parent?: string | null;
  childCount?: number;
  computed?: Record<string, string>;
}

export async function inspectElement(page: Page, input: InspectInput): Promise<InspectResult> {
  const mode = input.elementId !== undefined ? "id" : "sel";
  const target = input.elementId !== undefined ? String(input.elementId) : input.selector!;
  const extra = [...DEFAULT_COMPUTED_PROPS, ...(input.cssProperties ?? [])];

  let info = await page.evaluate<
    InspectInfo | null,
    { mode: string; target: string; extra: string[]; attribute: string; sensitive: string[] }
  >(
    (args) => {
      const g = globalThis as unknown as Record<string, any>;
      const doc = g["document"];
      let el;
      try {
        el = (
          args.mode === "id"
            ? doc.querySelector(`[${args.attribute}="${args.target}"]`)
            : doc.querySelector(args.target)
        );
      } catch (error) {
        return { invalidSelector: error instanceof Error ? error.message : String(error) };
      }
      // An element id can live in a same-origin frame or an open shadow root
      // (the annotator indexes both); search every root it can reach, up to
      // three levels deep.
      if (!el && args.mode === "id") {
        const selector = `[${args.attribute}="${args.target}"]`;
        const roots: any[] = [];
        const collect = (root: any, depth: number): void => {
          if (!root || depth > 3) return;
          roots.push(root);
          let nodes: any[] = [];
          try {
            nodes = Array.from(root.querySelectorAll("*"));
          } catch {
            nodes = [];
          }
          for (const node of nodes) {
            if (node.shadowRoot) collect(node.shadowRoot, depth + 1);
          }
          for (const node of nodes) {
            if (node.tagName !== "IFRAME" && node.tagName !== "FRAME") continue;
            let inner: any = null;
            try {
              inner = node.contentDocument;
            } catch {
              inner = null;
            }
            if (inner) collect(inner, depth + 1);
          }
        };
        collect(doc, 0);
        for (const root of roots) {
          try {
            el = root.querySelector(selector);
          } catch {
            el = null;
          }
          if (el) break;
        }
      }
      if (!el) return null;
      // Positions are reported in the top viewport, also for frame elements.
      let offsetX = 0;
      let offsetY = 0;
      const ownerWin = (el.ownerDocument && el.ownerDocument.defaultView) || g;
      for (let w = ownerWin; w && w !== g; ) {
        const fe = w.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        offsetX += fr.x + fe.clientLeft;
        offsetY += fr.y + fe.clientTop;
        w = fe.ownerDocument.defaultView;
      }
      const local = el.getBoundingClientRect();
      const r = { x: local.x + offsetX, y: local.y + offsetY, width: local.width, height: local.height };
      const style = ownerWin.getComputedStyle(el);
      // A secret field's value attribute can hold what was typed (React keeps
      // it in sync); the element map hides those values, and so does inspect.
      const autocomplete = String(el.getAttribute("autocomplete") || "").toLowerCase().split(/\s+/);
      const secret =
        (el.tagName === "INPUT" && String(el.type).toLowerCase() === "password") ||
        autocomplete.some((token: string) => args.sensitive.includes(token));
      const attributes: Record<string, string> = {};
      for (const attr of el.getAttributeNames()) {
        const value = el.getAttribute(attr) ?? "";
        attributes[attr] = secret && attr === "value" && value !== "" ? "[redacted]" : value;
      }
      const computed: Record<string, string> = {};
      for (const p of args.extra) {
        computed[p] = style[p];
      }
      return {
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute("role") || "",
        // getAttribute, not className: SVG elements expose an SVGAnimatedString.
        classes: el.getAttribute("class") ?? "",
        attributes,
        innerText: (el.innerText || "").slice(0, 500),
        bbox: {
          x: Math.round(r.x), y: Math.round(r.y),
          width: Math.round(r.width), height: Math.round(r.height),
        },
        visibility: {
          display: style.display, visibility: style.visibility,
          opacity: style.opacity, pointerEvents: style.pointerEvents,
        },
        parent: el.parentElement ? el.parentElement.tagName.toLowerCase() : null,
        childCount: el.children.length,
        computed,
      };
    },
    { mode, target, extra, attribute: SOM_ATTRIBUTE, sensitive: [...SENSITIVE_AUTOCOMPLETE] },
  );
  // An id from the AX fallback lives in a cross-origin frame the top probe
  // cannot reach; the marker locates the element and its frame.
  if (!info && input.elementId !== undefined) {
    info = await inspectInFrames(page, input.elementId, extra);
  }
  // A closed-shadow id has no locator anywhere; what perception registered
  // (tag, role, label, box, sensitivity) is all that can be reported.
  if (!info && input.elementId !== undefined) {
    const shadow = closedShadowTarget(page, input.elementId);
    if (shadow !== undefined) {
      const isField = shadow.tag === "input" || shadow.tag === "textarea" || shadow.tag === "select";
      info = {
        tag: shadow.tag,
        role: shadow.role,
        classes: "",
        attributes: shadow.sensitive ? { value: "[redacted]" } : { "data-opencode-closed-shadow": "true" },
        innerText: shadow.sensitive || isField ? "" : shadow.label,
        bbox: {
          x: Math.round(shadow.x - shadow.width / 2),
          y: Math.round(shadow.y - shadow.height / 2),
          width: Math.round(shadow.width),
          height: Math.round(shadow.height),
        },
        visibility: {},
        parent: null,
        childCount: 0,
        computed: {},
      };
    }
  }

  const lines: string[] = [];
  const clean = sanitizePageText;
  if (info?.invalidSelector !== undefined) {
    throw new InvalidInputError(
      `invalid selector "${clean(target).slice(0, 200)}": ${clean(info.invalidSelector).slice(0, 200)}`,
      "fix the CSS selector or use an elementId from the element map",
    );
  }
  if (!info) {
    lines.push(`Element not found: ${mode === "id" ? `[${clean(target)}]` : clean(target)}`);
    return { lines, found: false };
  }

  lines.push(`tag: <${clean(info.tag ?? "")}${info.role ? ` role="${clean(info.role)}"` : ""}${info.classes ? ` class="${clean(info.classes)}"` : ""}>`);
  if (info.innerText) lines.push(`text: "${clean(info.innerText)}"`);
  const b = info.bbox;
  lines.push(`bbox: x=${b?.x ?? 0}, y=${b?.y ?? 0}, w=${b?.width ?? 0}, h=${b?.height ?? 0}`);
  const v = info.visibility;
  lines.push(`visibility: display=${clean(v?.display ?? "?")}, visibility=${clean(v?.visibility ?? "?")}, opacity=${clean(v?.opacity ?? "?")}, pointer-events=${clean(v?.pointerEvents ?? "?")}`);
  lines.push(`parent: ${clean(info.parent ?? "none")}  children: ${info.childCount ?? 0}`);
  if (info.attributes && Object.keys(info.attributes).length) {
    lines.push("attributes:");
    for (const [k, value] of Object.entries(info.attributes)) lines.push(`  ${clean(k)}="${clean(value)}"`);
  }
  if (info.computed && Object.keys(info.computed).length) {
    lines.push("computed styles:");
    for (const [k, value] of Object.entries(info.computed)) {
      if (value === undefined || value === "") continue;
      lines.push(`  ${clean(k)}: ${clean(value)}`);
    }
  }

  return { lines, found: true };
}

/**
 * `browse_inspect` for an id the top-document probe cannot see: the marker is
 * inside a frame, so read it through the frame's own document and map the box
 * back to the top viewport.
 */
async function inspectInFrames(
  page: Page,
  elementId: number,
  extra: readonly string[],
): Promise<InspectInfo | null> {
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const handle = await frame.$(somSelector(elementId)).catch(() => null);
    if (!handle) continue;
    try {
      const info = await handle.evaluate(
        (el, args) => {
          const ownerWin = el.ownerDocument.defaultView;
          const style = ownerWin ? ownerWin.getComputedStyle(el) : null;
          const local = el.getBoundingClientRect();
          const autocomplete = String(el.getAttribute("autocomplete") || "")
            .toLowerCase()
            .split(/\s+/);
          const secret =
            (el.tagName === "INPUT" && String((el as HTMLInputElement).type).toLowerCase() === "password") ||
            autocomplete.some((token: string) => args.sensitive.includes(token));
          const attributes: Record<string, string> = {};
          for (const attr of el.getAttributeNames()) {
            const value = el.getAttribute(attr) ?? "";
            attributes[attr] = secret && attr === "value" && value !== "" ? "[redacted]" : value;
          }
          const computed: Record<string, string> = {};
          for (const p of args.extra) {
            computed[p] = style ? style.getPropertyValue(p) : "";
          }
          const visibility: Record<string, string> = style
            ? {
                display: style.display,
                visibility: style.visibility,
                opacity: style.opacity,
                pointerEvents: style.pointerEvents,
              }
            : {};
          return {
            tag: el.tagName.toLowerCase(),
            role: el.getAttribute("role") || "",
            classes: el.getAttribute("class") ?? "",
            attributes,
            innerText: ((el as HTMLElement).innerText || "").slice(0, 500),
            bbox: {
              x: Math.round(local.x),
              y: Math.round(local.y),
              width: Math.round(local.width),
              height: Math.round(local.height),
            },
            visibility,
            parent: el.parentElement ? el.parentElement.tagName.toLowerCase() : null,
            childCount: el.children.length,
            computed,
          };
        },
        { extra: [...extra], sensitive: [...SENSITIVE_AUTOCOMPLETE] },
      );
      if (info) {
        const offset = await frameContentOffset(frame);
        if (info.bbox && offset) {
          info.bbox = {
            ...info.bbox,
            x: info.bbox.x + Math.round(offset.x),
            y: info.bbox.y + Math.round(offset.y),
          };
        }
        return info;
      }
    } catch {
      // The frame navigated between the lookup and the probe; try the next.
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }
  return null;
}
