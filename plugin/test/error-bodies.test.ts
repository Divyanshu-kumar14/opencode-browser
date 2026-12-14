/**
 * browse_network error-body redaction — pure logic tests.
 * Runs without a browser.
 */
import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { networkBodyOf } from "../src/core/error-body.ts";
import { NetworkLog } from "../src/core/network-log.ts";

describe("networkBodyOf", () => {
  const body = (status: number, contentType: string, rawBody: string) => ({
    status: () => status,
    headers: () => ({ "content-type": contentType }),
    body: async () => Buffer.from(rawBody),
  });

  test("undefined for successful responses", async () => {
    expect(await networkBodyOf(body(200, "application/json", '{"ok": true}'))).toBeUndefined();
    expect(await networkBodyOf(body(301, "text/plain", "Moved"))).toBeUndefined();
  });

  test("undefined for non-text MIME types", async () => {
    expect(await networkBodyOf(body(500, "image/png", "<not-a-png>"))).toBeUndefined();
    expect(await networkBodyOf(body(404, "application/octet-stream", "binary"))).toBeUndefined();
  });

  test("redacts sensitive JSON keys at the top level", async () => {
    const snippet = await networkBodyOf(
      body(500, "application/json", '{"token":"secret123","message":"fail"}'),
    );
    expect(snippet).toContain('"[redacted]"');
    expect(snippet).not.toContain("secret123");
    expect(snippet).toContain("fail");
  });

  test("redacts multiple sensitive keys", async () => {
    const snippet = await networkBodyOf(
      body(403, "application/json", '{"api_key":"k1","password":"p2","secret":"s3"}'),
    );
    expect(snippet).not.toContain("k1");
    expect(snippet).not.toContain("p2");
    expect(snippet).not.toContain("s3");
  });

  test("masks bearer tokens in text", async () => {
    const snippet = await networkBodyOf(
      body(401, "text/plain", 'Invalid token: Bearer abc123def456'),
    );
    expect(snippet).toContain("Bearer [redacted]");
    expect(snippet).not.toContain("abc123def456");
  });

  test("redacts URLs in the body text", async () => {
    const snippet = await networkBodyOf(
      body(502, "text/plain", 'Redirect to http://host.com/api?key=SECRET'),
    );
    expect(snippet).not.toContain("key=SECRET");
  });

  test("caps at 2 KB with truncation indicator", async () => {
    const bigBody = "x".repeat(3000);
    const snippet = await networkBodyOf(body(500, "text/plain", bigBody));
    expect(snippet).toBeDefined();
    if (snippet) {
      expect(snippet.endsWith("…")).toBe(true);
      expect(snippet.length).toBeLessThanOrEqual(2048);
    }
  });

  test("clean HTML is excluded from safe types", async () => {
    // text/html is NOT in the safe list — only text/plain.
    expect(
      await networkBodyOf(body(500, "text/html", "<h1>Internal Server Error</h1>")),
    ).toBeUndefined();
  });

  test("application/problem+json is supported", async () => {
    const snippet = await networkBodyOf(
      body(422, "application/problem+json", '{"detail":"Validation failed"}'),
    );
    expect(snippet).toContain("Validation failed");
  });

  test("handles missing body gracefully", async () => {
    const emptyResponse = {
      status: () => 500,
      headers: () => ({ "content-type": "text/plain" }),
      body: async () => Buffer.from(""),
    };
    const snippet = await networkBodyOf(emptyResponse);
    // Empty body should return empty string or undefined (both acceptable)
    expect(snippet === undefined || snippet === "").toBe(true);
  });

  test("handles buffer error gracefully", async () => {
    const brokenResponse = {
      status: () => 500,
      headers: () => ({ "content-type": "application/json" }),
      body: async () => { throw new Error("body read failed"); },
    };
    const snippet = await networkBodyOf(brokenResponse);
    expect(snippet).toBeUndefined();
  });
});

describe("NetworkLog.whenIdle", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function fakePage() {
    const handlers = new Map<string, (arg: never) => void>();
    return {
      on(event: string, fn: (arg: never) => void) {
        handlers.set(event, fn);
        return this;
      },
      emit(event: string, arg: unknown) {
        handlers.get(event)?.(arg as never);
      },
    };
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function fakeRequest(bodyPromise: Promise<Buffer>) {
    const response = {
      status: () => 500,
      headers: () => ({ "content-type": "application/json" }),
      body: () => bodyPromise,
    };
    return {
      url: () => "http://x.test/api",
      method: () => "GET",
      resourceType: () => "fetch",
      response: async () => response,
      failure: () => null,
    };
  }

  test("whenIdle waits for an in-flight body capture, then the snippet is listed", async () => {
    const log = new NetworkLog();
    const page = fakePage();
    log.attach(page as unknown as Page);
    const body = deferred<Buffer>();
    const req = fakeRequest(body.promise);
    page.emit("request", req);
    page.emit("requestfinished", req);
    await sleep(20); // let response() resolve and the capture start

    let idleDone = false;
    const idle = log.whenIdle(page, 2000).then(() => {
      idleDone = true;
    });
    await sleep(40);
    expect(idleDone).toBe(false);

    body.resolve(Buffer.from('{"message":"boom"}'));
    await idle;
    expect(idleDone).toBe(true);
    const rows = log.requests(page, {});
    expect(rows).toHaveLength(1);
    expect(rows[0]!.bodySnippet).toContain("boom");
  });

  test("whenIdle gives up at the deadline instead of hanging", async () => {
    const log = new NetworkLog();
    const page = fakePage();
    log.attach(page as unknown as Page);
    const never = deferred<Buffer>();
    const req = fakeRequest(never.promise);
    page.emit("request", req);
    page.emit("requestfinished", req);
    await sleep(20);

    const started = Date.now();
    await log.whenIdle(page, 70);
    expect(Date.now() - started).toBeLessThan(500);
    expect(log.requests(page, {})[0]!.bodySnippet).toBeUndefined();
  });
});
