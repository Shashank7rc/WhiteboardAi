import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configuredEmbeddingConcurrency,
  embeddingRetryDelayMs,
  mapOrderedWithConcurrency,
  postEmbeddingWithRetry,
} from "../worker/embeddings";
import {
  configuredTtsConcurrency,
  isTransientTtsError,
  ttsRetryAfterMs,
  ttsRetryDelayMs,
} from "../worker/google";

function withEnv(name: string, value: string | undefined, run: () => void): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

test("throughput defaults raise TTS to 18 and embeddings to two lanes", () => {
  withEnv("TTS_CONCURRENCY", undefined, () => assert.equal(configuredTtsConcurrency(), 18));
  withEnv("EMBED_CONCURRENCY", undefined, () => assert.equal(configuredEmbeddingConcurrency(), 2));
});

test("TTS identifies retryable Google statuses and honors gRPC retry metadata", () => {
  assert.equal(isTransientTtsError({ code: 8 }), true);
  assert.equal(isTransientTtsError({ code: "UNAVAILABLE" }), true);
  assert.equal(isTransientTtsError({ code: 3 }), false);
  assert.equal(
    ttsRetryAfterMs({
      metadata: { get: (key: string) => (key === "retry-after-ms" ? [2_500] : []) },
    }),
    2_500,
  );
  assert.equal(ttsRetryAfterMs({ retryDelay: { seconds: 1, nanos: 250_000_000 } }), 1_250);
  assert.equal(
    ttsRetryAfterMs({ details: [{ retryDelay: { seconds: 3, nanos: 500_000_000 } }] }),
    3_500,
  );
});

test("TTS exponential delay never undercuts Retry-After", () => {
  withEnv("TTS_RETRY_JITTER", "0", () => {
    const error = { response: { headers: new Headers({ "Retry-After": "12" }) } };
    assert.equal(ttsRetryDelayMs(error, 2, { baseMs: 800, capMs: 5_000 }), 12_000);
    assert.equal(ttsRetryDelayMs({ code: 14 }, 4, { baseMs: 800, capMs: 5_000 }), 5_000);
  });
});

test("embedding batch parallelism is bounded and preserves input order", async () => {
  let active = 0;
  let peak = 0;
  const result = await mapOrderedWithConcurrency([0, 1, 2, 3, 4], 2, 0, async (value) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, value % 2 === 0 ? 8 : 1));
    active -= 1;
    return `value-${value}`;
  });
  assert.equal(peak, 2);
  assert.deepEqual(result, ["value-0", "value-1", "value-2", "value-3", "value-4"]);
});

test("embedding retry honors Retry-After and succeeds after a transient response", async () => {
  const responses = [
    new Response("busy", { status: 503, headers: { "Retry-After": "2" } }),
    Response.json({ predictions: [] }),
  ];
  const delays: number[] = [];
  const fetchImpl = (async () =>
    responses.shift() ?? Response.json({ predictions: [] })) as typeof fetch;
  const result = await postEmbeddingWithRetry(
    "https://example.test",
    "token",
    {},
    {
      attempts: 3,
      baseDelayMs: 10,
      maximumDelayMs: 100,
      random: () => 0,
      fetch: fetchImpl,
      sleep: async (delay) => void delays.push(delay),
    },
  );
  assert.deepEqual(result, { predictions: [] });
  assert.deepEqual(delays, [2_000]);
});

test("embedding retry is bounded and permanent HTTP errors fail immediately", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    return new Response("bad request", { status: 400 });
  }) as typeof fetch;
  await assert.rejects(
    postEmbeddingWithRetry(
      "https://example.test",
      "token",
      {},
      {
        attempts: 5,
        fetch: fetchImpl,
        sleep: async () => assert.fail("permanent failures must not sleep"),
      },
    ),
    /400 bad request/,
  );
  assert.equal(calls, 1);
});

test("embedding retry delay is exponential with positive jitter", () => {
  withEnv("EMBED_RETRY_JITTER", "0.25", () => {
    assert.equal(
      embeddingRetryDelayMs(null, 3, {
        baseDelayMs: 1_000,
        maximumDelayMs: 30_000,
        random: () => 1,
      }),
      5_000,
    );
  });
});
