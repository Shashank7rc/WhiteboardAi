import type { CompiledVideo } from "./layout";
import { isMeaningfulVisualContent, type RasterFrameMetrics } from "./qualityMetrics";

export type RenderQualityStage = "opening" | "progressive" | "settled";

export type RenderQualitySample = {
  sceneId: string;
  stage: RenderQualityStage;
  fraction: number;
  time: number;
};

export type MeasuredRenderQualitySample = RenderQualitySample & {
  metrics: RasterFrameMetrics;
};

export type RenderQualityIssue = {
  severity: "warning" | "error";
  code:
    | "empty_settled_frame"
    | "delayed_visual_start"
    | "empty_progressive_frame"
    | "underfilled_settled_frame"
    | "overcrowded_settled_frame"
    | "low_color_presence"
    | "settled_span_below_target"
    | "settled_ink_below_target"
    | "settled_color_below_target"
    | "settled_components_below_target"
    | "systemic_low_settled_density"
    | "inconsistent_scene_scale";
  sceneId?: string;
  message: string;
};

export type RenderQualityBenchmarkTarget = {
  warningFloor: number;
  referenceMedian: number | null;
};

export type RenderQualityBenchmarkTargets = {
  source: string;
  contentAreaRatio: RenderQualityBenchmarkTarget;
  foregroundPixelRatio: RenderQualityBenchmarkTarget;
  colorPixelRatio: RenderQualityBenchmarkTarget;
  largeComponentCount: RenderQualityBenchmarkTarget;
};

/**
 * Chalk's versioned editorial guidance for settled whiteboard frames.
 *
 * These are diagnostic targets, not hard render gates. A legitimate focused
 * hero scene can sit below one of them, so the evaluator emits warnings and
 * records acceptance rather than failing ordinary editorial variation.
 */
export const SETTLED_FRAME_EDITORIAL_TARGETS: RenderQualityBenchmarkTargets = {
  source: "chalk-whiteboard-editorial-guidelines-v1",
  contentAreaRatio: { warningFloor: 0.669, referenceMedian: 0.758 },
  // p10, not the absolute minimum: a professional cohort gate expects at least
  // 90% of scenes to clear this value.
  foregroundPixelRatio: { warningFloor: 0.119, referenceMedian: 0.156 },
  colorPixelRatio: { warningFloor: 0.027, referenceMedian: null },
  largeComponentCount: { warningFloor: 25, referenceMedian: 36 },
};

export type RenderQualityMetricAcceptance = {
  measuredSamples: number;
  observedMedian: number;
  samplesMeetingFloor: number;
  floorPassRate: number;
  meetsReferenceMedian: boolean | null;
};

export type RenderQualityBenchmarkAcceptance = {
  contentSpan: RenderQualityMetricAcceptance;
  foregroundInk: RenderQualityMetricAcceptance;
  colorPresence: RenderQualityMetricAcceptance;
  largeComponents: RenderQualityMetricAcceptance;
  allTargets: {
    measuredSamples: number;
    samplesMeetingAllFloors: number;
    floorPassRate: number;
    allMeasuredSamplesMeetFloors: boolean | null;
  };
  meetsAllAvailableReferenceMedians: boolean | null;
};

export type RenderQualityReport = {
  version: 1;
  pass: boolean;
  samples: MeasuredRenderQualitySample[];
  issues: RenderQualityIssue[];
  summary: {
    sceneCount: number;
    sampleCount: number;
    errors: number;
    warnings: number;
    meanSettledContentAreaRatio: number;
    medianSettledContentAreaRatio: number;
    minimumSettledContentAreaRatio: number;
    maximumSettledContentAreaRatio: number;
    medianSettledForegroundPixelRatio: number;
    medianSettledColorPixelRatio: number;
    medianSettledLargeComponentCount: number;
    componentMeasuredSettledSamples: number;
    benchmarkTargets: RenderQualityBenchmarkTargets;
    benchmarkAcceptance: RenderQualityBenchmarkAcceptance;
  };
};

// Raster-density and styling measurements are editorial diagnostics. Only a
// settled frame with no meaningful visual content proves that the encoded media
// would be unusable; layout, clipping, overlap, and text-legibility blockers are
// enforced earlier by compileVideo.
const BLOCKING_RENDER_QUALITY_CODES: ReadonlySet<RenderQualityIssue["code"]> = new Set([
  "empty_settled_frame",
]);

export function blockingRenderQualityIssues(
  report: Pick<RenderQualityReport, "issues">,
): RenderQualityIssue[] {
  return report.issues.filter((issue) => BLOCKING_RENDER_QUALITY_CODES.has(issue.code));
}

const round = (value: number, digits = 6): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const mean = (values: number[]): number =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const position = Math.max(0, Math.min(sorted.length - 1, (sorted.length - 1) * fraction));
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

function metricAcceptance(
  values: number[],
  target: RenderQualityBenchmarkTarget,
): RenderQualityMetricAcceptance {
  const observedMedian = percentile(values, 0.5);
  const samplesMeetingFloor = values.filter((value) => value >= target.warningFloor).length;
  return {
    measuredSamples: values.length,
    observedMedian: round(observedMedian),
    samplesMeetingFloor,
    floorPassRate: round(values.length ? samplesMeetingFloor / values.length : 0),
    meetsReferenceMedian:
      !values.length || target.referenceMedian === null
        ? null
        : observedMedian >= target.referenceMedian,
  };
}

/** Three inexpensive samples that cover introduction, build, and final read. */
export function buildRenderQualitySamples(compiled: CompiledVideo): RenderQualitySample[] {
  return compiled.scenes.flatMap((scene) => {
    const duration = Math.max(0.001, scene.end - scene.start);
    const openingOffset = Math.min(0.9, Math.max(0.3, duration * 0.14));
    const settledInset = Math.min(0.45, Math.max(0.12, duration * 0.07));
    const rows: Array<{ stage: RenderQualityStage; time: number }> = [
      { stage: "opening", time: scene.start + openingOffset },
      { stage: "progressive", time: scene.start + duration * 0.5 },
      { stage: "settled", time: scene.end - settledInset },
    ];
    return rows.map((row) => ({
      sceneId: scene.id,
      stage: row.stage,
      fraction: round((row.time - scene.start) / duration, 3),
      time: round(Math.max(scene.start, Math.min(scene.end - 0.001, row.time)), 3),
    }));
  });
}

export function evaluateRenderQuality(samples: MeasuredRenderQualitySample[]): RenderQualityReport {
  const issues: RenderQualityIssue[] = [];
  const sceneIds = [...new Set(samples.map((sample) => sample.sceneId))];
  for (const sceneId of sceneIds) {
    const sceneSamples = samples.filter((sample) => sample.sceneId === sceneId);
    const opening = sceneSamples.find((sample) => sample.stage === "opening");
    const progressive = sceneSamples.find((sample) => sample.stage === "progressive");
    const settled = sceneSamples.find((sample) => sample.stage === "settled");

    if (opening && !isMeaningfulVisualContent(opening.metrics)) {
      issues.push({
        severity: "warning",
        code: "delayed_visual_start",
        sceneId,
        message: `${sceneId} has no meaningful diagram content by ${opening.time.toFixed(2)}s.`,
      });
    }
    if (progressive && !isMeaningfulVisualContent(progressive.metrics)) {
      issues.push({
        severity: "warning",
        code: "empty_progressive_frame",
        sceneId,
        message: `${sceneId} is still visually empty halfway through the scene.`,
      });
    }
    if (!settled || !isMeaningfulVisualContent(settled.metrics)) {
      issues.push({
        severity: "error",
        code: "empty_settled_frame",
        sceneId,
        message: `${sceneId} has no meaningful settled diagram and must not be encoded.`,
      });
      continue;
    }

    const bounds = settled.metrics.contentBounds!;
    const targets = SETTLED_FRAME_EDITORIAL_TARGETS;
    if (bounds.area < 0.16 || bounds.width < 0.38 || bounds.height < 0.26) {
      issues.push({
        severity: "warning",
        code: "underfilled_settled_frame",
        sceneId,
        message: `${sceneId} leaves excessive unused board space in its settled frame.`,
      });
    }
    if (bounds.area < targets.contentAreaRatio.warningFloor) {
      issues.push({
        severity: "warning",
        code: "settled_span_below_target",
        sceneId,
        message:
          `${sceneId} spans ${(bounds.area * 100).toFixed(1)}% of the content region; ` +
          `the settled-frame editorial target is ${(targets.contentAreaRatio.warningFloor * 100).toFixed(1)}%.`,
      });
    }
    if (settled.metrics.foregroundPixelRatio > 0.22) {
      issues.push({
        severity: "warning",
        code: "overcrowded_settled_frame",
        sceneId,
        message: `${sceneId} has unusually high visual density and may read as cluttered.`,
      });
    }
    if (settled.metrics.foregroundPixelRatio < targets.foregroundPixelRatio.warningFloor) {
      issues.push({
        severity: "warning",
        code: "settled_ink_below_target",
        sceneId,
        message:
          `${sceneId} has ${(settled.metrics.foregroundPixelRatio * 100).toFixed(1)}% foreground ink; ` +
          `the settled-frame editorial target is ${(targets.foregroundPixelRatio.warningFloor * 100).toFixed(1)}%.`,
      });
    }
    if (settled.metrics.foregroundPixelRatio >= 0.01 && settled.metrics.colorPixelRatio < 0.001) {
      issues.push({
        severity: "warning",
        code: "low_color_presence",
        sceneId,
        message: `${sceneId} contains substantial ink but almost no colored visual hierarchy.`,
      });
    }
    if (settled.metrics.colorPixelRatio < targets.colorPixelRatio.warningFloor) {
      issues.push({
        severity: "warning",
        code: "settled_color_below_target",
        sceneId,
        message:
          `${sceneId} has ${(settled.metrics.colorPixelRatio * 100).toFixed(1)}% colored pixels; ` +
          `the settled-frame editorial target is ${(targets.colorPixelRatio.warningFloor * 100).toFixed(1)}%.`,
      });
    }
    if (
      settled.metrics.largeComponentCount !== undefined &&
      settled.metrics.largeComponentCount < targets.largeComponentCount.warningFloor
    ) {
      issues.push({
        severity: "warning",
        code: "settled_components_below_target",
        sceneId,
        message:
          `${sceneId} has ${settled.metrics.largeComponentCount} large visual components; ` +
          `the settled-frame editorial target is ${targets.largeComponentCount.warningFloor}.`,
      });
    }
  }

  const settledSamples = samples.filter((sample) => sample.stage === "settled");
  const settledAreas = settledSamples.map((sample) => sample.metrics.contentBounds?.area ?? 0);
  const settledForeground = settledSamples.map((sample) => sample.metrics.foregroundPixelRatio);
  const settledColor = settledSamples.map((sample) => sample.metrics.colorPixelRatio);
  const settledComponents = settledSamples
    .map((sample) => sample.metrics.largeComponentCount)
    .filter((value): value is number => value !== undefined);
  const positiveAreas = settledAreas.filter((area) => area > 0);
  const minimum = positiveAreas.length ? Math.min(...positiveAreas) : 0;
  const maximum = positiveAreas.length ? Math.max(...positiveAreas) : 0;
  if (positiveAreas.length >= 3 && minimum > 0 && maximum / minimum > 3.4) {
    issues.push({
      severity: "warning",
      code: "inconsistent_scene_scale",
      message: `Settled scene coverage varies by ${(maximum / minimum).toFixed(1)}x across the video.`,
    });
  }

  const contentSpanAcceptance = metricAcceptance(
    settledAreas,
    SETTLED_FRAME_EDITORIAL_TARGETS.contentAreaRatio,
  );
  const foregroundInkAcceptance = metricAcceptance(
    settledForeground,
    SETTLED_FRAME_EDITORIAL_TARGETS.foregroundPixelRatio,
  );
  const colorPresenceAcceptance = metricAcceptance(
    settledColor,
    SETTLED_FRAME_EDITORIAL_TARGETS.colorPixelRatio,
  );
  const largeComponentsAcceptance = metricAcceptance(
    settledComponents,
    SETTLED_FRAME_EDITORIAL_TARGETS.largeComponentCount,
  );
  const allTargetSamples = settledSamples.filter(
    (sample) => sample.metrics.largeComponentCount !== undefined,
  );
  const samplesMeetingAllFloors = allTargetSamples.filter((sample) => {
    const metrics = sample.metrics;
    return (
      (metrics.contentBounds?.area ?? 0) >=
        SETTLED_FRAME_EDITORIAL_TARGETS.contentAreaRatio.warningFloor &&
      metrics.foregroundPixelRatio >=
        SETTLED_FRAME_EDITORIAL_TARGETS.foregroundPixelRatio.warningFloor &&
      metrics.colorPixelRatio >= SETTLED_FRAME_EDITORIAL_TARGETS.colorPixelRatio.warningFloor &&
      metrics.largeComponentCount! >=
        SETTLED_FRAME_EDITORIAL_TARGETS.largeComponentCount.warningFloor
    );
  }).length;
  const referenceMedianResults = [
    contentSpanAcceptance.meetsReferenceMedian,
    foregroundInkAcceptance.meetsReferenceMedian,
    colorPresenceAcceptance.meetsReferenceMedian,
    largeComponentsAcceptance.meetsReferenceMedian,
  ].filter((value): value is boolean => value !== null);
  const benchmarkAcceptance: RenderQualityBenchmarkAcceptance = {
    contentSpan: contentSpanAcceptance,
    foregroundInk: foregroundInkAcceptance,
    colorPresence: colorPresenceAcceptance,
    largeComponents: largeComponentsAcceptance,
    allTargets: {
      measuredSamples: allTargetSamples.length,
      samplesMeetingAllFloors,
      floorPassRate: round(
        allTargetSamples.length ? samplesMeetingAllFloors / allTargetSamples.length : 0,
      ),
      allMeasuredSamplesMeetFloors:
        allTargetSamples.length > 0 ? samplesMeetingAllFloors === allTargetSamples.length : null,
    },
    meetsAllAvailableReferenceMedians:
      referenceMedianResults.length > 0 ? referenceMedianResults.every(Boolean) : null,
  };

  // One intentionally airy hero scene is editorial variation. A consistently
  // sparse video is useful diagnostic information, but density is an aesthetic
  // judgment rather than evidence that the media is invalid. Keep it visible in
  // the quality report without discarding a playable, legible generation.
  if (
    settledForeground.length >= 4 &&
    foregroundInkAcceptance.floorPassRate < 2 / 3 &&
    foregroundInkAcceptance.observedMedian < 0.13
  ) {
    issues.push({
      severity: "warning",
      code: "systemic_low_settled_density",
      message:
        `Video-wide settled foreground density is below Chalk's editorial target: ` +
        `${(foregroundInkAcceptance.floorPassRate * 100).toFixed(1)}% of scenes meet the ` +
        `editorial target and median density is ${foregroundInkAcceptance.observedMedian.toFixed(3)}.`,
    });
  }

  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.length - errors;
  return {
    version: 1,
    pass: errors === 0,
    samples,
    issues,
    summary: {
      sceneCount: sceneIds.length,
      sampleCount: samples.length,
      errors,
      warnings,
      meanSettledContentAreaRatio: round(mean(settledAreas)),
      medianSettledContentAreaRatio: round(percentile(settledAreas, 0.5)),
      minimumSettledContentAreaRatio: round(minimum),
      maximumSettledContentAreaRatio: round(maximum),
      medianSettledForegroundPixelRatio: round(percentile(settledForeground, 0.5)),
      medianSettledColorPixelRatio: round(percentile(settledColor, 0.5)),
      medianSettledLargeComponentCount: round(percentile(settledComponents, 0.5), 3),
      componentMeasuredSettledSamples: settledComponents.length,
      benchmarkTargets: SETTLED_FRAME_EDITORIAL_TARGETS,
      benchmarkAcceptance,
    },
  };
}
