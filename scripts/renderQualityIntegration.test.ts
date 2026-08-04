import assert from "node:assert/strict";
import { test } from "node:test";
import { compileVideo } from "../shared/layout";
import { validateStoryboard } from "../shared/storyboard";
import { auditCompiledVideoFrames } from "../worker/renderQuality";

test("post-asset frame audit measures the exact SVG renderer output", async () => {
  const storyboard = validateStoryboard({
    title: "Resolved frame audit",
    durationSeconds: 20,
    scenes: [{
      id: "scene_1",
      title: "A CLEAR RESULT",
      composition: "flow",
      beats: [{
        id: "beat_1",
        narration: "The result fills the board clearly.",
        visual: { type: "asset", assetKey: "idea", label: "RESULT", shape: "square", position: "center" },
        elements: [
          {
            id: "el_panel",
            type: "rect",
            x: 150,
            y: 180,
            width: 900,
            height: 380,
            fill: "#a7c7ff",
            layoutRole: "container",
            revealStep: 0,
          },
          {
            id: "el_result",
            type: "text",
            text: "CLEAR RESULT",
            x: 600,
            y: 390,
            fontSize: 64,
            hierarchyTier: "primary",
            revealStep: 0,
          },
        ],
      }],
    }],
  });
  const compiled = compileVideo(
    storyboard,
    [
      { markName: "beat_1", timeSeconds: 0 },
      { markName: "beat_1__r0", timeSeconds: 0 },
    ],
    6,
    { width: 1280, height: 720, fps: 12 },
  );
  const report = await auditCompiledVideoFrames(compiled);
  assert.equal(report.pass, true);
  assert.equal(report.samples.length, 3);
  assert.ok(report.samples.every((sample) => sample.metrics.contentBounds));
  assert.ok(report.samples.every((sample) => Number.isInteger(sample.metrics.largeComponentCount)));
  assert.equal(report.summary.componentMeasuredSettledSamples, 1);
  assert.equal(report.summary.benchmarkAcceptance.allTargets.measuredSamples, 1);
  assert.ok(!report.issues.some((issue) => issue.code === "empty_settled_frame"));
});
