/**
 * browse_trace — record a Playwright trace of this browser (screenshots,
 * DOM snapshots, network) to an owner-only zip you can open in the Trace
 * Viewer, so flaky or timed-out flows can be debugged after the fact.
 */
import { z } from "zod";
import type { ToolResult } from "../core/turn.ts";
import { screenshotField, turnContext, type ToolCallContext, type ToolDeps } from "./types.ts";

export const schema = z
  .object({
    action: z.enum(["start", "stop", "status"]).describe("Start recording, stop and save the trace, or report the recording state and saved traces"),
    screenshot: screenshotField,
  })
  .strict();

export type Input = z.infer<typeof schema>;

export const description =
  "Record a Playwright trace of this browser (per-action screenshots, DOM snapshots, network and " +
  "console) with start, save it as a zip with stop, or check the state with status. One trace at a " +
  "time; traces are saved owner-only and pruned after a day or 128 MB. If a turn times out while a " +
  "trace is recording, the trace is saved automatically and the error says where. Tracing is " +
  "unavailable while attached to your own browser.";

export async function execute(
  input: Input,
  deps: ToolDeps,
  context?: ToolCallContext,
): Promise<ToolResult> {
  return deps.session.turn(
    {
      kind: "trace",
      action: input.action,
      screenshot: input.screenshot,
    },
    turnContext(context),
  );
}
