/**
 * Capture and redact response bodies for failed HTTP requests (4xx/5xx).
 * Only captures text-safe MIME types, caps at 2 KB, and redacts secrets.
 */

/** Max body snippet size in bytes. */
const MAX_SNIPPET_BYTES = 2048;

/** Top-level JSON keys that must never appear in the agent's output. */
const SENSITIVE_KEYS = new Set([
  "token", "access_token", "refresh_token", "secret",
  "password", "authorization", "cookie", "api_key", "apikey",
]);

/** Check if a key name contains a sensitive token as a suffix. */
function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase();
  for (const tok of SENSITIVE_KEYS) {
    if (k === tok || k.startsWith(tok + "_") || k.endsWith("_" + tok) || k.includes("_" + tok + "_")) return true;
  }
  return false;
}

/** Safe text MIME types for body capture. */
const SAFE_TYPES = new Set([
  "application/json",
  "text/plain",
  "application/problem+json",
]);

/** Bearer token pattern: "Bearer " followed by non-whitespace. */
const BEARER_RE = /Bearer\s+\S+/g;

export interface ResponseLike {
  status(): number;
  headers(): Record<string, string>;
  body(): Promise<Buffer>;
}

/**
 * Extract a bounded, redacted body snippet from a failed HTTP response.
 * Returns undefined for successful responses, non-text MIME types, or errors.
 */
export async function networkBodyOf(res: ResponseLike): Promise<string | undefined> {
  const status = res.status();
  if (status < 400) return undefined;

  const ct = (res.headers()["content-type"] ?? "") as string;
  const parts = ct.split(";");
  const mime = parts[0] !== undefined ? parts[0].trim().toLowerCase() : "";
  if (!SAFE_TYPES.has(mime)) return undefined;

  let raw: Buffer;
  try {
    raw = await res.body();
  } catch {
    return undefined;
  }

  // Only process text data.
  const text = raw.toString("utf8");
  if (text.length === 0) return "";

  // Parse JSON to redact sensitive top-level keys (key + value).
  let processed = text;
  try {
    const obj = JSON.parse(text);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const sanitized: Record<string, unknown> = {};
      for (const key of Object.keys(obj)) {
        if (isSensitiveKey(key)) {
          sanitized[`"[redacted]"`] = "[redacted]";
        } else {
          (sanitized as Record<string, unknown>)[key] = (obj as Record<string, unknown>)[key];
        }
      }
      processed = JSON.stringify(sanitized);
    }
  } catch {
    // Not valid JSON — apply bearer masking and URL redaction.
    processed = text.replace(BEARER_RE, "Bearer [redacted]");
  }

  // Redact URLs and sanitize.
  processed = redactUrlsInText(processed);
  processed = sanitizePageText(processed);

  // Cap at MAX_SNIPPET_BYTES including the truncation marker.
  const marker = "\n…";
  if (Buffer.byteLength(processed) > MAX_SNIPPET_BYTES) {
    let trimmed = processed.slice(0, MAX_SNIPPET_BYTES - Buffer.byteLength(marker));
    // Back up until byte length is within cap.
    while (Buffer.byteLength(trimmed + marker) > MAX_SNIPPET_BYTES && trimmed.length > 0) {
      trimmed = trimmed.slice(0, -1);
    }
    processed = trimmed + marker;
  }

  return processed.length === 0 ? undefined : processed;
}

// Inline the URL and text sanitizers we need (importing from formatter.ts adds module churn).
function redactUrlsInText(text: string): string {
  return text.replace(
    /https?:\/\/[^\s"'<>]+\?[^"'\s]*/g,
    (url) => (url.split("?")[0] ?? "") + "", // strip query string
  );
}

function sanitizePageText(s: string): string {
  // Flatten control characters and whitespace to prevent line injection.
  return s.replace(/[\x00-\x1f\x7f]/g, "").replace(/\s+/g, " ").trim();
}
