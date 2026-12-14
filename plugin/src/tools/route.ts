/**
 * browse_route — mock, fail or delay this tab's network requests for frontend
 * QA (error states, slow responses, offline behaviour). Rules apply to the
 * session's active tab only and never override the site rules.
 */
import { z } from "zod";
import type { ToolResult } from "../core/turn.ts";
import {
  ABORT_ERROR_CODES,
  MAX_BODY_CHARS,
  MAX_DELAY_MS,
  MAX_PATTERN_CHARS,
} from "../core/routes.ts";
import { screenshotField, turnContext, type ToolCallContext, type ToolDeps } from "./types.ts";

export const schema = z
  .object({
    action: z.enum(["add", "list", "clear"]).describe("Install a route, list this tab's routes, or remove them"),
    pattern: z
      .string()
      .min(1)
      .max(MAX_PATTERN_CHARS)
      .optional()
      .describe("URL substring (default) or glob to match against the full request URL"),
    patternType: z
      .enum(["substring", "glob"])
      .optional()
      .default("substring")
      .describe("substring: plain containment. glob: anchored, * = any run, ? = one character"),
    behavior: z.enum(["fulfill", "abort", "delay"]).optional().describe("What a matching request gets (add only)"),
    status: z.number().int().min(100).max(599).optional().describe("Response status for fulfill (default 200)"),
    contentType: z.string().min(1).max(200).optional().describe("Content-Type for fulfill (default text/plain; charset=utf-8)"),
    body: z.string().max(MAX_BODY_CHARS).optional().describe("Response body for fulfill (default empty)"),
    errorCode: z
      .enum(ABORT_ERROR_CODES)
      .optional()
      .describe("How an aborted request fails (default failed)"),
    delayMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_DELAY_MS)
      .optional()
      .describe(`Latency in ms before the request continues, for delay (0-${MAX_DELAY_MS})`),
    id: z.string().min(1).max(64).optional().describe("Route id to remove (clear only; omit to remove every route on this tab)"),
    screenshot: screenshotField,
  })
  .strict()
  .refine((input) => input.action !== "add" || (input.pattern !== undefined && input.behavior !== undefined), {
    message: "`add` needs both `pattern` and `behavior`",
    path: ["pattern"],
  })
  .refine((input) => input.behavior !== "delay" || input.delayMs !== undefined, {
    message: "`behavior: \"delay\"` needs `delayMs`",
    path: ["delayMs"],
  });

export type Input = z.infer<typeof schema>;

export const description =
  "Mock, fail or delay this tab's network requests: add a rule matching a URL pattern (substring by " +
  "default, or an anchored glob) that fulfills with a canned status/body, aborts with an error code, " +
  "or delays the real request. Rules apply to this session's active tab only, newest match wins, and " +
  "they never override the site rules (a blocked navigation still shows the blocked page). Use list to " +
  "see the tab's rules and clear (optionally by id) to remove them; rules also vanish when the tab closes.";

export async function execute(
  input: Input,
  deps: ToolDeps,
  context?: ToolCallContext,
): Promise<ToolResult> {
  return deps.session.turn(
    {
      kind: "route",
      action: input.action,
      ...(input.id === undefined ? {} : { id: input.id }),
      ...(input.pattern === undefined ? {} : { pattern: input.pattern }),
      patternType: input.patternType,
      ...(input.behavior === undefined ? {} : { behavior: input.behavior }),
      ...(input.status === undefined ? {} : { status: input.status }),
      ...(input.contentType === undefined ? {} : { contentType: input.contentType }),
      ...(input.body === undefined ? {} : { body: input.body }),
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      ...(input.delayMs === undefined ? {} : { delayMs: input.delayMs }),
      screenshot: input.screenshot,
    },
    turnContext(context),
  );
}
