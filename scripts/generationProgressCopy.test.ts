import assert from "node:assert/strict";
import { test } from "node:test";
import { generationProgressCopy } from "../components/whiteboard/generation-progress-copy";

test("public generation copy is playful, staged, and independent of worker diagnostics", () => {
  const messages = [
    generationProgressCopy({ status: "planning", progress: 0.08 }),
    generationProgressCopy({ status: "planning", progress: 0.12 }),
    generationProgressCopy({ status: "generating_audio", progress: 0.2 }),
    generationProgressCopy({ status: "laying_out", progress: 0.64 }),
    generationProgressCopy({ status: "rendering", progress: 0.5 }),
    generationProgressCopy({ status: "rendering", progress: 0.95 }),
  ];

  assert.equal(new Set(messages).size, messages.length);
  assert.ok(messages.every((message) => !/frame|resolver|embedding|hls|ffmpeg/i.test(message)));
  assert.ok(messages.every((message) => !/\b\d+\s*(?:minute|min|second|sec)/i.test(message)));
});

test("queue copy keeps the useful position without exposing internal state", () => {
  assert.equal(
    generationProgressCopy({ status: "queued", progress: 0.02, queuePosition: 3 }),
    "The chalkboard is busy — you're #3 in the doodle queue.",
  );
});
