import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompiledVideo } from "./layout";
import {
  buildRenderQualitySamples,
  blockingRenderQualityIssues,
  evaluateRenderQuality,
  SETTLED_FRAME_EDITORIAL_TARGETS,
  type MeasuredRenderQualitySample,
  type RenderQualityStage,
} from "./renderQuality";
import type { RasterFrameMetrics } from "./qualityMetrics";

function metrics(
  area = 0.76,
  foreground = 0.16,
  color = 0.04,
  components = 36,
): RasterFrameMetrics {
  return {
    foregroundPixelRatio: foreground,
    darkPixelRatio: foreground * 0.55,
    colorPixelRatio: color,
    largeComponentCount: components,
    contentBounds:
      area > 0
        ? {
            x: 0.1,
            y: 0.12,
            width: Math.max(0.05, Math.sqrt(area)),
            height: Math.max(0.05, Math.sqrt(area)),
            area,
          }
        : null,
  };
}

function sample(
  sceneId: string,
  stage: RenderQualityStage,
  frameMetrics: RasterFrameMetrics,
): MeasuredRenderQualitySample {
  const fraction = stage === "opening" ? 0.14 : stage === "progressive" ? 0.5 : 0.93;
  return { sceneId, stage, fraction, time: fraction * 10, metrics: frameMetrics };
}

test("render quality sampling covers opening, build, and settled states per scene", () => {
  const compiled = {
    scenes: [
      { id: "scene_1", start: 0, end: 10 },
      { id: "scene_2", start: 10, end: 18 },
    ],
  } as CompiledVideo;
  const samples = buildRenderQualitySamples(compiled);
  assert.deepEqual(
    samples.map((row) => `${row.sceneId}:${row.stage}`),
    [
      "scene_1:opening",
      "scene_1:progressive",
      "scene_1:settled",
      "scene_2:opening",
      "scene_2:progressive",
      "scene_2:settled",
    ],
  );
  assert.ok(
    samples.every((row) => Number.isFinite(row.time) && row.fraction > 0 && row.fraction < 1),
  );
});

test("healthy resolved frames pass without warnings", () => {
  const samples = ["scene_1", "scene_2"].flatMap((sceneId) => [
    sample(sceneId, "opening", metrics()),
    sample(sceneId, "progressive", metrics()),
    sample(sceneId, "settled", metrics()),
  ]);
  const report = evaluateRenderQuality(samples);
  assert.equal(report.pass, true);
  assert.deepEqual(report.issues, []);
  assert.equal(report.summary.sampleCount, 6);
  assert.equal(report.summary.benchmarkTargets.source, "chalk-whiteboard-editorial-guidelines-v1");
  assert.equal(report.summary.benchmarkAcceptance.allTargets.floorPassRate, 1);
  assert.equal(report.summary.benchmarkAcceptance.meetsAllAvailableReferenceMedians, true);
});

test("an empty settled frame is a hard failure while presentation flaws remain warnings", () => {
  const samples = [
    sample("scene_empty", "opening", metrics(0, 0, 0)),
    sample("scene_empty", "progressive", metrics(0, 0, 0)),
    sample("scene_empty", "settled", metrics(0, 0, 0)),
    sample("scene_sparse", "opening", metrics()),
    sample("scene_sparse", "progressive", metrics()),
    sample("scene_sparse", "settled", metrics(0.08, 0.02, 0, 2)),
  ];
  const report = evaluateRenderQuality(samples);
  assert.equal(report.pass, false);
  assert.equal(report.summary.errors, 1);
  const codes = report.issues.map((issue) => issue.code);
  assert.ok(codes.includes("empty_settled_frame"));
  assert.ok(codes.includes("delayed_visual_start"));
  assert.ok(codes.includes("empty_progressive_frame"));
  assert.ok(codes.includes("underfilled_settled_frame"));
  assert.ok(codes.includes("low_color_presence"));
  assert.ok(codes.includes("settled_span_below_target"));
  assert.ok(codes.includes("settled_ink_below_target"));
  assert.ok(codes.includes("settled_color_below_target"));
  assert.ok(codes.includes("settled_components_below_target"));
  assert.deepEqual(
    blockingRenderQualityIssues(report).map((issue) => issue.code),
    ["empty_settled_frame"],
  );
});

test("video-wide settled coverage audit detects inconsistent scene scale", () => {
  const areas = [0.12, 0.44, 0.56];
  const samples = areas.flatMap((area, index) => [
    sample(`scene_${index}`, "opening", metrics(area)),
    sample(`scene_${index}`, "progressive", metrics(area)),
    sample(`scene_${index}`, "settled", metrics(area)),
  ]);
  const report = evaluateRenderQuality(samples);
  assert.ok(report.issues.some((issue) => issue.code === "inconsistent_scene_scale"));
});

test("an individual editorial-target miss remains a warning-only variation", () => {
  const targets = SETTLED_FRAME_EDITORIAL_TARGETS;
  const samples = [
    sample("scene_below", "opening", metrics()),
    sample("scene_below", "progressive", metrics()),
    sample(
      "scene_below",
      "settled",
      metrics(
        targets.contentAreaRatio.warningFloor - 0.001,
        targets.foregroundPixelRatio.warningFloor - 0.001,
        targets.colorPixelRatio.warningFloor - 0.001,
        targets.largeComponentCount.warningFloor - 1,
      ),
    ),
  ];
  const report = evaluateRenderQuality(samples);
  assert.equal(report.pass, true);
  assert.equal(report.summary.errors, 0);
  assert.deepEqual(report.issues.map((issue) => issue.code).sort(), [
    "settled_color_below_target",
    "settled_components_below_target",
    "settled_ink_below_target",
    "settled_span_below_target",
  ]);
  assert.equal(report.summary.benchmarkAcceptance.allTargets.floorPassRate, 0);
  assert.equal(report.summary.benchmarkAcceptance.allTargets.allMeasuredSamplesMeetFloors, false);
});

test("systemically weak settled ink is reported without discarding a playable video", () => {
  const foreground = [0.157007, 0.285078, 0.126733, 0.074412, 0.086982, 0.133775, 0.078822];
  const samples = foreground.map((value, index) =>
    sample(`scene_${index + 1}`, "settled", metrics(0.76, value, 0.04, 36)),
  );
  const report = evaluateRenderQuality(samples);

  assert.equal(report.pass, true);
  assert.equal(report.summary.errors, 0);
  assert.ok(report.summary.warnings > 0);
  assert.equal(report.summary.benchmarkAcceptance.foregroundInk.floorPassRate, 0.571429);
  assert.ok(report.issues.some((issue) => issue.code === "systemic_low_settled_density"));
  assert.deepEqual(blockingRenderQualityIssues(report), []);
});

test("the exact 50 percent and 0.125 density regression remains advisory", () => {
  const foreground = [0.118, 0.118, 0.132, 0.132];
  const report = evaluateRenderQuality(
    foreground.map((value, index) =>
      sample(`scene_${index + 1}`, "settled", metrics(0.76, value, 0.04, 36)),
    ),
  );

  assert.equal(report.summary.benchmarkAcceptance.foregroundInk.floorPassRate, 0.5);
  assert.equal(report.summary.medianSettledForegroundPixelRatio, 0.125);
  assert.equal(report.pass, true);
  assert.deepEqual(blockingRenderQualityIssues(report), []);
  assert.ok(
    report.issues.some(
      (issue) => issue.code === "systemic_low_settled_density" && issue.severity === "warning",
    ),
  );
});

test("mixed-density scenes pass when the video median remains inside the editorial range", () => {
  const foreground = [0.118, 0.118, 0.145, 0.146];
  const samples = foreground.map((value, index) =>
    sample(`scene_${index + 1}`, "settled", metrics(0.76, value, 0.04, 36)),
  );
  const report = evaluateRenderQuality(samples);

  assert.equal(report.summary.benchmarkAcceptance.foregroundInk.floorPassRate, 0.5);
  assert.ok(report.summary.medianSettledForegroundPixelRatio > 0.13);
  assert.equal(report.pass, true);
  assert.ok(!report.issues.some((issue) => issue.code === "systemic_low_settled_density"));
});

test("benchmark acceptance reports deterministic medians, counts, and threshold boundaries", () => {
  const targets = SETTLED_FRAME_EDITORIAL_TARGETS;
  const settled = [
    metrics(
      targets.contentAreaRatio.warningFloor,
      targets.foregroundPixelRatio.warningFloor,
      targets.colorPixelRatio.warningFloor,
      targets.largeComponentCount.warningFloor,
    ),
    metrics(0.847, 0.217, 0.053, 47),
    metrics(0.757, 0.155, 0.026, 35),
  ];
  const samples = settled.flatMap((frameMetrics, index) => [
    sample(`scene_${index}`, "opening", metrics()),
    sample(`scene_${index}`, "progressive", metrics()),
    sample(`scene_${index}`, "settled", frameMetrics),
  ]);
  const report = evaluateRenderQuality(samples);
  const acceptance = report.summary.benchmarkAcceptance;

  assert.equal(report.summary.medianSettledContentAreaRatio, 0.757);
  assert.equal(report.summary.medianSettledForegroundPixelRatio, 0.155);
  assert.equal(report.summary.medianSettledColorPixelRatio, 0.027);
  assert.equal(report.summary.medianSettledLargeComponentCount, 35);
  assert.equal(report.summary.componentMeasuredSettledSamples, 3);
  assert.equal(acceptance.contentSpan.samplesMeetingFloor, 3);
  assert.equal(acceptance.foregroundInk.samplesMeetingFloor, 3);
  assert.equal(acceptance.colorPresence.samplesMeetingFloor, 2);
  assert.equal(acceptance.largeComponents.samplesMeetingFloor, 3);
  assert.equal(acceptance.allTargets.samplesMeetingAllFloors, 2);
  assert.equal(acceptance.allTargets.floorPassRate, 0.666667);
  assert.equal(acceptance.meetsAllAvailableReferenceMedians, false);
});
