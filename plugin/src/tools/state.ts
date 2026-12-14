/**
 * browse_state — save, load, list and delete named storage-state snapshots
 * (cookies + localStorage) of this browser profile, for switching test
 * accounts without re-logging in.
 */
import { z } from "zod";
import type { ToolResult } from "../core/turn.ts";
import { STATE_NAME_RE } from "../core/storage-state.ts";
import { screenshotField, turnContext, type ToolCallContext, type ToolDeps } from "./types.ts";

export const schema = z
  .object({
    action: z.enum(["save", "load", "list", "delete"]).describe("Snapshot the current auth state, restore one, list the saved names, or delete one"),
    name: z
      .string()
      .regex(STATE_NAME_RE, "name must be 1-64 letters, digits, hyphens or underscores, starting with a letter or digit")
      .optional()
      .describe('Snapshot name, e.g. "acct-work" (required unless listing)'),
    screenshot: screenshotField,
  })
  .strict()
  .refine((input) => input.action === "list" || input.name !== undefined, {
    message: "`name` is required unless action is \"list\"",
    path: ["name"],
  });

export type Input = z.infer<typeof schema>;

export const description =
  "Save, load, list or delete named auth snapshots (cookies and localStorage) of this browser profile, " +
  "so you can switch test accounts without re-logging in. Loading replaces the cookies and localStorage " +
  "of every agent tab in this browser. Names appear in `list` with their save time and size only — " +
  "values are never shown. States are unavailable while attached to the user's own browser.";

export async function execute(
  input: Input,
  deps: ToolDeps,
  context?: ToolCallContext,
): Promise<ToolResult> {
  return deps.session.turn(
    {
      kind: "state",
      action: input.action,
      ...(input.name === undefined ? {} : { name: input.name }),
      screenshot: input.screenshot,
    },
    turnContext(context),
  );
}
