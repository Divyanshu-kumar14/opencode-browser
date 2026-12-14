/**
 * Token-efficient Markdown builder for perception-action tool payloads.
 * Combines page state, the [1..N] interactive element map, telemetry delta,
 * and screenshot info into a compact single text block.
 */

import { IMPLICIT_ROLE_BY_TAG } from "../core/som.ts";

export interface ScrollMetrics {
  /** scrollTop, clamped to [0, maxY]. */
  readonly y: number;
  /** scrollHeight - clientHeight, at least 0. */
  readonly maxY: number;
  readonly height: number;
  readonly scrollHeight: number;
  /** y / maxY, 0-100 (100 when nothing scrolls). */
  readonly percent: number;
}

/** A vertically scrollable container outside the [1..N] element map. */
export interface ScrollableContainer extends ScrollMetrics {
  readonly selector: string;
  readonly label?: string;
  /** Bounding-box width in CSS px. */
  readonly width: number;
  /** Bounding-box height in CSS px. */
  readonly boxHeight: number;
}

/** Top-level viewport scroll state plus nested scroll containers. */
export interface ScrollState extends ScrollMetrics {
  readonly containers?: readonly ScrollableContainer[];
}

export interface ElementLine {
  readonly id: number;
  readonly tag: string;
  readonly role: string;
  readonly label: string;
  readonly value: string;
  readonly href?: string;
  readonly selectorFallback: string;
  readonly disabled?: boolean;
  /** The element lives in a same-origin iframe. */
  readonly inFrame?: boolean;
  /** The element lives in a closed shadow root in the main document. */
  readonly closedShadow?: boolean;
  /** Present when the element itself scrolls vertically. */
  readonly scroll?: ScrollMetrics;
}

export type ElementDiffMode = "unchanged" | "changes" | "full";

/**
 * How the element-map section relates to the map the agent was last shown.
 * `full` means the map is printed whole; `added`/`removed` are only rendered
 * for `changes`.
 */
export interface ElementMapDiff {
  readonly mode: ElementDiffMode;
  /** New or changed elements, in current map order. */
  readonly added: readonly ElementLine[];
  /** Elements that were different at that id in the previous map. */
  readonly removed: readonly ElementLine[];
  /** Ids whose element is identical in both maps. */
  readonly unchanged: number;
}

/** A visible cross-origin frame whose controls are not in this turn's map. */
export interface UnindexedFrame {
  readonly origin: string;
  readonly bbox: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

/**
 * Flatten page-controlled text. A newline or control character in a label,
 * title, or console message must not be able to forge extra perception lines.
 */
export function sanitizePageText(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function escapeHtml(s: string): string {
  return sanitizePageText(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeQuote(s: string): string {
  return sanitizePageText(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** True when `role` adds nothing over the tag (empty, the tag, or its implicit role). */
function redundantRole(tag: string, role: string): boolean {
  return role === "" || role === tag || role === IMPLICIT_ROLE_BY_TAG[tag];
}

/** `y/max (percent)`, with page-controlled numbers clamped before display. */
export function formatScrollMetrics(metrics: ScrollMetrics): string {
  const maxY = Math.max(0, Math.round(metrics.maxY));
  const y = Math.min(maxY, Math.max(0, Math.round(metrics.y)));
  const percent = maxY <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((y / maxY) * 100)));
  return `${y}/${maxY} (${percent}%)`;
}

/** One `[id] <tag…>` map line. Exported for the diff renderer. */
export function formatElementLine(el: ElementLine): string {
  const label = el.label ? ` "${escapeQuote(el.label)}"` : "";
  const value = el.value ? ` value="${escapeHtml(el.value)}"` : "";
  const href = el.tag === "a" && el.href ? ` href="${escapeHtml(el.href)}"` : "";
  const attrs = el.tag === "a" ? href : value;
  const role = redundantRole(el.tag, el.role) ? "" : ` role="${escapeHtml(el.role)}"`;
  const disabled = el.disabled ? " disabled" : "";
  const frame = el.closedShadow ? " (closed shadow)" : el.inFrame ? " (in frame)" : "";
  const scroll = el.scroll ? ` scroll=${formatScrollMetrics(el.scroll)}` : "";
  return `[${el.id}] <${el.tag}${attrs}${role}${disabled}>${label}${frame}${scroll}`;
}

export function formatElementMap(elements: readonly ElementLine[]): string {
  if (elements.length === 0) return "(no interactive elements in viewport)";
  return elements.map(formatElementLine).join("\n");
}

/** Payloads list at most this many containers outside the element map. */
export const MAX_SCROLL_CONTAINERS = 6;

function formatScrollContainer(c: ScrollableContainer): string {
  const label = c.label ? ` "${escapeQuote(c.label)}"` : "";
  const size = `${Math.max(0, Math.round(c.width))}x${Math.max(0, Math.round(c.boxHeight))}`;
  return `- ${sanitizePageText(c.selector)}${label} y=${formatScrollMetrics(c)} ${size}`;
}

export function formatTelemetryDelta(events: readonly { readonly type: string; readonly text: string }[]): string {
  if (events.length === 0) return "Errors: none";
  const lines = events.map((e) => `  - [${sanitizePageText(e.type)}] ${sanitizePageText(e.text)}`);
  return ["### New Console & Network Errors", ...lines, ""].join("\n");
}

export interface PagePayloadOptions {
  readonly url: string;
  readonly title?: string;
  readonly elements: readonly ElementLine[];
  /** How this map relates to the last one the agent saw (diff mode only). */
  readonly elementDiff?: ElementMapDiff;
  /** Top-level viewport position and nested scroll containers. */
  readonly scroll?: ScrollState;
  /** Cross-origin frames on screen, whose contents are not in the map. */
  readonly frames?: readonly UnindexedFrame[];
  readonly tabSwitch?: string | null;
  readonly screenshotPath?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly telemetryEvents: readonly { readonly type: string; readonly text: string }[];
  readonly settled?: boolean;
  readonly durationMs?: number;
}

/** The `## Interactive elements` body: full map, unchanged line, or change lines. */
function formatElementSection(options: PagePayloadOptions): string[] {
  const diff = options.elementDiff;
  const elements = options.elements;
  if (!diff || diff.mode === "full" || (diff.mode === "unchanged" && elements.length === 0)) {
    return [formatElementMap(elements)];
  }
  if (diff.mode === "unchanged") {
    const noun = diff.unchanged === 1 ? "element" : "elements";
    return [`(unchanged since the last snapshot: ${diff.unchanged} ${noun}; ids are still valid)`];
  }
  const lines = [
    `(changes since the last snapshot: ${diff.added.length} added, ${diff.removed.length} removed; ids not shown are unchanged)`,
  ];
  for (const el of diff.added) lines.push(`+ ${formatElementLine(el)}`);
  for (const el of diff.removed) lines.push(`- ${formatElementLine(el)}`);
  return lines;
}

export function buildPagePayload(options: PagePayloadOptions): string {
  const parts: string[] = [];

  const url = sanitizePageText(options.url);
  const title = options.title ? sanitizePageText(options.title) : "";
  parts.push(`URL: ${url}${title ? ` — ${title}` : ""}`);
  if (options.tabSwitch) parts.push(`Tab: ${sanitizePageText(options.tabSwitch)}`);
  if (options.settled !== undefined) {
    parts.push(`Settled: ${options.settled ? "yes" : "no"}${options.durationMs !== undefined ? ` (${options.durationMs}ms)` : ""}`);
  }
  if (options.scroll) parts.push(`Scroll: y=${formatScrollMetrics(options.scroll)}`);
  parts.push(""); // blank line

  parts.push("## Interactive elements");
  parts.push(...formatElementSection(options));
  parts.push("");
  const containers = options.scroll?.containers?.slice(0, MAX_SCROLL_CONTAINERS) ?? [];
  if (containers.length > 0) {
    parts.push("## Scrollable containers");
    for (const container of containers) parts.push(formatScrollContainer(container));
    parts.push("");
  }
  if (options.frames && options.frames.length > 0) {
    parts.push("## Frames not indexed");
    for (const f of options.frames) {
      const b = f.bbox;
      parts.push(
        `- ${sanitizePageText(f.origin)} at x=${b.x}, y=${b.y}, ${b.width}x${b.height} ` +
          "(cross-origin: contents are not readable; act on it by coordinates)",
      );
    }
    parts.push("");
  }

  if (options.screenshotPath) {
    const hint = options.width && options.height
      ? `(${options.width}x${options.height})`
      : "";
    parts.push(`## Screenshot: ${options.screenshotPath} ${hint}`);
    parts.push(`(file attachment; open file://${options.screenshotPath} to view)`);
    parts.push("");
  }

  const telemetrySection = formatTelemetryDelta(options.telemetryEvents);
  parts.push("## Telemetry");
  parts.push(telemetrySection === "Errors: none" ? "Errors: none" : telemetrySection);
  parts.push("");

  return parts.join("\n").trimEnd() + "\n";
}
