/**
 * browse_trace: TraceController lifecycle against a fake context, retention
 * pruning, schema, and the timeout-error hint. No browser needed; the E2E
 * half is tracing.e2e.test.ts.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  TRACE_MAX_BYTES,
  TraceController,
  pruneTraces,
  type TracingContextLike,
} from "../src/core/tracing.ts";
import { TurnTimeoutError } from "../src/core/errors.ts";
import { schema } from "../src/tools/trace.ts";
import { execute } from "../src/tools/trace.ts";
import { FakeBrowserSession } from "./fake-session.ts";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "opencode-traces-"));
const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

class FakeTracing {
  starts: { screenshots?: boolean; snapshots?: boolean }[] = [];
  stops: ({ path?: string } | undefined)[] = [];
  failStop = false;
  async start(options?: { screenshots?: boolean; snapshots?: boolean }) {
    this.starts.push(options ?? {});
    return { dispose: async () => undefined };
  }
  async stop(options?: { path?: string }) {
    this.stops.push(options);
    if (this.failStop) throw new Error("stop exploded");
    if (options?.path !== undefined) fs.writeFileSync(options.path, Buffer.from("PK\x03\x04fakezip"));
  }
}

class FakeContext implements TracingContextLike {
  readonly tracing = new FakeTracing();
}

function controller(ctx: FakeContext | null, extra: { enabled?: boolean; maxBytes?: number } = {}) {
  const dir = path.join(tmpDir(), "traces");
  const ctl = new TraceController({
    dir,
    getContext: () => ctx as TracingContextLike | null,
    ...(extra.enabled === undefined ? {} : { enabled: () => extra.enabled! }),
    ...(extra.maxBytes === undefined ? {} : { maxBytes: extra.maxBytes }),
  });
  return { ctl, dir };
}

describe("trace tool schema", () => {
  const parse = (input: unknown) => {
    try {
      return { ok: true as const, data: schema.parse(input) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  };

  test("start/stop/status are valid; unknown actions are not", () => {
    for (const action of ["start", "stop", "status"]) expect(parse({ action }).ok).toBe(true);
    expect(parse({ action: "pause" }).ok).toBe(false);
    expect(parse({}).ok).toBe(false);
  });

  test("execute maps onto a trace turn", async () => {
    const fake = new FakeBrowserSession();
    await execute({ action: "start", screenshot: false }, { session: fake }, { sessionID: "ses_trace", messageID: "m", id: "t" });
    expect(fake.requests[0]).toMatchObject({ kind: "trace", action: "start" });
    expect(fake.contexts[0]).toEqual({ sessionId: "ses_trace" });
  });
});

describe("TraceController", () => {
  test("start → status → stop writes a 0600 zip in a 0700 dir", async () => {
    const ctx = new FakeContext();
    const { ctl, dir } = controller(ctx);
    expect(ctl.status()).toEqual({ active: false, startedAt: null });

    const started = await ctl.start();
    expect(ctx.tracing.starts).toEqual([{ screenshots: true, snapshots: true }]);
    expect(ctl.status()).toEqual({ active: true, startedAt: started.startedAt });

    const info = await ctl.stop();
    expect(info.path.startsWith(dir)).toBe(true);
    expect(info.path.endsWith(".zip")).toBe(true);
    expect(info.bytes).toBeGreaterThan(0);
    expect(info.durationMs).toBeGreaterThanOrEqual(0);
    expect(fs.readFileSync(info.path).subarray(0, 2).toString()).toBe("PK");
    expect(modeOf(dir)).toBe(0o700);
    expect(modeOf(info.path)).toBe(0o600);
    expect(ctl.status().active).toBe(false);
    expect(ctl.list().map((t) => t.name)).toEqual([path.basename(info.path)]);
  });

  test("a second start while recording is refused and changes nothing", async () => {
    const ctx = new FakeContext();
    const { ctl } = controller(ctx);
    await ctl.start();
    await expect(ctl.start()).rejects.toThrow(/already recording/);
    expect(ctx.tracing.starts).toHaveLength(1);
    await ctl.discard();
  });

  test("stop with nothing recording is refused", async () => {
    const { ctl } = controller(new FakeContext());
    await expect(ctl.stop()).rejects.toThrow(/no trace is recording/);
  });

  test("start refuses with no context and while attached", async () => {
    const noCtx = controller(null);
    await expect(noCtx.ctl.start()).rejects.toThrow(/no browser/);

    const ctx = new FakeContext();
    const off = controller(ctx, { enabled: false });
    await expect(off.ctl.start()).rejects.toThrow(/attached/);
    await expect(off.ctl.stop()).rejects.toThrow(/attached|no trace/);
    expect(ctx.tracing.starts).toHaveLength(0);
  });

  test("a failing stop clears the marker instead of sticking", async () => {
    const ctx = new FakeContext();
    const { ctl } = controller(ctx);
    await ctl.start();
    ctx.tracing.failStop = true;
    await expect(ctl.stop()).rejects.toThrow(/stop exploded/);
    expect(ctl.status().active).toBe(false);
    // And a fresh trace can start afterwards.
    ctx.tracing.failStop = false;
    await ctl.start();
    expect(ctl.status().active).toBe(true);
    await ctl.discard();
  });

  test("discard stops without saving and forgets the trace", async () => {
    const ctx = new FakeContext();
    const { ctl, dir } = controller(ctx);
    await ctl.start();
    await ctl.discard();
    expect(ctl.status().active).toBe(false);
    expect(ctx.tracing.stops).toEqual([undefined]);
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
    // Discarding again is a no-op.
    await ctl.discard();
    expect(ctx.tracing.stops).toHaveLength(1);
  });

  test("old traces are pruned on stop (byte cap, newest kept)", async () => {
    const ctx = new FakeContext();
    const { ctl } = controller(ctx, { maxBytes: 10 });
    await ctl.start();
    const first = await ctl.stop();
    await ctl.start();
    const second = await ctl.stop();
    expect(fs.existsSync(first.path)).toBe(false);
    expect(fs.existsSync(second.path)).toBe(true);
    expect(TRACE_MAX_BYTES).toBe(128 * 1024 * 1024);
  });
});

describe("pruneTraces", () => {
  test("removes aged files, keeps the newest under the cap", () => {
    const dir = tmpDir();
    const old = path.join(dir, "trace-old.zip");
    const fresh = path.join(dir, "trace-fresh.zip");
    const other = path.join(dir, "keep.txt");
    fs.writeFileSync(old, "x");
    fs.writeFileSync(fresh, "y");
    fs.writeFileSync(other, "z");
    const past = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(old, past, past);

    const remaining = pruneTraces(dir, { maxBytes: 1024, maxAgeMs: 24 * 3600 * 1000, keep: fresh });
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    expect(remaining).toBe(1);
  });

  test("never deletes the keep file even when it alone exceeds the cap", () => {
    const dir = tmpDir();
    const keep = path.join(dir, "trace-keep.zip");
    fs.writeFileSync(keep, "0123456789");
    pruneTraces(dir, { maxBytes: 1, maxAgeMs: 1000, keep });
    expect(fs.existsSync(keep)).toBe(true);
  });

  test("a missing dir prunes to 0 without error", () => {
    expect(pruneTraces(path.join(tmpDir(), "nope"), { maxBytes: 1, maxAgeMs: 1 })).toBe(0);
  });
});

describe("TurnTimeoutError with a trace", () => {
  test("the hint names the saved trace; the code and message stay", () => {
    const plain = new TurnTimeoutError(2000);
    expect(plain.code).toBe("TURN_TIMEOUT");
    expect(plain.hint).not.toContain("trace");
    const traced = new TurnTimeoutError(2000, "/tmp/opencode/traces/trace-1.zip");
    expect(traced.code).toBe("TURN_TIMEOUT");
    expect(traced.hint).toContain("/tmp/opencode/traces/trace-1.zip");
    expect(traced.message).toBe(plain.message);
  });
});
