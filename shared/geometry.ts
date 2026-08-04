import { REFERENCE_HEIGHT, geometryTokens, sceneFitTokens, typographyTokens } from "./designTokens";
import type { VisualElement } from "./storyboard";
import { measureTextLines, measuredTextWidth } from "./textMetrics";

export type Box = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type ElementGeometry = {
  layoutBounds: Box;
  inkBounds: Box;
  opticalBounds?: Box;
  labelBounds?: Box;
};

export function expandedBox(box: Box, amount: number): Box {
  return {
    x: box.x - amount,
    y: box.y - amount,
    width: box.width + amount * 2,
    height: box.height + amount * 2,
  };
}

export function boxesOverlap(a: Box, b: Box, padding = 0): boolean {
  return !(
    a.x + a.width + padding <= b.x ||
    b.x + b.width + padding <= a.x ||
    a.y + a.height + padding <= b.y ||
    b.y + b.height + padding <= a.y
  );
}

export function unionBoxes(a: Box, b: Box): Box {
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.width, b.x + b.width);
  const y2 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function unionBoxList(boxes: Box[]): Box | null {
  if (!boxes.length) return null;
  return boxes.slice(1).reduce(unionBoxes, boxes[0]);
}

export function elementBox(element: VisualElement): Box {
  return {
    x: element.x,
    y: element.y,
    width: element.width ?? geometryTokens.defaultElementSize,
    height: element.height ?? geometryTokens.defaultElementSize,
  };
}

export function splitTextLines(text: string, maximum = 4): string[] {
  return text
    .split(/\n|\|/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, maximum);
}

export function elementTextLines(element: VisualElement, maximum = 4): string[] {
  return splitTextLines(element.text ?? element.label ?? "", maximum);
}

export function assetLabelFontSize(element: VisualElement, width: number): number {
  return element.fontSize ?? Math.max(
    typographyTokens.assetLabelMinimum,
    Math.min(
      typographyTokens.assetLabelMaximum,
      Math.round(width * typographyTokens.assetLabelWidthRatio),
    ),
  );
}

export function normalizedOpticalBox(
  box: Box,
  optical: { x: number; y: number; width: number; height: number },
): Box {
  const maximumDimension = Math.max(optical.width, optical.height, 0.001);
  const targetMaximum = Math.min(box.width, box.height) * geometryTokens.opticalFillRatio;
  const width = targetMaximum * (optical.width / maximumDimension);
  const height = targetMaximum * (optical.height / maximumDimension);
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
}

function normalizedOpticalBounds(element: VisualElement, box: Box): Box | undefined {
  const optical = element.resolvedAsset?.opticalBounds;
  if (!optical) return undefined;
  return normalizedOpticalBox(box, optical);
}

export function badgeBounds(element: VisualElement, box: Box): Box | undefined {
  if (!element.badge) return undefined;
  if (element.badge === "no") {
    const radius = Math.max(box.width, box.height) / 2 + 12;
    const stroke = Math.max(6, box.width * 0.07);
    return {
      x: box.x + box.width / 2 - radius - stroke / 2,
      y: box.y + box.height / 2 - radius - stroke / 2,
      width: radius * 2 + stroke,
      height: radius * 2 + stroke,
    };
  }
  if (element.badge === "strike") {
    const stroke = Math.max(5.5, box.width * 0.06);
    return expandedBox(box, 8 + stroke / 2);
  }
  const { radius: badgeRadius, centerX, centerY } = cornerBadgeGeometry(box);
  const radius = badgeRadius * (element.badge === "star" ? 1.12 : 1);
  return {
    x: centerX - radius - 2,
    y: centerY - radius - 2,
    width: radius * 2 + 4,
    height: radius * 2 + 4,
  };
}

/**
 * Geometry shared by badge measurement and rendering.
 *
 * A corner badge is a verdict beside an icon, not a second icon laid over it.
 * Keeping only a small portion inside the asset box leaves the semantic glyph
 * readable while preserving the familiar corner attachment.
 */
export function cornerBadgeGeometry(box: Box): {
  radius: number;
  centerX: number;
  centerY: number;
} {
  const radius = Math.max(14, Math.min(box.width, box.height) * 0.145);
  return {
    radius,
    centerX: box.x + box.width - radius * 0.12,
    centerY: box.y + radius * 0.12,
  };
}

/**
 * Baseline of the first caption line under an icon.
 *
 * A `no` ring and a `strike` slash are drawn OUTSIDE the icon box, so hanging
 * the caption off the box bottom dropped the words straight under the overhang
 * and the red stroke landed across them. The caption clears whatever the badge
 * actually reaches, not what the icon nominally occupies.
 */
export function assetLabelBaselineY(element: VisualElement, box: Box, fontSize: number): number {
  const badge = badgeBounds(element, box);
  const bottom = badge ? Math.max(box.y + box.height, badge.y + badge.height) : box.y + box.height;
  return bottom + fontSize * 0.55 + geometryTokens.assetLabelGap;
}

function connectorBounds(element: VisualElement): Box {
  const x2 = element.x2 ?? element.x + 100;
  const y2 = element.y2 ?? element.y;
  const stroke = element.strokeWidth ?? 6.4;
  const radius = stroke / 2;
  const lineBounds = {
    x: Math.min(element.x, x2) - radius,
    y: Math.min(element.y, y2) - radius,
    width: Math.abs(x2 - element.x) + stroke,
    height: Math.abs(y2 - element.y) + stroke,
  };
  if (element.type === "line") return lineBounds;

  const angle = Math.atan2(y2 - element.y, x2 - element.x);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const points = [[-16, -13], [7, 0], [-16, 13]].map(([x, y]) => ({
    x: x2 + x * cos - y * sin,
    y: y2 + x * sin + y * cos,
  }));
  const left = Math.min(...points.map((point) => point.x)) - radius;
  const top = Math.min(...points.map((point) => point.y)) - radius;
  const right = Math.max(...points.map((point) => point.x)) + radius;
  const bottom = Math.max(...points.map((point) => point.y)) + radius;
  return unionBoxes(lineBounds, { x: left, y: top, width: right - left, height: bottom - top });
}

// ── Bullet lists ────────────────────────────────────────────────────────────
// The composer sizes a list and the renderer draws it, so both go through these
// numbers — a list whose measured box disagrees with its rows either collides
// with its neighbours or leaves a hole in the layout.

export const bulletTokens = {
  fontSize: 30,
  rowHeightRatio: 1.62,
  markGap: 16,
} as const;

/** The box a bullet list occupies when anchored at its top-left. */
export function bulletsBox(element: VisualElement): Box {
  const rows = element.bullets ?? [];
  const fontSize = element.fontSize ?? bulletTokens.fontSize;
  const markWidth = fontSize * 0.84 + bulletTokens.markGap;
  const widest = rows.reduce(
    (maximum, row) => Math.max(maximum, measuredTextWidth(row.text.toUpperCase(), fontSize)),
    0,
  );
  return {
    x: element.x,
    y: element.y,
    width: element.width ?? markWidth + widest,
    height: element.height ?? rows.length * fontSize * bulletTokens.rowHeightRatio,
  };
}

export function visualElementGeometry(element: VisualElement): ElementGeometry {
  if (element.type === "bullets") {
    const bounds = bulletsBox(element);
    return { layoutBounds: bounds, inkBounds: bounds };
  }

  if (element.type === "arrow" || element.type === "line") {
    const bounds = connectorBounds(element);
    return { layoutBounds: bounds, inkBounds: bounds };
  }

  if (element.type === "text") {
    const lines = elementTextLines(element, 3);
    const fontSize = Math.max(typographyTokens.textMinimum, element.fontSize ?? typographyTokens.textMinimum);
    const firstBaselineY = element.y - ((lines.length - 1) * fontSize * 0.58);
    const bounds = measureTextLines(lines, element.x, firstBaselineY, fontSize);
    return { layoutBounds: bounds, inkBounds: bounds };
  }

  const box = elementBox(element);
  let baseInkBounds = box;
  if (element.type === "rect") {
    baseInkBounds = expandedBox(box, (element.strokeWidth ?? 5) / 2);
  } else if (element.type === "pieSlice") {
    baseInkBounds = expandedBox(box, 2.3);
  } else if (element.type === "node") {
    const radius = box.width / 2;
    const stroke = Math.max(2.6, radius * 0.16);
    baseInkBounds = {
      x: box.x - stroke / 2,
      y: box.y + box.height / 2 - radius - stroke / 2,
      width: box.width + stroke,
      height: box.width + stroke,
    };
  }
  const opticalBounds = normalizedOpticalBounds(element, box);
  const badge = badgeBounds(element, box);
  const labelText = element.type === "logo"
    ? element.text ?? element.label ?? "LOGO"
    : element.label?.toUpperCase();
  const label = labelText ? splitTextLines(labelText, 3) : [];
  let labelBounds: Box | undefined;

  if (label.length) {
    const isLogo = element.type === "logo";
    const fontSize = isLogo
      ? Math.max(typographyTokens.logoLabelMinimum, element.fontSize ?? typographyTokens.logoLabelMinimum)
      : assetLabelFontSize(element, box.width);
    const firstBaselineY = isLogo
      ? box.y + box.height + geometryTokens.logoLabelGap
      : assetLabelBaselineY(element, box, fontSize);
    labelBounds = measureTextLines(
      label,
      box.x + box.width / 2,
      firstBaselineY,
      fontSize,
      fontSize * typographyTokens.assetLabelLineHeightRatio,
    );
  }

  const layoutBounds = unionBoxList([baseInkBounds, badge, labelBounds].filter((value): value is Box => Boolean(value))) ?? baseInkBounds;
  const inkBounds = unionBoxList([
    opticalBounds ?? baseInkBounds,
    badge,
    labelBounds,
  ].filter((value): value is Box => Boolean(value))) ?? box;
  return {
    layoutBounds,
    inkBounds,
    opticalBounds,
    labelBounds,
  };
}

export function visualElementBounds(element: VisualElement): Box {
  return visualElementGeometry(element).layoutBounds;
}

export function visualSceneBounds(elements: VisualElement[]): Box | null {
  return unionBoxList(elements.map(visualElementBounds));
}

// ── Scene fit ───────────────────────────────────────────────────────────────
// The renderer applies ONE transform per scene to drop the design canvas into
// the frame. Validation has to predict that exact transform to judge final
// sizes, so both sides go through the helpers below — computing the fit twice
// is how rendered output and diagnostics silently drift apart.

/** The frame band a scene is fitted into (below the title, inside the margins). */
export function sceneFitTarget(width: number, height: number): Box {
  const scale = height / REFERENCE_HEIGHT;
  const marginX = sceneFitTokens.marginX * scale;
  return {
    x: marginX,
    y: sceneFitTokens.marginTop * scale,
    width: width - marginX * 2,
    height: height - (sceneFitTokens.marginTop + sceneFitTokens.marginBottom) * scale,
  };
}

/** Largest icon in the scene, in design px (0 when the scene has no icons). */
export function sceneMaxIconPx(elements: VisualElement[]): number {
  let maximum = 0;
  for (const element of elements) {
    if (element.type !== "asset") continue;
    maximum = Math.max(maximum, element.width ?? 0, element.height ?? 0);
  }
  return maximum;
}

/**
 * Smallest type in the scene, in design px — standalone text AND the captions
 * hanging off icons, since a caption is the first thing to become unreadable.
 */
export function sceneMinTextPx(elements: VisualElement[]): number {
  let minimum = Infinity;
  for (const element of elements) {
    if (element.type === "text") {
      minimum = Math.min(
        minimum,
        Math.max(typographyTokens.textMinimum, element.fontSize ?? typographyTokens.textMinimum),
      );
      continue;
    }
    if (element.type === "logo") {
      minimum = Math.min(
        minimum,
        Math.max(typographyTokens.logoLabelMinimum, element.fontSize ?? typographyTokens.logoLabelMinimum),
      );
      continue;
    }
    if (element.type === "asset" && element.label) {
      minimum = Math.min(minimum, assetLabelFontSize(element, element.width ?? geometryTokens.defaultElementSize));
    }
  }
  return Number.isFinite(minimum) ? minimum : 0;
}

/**
 * The scene's zoom factor. Fills the frame, but never past the point where the
 * biggest icon exceeds the per-scene ceiling — UNLESS the scene's smallest text
 * would land under the legibility floor, which outranks the icon ceiling. `fit`
 * is the hard bound either way: legibility is never bought with clipping.
 */
export function sceneFitScale(
  bounds: Box,
  target: Box,
  frameHeight: number,
  maxIconPx: number,
  minTextPx = 0,
): number {
  if (bounds.width <= 0 || bounds.height <= 0) return 1;
  const frameScale = frameHeight / REFERENCE_HEIGHT;
  const fit = Math.min(target.width / bounds.width, target.height / bounds.height);
  const iconCap =
    maxIconPx > 0
      ? Math.max(1, (sceneFitTokens.maximumIconPx * frameScale) / maxIconPx)
      : sceneFitTokens.maximumScale;
  let scale = Math.max(
    sceneFitTokens.minimumScale,
    Math.min(fit, sceneFitTokens.maximumScale, iconCap),
  );
  if (minTextPx > 0) {
    const legible = (sceneFitTokens.minimumRenderedTextPx * frameScale) / minTextPx;
    if (legible > scale) scale = Math.min(fit, legible);
  }
  // `fit` is the hard ceiling for EVERY other rule, the minimum-scale floor
  // included. Raising an overfull scene back up to the floor is what pushed
  // content under the frame edge: a scene rendered smaller than intended is
  // recoverable, one rendered off the bottom of the frame is not.
  return Math.min(scale, fit);
}

/**
 * How much of the usable band the scene's ink actually COVERS, once fitted.
 *
 * Bounding-box fill is the wrong question. A ladder's diagonal staircase fills
 * its bbox completely while leaving both off-diagonal corners bare; a comparison
 * with content at the top and bottom fills its bbox while the middle is a void.
 * Measured on real output, scenes that read as empty score 12-23% here and scenes
 * that read as designed score 44-100% — a gap wide enough to judge by.
 *
 * Overlapping elements are counted twice, which is deliberate: a scene that piles
 * ink into one spot is not "full", and double-counting keeps this cheap and
 * order-independent.
 */
export function sceneInkCoverage(elements: VisualElement[], target: Box, scale: number): number {
  if (target.width <= 0 || target.height <= 0) return 0;
  const ink = elements.reduce((sum, element) => {
    const bounds = visualElementGeometry(element).inkBounds;
    return sum + bounds.width * bounds.height;
  }, 0);
  return (ink * scale * scale) / (target.width * target.height);
}

/** Union of every element's INK — what a viewer actually sees drawn. */
export function sceneInkBounds(elements: VisualElement[]): Box | null {
  return unionBoxList(elements.map((element) => visualElementGeometry(element).inkBounds));
}

function clampMagnitude(value: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.max(-limit, Math.min(limit, value));
}

/**
 * The design-space point the scene fit centres on the frame.
 *
 * Scale comes from the LAYOUT bounds, because nothing may clip. But a viewer
 * centres on what is DRAWN, and layout bounds include space an element reserves
 * without filling — a tall icon's square box, a caption slot left empty. Centring
 * the raw bbox is what left ladder and flow scenes hugging one corner with a dead
 * half opposite. So the anchor is the ink centre, moved only as far as the slack
 * between the fitted layout and the target allows: never centring at the price of
 * clipping.
 */
export function sceneFitAnchor(
  layout: Box,
  ink: Box | null,
  target: Box,
  scale: number,
): { x: number; y: number } {
  const layoutCx = layout.x + layout.width / 2;
  const layoutCy = layout.y + layout.height / 2;
  if (!ink || ink.width <= 0 || ink.height <= 0) return { x: layoutCx, y: layoutCy };

  const slackX = Math.max(0, (target.width - layout.width * scale) / 2) / Math.max(scale, 0.0001);
  const slackY = Math.max(0, (target.height - layout.height * scale) / 2) / Math.max(scale, 0.0001);
  const inkCx = ink.x + ink.width / 2;
  const inkCy = ink.y + ink.height / 2;
  return {
    x: layoutCx + clampMagnitude(inkCx - layoutCx, slackX),
    y: layoutCy + clampMagnitude(inkCy - layoutCy, slackY),
  };
}

/** Where `bounds` lands in the frame once the scene fit is applied. */
export function sceneFittedBox(
  bounds: Box,
  target: Box,
  scale: number,
  anchor?: { x: number; y: number },
): Box {
  if (!anchor) {
    return {
      x: target.x + (target.width - bounds.width * scale) / 2,
      y: target.y + (target.height - bounds.height * scale) / 2,
      width: bounds.width * scale,
      height: bounds.height * scale,
    };
  }
  // A design point p renders at targetCentre + (p - anchor) * scale.
  return {
    x: target.x + target.width / 2 + (bounds.x - anchor.x) * scale,
    y: target.y + target.height / 2 + (bounds.y - anchor.y) * scale,
    width: bounds.width * scale,
    height: bounds.height * scale,
  };
}
