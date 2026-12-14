/**
 * browse_state: name validation, storage-state file safety, and schema rules.
 * Runs without a browser (fake context); the E2E half is storage-state.e2e.test.ts.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  STATE_NAME_RE,
  StorageStateManager,
  validateStateName,
  type StorageContextLike,
} from "../src/core/storage-state.ts";
import { schema } from "../src/tools/state.ts";
import { execute } from "../src/tools/state.ts";
import { FakeBrowserSession } from "./fake-session.ts";

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "opencode-state-"));

const modeOf = (p: string) => fs.statSync(p).mode & 0o777;

class FakeContext implements StorageContextLike {
  state = {
    cookies: [
      { name: "sess", value: "SECRET-COOKIE", domain: "x.test", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" },
    ],
    origins: [{ origin: "https://x.test", localStorage: [{ name: "user", value: "ada" }] }],
  };
  setCalls: unknown[] = [];
  async storageState() {
    return structuredClone(this.state);
  }
  async setStorageState(state: unknown) {
    this.setCalls.push(state);
    this.state = structuredClone(state) as typeof this.state;
  }
}

function manager(ctx: FakeContext | null, extra: { enabled?: boolean } = {}) {
  const dir = path.join(tmpRoot(), "state");
  const mgr = new StorageStateManager({
    dir,
    getContext: () => ctx as StorageContextLike | null,
    ...(extra.enabled === undefined ? {} : { enabled: () => extra.enabled! }),
  });
  return { mgr, dir };
}

describe("state names", () => {
  test("valid names", () => {
    for (const name of ["a", "acct-a", "acct_1", "A1-x_y", "0starts-digit", "x".repeat(64)]) {
      expect(STATE_NAME_RE.test(name)).toBe(true);
      expect(validateStateName(name)).toBe(name);
    }
  });

  test("invalid names", () => {
    for (const name of ["", "../evil", "a/b", "a\\b", "a.b", "-lead", "_lead", "has space", "y".repeat(65), "caf\u00e9", ".hidden"]) {
      expect(STATE_NAME_RE.test(name)).toBe(false);
      expect(() => validateStateName(name)).toThrow();
    }
  });
});

describe("state tool schema", () => {
  const parse = (input: unknown) => {
    try {
      return { ok: true as const, data: schema.parse(input) };
    } catch (e) {
      return { ok: false as const, error: (e as Error).message };
    }
  };

  test("save/load/delete require a name; list does not", () => {
    expect(parse({ action: "save" }).ok).toBe(false);
    expect(parse({ action: "load" }).ok).toBe(false);
    expect(parse({ action: "delete" }).ok).toBe(false);
    expect(parse({ action: "list" }).ok).toBe(true);
    expect(parse({ action: "save", name: "acct-a" }).ok).toBe(true);
  });

  test("bad names are rejected by the schema", () => {
    expect(parse({ action: "save", name: "../evil" }).ok).toBe(false);
    expect(parse({ action: "save", name: "a/b" }).ok).toBe(false);
    expect(parse({ action: "load", name: "with space" }).ok).toBe(false);
  });

  test("execute maps onto a state turn", async () => {
    const fake = new FakeBrowserSession();
    await execute({ action: "save", name: "acct-a", screenshot: false }, { session: fake }, { sessionID: "ses_state", messageID: "m", id: "t" });
    expect(fake.requests[0]).toMatchObject({ kind: "state", action: "save", name: "acct-a" });
    expect(fake.contexts[0]).toEqual({ sessionId: "ses_state" });
  });
});

describe("StorageStateManager", () => {
  test("save then load round-trips through the context, files are 0700/0600", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    const summary = await mgr.save("acct-a");
    expect(summary).toMatchObject({ name: "acct-a", cookies: 1, origins: 1 });
    expect(modeOf(dir)).toBe(0o700);
    const file = path.join(dir, "acct-a.json");
    expect(modeOf(file)).toBe(0o600);

    // Wipe the fake context, then load.
    ctx.state = { cookies: [], origins: [] } as typeof ctx.state;
    const loaded = await mgr.load("acct-a");
    expect(loaded).toMatchObject({ name: "acct-a", cookies: 1, origins: 1 });
    expect(ctx.setCalls).toHaveLength(1);
    expect(ctx.state.cookies[0]?.value).toBe("SECRET-COOKIE");
    expect(ctx.state.origins[0]?.localStorage[0]?.value).toBe("ada");
  });

  test("re-saving the same name replaces the file and stays 0600", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await mgr.save("acct-a");
    ctx.state.cookies[0]!.value = "SECOND";
    await mgr.save("acct-a");
    const file = path.join(dir, "acct-a.json");
    expect(modeOf(file)).toBe(0o600);
    expect(fs.readFileSync(file, "utf8")).toContain("SECOND");
    expect(fs.readdirSync(dir)).toEqual(["acct-a.json"]); // no temp litter
  });

  test("list returns name/date/size only; delete reports existence", async () => {
    const ctx = new FakeContext();
    const { mgr } = manager(ctx);
    expect(mgr.list()).toEqual([]);
    expect(await mgr.delete("ghost")).toBe(false);

    await mgr.save("b-acct");
    await mgr.save("a-acct");
    const entries = mgr.list();
    expect(entries.map((e) => e.name)).toEqual(["a-acct", "b-acct"]);
    expect(entries[0]!.sizeBytes).toBeGreaterThan(0);
    expect(entries[0]!.savedAtMs).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toContain("SECRET-COOKIE");

    expect(await mgr.delete("a-acct")).toBe(true);
    expect(mgr.list().map((e) => e.name)).toEqual(["b-acct"]);
  });

  test("loading a missing or corrupt state fails without touching the context", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await expect(mgr.load("nope")).rejects.toThrow(/no saved storage state/i);

    await mgr.save("good");
    fs.writeFileSync(path.join(dir, "broken.json"), "{not json", { mode: 0o600 });
    fs.writeFileSync(path.join(dir, "wrong.json"), JSON.stringify({ cookies: "no", origins: [] }), { mode: 0o600 });
    const before = ctx.setCalls.length;
    await expect(mgr.load("broken")).rejects.toThrow(/corrupted/);
    await expect(mgr.load("wrong")).rejects.toThrow(/corrupted/);
    expect(ctx.setCalls).toHaveLength(before);
  });

  test("oversized files are refused by size before parsing", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await mgr.save("big");
    const file = path.join(dir, "big.json");
    fs.truncateSync(file, 10 * 1024 * 1024 + 1);
    await expect(mgr.load("big")).rejects.toThrow(/too large|corrupted/);
    expect(ctx.setCalls).toHaveLength(0);
  });

  test("a symlinked state file is refused on load", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await mgr.save("real");
    fs.symlinkSync(path.join(dir, "real.json"), path.join(dir, "link.json"));
    await expect(mgr.load("link")).rejects.toThrow();
    expect(ctx.setCalls).toHaveLength(0);
  });

  test("traversal names never create files outside the state dir", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await expect(mgr.save("../evil")).rejects.toThrow();
    await expect(mgr.load("../../etc/passwd")).rejects.toThrow();
    expect(() => mgr.delete("../evil")).toThrow();
    expect(fs.existsSync(path.join(path.dirname(dir), "evil.json"))).toBe(false);
  });

  test("save/load refuse when there is no context (attach mode gates via enabled)", async () => {
    const noCtx = manager(null);
    await expect(noCtx.mgr.save("acct")).rejects.toThrow(/no browser/);
    expect(fs.existsSync(noCtx.dir)).toBe(false);

    const ctx = new FakeContext();
    const off = manager(ctx, { enabled: false });
    await expect(off.mgr.save("acct")).rejects.toThrow(/attached/);
    await expect(off.mgr.load("acct")).rejects.toThrow(/attached/);
    expect(ctx.setCalls).toHaveLength(0);
  });

  test("malformed cookie entries are rejected on load", async () => {
    const ctx = new FakeContext();
    const { mgr, dir } = manager(ctx);
    await mgr.save("ok");
    const file = path.join(dir, "ok.json");
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { cookies: unknown[] };
    parsed.cookies = [{ name: "sess" }]; // no value/domain/path
    fs.writeFileSync(file, JSON.stringify(parsed));
    await expect(mgr.load("ok")).rejects.toThrow(/corrupted/);
    expect(ctx.setCalls).toHaveLength(0);
  });
});
