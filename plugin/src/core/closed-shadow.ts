/**
 * Where closed-shadow controls live, for coordinate actuation.
 *
 * Playwright locators cannot pierce a closed shadow root (probe-verified:
 * `[data-opencode-id]` counts 0 there), but CDP can mark the element and
 * report its box. Perception therefore registers each closed-shadow
 * element's viewport center here, keyed by page and element id, and the
 * action engine clicks/types at those coordinates. The registry is
 * replaced wholesale on every perception that runs the closed-shadow
 * pass, and cleared when it does not, so a reused id can never resolve to
 * a stale position from an older map.
 */

export interface ClosedShadowTarget {
  /** Viewport center in CSS px (where mouse actions land). */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly tag: string;
  readonly role: string;
  readonly label: string;
  readonly sensitive: boolean;
}

const targetsByPage = new WeakMap<object, Map<number, ClosedShadowTarget>>();

/** Replace a page's registered closed-shadow targets with this perception's. */
export function rememberClosedShadowTargets(
  page: object,
  targets: ReadonlyMap<number, ClosedShadowTarget>,
): void {
  targetsByPage.set(page, new Map(targets));
}

/** The target registered for `elementId` on `page`, if the last perception put one there. */
export function closedShadowTarget(page: object, elementId: number): ClosedShadowTarget | undefined {
  return targetsByPage.get(page)?.get(elementId);
}

/** Drop every registered target for `page` (no closed-shadow pass ran). */
export function clearClosedShadowTargets(page: object): void {
  targetsByPage.delete(page);
}
