import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyzeRasterFrame,
  buildSceneRanges,
  isMeaningfulVisualContent,
  progressiveSampleTimes,
  summarizeFrameMetrics,
} from "../shared/qualityMetrics";

function solidFrame(width: number, height: number, value: number): Uint8Array {
  return new Uint8Array(width * height * 3).fill(value);
}

function paintRect(
  frame: Uint8Array,
  width: number,
  x: number,
  y: number,
  rectWidth: number,
  rectHeight: number,
  color: [number, number, number],
): void {
  for (let py = y; py < y + rectHeight; py += 1) {
    for (let px = x; px < x + rectWidth; px += 1) {
      const index = (py * width + px) * 3;
      frame[index] = color[0];
      frame[index + 1] = color[1];
      frame[index + 2] = color[2];
    }
  }
}

test("raster metrics ignore a light grey paper grid and title band", () => {
  const width = 100;
  const height = 60;
  const frame = solidFrame(width, height, 255);
  for (let x = 0; x < width; x += 10) paintRect(frame, width, x, 0, 1, height, [231, 231, 231]);
  paintRect(frame, width, 20, 2, 60, 5, [20, 20, 20]); // title: outside content band

  const metrics = analyzeRasterFrame(frame, width, height);
  assert.equal(metrics.foregroundPixelRatio, 0);
  assert.equal(metrics.contentBounds, null);
});

test("raster metrics measure content bounds, color, and large components", () => {
  const width = 100;
  const height = 60;
  const frame = solidFrame(width, height, 255);
  paintRect(frame, width, 10, 15, 20, 20, [20, 20, 20]);
  paintRect(frame, width, 65, 30, 18, 15, [77, 163, 255]);

  const metrics = analyzeRasterFrame(frame, width, height, {
    contentLeftRatio: 0,
    contentRightRatio: 1,
    contentTopRatio: 0,
    contentBottomRatio: 1,
    includeComponents: true,
  });
  assert.equal(metrics.largeComponentCount, 2);
  assert.ok((metrics.contentBounds?.width ?? 0) > 0.7);
  assert.ok((metrics.contentBounds?.height ?? 0) >= 0.5);
  assert.ok(metrics.colorPixelRatio > 0);
  assert.equal(isMeaningfulVisualContent(metrics), true);
});

test("scene ranges reject noisy cuts and produce progressive samples", () => {
  const scenes = buildSceneRanges(30, [0.2, 8, 9, 20, 29], 3);
  assert.deepEqual(scenes.map((scene) => [scene.start, scene.end]), [[0, 8], [8, 20], [20, 30]]);
  const samples = progressiveSampleTimes(scenes, [0.25, 0.75]);
  assert.deepEqual(samples.map((sample) => sample.time), [2, 6, 11, 17, 22.5, 27.5]);
});

test("frame summaries are deterministic", () => {
  const blank = analyzeRasterFrame(solidFrame(40, 30, 255), 40, 30);
  const filledFrame = solidFrame(40, 30, 255);
  paintRect(filledFrame, 40, 5, 8, 30, 18, [10, 10, 10]);
  const filled = analyzeRasterFrame(filledFrame, 40, 30, {
    contentLeftRatio: 0,
    contentRightRatio: 1,
    contentTopRatio: 0,
    contentBottomRatio: 1,
  });
  const summary = summarizeFrameMetrics([blank, filled]);
  assert.equal(summary.frameCount, 2);
  assert.ok(summary.meanContentAreaRatio > 0);
  assert.ok(summary.p90ContentAreaRatio >= summary.p10ContentAreaRatio);
});
