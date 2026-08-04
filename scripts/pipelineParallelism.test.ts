import assert from "node:assert/strict";
import { test } from "node:test";
import { parseScenePipelineMode, useRollingPrefixPipeline } from "../worker/pipelineMode";

test("the scene pipeline fans out globally by default", () => {
  assert.equal(parseScenePipelineMode(undefined), "parallel");
  assert.equal(parseScenePipelineMode("parallel"), "parallel");
  assert.equal(parseScenePipelineMode("unexpected"), "parallel");
  assert.equal(useRollingPrefixPipeline(true, "parallel"), false);
});

test("the cumulative rolling-prefix scheduler is an explicit fallback", () => {
  assert.equal(parseScenePipelineMode(" rolling "), "rolling");
  assert.equal(useRollingPrefixPipeline(true, "rolling"), true);
  assert.equal(useRollingPrefixPipeline(false, "rolling"), false);
});
