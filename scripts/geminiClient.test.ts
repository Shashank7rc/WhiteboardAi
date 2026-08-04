import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_VERTEX_MAX_CONCURRENCY,
  parseRetryAfterMs,
  recordVertexSuccess,
  recordVertexThrottle,
  vertexRetryDelayMs,
  withVertexPriority,
  withVertexRequestSlot,
} from "../worker/geminiClient";

test("Vertex defaults to the 50%-raised concurrency ceiling", () => {
  assert.equal(DEFAULT_VERTEX_MAX_CONCURRENCY, 18);
});

test("Retry-After supports delta seconds and HTTP dates", () => {
  assert.equal(parseRetryAfterMs("2.5", 0), 2_500);
  assert.equal(
    parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:57 GMT")),
    3_000,
  );
  assert.equal(parseRetryAfterMs("not-a-delay", 0), undefined);
});

test("Vertex retry delay never undercuts the server Retry-After", () => {
  const previousJitter = process.env.VERTEX_RETRY_JITTER;
  process.env.VERTEX_RETRY_JITTER = "0";
  try {
    const response = new Response(null, { status: 429, headers: { "Retry-After": "12" } });
    assert.equal(vertexRetryDelayMs(response, 2, { baseMs: 2_000, capMs: 5_000 }), 12_000);
    assert.equal(vertexRetryDelayMs(null, 3, { baseMs: 2_000, capMs: 5_000 }), 5_000);
  } finally {
    if (previousJitter === undefined) delete process.env.VERTEX_RETRY_JITTER;
    else process.env.VERTEX_RETRY_JITTER = previousJitter;
  }
});

test("Vertex retry delay grows exponentially before reaching its cap", () => {
  const previousJitter = process.env.VERTEX_RETRY_JITTER;
  process.env.VERTEX_RETRY_JITTER = "0";
  try {
    assert.deepEqual(
      [1, 2, 3, 4, 5].map((attempt) =>
        vertexRetryDelayMs(null, attempt, { baseMs: 2_000, capMs: 20_000 }),
      ),
      [2_000, 4_000, 8_000, 16_000, 20_000],
    );
  } finally {
    if (previousJitter === undefined) delete process.env.VERTEX_RETRY_JITTER;
    else process.env.VERTEX_RETRY_JITTER = previousJitter;
  }
});

test("one burst of 429s reduces Vertex concurrency only once", async () => {
  const previousLimit = process.env.VERTEX_MAX_CONCURRENCY;
  const previousRecovery = process.env.VERTEX_RECOVERY_SUCCESSES;
  process.env.VERTEX_MAX_CONCURRENCY = "8";
  process.env.VERTEX_RECOVERY_SUCCESSES = "1";
  try {
    // Enter the configured budget first; this also makes the test independent
    // of limiter state left by another test in this process.
    await withVertexRequestSlot(async () => undefined);
    for (let index = 0; index < 16; index += 1) recordVertexSuccess();

    recordVertexThrottle(25);
    recordVertexThrottle(25);
    await new Promise((resolve) => setTimeout(resolve, 30));

    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withVertexRequestSlot(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active -= 1;
        }),
      ),
    );
    assert.equal(peak, 4);
  } finally {
    if (previousLimit === undefined) delete process.env.VERTEX_MAX_CONCURRENCY;
    else process.env.VERTEX_MAX_CONCURRENCY = previousLimit;
    if (previousRecovery === undefined) delete process.env.VERTEX_RECOVERY_SUCCESSES;
    else process.env.VERTEX_RECOVERY_SUCCESSES = previousRecovery;
  }
});

test("the shared Vertex request budget bounds concurrent callers", async () => {
  const previousLimit = process.env.VERTEX_MAX_CONCURRENCY;
  process.env.VERTEX_MAX_CONCURRENCY = "2";
  let active = 0;
  let peak = 0;
  try {
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withVertexRequestSlot(async () => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 10));
          active -= 1;
        }),
      ),
    );
    assert.equal(peak, 2);
  } finally {
    if (previousLimit === undefined) delete process.env.VERTEX_MAX_CONCURRENCY;
    else process.env.VERTEX_MAX_CONCURRENCY = previousLimit;
  }
});

test("high-priority progressive work overtakes queued tail requests", async () => {
  const previousLimit = process.env.VERTEX_MAX_CONCURRENCY;
  process.env.VERTEX_MAX_CONCURRENCY = "1";
  const order: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const active = withVertexRequestSlot(async () => {
      order.push("active");
      await blocked;
    });
    await new Promise((resolve) => setImmediate(resolve));
    const lowOne = withVertexPriority("low", () =>
      withVertexRequestSlot(async () => void order.push("low-1")),
    );
    const lowTwo = withVertexPriority("low", () =>
      withVertexRequestSlot(async () => void order.push("low-2")),
    );
    const high = withVertexPriority("high", () =>
      withVertexRequestSlot(async () => void order.push("high")),
    );
    release();
    await Promise.all([active, lowOne, lowTwo, high]);
    assert.deepEqual(order, ["active", "high", "low-1", "low-2"]);
  } finally {
    if (previousLimit === undefined) delete process.env.VERTEX_MAX_CONCURRENCY;
    else process.env.VERTEX_MAX_CONCURRENCY = previousLimit;
  }
});
