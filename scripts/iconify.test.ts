import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { iconifyRetryDelayMs, resolveIconifyIcon } from "../worker/iconify";

const originalFetch = globalThis.fetch;
const originalEnv = {
  attempts: process.env.ICONIFY_RETRY_ATTEMPTS,
  base: process.env.ICONIFY_RETRY_BASE_MS,
  cap: process.env.ICONIFY_RETRY_CAP_MS,
  jitter: process.env.ICONIFY_RETRY_JITTER,
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries({
    ICONIFY_RETRY_ATTEMPTS: originalEnv.attempts,
    ICONIFY_RETRY_BASE_MS: originalEnv.base,
    ICONIFY_RETRY_CAP_MS: originalEnv.cap,
    ICONIFY_RETRY_JITTER: originalEnv.jitter,
  })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test("Iconify retry delay is bounded, jittered, and honors Retry-After", () => {
  process.env.ICONIFY_RETRY_BASE_MS = "100";
  process.env.ICONIFY_RETRY_CAP_MS = "400";
  process.env.ICONIFY_RETRY_JITTER = "0.25";

  assert.equal(
    iconifyRetryDelayMs(null, 1, () => 0),
    100,
  );
  assert.equal(
    iconifyRetryDelayMs(null, 8, () => 1),
    500,
  );

  const throttled = new Response("", {
    status: 429,
    headers: { "Retry-After": "2" },
  });
  assert.equal(
    iconifyRetryDelayMs(throttled, 1, () => 1),
    2_000,
  );
});

test("Iconify retries transient responses and stops on a definitive response", async () => {
  process.env.ICONIFY_RETRY_ATTEMPTS = "4";
  process.env.ICONIFY_RETRY_BASE_MS = "1";
  process.env.ICONIFY_RETRY_CAP_MS = "1";
  process.env.ICONIFY_RETRY_JITTER = "0";
  const statuses = [503, 429, 404];
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return new Response("", { status: statuses.shift() ?? 500 });
  }) as typeof fetch;

  const result = await resolveIconifyIcon("retry-only-fixture");

  assert.equal(result, null);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((url) => url.includes("api.iconify.design/search")));
});
