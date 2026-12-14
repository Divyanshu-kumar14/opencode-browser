/**
 * Element-map diffs: compare the map the agent was last shown with the map
 * just built, so a barely changed page costs a few lines instead of the whole
 * list.
 *
 * The comparison is by map id. An element counts as unchanged only when the
 * same element (same signature) sits at the same id, so every id a diff omits
 * is verifiably unchanged and the agent may keep using it. Ids whose element
 * changed or disappeared are printed.
 */

import type { ElementLine, ElementMapDiff } from "../utils/formatter.ts";

/** More of the map than this changing renders the full map. */
export const ELEMENT_DIFF_MAX_CHURN = 0.5;

/** Sessions whose last map is remembered before the least recently used is dropped. */
export const ELEMENT_DIFF_MAX_SESSIONS = 64;

/**
 * The fields an element line shows. Ids and fallback selectors are not
 * identity: ids are what the diff is about, and most fallbacks alias the id.
 */
function signature(el: ElementLine): string {
  const scroll = el.scroll;
  return [
    el.tag,
    el.role,
    el.disabled ? "1" : "",
    el.inFrame ? "1" : "",
    el.closedShadow ? "1" : "",
    el.label,
    el.value,
    el.href ?? "",
    scroll ? `${scroll.y}/${scroll.maxY}/${scroll.height}/${scroll.scrollHeight}/${scroll.percent}` : "",
  ].join("\u0000");
}

/**
 * Compare two element maps by id. `added` holds new or changed lines in the
 * current map; `removed` holds the lines that were different at that id
 * before. More than half the map changing (counted as changed positions over
 * the larger map) reports `full`: the caller prints the map.
 */
export function diffElementMaps(
  before: readonly ElementLine[],
  after: readonly ElementLine[],
): ElementMapDiff {
  const beforeById = new Map(before.map((el) => [el.id, el] as const));
  const afterById = new Map(after.map((el) => [el.id, el] as const));
  const added: ElementLine[] = [];
  const removed: ElementLine[] = [];
  let unchanged = 0;

  for (const el of after) {
    const previous = beforeById.get(el.id);
    if (previous && signature(previous) === signature(el)) unchanged += 1;
    else added.push(el);
  }
  for (const el of before) {
    const next = afterById.get(el.id);
    if (!next || signature(next) !== signature(el)) removed.push(el);
  }
  if (added.length === 0 && removed.length === 0) {
    return { mode: "unchanged", added, removed, unchanged };
  }
  const churn =
    Math.max(added.length, removed.length) / Math.max(1, Math.max(before.length, after.length));
  return { mode: churn > ELEMENT_DIFF_MAX_CHURN ? "full" : "changes", added, removed, unchanged };
}

interface ElementBaseline {
  readonly tabId: string | null;
  readonly urlFingerprint: string;
  readonly elements: readonly ElementLine[];
}

/**
 * The last map each session was shown, keyed by session, tab, and URL
 * fingerprint. A different tab or URL has nothing to compare, so the caller
 * gets the full map. Bounded: the least recently used session is dropped at
 * the cap; the data is memory only.
 */
export class ElementDiffTracker {
  private readonly baselines = new Map<string, ElementBaseline>();

  constructor(private readonly maxSessions = ELEMENT_DIFF_MAX_SESSIONS) {}

  /**
   * Compare `elements` with the map last shown for this session's tab+URL,
   * remember the new map, and return undefined when there is nothing to
   * compare (first look, another tab, another URL).
   */
  compare(
    sessionId: string,
    tabId: string | null,
    urlFingerprint: string,
    elements: readonly ElementLine[],
  ): ElementMapDiff | undefined {
    const previous = this.baselines.get(sessionId);
    // Re-insert so the map's insertion order stays least-recently-used first.
    this.baselines.delete(sessionId);
    this.baselines.set(sessionId, { tabId, urlFingerprint, elements });
    if (this.baselines.size > this.maxSessions) {
      const oldest = this.baselines.keys().next().value;
      if (oldest !== undefined) this.baselines.delete(oldest);
    }
    if (!previous || previous.tabId !== tabId || previous.urlFingerprint !== urlFingerprint) return undefined;
    return diffElementMaps(previous.elements, elements);
  }
}
