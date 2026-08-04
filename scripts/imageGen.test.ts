import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IMAGE_GENERATION_RATE_LIMIT_CODE,
  ImageGenerationRateLimitError,
  generateImage,
  isImageGenerationRateLimitError,
} from "../worker/imageGen";

test("runtime image generation routes a 429 immediately without sleeping", async () => {
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
  const previousJitter = process.env.VERTEX_RETRY_JITTER;
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  process.env.VERTEX_RETRY_JITTER = "0";
  let calls = 0;
  let sleeps = 0;
  let throttles = 0;
  try {
    await assert.rejects(
      generateImage({
        prompt: "fixture",
        model: "fixture-image-model",
        failFastOnRateLimit: true,
        transport: {
          accessToken: async () => "test-token",
          fetch: (async () => {
            calls += 1;
            return new Response("quota exhausted after 400 requests", {
              status: 429,
              headers: { "Retry-After": "30" },
            });
          }) as typeof fetch,
          sleep: async () => {
            sleeps += 1;
          },
          recordThrottle: () => {
            throttles += 1;
          },
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ImageGenerationRateLimitError);
        assert.equal(error.code, IMAGE_GENERATION_RATE_LIMIT_CODE);
        assert.equal(error.status, 429);
        assert.equal(error.model, "fixture-image-model");
        assert.equal(error.retryAfterMs, 30_000);
        assert.equal(isImageGenerationRateLimitError(error), true);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.equal(sleeps, 0);
    assert.equal(throttles, 0);
  } finally {
    if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = previousProject;
    if (previousJitter === undefined) delete process.env.VERTEX_RETRY_JITTER;
    else process.env.VERTEX_RETRY_JITTER = previousJitter;
  }
});

test("runtime image generation preserves retries for non-429 transient failures", async () => {
  const previousProject = process.env.GOOGLE_CLOUD_PROJECT;
  const previousJitter = process.env.VERTEX_RETRY_JITTER;
  const previousMaxRetries = process.env.IMAGE_GEN_MAX_RETRIES;
  process.env.GOOGLE_CLOUD_PROJECT = "test-project";
  process.env.VERTEX_RETRY_JITTER = "0";
  process.env.IMAGE_GEN_MAX_RETRIES = "2";
  const delays: number[] = [];
  const responses = [
    new Response("temporarily unavailable", { status: 503 }),
    Response.json({
      candidates: [
        {
          content: {
            parts: [{ inlineData: { mimeType: "image/png", data: "aWNvbg==" } }],
          },
        },
      ],
    }),
  ];
  try {
    const image = await generateImage({
      prompt: "fixture",
      failFastOnRateLimit: true,
      transport: {
        accessToken: async () => "test-token",
        fetch: (async () =>
          responses.shift() ?? new Response("unexpected", { status: 500 })) as typeof fetch,
        sleep: async (delay) => void delays.push(delay),
      },
    });
    assert.equal(image.toString("utf8"), "icon");
    assert.deepEqual(delays, [5_000]);
  } finally {
    if (previousProject === undefined) delete process.env.GOOGLE_CLOUD_PROJECT;
    else process.env.GOOGLE_CLOUD_PROJECT = previousProject;
    if (previousJitter === undefined) delete process.env.VERTEX_RETRY_JITTER;
    else process.env.VERTEX_RETRY_JITTER = previousJitter;
    if (previousMaxRetries === undefined) delete process.env.IMAGE_GEN_MAX_RETRIES;
    else process.env.IMAGE_GEN_MAX_RETRIES = previousMaxRetries;
  }
});
