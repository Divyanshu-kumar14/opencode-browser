/**
 * Typed errors the tool registry maps to specific `Tool.Error` codes.
 *
 * `InvalidInputError` marks a caller mistake (disallowed URL scheme, invalid
 * selector, a `select_option` that cannot select, …). The registry reports it
 * as `INVALID_INPUT`; every other error stays `INTERNAL`.
 */

export class InvalidInputError extends Error {
  readonly code = "INVALID_INPUT";

  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "InvalidInputError";
  }
}

/** True for an `InvalidInputError`, including one from another module copy. */
export function isInvalidInputError(error: unknown): error is InvalidInputError {
  if (error instanceof InvalidInputError) return true;
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "INVALID_INPUT" &&
    error.name === "InvalidInputError"
  );
}

/**
 * A turn that did not finish within its deadline. The page state is unknown,
 * so the agent is told to look again; the registry reports it as TURN_TIMEOUT.
 */
export class TurnTimeoutError extends Error {
  readonly code = "TURN_TIMEOUT";
  readonly hint: string;
  readonly ms: number;

  constructor(ms: number, tracePath?: string) {
    super(`the browser turn did not finish in ${Math.round(ms / 1000)}s; the page state is unknown, call browse_snapshot`);
    this.name = "TurnTimeoutError";
    this.ms = ms;
    this.hint =
      tracePath !== undefined
        ? `a trace of the timed-out turn was saved to ${tracePath}; take a browse_snapshot to see the page as it is now, then continue`
        : "take a browse_snapshot to see the page as it is now, then continue";
  }
}

/** True for a `TurnTimeoutError`, including one from another module copy. */
export function isTurnTimeoutError(error: unknown): error is TurnTimeoutError {
  if (error instanceof TurnTimeoutError) return true;
  return error instanceof Error && (error as { code?: unknown }).code === "TURN_TIMEOUT" && error.name === "TurnTimeoutError";
}
