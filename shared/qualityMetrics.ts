export type NormalizedBox = {
  x: number;
  y: number;
  width: number;
  height: number;
  area: number;
};

export type RasterFrameMetrics = {
  foregroundPixelRatio: number;
  darkPixelRatio: number;
  colorPixelRatio: number;
  contentBounds: NormalizedBox | null;
  largeComponentCount?: number;
  medianComponentAreaRatio?: number;
  componentAreaCv?: number;
};

export type FrameMetricSummary = {
  frameCount: number;
  meanForegroundPixelRatio: number;
  meanDarkPixelRatio: number;
  meanColorPixelRatio: number;
  meanContentWidthRatio: number;
  meanContentHeightRatio: number;
  meanContentAreaRatio: number;
  p10ContentAreaRatio: number;
  p90ContentAreaRatio: number;
};

export type SceneRange = {
  index: number;
  start: number;
  end: number;
  duration: number;
};

export type FrameAnalysisOptions = {
  contentTopRatio?: number;
  contentBottomRatio?: number;
  contentLeftRatio?: number;
  contentRightRatio?: number;
  includeComponents?: boolean;
  minComponentPixels?: number;
};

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

function coefficientOfVariation(values: number[]): number {
  if (values.length < 2) return 0;
  const average = mean(values);
  if (average <= 0) return 0;
  const variance = mean(values.map((value) => (value - average) ** 2));
  return Math.sqrt(variance) / average;
}

function foregroundPixel(r: number, g: number, b: number): { foreground: boolean; dark: boolean; color: boolean } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;

  // Chalk's paper grid is a low-chroma ~230 grey. Excluding it while retaining
  // black strokes and saturated fills makes the same metric work on both the
  // grid and plain whiteboard backgrounds.
  const foreground = luminance < 190 || (chroma >= 28 && luminance < 247);
  return {
    foreground,
    dark: foreground && luminance < 105,
    color: foreground && chroma >= 34 && luminance >= 45,
  };
}

function componentAreas(mask: Uint8Array, width: number, height: number, minPixels: number): number[] {
  const visited = new Uint8Array(mask.length);
  const areas: number[] = [];
  const queue = new Int32Array(mask.length);

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    let head = 0;
    let tail = 0;
    let area = 0;
    queue[tail++] = start;
    visited[start] = 1;

    while (head < tail) {
      const point = queue[head++];
      area += 1;
      const x = point % width;
      const y = (point - x) / width;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const next = ny * width + nx;
          if (!mask[next] || visited[next]) continue;
          visited[next] = 1;
          queue[tail++] = next;
        }
      }
    }

    if (area >= minPixels) areas.push(area);
  }

  return areas;
}

export function analyzeRasterFrame(
  rgb: Uint8Array,
  width: number,
  height: number,
  options: FrameAnalysisOptions = {},
): RasterFrameMetrics {
  if (rgb.length < width * height * 3) {
    throw new Error(`RGB buffer is too small for ${width}x${height}`);
  }

  const left = Math.max(0, Math.floor(width * (options.contentLeftRatio ?? 0.02)));
  const right = Math.min(width, Math.ceil(width * (options.contentRightRatio ?? 0.98)));
  const top = Math.max(0, Math.floor(height * (options.contentTopRatio ?? 0.14)));
  const bottom = Math.min(height, Math.ceil(height * (options.contentBottomRatio ?? 0.96)));
  const regionWidth = Math.max(1, right - left);
  const regionHeight = Math.max(1, bottom - top);
  const regionPixels = regionWidth * regionHeight;
  const mask = options.includeComponents ? new Uint8Array(regionPixels) : undefined;

  let foreground = 0;
  let dark = 0;
  let color = 0;
  let minX = right;
  let minY = bottom;
  let maxX = -1;
  let maxY = -1;

  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      const index = (y * width + x) * 3;
      const classified = foregroundPixel(rgb[index], rgb[index + 1], rgb[index + 2]);
      if (!classified.foreground) continue;
      foreground += 1;
      if (classified.dark) dark += 1;
      if (classified.color) color += 1;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      if (mask) mask[(y - top) * regionWidth + (x - left)] = 1;
    }
  }

  const contentBounds = maxX >= minX && maxY >= minY
    ? {
        x: round((minX - left) / regionWidth),
        y: round((minY - top) / regionHeight),
        width: round((maxX - minX + 1) / regionWidth),
        height: round((maxY - minY + 1) / regionHeight),
        area: round(((maxX - minX + 1) * (maxY - minY + 1)) / regionPixels),
      }
    : null;

  const result: RasterFrameMetrics = {
    foregroundPixelRatio: round(foreground / regionPixels),
    darkPixelRatio: round(dark / regionPixels),
    colorPixelRatio: round(color / regionPixels),
    contentBounds,
  };

  if (mask) {
    const areas = componentAreas(mask, regionWidth, regionHeight, options.minComponentPixels ?? 10);
    result.largeComponentCount = areas.length;
    result.medianComponentAreaRatio = round(percentile(areas, 0.5) / regionPixels);
    result.componentAreaCv = round(coefficientOfVariation(areas));
  }

  return result;
}

export function summarizeFrameMetrics(frames: RasterFrameMetrics[]): FrameMetricSummary {
  const contentAreas = frames.map((frame) => frame.contentBounds?.area ?? 0);
  return {
    frameCount: frames.length,
    meanForegroundPixelRatio: round(mean(frames.map((frame) => frame.foregroundPixelRatio))),
    meanDarkPixelRatio: round(mean(frames.map((frame) => frame.darkPixelRatio))),
    meanColorPixelRatio: round(mean(frames.map((frame) => frame.colorPixelRatio))),
    meanContentWidthRatio: round(mean(frames.map((frame) => frame.contentBounds?.width ?? 0))),
    meanContentHeightRatio: round(mean(frames.map((frame) => frame.contentBounds?.height ?? 0))),
    meanContentAreaRatio: round(mean(contentAreas)),
    p10ContentAreaRatio: round(percentile(contentAreas, 0.1)),
    p90ContentAreaRatio: round(percentile(contentAreas, 0.9)),
  };
}

export function isMeaningfulVisualContent(metrics: RasterFrameMetrics): boolean {
  return metrics.foregroundPixelRatio >= 0.0015 && (metrics.contentBounds?.area ?? 0) >= 0.012;
}

export function buildSceneRanges(duration: number, cuts: number[], minimumSceneSeconds = 3): SceneRange[] {
  if (!(duration > 0)) throw new Error(`Video duration must be positive, received ${duration}`);
  const accepted: number[] = [];
  for (const value of [...cuts].sort((a, b) => a - b)) {
    if (!Number.isFinite(value) || value <= minimumSceneSeconds || value >= duration - minimumSceneSeconds) continue;
    const previous = accepted.at(-1) ?? 0;
    if (value - previous < minimumSceneSeconds) continue;
    accepted.push(value);
  }

  const boundaries = [0, ...accepted, duration];
  return boundaries.slice(0, -1).map((start, index) => {
    const end = boundaries[index + 1];
    return { index, start: round(start, 3), end: round(end, 3), duration: round(end - start, 3) };
  });
}

export function progressiveSampleTimes(
  scenes: SceneRange[],
  fractions: number[] = [0.15, 0.4, 0.7, 0.98],
): { sceneIndex: number; fraction: number; time: number }[] {
  return scenes.flatMap((scene) =>
    fractions.map((fraction) => {
      const clamped = Math.max(0, Math.min(0.999, fraction));
      // Board-reset transitions often begin a few frames before the next scene
      // cut. Keep the settled sample far enough inside the scene to capture the
      // completed diagram instead of the first clearing frame.
      const safeEnd = scene.end - Math.min(0.75, scene.duration * 0.08);
      return {
        sceneIndex: scene.index,
        fraction: round(clamped, 3),
        time: round(Math.min(scene.start + scene.duration * clamped, safeEnd), 3),
      };
    }),
  );
}
