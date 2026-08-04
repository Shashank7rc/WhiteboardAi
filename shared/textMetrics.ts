import path from "node:path";
import { fileURLToPath } from "node:url";
import * as opentype from "opentype.js";
import { DRAW_FONT_FILE, typographyTokens } from "./designTokens";

export type TextBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type TextMeasurementOptions = {
  letterSpacing?: number;
  strokeWidth?: number;
};

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const fontPath = path.resolve(moduleDir, "..", DRAW_FONT_FILE);
let font: opentype.Font | undefined;
const lineMeasurementCache = new Map<string, TextBox>();

function drawingFont(): opentype.Font {
  font ??= opentype.loadSync(fontPath);
  return font;
}

function finiteBox(box: opentype.BoundingBox): boolean {
  return [box.x1, box.x2, box.y1, box.y2].every(Number.isFinite);
}

/** Measure one Patrick Hand line relative to its SVG baseline. */
export function measureTextLine(
  text: string,
  fontSize: number,
  options: TextMeasurementOptions = {},
): TextBox {
  const value = text || " ";
  const letterSpacing = options.letterSpacing ?? typographyTokens.letterSpacing;
  const strokeWidth = options.strokeWidth ?? fontSize * typographyTokens.strokeRatio;
  const cacheKey = `${fontSize}|${letterSpacing}|${strokeWidth}|${value}`;
  const cached = lineMeasurementCache.get(cacheKey);
  if (cached) return cached;
  const face = drawingFont();
  const advance = face.getAdvanceWidth(value, fontSize, { kerning: true }) +
    Math.max(0, value.length - 1) * letterSpacing;
  const glyphBox = face.getPath(value, 0, 0, fontSize, { kerning: true }).getBoundingBox();
  const strokePad = strokeWidth / 2;

  if (!finiteBox(glyphBox)) {
    const top = -(face.ascender / face.unitsPerEm) * fontSize;
    const bottom = -(face.descender / face.unitsPerEm) * fontSize;
    const measured = {
      x: -advance / 2 - strokePad,
      y: top - strokePad,
      width: advance + strokeWidth,
      height: bottom - top + strokeWidth,
    };
    lineMeasurementCache.set(cacheKey, measured);
    return measured;
  }

  // SVG text-anchor="middle" centers by advance width, not by visible ink.
  const inkLeft = glyphBox.x1 - advance / 2;
  const inkRight = glyphBox.x2 - advance / 2;
  const left = Math.min(-advance / 2, inkLeft) - strokePad;
  const right = Math.max(advance / 2, inkRight) + strokePad;
  const measured = {
    x: left,
    y: glyphBox.y1 - strokePad,
    width: right - left,
    height: glyphBox.y2 - glyphBox.y1 + strokeWidth,
  };
  lineMeasurementCache.set(cacheKey, measured);
  return measured;
}

/** Measure centered SVG tspans whose y values are baselines. */
export function measureTextLines(
  lines: string[],
  x: number,
  firstBaselineY: number,
  fontSize: number,
  lineHeight = fontSize * typographyTokens.lineHeightRatio,
  options: TextMeasurementOptions = {},
): TextBox {
  const measuredLines = (lines.length ? lines : [" "]).map((line, index) => {
    const measured = measureTextLine(line, fontSize, options);
    return {
      x: x + measured.x,
      y: firstBaselineY + index * lineHeight + measured.y,
      width: measured.width,
      height: measured.height,
    };
  });
  const left = Math.min(...measuredLines.map((box) => box.x));
  const top = Math.min(...measuredLines.map((box) => box.y));
  const right = Math.max(...measuredLines.map((box) => box.x + box.width));
  const bottom = Math.max(...measuredLines.map((box) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function measuredTextWidth(text: string, fontSize: number): number {
  return measureTextLine(text, fontSize).width;
}
