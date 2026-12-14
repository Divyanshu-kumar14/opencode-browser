/**
 * Action execution engine for the perception-action loop.
 *
 * Supports a single action or a batched `actions[]` sequence. The turn loop
 * runs: Update HUD -> Execute Action(s) -> waitForSettled() -> perception
 * (core/perception.ts) -> Formatted payload.
 *
 * Stale-ID recovery: in a batch, each step's target element is re-verified
 * against the live DOM before acting. If an earlier step navigates or removes
 * a later step's target, the batch stops cleanly and reports which action #.
 */

import type { ElementHandle, Page, Locator } from "playwright";
import { InvalidInputError } from "./errors.ts";
import { somSelector } from "./som.ts";
import { hud } from "./page-agent.ts";
import { closedShadowTarget } from "./closed-shadow.ts";
import { sanitizePageText, type ElementLine } from "../utils/formatter.ts";

export type ActionType =
  | "click"
  | "double_click"
  | "right_click"
  | "type"
  | "clear_and_type"
  | "press_key"
  | "hover"
  | "select_option"
  | "scroll"
  | "drag"
  | "wait";

export interface Action {
  readonly type: ActionType;
  readonly elementId?: number;
  readonly selector?: string;
  readonly x?: number;
  readonly y?: number;
  readonly text?: string;
  readonly key?: string;
  readonly pressEnter?: boolean;
  readonly scrollDirection?: "up" | "down" | "left" | "right";
  readonly scrollAmount?: number;
  /** Drag end point (viewport CSS px). Required for type "drag". */
  readonly toX?: number;
  readonly toY?: number;
}

export interface BatchResult {
  readonly completed: number;
  readonly stoppedAt: number | null;
  readonly message: string | null;
  readonly staleElementId: number | null;
}

/**
 * Page-side hit test that descends into open shadow roots (the annotator's
 * `deepElementFromPoint`, serialized for `page.evaluateHandle`).
 */
function deepElementFromPointInPage(point: { x: number; y: number }): unknown {
  const doc = (globalThis as unknown as Record<string, any>)["document"];
  let hit = doc.elementFromPoint(point.x, point.y);
  while (hit && hit.shadowRoot) {
    const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

/** The element at viewport (x, y), piercing open shadow roots, or null. */
async function elementAtPoint(
  page: Page,
  point: { x: number; y: number },
): Promise<ElementHandle | null> {
  const handle = await page.evaluateHandle(deepElementFromPointInPage, point);
  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  return element as ElementHandle;
}

function short(text: string, max = 200): string {
  const clean = sanitizePageText(text);
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

/**
 * Locator for an element id: in the page, or in the same-origin frame the
 * annotator found it in. Returns the page locator when no frame has it, so a
 * missing id still fails the usual way.
 */
async function locateId(page: Page, elementId: number): Promise<Locator> {
  const selector = somSelector(elementId);
  const main = page.locator(selector);
  if ((await main.count()) > 0) return main;
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    const inFrame = frame.locator(selector);
    if ((await inFrame.count().catch(() => 0)) > 0) return inFrame;
  }
  return main;
}

/** Resolve an action's target to a Playwright Locator, or null. */
export async function resolveLocator(page: Page, action: Action): Promise<Locator | null> {
  if (action.elementId !== undefined) return locateId(page, action.elementId);
  if (action.selector) return page.locator(action.selector);
  return null;
}

/** Re-verify that an elementId target still exists in the live DOM (or a same-origin frame). */
export async function elementExists(page: Page, elementId: number): Promise<boolean> {
  if ((await (await locateId(page, elementId)).count()) > 0) return true;
  // A closed-shadow id has no locator anywhere; its registered center from
  // the last perception is the existence signal.
  return closedShadowTarget(page, elementId) !== undefined;
}

/** Get the center point of an action target, or null. */
export async function targetCenter(
  page: Page,
  action: Action,
): Promise<{ x: number; y: number } | null> {
  if (action.x !== undefined && action.y !== undefined) {
    return { x: action.x, y: action.y };
  }
  const loc = await resolveLocator(page, action);
  if (!loc) return null;
  if ((await loc.count().catch(() => 0)) === 0) {
    // No locator anywhere (a closed-shadow id): the registered center is
    // the target, and mouse actions land there.
    const shadow =
      action.elementId !== undefined ? closedShadowTarget(page, action.elementId) : undefined;
    return shadow ? { x: shadow.x, y: shadow.y } : null;
  }
  const box = await loc.boundingBox();
  if (!box) return null;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export async function execAction(page: Page, action: Action): Promise<void> {
  // A selector that matches nothing fails at once. Otherwise every step below
  // waits the full action timeout for an element that is not on the page.
  if (action.selector !== undefined && action.elementId === undefined) {
    const matches = await page.locator(action.selector).count().catch(() => 0);
    if (matches === 0) {
      throw new InvalidInputError(
        `no element matches "${short(action.selector)}" on this page`,
        "take a browse_snapshot and use an elementId from the element map",
      );
    }
  }
  const center = await targetCenter(page, action);
  const loc = await resolveLocator(page, action);
  // A locator that matches nothing (a closed-shadow id: no CSS locator can
  // pierce its root) must not be clicked — it would wait out the action
  // timeout. Its registered center drives the mouse paths instead.
  const locFound = loc !== null && (await loc.count().catch(() => 0)) > 0;
  const shadowTarget =
    action.elementId !== undefined ? closedShadowTarget(page, action.elementId) : undefined;
  const label =
    action.elementId !== undefined
      ? `[${action.elementId}]`
      : action.selector ?? (center ? `${center.x},${center.y}` : null);
  if (label) await hud.status(page, `Acting on ${label}`);

  switch (action.type) {
    case "click": {
      if (center) await hud.cursor(page, center.x, center.y);
      if (locFound && loc) {
        // noWaitAfter: a link to a server that never answers must not turn a
        // click that worked into a timeout error; settle reports the pending page.
        await loc.click({ noWaitAfter: true });
      } else if (center) {
        await page.mouse.click(center.x, center.y);
      }
      if (center) void hud.ripple(page, center.x, center.y);
      break;
    }
    case "double_click": {
      if (center) await hud.cursor(page, center.x, center.y);
      if (locFound && loc) await loc.dblclick({ noWaitAfter: true });
      else if (center) await page.mouse.dblclick(center.x, center.y);
      if (center) void hud.ripple(page, center.x, center.y);
      break;
    }
    case "right_click": {
      if (center) await hud.cursor(page, center.x, center.y);
      if (locFound && loc) await loc.click({ button: "right", noWaitAfter: true });
      else if (center)
        await page.mouse.click(center.x, center.y, { button: "right" });
      if (center) void hud.ripple(page, center.x, center.y);
      break;
    }
    case "type": {
      if (locFound && loc) {
        await loc.focus();
        await loc.pressSequentially(action.text ?? "");
      } else if (shadowTarget) {
        // Closed shadow: click focuses the field, then real keystrokes land.
        await page.mouse.click(shadowTarget.x, shadowTarget.y);
        await page.keyboard.type(action.text ?? "");
      } else {
        // No explicit target: type into whatever already holds focus (canvas
        // text editors, contenteditable regions, custom widgets).
        await page.keyboard.type(action.text ?? "");
      }
      if (action.pressEnter) await page.keyboard.press("Enter");
      break;
    }
    case "clear_and_type": {
      if (locFound && loc) {
        await loc.focus();
        await loc.fill(action.text ?? "");
      } else if (shadowTarget) {
        await page.mouse.click(shadowTarget.x, shadowTarget.y);
        await page.keyboard.press("Control+A");
        await page.keyboard.type(action.text ?? "");
      } else if (center) {
        const element = await elementAtPoint(page, center);
        if (!element) throw new Error(`clear_and_type: no element at (${center.x}, ${center.y})`);
        try {
          await element.fill(action.text ?? "");
        } finally {
          await element.dispose();
        }
      }
      if (action.pressEnter) await page.keyboard.press("Enter");
      break;
    }
    case "press_key": {
      await page.keyboard.press(action.key ?? "Enter");
      break;
    }
    case "hover": {
      if (center) await hud.cursor(page, center.x, center.y);
      if (locFound && loc) await loc.hover();
      else if (center) await page.mouse.move(center.x, center.y);
      break;
    }
    case "select_option": {
      if (action.text === undefined) {
        throw new InvalidInputError("select_option requires `text` (the option label)");
      }
      const el = locFound && loc ? await loc.elementHandle() : center ? await elementAtPoint(page, center) : null;
      if (!el) throw new Error(`select_option: no element at ${label ?? "the target"}`);
      try {
        const info = await el.evaluate((node: unknown) => {
          const n = node as { tagName: string; options?: ArrayLike<{ label: string }> };
          return {
            tag: n.tagName,
            labels: n.tagName === "SELECT" && n.options ? Array.from(n.options, (o) => o.label) : [],
          };
        });
        if (info.tag !== "SELECT") {
          throw new InvalidInputError(
            `select_option target is <${short(info.tag.toLowerCase(), 40)}>, not <select>`,
          );
        }
        if (!info.labels.includes(action.text)) {
          const options = info.labels.slice(0, 20).map((l) => `"${short(l, 60)}"`).join(", ");
          throw new InvalidInputError(
            `no option labelled "${short(action.text)}"; options: ${options || "(none)"}`,
          );
        }
        if (locFound && loc) await loc.selectOption({ label: action.text });
        else await el.selectOption({ label: action.text });
      } finally {
        await el.dispose();
      }
      break;
    }
    case "scroll": {
      const dir = action.scrollDirection ?? "down";
      const amount = action.scrollAmount ?? 400;
      let dx = 0,
        dy = 0;
      if (dir === "up") dy = -amount;
      else if (dir === "down") dy = amount;
      else if (dir === "left") dx = -amount;
      else if (dir === "right") dx = amount;
      if (locFound && loc) {
        // Wheel over the target so its own scroll container moves.
        await loc.scrollIntoViewIfNeeded();
        const box = await loc.boundingBox();
        if (!box) throw new Error(`scroll: could not resolve the position of ${label ?? "the target"}`);
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.wheel(dx, dy);
      } else if (center) {
        await page.mouse.move(center.x, center.y);
        await page.mouse.wheel(dx, dy);
      } else await page.mouse.wheel(dx, dy);
      break;
    }
    case "drag": {
      if (!center) {
        // Never fall back to (0, 0): that drags from a point nobody chose.
        throw new Error(
          `drag: could not resolve the position of ${label ?? "the start point"}; the element has no layout box`,
        );
      }
      await hud.cursor(page, center.x, center.y);
      const start = center;
      if (action.toX === undefined || action.toY === undefined) {
        throw new Error("browse_interact: `drag` requires `toX` and `toY` (viewport CSS px)");
      }
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(action.toX, action.toY, { steps: 12 });
      await page.mouse.up();
      void hud.ripple(page, action.toX, action.toY);
      break;
    }
    case "wait": {
      await new Promise((r) => setTimeout(r, 300));
      break;
    }
  }
}

/**
 * Execute a batch of actions with stale-ID detection.
 * Stops cleanly when a target element is detached/stale after a prior action.
 */
export async function execBatch(
  page: Page,
  actions: Action[],
): Promise<BatchResult> {
  // Reject a syntactically invalid selector before any step runs. Playwright's
  // own parser keeps its selector extensions (text=, >>, …) valid.
  for (const action of actions) {
    if (action.selector === undefined) continue;
    try {
      await page.locator(action.selector).count();
    } catch (error) {
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      throw new InvalidInputError(
        `invalid selector "${short(action.selector)}": ${short(message ?? "")}`,
        "fix the CSS selector or use an elementId from the element map",
      );
    }
  }
  for (let i = 0; i < actions.length; i++) {
    const action = actions[i];
    if (!action) continue;
    // Re-verify elementId targets before every step.
    if (action.elementId !== undefined && !(await elementExists(page, action.elementId))) {
      return {
        completed: i,
        stoppedAt: i + 1,
        message:
          `Stopped at action #${i + 1}: Element [${action.elementId}] became stale or detached ` +
          `after the previous action modified the page. Review the updated element map below to continue.`,
        staleElementId: action.elementId,
      };
    }
    await execAction(page, action);
  }
  return { completed: actions.length, stoppedAt: null, message: null, staleElementId: null };
}
