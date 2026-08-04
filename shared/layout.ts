import type { FlatBeat, SceneComposition, Storyboard, VisualElement } from "./storyboard";
import { flattenBeats } from "./storyboard";
import { REFERENCE_HEIGHT, sceneFitTokens } from "./designTokens";
import type { Timepoint } from "./ssml";
import {
  assetLabelFontSize as richAssetLabelFontSize,
  boxesOverlap,
  elementBox,
  expandedBox as expanded,
  sceneFitAnchor,
  sceneFitScale,
  sceneInkBounds,
  sceneInkCoverage,
  sceneFitTarget,
  sceneFittedBox,
  sceneMaxIconPx,
  sceneMinTextPx,
  unionBoxes,
  visualElementBounds as richElementBounds,
  type Box,
} from "./geometry";
import type {
  LayoutDiagnostic,
  ResolvedTimeline,
  ResolvedTimelineElement,
  TimelineBox,
} from "./timeline";
import { spatialIssues } from "./spatialLayout";
import { analyzeCompositionQuality } from "./compositionQuality";
import { choreographBeatElements, motionQualityIssues, motionTokens } from "./motion";

export type RenderOptions = {
  width: number;
  height: number;
  fps: number;
  background?: "plain" | "grid";
};

/**
 * Rich-layout failures that can be recovered by replacing only the affected
 * scene with the bounded simple-card layout. Keep the diagnostic emitters and
 * the production recovery policy on these shared constants so a new error is
 * never degraded accidentally.
 */
export const RICH_LAYOUT_ERROR_CODES = Object.freeze({
  sceneBelowFrame: "rich_scene_below_frame",
  sceneClippedAfterFit: "rich_scene_clipped_after_fit",
  sceneTextIllegible: "rich_scene_text_illegible",
  elementOverlap: "rich_element_overlap",
  connectorObstruction: "rich_connector_obstruction",
  containerCollision: "rich_container_collision",
  decorationOverlap: "rich_decoration_overlap",
} as const);

export type RichLayoutErrorCode =
  (typeof RICH_LAYOUT_ERROR_CODES)[keyof typeof RICH_LAYOUT_ERROR_CODES];

const degradableRichLayoutCodes = new Set<string>(Object.values(RICH_LAYOUT_ERROR_CODES));

export function isRichLayoutErrorCode(code: string): code is RichLayoutErrorCode {
  return degradableRichLayoutCodes.has(code);
}

export type { Box } from "./geometry";

export type CompiledBeat = FlatBeat & {
  start: number;
  end: number;
  box: Box;
  renderBounds: Box;
  labelLines: string[];
};

export type CompiledScene = {
  id: string;
  title: string;
  composition: SceneComposition;
  start: number;
  end: number;
  beats: CompiledBeat[];
};

export type CompiledVideo = {
  width: number;
  height: number;
  fps: number;
  duration: number;
  title: string;
  background: "plain" | "grid";
  scenes: CompiledScene[];
  beats: CompiledBeat[];
  timeline: ResolvedTimeline;
  layoutDiagnostics: LayoutDiagnostic[];
};

const SAFE_X = 78;
const TITLE_Y = 72;
const VISUAL_Y = 165;
const TITLE_SAFE_BOTTOM = 132;
const BOTTOM_SAFE_MARGIN = 72;
const LABEL_FONT_SIZE = 28;
const LABEL_LINE_HEIGHT = 31;
const LABEL_GAP = 28;

function wrapLabel(label: string, maxChars: number): string[] {
  const words = label.toUpperCase().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const rawWord of words) {
    const word = rawWord.length > maxChars ? `${rawWord.slice(0, Math.max(1, maxChars - 3))}...` : rawWord;
    const next = line ? `${line} ${word}` : word;
    if (next.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines.slice(0, 2);
}

function labelBounds(box: Box, lines: string[]): Box {
  const maxChars = Math.max(1, ...lines.map((line) => line.length));
  const estimatedWidth = Math.min(box.width + 84, maxChars * 14);
  const firstBaseline = box.y + box.height + LABEL_GAP - (lines.length - 1) * (LABEL_LINE_HEIGHT / 2);
  const top = firstBaseline - LABEL_FONT_SIZE;
  const height = LABEL_FONT_SIZE + Math.max(0, lines.length - 1) * LABEL_LINE_HEIGHT + 8;
  return {
    x: box.x + box.width / 2 - estimatedWidth / 2,
    y: top,
    width: estimatedWidth,
    height,
  };
}

function renderedBounds(box: Box, lines: string[]): Box {
  return unionBoxes(box, labelBounds(box, lines));
}

function richSafeArea(options: RenderOptions): Box {
  return {
    x: SAFE_X,
    y: TITLE_SAFE_BOTTOM,
    width: options.width - SAFE_X * 2,
    height: options.height - TITLE_SAFE_BOTTOM - BOTTOM_SAFE_MARGIN,
  };
}

function boxWithinArea(box: Box, area: Box): boolean {
  return (
    box.x >= area.x &&
    box.y >= area.y &&
    box.x + box.width <= area.x + area.width &&
    box.y + box.height <= area.y + area.height
  );
}

function shiftBox(box: Box, dx: number, dy: number): Box {
  return {
    ...box,
    x: box.x + dx,
    y: box.y + dy,
  };
}

function shiftCompiledBeat(beat: CompiledBeat, dx: number, dy: number): CompiledBeat {
  const box = shiftBox(beat.box, dx, dy);
  return {
    ...beat,
    box,
    renderBounds: renderedBounds(box, beat.labelLines),
  };
}

function repairCompiledBeatSafeArea(
  beat: CompiledBeat,
  area: Box,
): { beat: CompiledBeat; moved: boolean; before: Box; after: Box } {
  const before = beat.renderBounds;
  let dx = 0;
  let dy = 0;
  if (before.x < area.x) {
    dx = area.x - before.x;
  }
  if (before.x + before.width + dx > area.x + area.width) {
    dx = area.x + area.width - (before.x + before.width);
  }
  if (before.y < area.y) {
    dy = area.y - before.y;
  }
  if (before.y + before.height + dy > area.y + area.height) {
    dy = area.y + area.height - (before.y + before.height);
  }

  if (dx === 0 && dy === 0) {
    return { beat, moved: false, before, after: before };
  }

  const shifted = shiftCompiledBeat(beat, dx, dy);
  return { beat: shifted, moved: true, before, after: shifted.renderBounds };
}

function repairCompiledBeatCollision(
  beat: CompiledBeat,
  placed: CompiledBeat[],
  area: Box,
): { beat: CompiledBeat; moved: boolean; before: Box; after: Box } {
  let current = beat;
  const before = beat.renderBounds;
  let moved = false;

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const currentBounds = expanded(current.renderBounds, 8);
    const overlap = placed.find((placedBeat) => boxesOverlap(currentBounds, expanded(placedBeat.renderBounds, 8)));
    if (!overlap) break;

    const overlapBounds = expanded(overlap.renderBounds, 8);
    const candidates = [
      { dx: 0, dy: overlapBounds.y + overlapBounds.height - currentBounds.y + 26 },
      { dx: 0, dy: overlapBounds.y - (currentBounds.y + currentBounds.height) - 26 },
      { dx: overlapBounds.x + overlapBounds.width - currentBounds.x + 26, dy: 0 },
      { dx: overlapBounds.x - (currentBounds.x + currentBounds.width) - 26, dy: 0 },
    ];

    const candidate = candidates
      .map((shift) => {
        const shifted = shiftCompiledBeat(current, shift.dx, shift.dy);
        return { shift, shifted };
      })
      .find((entry) => boxWithinArea(expanded(entry.shifted.renderBounds, 8), area));

    if (!candidate) break;
    current = candidate.shifted;
    moved = true;
  }

  return { beat: current, moved, before, after: current.renderBounds };
}

function repairCompiledSceneBeats(
  sceneId: string,
  beats: CompiledBeat[],
  options: RenderOptions,
  diagnostics: LayoutDiagnostic[],
): CompiledBeat[] {
  const area = richSafeArea(options);
  const repaired: CompiledBeat[] = [];

  for (const beat of beats) {
    let current = beat;
    const safeRepair = repairCompiledBeatSafeArea(current, area);
    current = safeRepair.beat;
    if (safeRepair.moved) {
      diagnostics.push({
        severity: "warning",
        code: "beat_visual_out_of_bounds_repaired",
        message: "Moved beat visual back inside the safe render area.",
        sceneId,
        beatId: beat.id,
        before: safeRepair.before,
        after: safeRepair.after,
      });
    }

    const collisionRepair = repairCompiledBeatCollision(current, repaired, area);
    current = collisionRepair.beat;
    if (collisionRepair.moved) {
      diagnostics.push({
        severity: "warning",
        code: "beat_visual_collision_repaired",
        message: "Moved beat visual to reduce overlap with an earlier beat visual.",
        sceneId,
        beatId: beat.id,
        before: collisionRepair.before,
        after: collisionRepair.after,
      });
    }

    repaired.push(current);
  }

  return repaired;
}

function resolveRichElementLayouts(
  storyboard: Storyboard,
  options: RenderOptions,
): { storyboard: Storyboard; diagnostics: LayoutDiagnostic[] } {
  // Rich scene-graph elements live in a local design canvas. The renderer applies
  // one scene-level fit transform, so validation measures that exact transform
  // without moving individual icons away from their routed connectors.
  const diagnostics: LayoutDiagnostic[] = [];
  const target: Box = sceneFitTarget(options.width, options.height);
  const relationWords =
    /\b(?:becomes?|blocks?|collides?|connects?|converts?|flows?|moves?|passes?|returns?|scatters?|sends?|splits?|turns? into)\b/i;

  for (const scene of storyboard.scenes) {
    const elements = scene.beats.flatMap((beat) => beat.elements ?? []);
    if (!elements.length) continue;
    const elementBounds = elements.map(richElementBounds).filter((box): box is Box => box !== null);
    if (!elementBounds.length) continue;
    const bounds = elementBounds.slice(1).reduce(unionBoxes, elementBounds[0]);
    // Predict the renderer's transform through the SAME helper it uses, so a
    // size judged here is the size that actually reaches the screen.
    const scale = sceneFitScale(
      bounds,
      target,
      options.height,
      sceneMaxIconPx(elements),
      sceneMinTextPx(elements),
    );
    // Predict the SAME transform the renderer applies, ink anchor included —
    // computing the fit twice is how diagnostics and output silently drift apart.
    const anchor = sceneFitAnchor(bounds, sceneInkBounds(elements), target, scale);
    const fitted: Box = sceneFittedBox(bounds, target, scale, anchor);

    // The frame itself, not just the composition band: the band has margins, but
    // what actually breaks a video is ink rendered past the edge of the picture.
    const frame: Box = { x: 0, y: 0, width: options.width, height: options.height };
    const overshootBottom = fitted.y + fitted.height - (frame.y + frame.height);
    if (overshootBottom > 1) {
      diagnostics.push({
        severity: "error",
        code: RICH_LAYOUT_ERROR_CODES.sceneBelowFrame,
        message:
          `Scene content extends ${Math.round(overshootBottom)}px below the bottom of the frame. ` +
          `Reduce the node or zone count — the scene is taller than the board.`,
        sceneId: scene.id,
        after: fitted,
      });
    }

    if (!boxWithinArea(fitted, expanded(target, 1))) {
      diagnostics.push({
        severity: "error",
        code: RICH_LAYOUT_ERROR_CODES.sceneClippedAfterFit,
        message: "Scene content cannot fit inside the render area without clipping.",
        sceneId: scene.id,
        after: fitted,
      });
    }

    const assets = elements.filter((element) => element.type === "asset" || element.type === "logo");
    for (const element of assets) {
      const finalSize = Math.min(element.width ?? 120, element.height ?? 120) * scale;
      if (finalSize < 90 * (options.height / 1080)) {
        diagnostics.push({
          severity: "warning",
          code: "rich_asset_too_small",
          message: `Asset renders at only ${Math.round(finalSize)}px.`,
          sceneId: scene.id,
          elementId: element.id,
        });
      }
      if (element.label) {
        const finalFont = richAssetLabelFontSize(element, element.width ?? 120) * scale;
        if (finalFont < 22 * (options.height / 1080)) {
          diagnostics.push({
            severity: "warning",
            code: "rich_label_too_small",
            message: `Asset label renders at only ${Math.round(finalFont)}px.`,
            sceneId: scene.id,
            elementId: element.id,
          });
        }
      }
    }

    // The fit transform will hold type at the legibility floor whenever it has
    // room. When it CAN'T — the scene only fits by shrinking past the floor —
    // no renderer tweak saves it: the scene is carrying too much. Raise it as an
    // error so the repair pass rebuilds it with fewer nodes or zones.
    const minTextPx = sceneMinTextPx(elements);
    const renderedTextPx = minTextPx * scale;
    const legibilityFloor = sceneFitTokens.minimumRenderedTextPx * (options.height / REFERENCE_HEIGHT);
    if (minTextPx > 0 && renderedTextPx < legibilityFloor - 0.5) {
      diagnostics.push({
        severity: "error",
        code: RICH_LAYOUT_ERROR_CODES.sceneTextIllegible,
        message:
          `Scene is too crowded to keep type readable: smallest text renders at ` +
          `${Math.round(renderedTextPx)}px (floor ${Math.round(legibilityFloor)}px). ` +
          `Reduce the node or zone count.`,
        sceneId: scene.id,
        after: fitted,
      });
    }

    // How much of the frame is COVERED, not how big the bounding box is. A ladder
    // fills its bbox with a diagonal and leaves both corners bare; a comparison
    // fills its bbox with content at the top and bottom and a void between. Both
    // read as unfinished and neither trips a bbox test.
    //
    // Gated on TWO content objects: a `hero` scene is one big object and an
    // `annotate` scene is one object with labels — both score as low as a genuinely
    // empty scene and both are correct as designed.
    const contentCount = elements.filter(
      (element) => element.type === "asset" || element.type === "logo" || element.type === "bullets",
    ).length;
    const inkCoverage = sceneInkCoverage(elements, target, scale);
    if (contentCount >= 2 && inkCoverage < sceneFitTokens.minimumInkCoverage) {
      diagnostics.push({
        severity: "warning",
        code: "rich_scene_sparse",
        message:
          `Scene ink covers only ${Math.round(inkCoverage * 100)}% of the frame ` +
          `(floor ${Math.round(sceneFitTokens.minimumInkCoverage * 100)}%). It will read as unfinished.`,
        sceneId: scene.id,
        after: fitted,
      });
    }

    if (assets.length >= 3 && fitted.width / target.width < 0.45) {
      diagnostics.push({
        severity: "warning",
        code: "rich_scene_underfilled",
        message: "Multi-object scene uses less than 45% of the available width.",
        sceneId: scene.id,
        after: fitted,
      });
    }

    const compositionQuality = analyzeCompositionQuality(elements, bounds);
    const fittedAreaRatio = (fitted.width * fitted.height) / Math.max(1, target.width * target.height);
    if (assets.length >= 2 && fittedAreaRatio < 0.18) {
      diagnostics.push({
        severity: "warning",
        code: "rich_scene_low_occupancy",
        message: `Scene content occupies only ${Math.round(fittedAreaRatio * 100)}% of the available diagram area.`,
        sceneId: scene.id,
        after: fitted,
      });
    }
    if (compositionQuality.maximumSameTierSizeRatio > 1.25) {
      diagnostics.push({
        severity: "warning",
        code: "rich_hierarchy_inconsistent",
        message: "Elements in the same hierarchy tier use inconsistent sizes.",
        sceneId: scene.id,
      });
    }

    for (const issue of spatialIssues(elements, { minimumGap: 8, connectorClearance: 14 })) {
      const code: RichLayoutErrorCode = issue.code === "element_overlap"
        ? RICH_LAYOUT_ERROR_CODES.elementOverlap
        : issue.code === "connector_obstruction"
          ? RICH_LAYOUT_ERROR_CODES.connectorObstruction
          : issue.code === "container_collision"
            ? RICH_LAYOUT_ERROR_CODES.containerCollision
            : RICH_LAYOUT_ERROR_CODES.decorationOverlap;
      diagnostics.push({
        // A structural intersection is deterministic, not an editorial taste.
        // Shipping it and hoping raster-density metrics notice is what allowed
        // the Collection overlap through. Repair or simplify the scene instead.
        severity: "error",
        code,
        message: issue.code === "element_overlap"
          ? `Elements ${issue.elementId} and ${issue.otherElementId} overlap after spatial repair.`
          : issue.code === "connector_obstruction"
            ? `Connector ${issue.elementId} crosses ${issue.otherElementId} after routing.`
            : issue.code === "container_collision"
              ? `Container ${issue.elementId} intersects ${issue.otherElementId}.`
              : `Decoration ${issue.elementId} overlaps ${issue.otherElementId}.`,
        sceneId: scene.id,
        elementId: issue.elementId,
        after: issue.bounds,
      });
    }

    const narration = scene.beats.map((beat) => beat.narration).join(" ");
    const connectorCount = elements.filter(
      (element) => element.type === "arrow" || element.type === "line",
    ).length;
    if (assets.length >= 2 && connectorCount === 0 && relationWords.test(narration)) {
      diagnostics.push({
        severity: "warning",
        code: "rich_relation_without_connector",
        message: "Narration describes a relationship, but the diagram has no connector.",
        sceneId: scene.id,
      });
    }
  }

  return { storyboard, diagnostics };
}

function fitBoxIntoSafeArea(box: Box, lines: string[], options: RenderOptions): Box {
  const bottomSafe = options.height - BOTTOM_SAFE_MARGIN;
  let adjusted = { ...box };
  let bounds = renderedBounds(adjusted, lines);
  if (bounds.y < TITLE_SAFE_BOTTOM) {
    adjusted.y += TITLE_SAFE_BOTTOM - bounds.y;
  }
  bounds = renderedBounds(adjusted, lines);
  if (bounds.y + bounds.height > bottomSafe) {
    adjusted.y -= bounds.y + bounds.height - bottomSafe;
  }
  return adjusted;
}

function visualSize(beat: FlatBeat, scale = 1): { width: number; height: number } {
  const isSquare = beat.visual.shape === "square";
  return {
    width: Math.round((isSquare ? 212 : 278) * scale),
    height: Math.round((isSquare ? 212 : 196) * scale),
  };
}

function boxAt(beat: FlatBeat, centerX: number, centerY: number, scale = 1): Box {
  const { width, height } = visualSize(beat, scale);
  const x = centerX - width / 2;
  const y = centerY - height / 2;
  return { x, y, width, height };
}

type LayoutSlot = {
  x: number;
  y: number;
  scale?: number;
};

function baseSlots(options: RenderOptions): Record<string, LayoutSlot> {
  const center = options.width / 2;
  const left = SAFE_X + 238;
  const right = options.width - SAFE_X - 238;
  const midLeft = SAFE_X + 312;
  const midRight = options.width - SAFE_X - 312;
  return {
    left: { x: left, y: 365 },
    center: { x: center, y: 365 },
    right: { x: right, y: 365 },
    top: { x: center, y: 245, scale: 0.94 },
    bottom: { x: center, y: 485, scale: 0.84 },
    leftTop: { x: midLeft, y: 275, scale: 0.92 },
    rightTop: { x: midRight, y: 275, scale: 0.92 },
    leftMid: { x: midLeft, y: 420, scale: 0.96 },
    rightMid: { x: midRight, y: 420, scale: 0.96 },
    leftBottom: { x: midLeft, y: 485, scale: 0.84 },
    rightBottom: { x: midRight, y: 485, scale: 0.84 },
    stackTop: { x: center - 260, y: 235, scale: 0.82 },
    stackMiddle: { x: center, y: 360, scale: 0.86 },
    stackBottom: { x: center + 260, y: 485, scale: 0.82 },
    scatterOne: { x: SAFE_X + 292, y: 270, scale: 0.9 },
    scatterTwo: { x: options.width - SAFE_X - 300, y: 345, scale: 0.9 },
    scatterThree: { x: center - 80, y: 485, scale: 0.84 },
  };
}

function compositionSlots(composition: SceneComposition, options: RenderOptions): LayoutSlot[] {
  const slots = baseSlots(options);
  switch (composition) {
    case "hub":
      return [
        { x: options.width / 2, y: 300, scale: 1.02 },
        { x: SAFE_X + 250, y: 425, scale: 0.92 },
        { x: options.width - SAFE_X - 250, y: 425, scale: 0.92 },
      ];
    case "branch":
      return [slots.left, { ...slots.rightTop, y: 235, scale: 0.86 }, slots.rightBottom];
    case "cycle":
      return [slots.top, slots.rightMid, slots.leftMid];
    case "compare":
      return [slots.leftTop, slots.rightTop, slots.bottom];
    case "balance":
      return [slots.leftMid, { x: options.width / 2, y: 250, scale: 0.88 }, slots.rightMid];
    case "stack":
      return [slots.stackTop, slots.stackMiddle, slots.stackBottom];
    case "scatter":
      return [slots.scatterOne, slots.scatterTwo, slots.scatterThree];
    case "equation":
      return [
        { x: SAFE_X + 222, y: 365 },
        slots.center,
        { x: options.width - SAFE_X - 222, y: 365 },
      ];
    case "flow":
    default:
      return [slots.left, slots.center, slots.right];
  }
}

function fallbackGridSlots(count: number, options: RenderOptions): LayoutSlot[] {
  const cols = Math.min(3, Math.max(1, count));
  const rows = Math.ceil(count / cols);
  const xGap = (options.width - SAFE_X * 2) / cols;
  const yTop = rows > 1 ? 245 : 365;
  const yGap = rows > 1 ? 225 : 0;
  return Array.from({ length: count }, (_, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    return {
      x: SAFE_X + xGap * col + xGap / 2,
      y: yTop + row * yGap,
      scale: rows > 1 ? 0.82 : 1,
    };
  });
}

function layoutSceneBeats(
  composition: SceneComposition,
  beats: FlatBeat[],
  options: RenderOptions,
): Box[] {
  const template = compositionSlots(composition, options);
  const slots = beats.length <= template.length ? template : fallbackGridSlots(beats.length, options);
  return beats.map((beat, index) => {
    const slot = slots[index] ?? slots.at(-1) ?? { x: options.width / 2, y: 365 };
    return boxAt(beat, slot.x, slot.y, slot.scale ?? 1);
  });
}

function toTimelineBox(box: Box): TimelineBox {
  return {
    x: box.x,
    y: box.y,
    width: box.width,
    height: box.height,
  };
}

function resolvedElementFromRichElement(
  element: VisualElement,
  beat: CompiledBeat,
  scene: CompiledScene,
  z: number,
): ResolvedTimelineElement {
  const bounds = richElementBounds(element) ?? elementBox(element);
  const x2 = element.x2 ?? element.x + 100;
  const y2 = element.y2 ?? element.y;
  const isLine = element.type === "arrow" || element.type === "line";
  return {
    id: element.id,
    kind: element.type,
    assetKey: element.assetKey,
    text: element.text,
    label: element.label,
    box: toTimelineBox(isLine ? bounds : elementBox(element)),
    line: isLine
      ? {
          x1: element.x,
          y1: element.y,
          x2,
          y2,
        }
      : undefined,
    fill: element.fill,
    fontSize: element.fontSize,
    motion: element.motion,
    motionDuration: element.motionDuration,
    start: beat.start + (element.delay ?? 0),
    end: scene.end,
    z,
    sourceBeatId: beat.id,
  };
}

function resolvedElementFromBeatVisual(
  beat: CompiledBeat,
  scene: CompiledScene,
  z: number,
): ResolvedTimelineElement {
  return {
    id: `el_primary_${beat.id.replace(/^beat_/, "")}`,
    kind: "asset",
    assetKey: beat.visual.assetKey,
    label: beat.visual.label,
    box: toTimelineBox(beat.box),
    fill: beat.visual.fill,
    start: beat.start,
    end: scene.end,
    z,
    sourceBeatId: beat.id,
  };
}

function buildResolvedTimeline(
  input: {
    width: number;
    height: number;
    fps: number;
    duration: number;
    title: string;
    scenes: CompiledScene[];
  },
  diagnostics: LayoutDiagnostic[],
): ResolvedTimeline {
  return {
    version: 1,
    width: input.width,
    height: input.height,
    fps: input.fps,
    duration: input.duration,
    title: input.title,
    diagnostics,
    scenes: input.scenes.map((scene) => {
      const richMode = scene.beats.some((beat) => (beat.elements?.length ?? 0) > 0);
      return {
        id: scene.id,
        title: scene.title,
        composition: scene.composition,
        start: scene.start,
        end: scene.end,
        diagnostics: diagnostics.filter((diagnostic) => diagnostic.sceneId === scene.id),
        beats: scene.beats.map((beat) => ({
          id: beat.id,
          narration: beat.narration,
          start: beat.start,
          end: beat.end,
          elements: richMode
            ? (beat.elements ?? []).map((element, index) =>
                resolvedElementFromRichElement(element, beat, scene, beat.beatIndex * 100 + index),
              )
            : [resolvedElementFromBeatVisual(beat, scene, beat.beatIndex * 100)],
        })),
      };
    }),
  };
}

export type CompileOptions = {
  /**
   * Collect layout errors instead of throwing on them.
   *
   * The render path must never draw a scene that failed validation, so by default
   * an error diagnostic aborts the compile. But the REPAIR pass compiles a
   * storyboard precisely to find out what is wrong with it — for that caller a
   * broken scene is the input, not an exception. Without this, the pass built to
   * fix bad scenes was killed by the first bad scene it met.
   */
  tolerateLayoutErrors?: boolean;
};

export function compileVideo(
  storyboard: Storyboard,
  timepoints: Timepoint[],
  audioDurationSeconds: number,
  options: RenderOptions,
  compileOptions: CompileOptions = {},
): CompiledVideo {
  if (!Number.isFinite(audioDurationSeconds) || audioDurationSeconds <= 0) {
    throw new Error(`Audio duration must be positive, received ${audioDurationSeconds}`);
  }
  const duration = audioDurationSeconds;
  const resolvedLayout = resolveRichElementLayouts(storyboard, options);
  const resolvedStoryboard = resolvedLayout.storyboard;
  const pointMap = new Map(timepoints.map((point) => [point.markName, point.timeSeconds]));
  const flat = flattenBeats(resolvedStoryboard);
  const boxesByBeatId = new Map<string, Box>();
  for (const scene of resolvedStoryboard.scenes) {
    const sceneBeats = flat.filter((beat) => beat.sceneId === scene.id);
    const boxes = layoutSceneBeats(scene.composition, sceneBeats, options);
    sceneBeats.forEach((beat, index) => boxesByBeatId.set(beat.id, boxes[index]));
  }

  let compiledBeats: CompiledBeat[] = flat.map((beat, index) => {
    const rawStart = pointMap.get(beat.id) ?? (index / Math.max(1, flat.length)) * duration;
    const start = Math.max(0, Math.min(duration, rawStart));
    const next = flat[index + 1];
    const rawEnd =
      next !== undefined
        ? pointMap.get(next.id) ?? Math.min(duration, start + 4)
        : duration;
    const end = Math.max(start, Math.min(duration, rawEnd));
    const initialBox = boxesByBeatId.get(beat.id) ?? boxAt(beat, options.width / 2, 365);
    const labelLines = wrapLabel(beat.visual.label, Math.max(8, Math.floor(initialBox.width / 16)));
    const box = fitBoxIntoSafeArea(initialBox, labelLines, options);
    // Resolve each element's reveal step to an absolute offset from its narration
    // mark, so sub-elements appear in time with the words instead of a fixed stagger.
    const cueResolvedElements = beat.elements?.map((element) => {
      const step = element.revealStep ?? 0;
      const stepTime = pointMap.get(`${beat.id}__r${step}`);
      if (stepTime === undefined) return element;
      return { ...element, delay: Math.max(0, stepTime - start) + (element.delay ?? 0) };
    });
    const elements = cueResolvedElements
      ? choreographBeatElements(cueResolvedElements, {
          beatDuration: Math.max(1.4, end - start),
          isSceneOpening: beat.beatIndex === 0,
          // On the beat that closes a scene, every reveal must land early enough
          // to leave the finished diagram on screen before the cut. `end` here is
          // already the next scene's first narration mark, so it IS the cut.
          ...(next === undefined || next.sceneId !== beat.sceneId
            ? {
                settleDeadline: Math.max(
                  motionTokens.minimumEntranceDuration,
                  Math.max(1.4, end - start) - motionTokens.sceneSettleHold,
                ),
              }
            : {}),
        })
      : undefined;
    return {
      ...beat,
      elements,
      start,
      end: Math.min(duration, Math.max(start + 1.4, end)),
      box,
      renderBounds: renderedBounds(box, labelLines),
      labelLines,
    };
  });

  // A scene whose final reveal cannot land before the cut, even after the settle
  // pass compressed everything it is allowed to. Not a rendering fault: the beat
  // is carrying more reveals than its narration has room for, which is something
  // only a redesign can fix.
  compiledBeats.forEach((beat, index) => {
    const next = compiledBeats[index + 1];
    const closesScene = next === undefined || next.sceneId !== beat.sceneId;
    if (!closesScene || !beat.elements?.length) return;
    const span = Math.max(1.4, beat.end - beat.start);
    const latestFinish = Math.max(
      ...beat.elements.map((element) => (element.delay ?? 0) + (element.motionDuration ?? 0.3)),
    );
    const hold = span - latestFinish;
    if (hold < motionTokens.sceneSettleHold - 0.05) {
      resolvedLayout.diagnostics.push({
        severity: "warning",
        code: "rich_scene_cut_before_settle",
        message:
          `Scene cuts ${hold.toFixed(2)}s after its last reveal lands ` +
          `(target ${motionTokens.sceneSettleHold.toFixed(1)}s). The closing beat carries too many reveals.`,
        sceneId: beat.sceneId,
        beatId: beat.id,
      });
    }
  });

  for (const beat of compiledBeats) {
    for (const issue of motionQualityIssues(beat.elements ?? [], Math.max(1.4, beat.end - beat.start))) {
      resolvedLayout.diagnostics.push({
        severity: "warning",
        code: issue.code,
        message: issue.message,
        sceneId: beat.sceneId,
        beatId: beat.id,
        elementId: issue.elementId,
      });
    }
  }

  for (const scene of resolvedStoryboard.scenes) {
    const sceneBeats = compiledBeats.filter((beat) => beat.sceneId === scene.id);
    if (!sceneBeats.some((beat) => (beat.elements?.length ?? 0) > 0)) {
      const repaired = repairCompiledSceneBeats(scene.id, sceneBeats, options, resolvedLayout.diagnostics);
      const repairedById = new Map(repaired.map((beat) => [beat.id, beat]));
      compiledBeats = compiledBeats.map((beat) => repairedById.get(beat.id) ?? beat);
    }
  }

  for (const scene of resolvedStoryboard.scenes) {
    const sceneBeats = compiledBeats.filter((beat) => beat.sceneId === scene.id);
    if (sceneBeats.some((beat) => (beat.elements?.length ?? 0) > 0)) {
      const sceneDiagnostics = resolvedLayout.diagnostics.filter((diagnostic) => diagnostic.sceneId === scene.id);
      const errors = sceneDiagnostics.filter((diagnostic) => diagnostic.severity === "error");
      if (errors.length && !compileOptions.tolerateLayoutErrors) {
        // Name the codes: "validation failed" alone gives no way to tell an
        // illegible scene from one that runs off the frame.
        throw new Error(
          `Rich layout validation failed in ${scene.id}: ${errors.map((e) => e.code).join(", ")}`,
        );
      }
      continue;
    }
    const boxes = sceneBeats
      .map((beat) => expanded(beat.renderBounds, 8));
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i];
      const bottomSafe = options.height - BOTTOM_SAFE_MARGIN;
      if (
        box.x < SAFE_X ||
        box.x + box.width > options.width - SAFE_X ||
        box.y < TITLE_SAFE_BOTTOM ||
        box.y + box.height > bottomSafe
      ) {
        resolvedLayout.diagnostics.push({
          severity: "error",
          code: "beat_visual_safe_area_violation",
          message: `Beat visual ${i + 1} still violates the safe render area after repair.`,
          sceneId: scene.id,
          beatId: sceneBeats[i]?.id,
          after: box,
        });
      }
      for (let j = i + 1; j < boxes.length; j += 1) {
        if (boxesOverlap(boxes[i], boxes[j])) {
          resolvedLayout.diagnostics.push({
            severity: "error",
            code: "beat_visual_collision",
            message: `Beat visual ${i + 1} still overlaps visual ${j + 1} after repair.`,
            sceneId: scene.id,
            beatId: sceneBeats[i]?.id,
            after: boxes[i],
          });
        }
      }
    }
  }

  const scenes: CompiledScene[] = resolvedStoryboard.scenes.map((scene) => {
    const beats = compiledBeats.filter((beat) => beat.sceneId === scene.id);
    const start = beats[0]?.start ?? 0;
    const end = beats.at(-1)?.end ?? start + 1;
    return {
      id: scene.id,
      title: scene.title.toUpperCase(),
      composition: scene.composition,
      start,
      end,
      beats,
    };
  });

  const timeline = buildResolvedTimeline(
    {
      width: options.width,
      height: options.height,
      fps: options.fps,
      duration,
      title: resolvedStoryboard.title,
      scenes,
    },
    resolvedLayout.diagnostics,
  );

  return {
    width: options.width,
    height: options.height,
    fps: options.fps,
    duration,
    title: resolvedStoryboard.title,
    background: options.background ?? "plain",
    scenes,
    beats: compiledBeats,
    timeline,
    layoutDiagnostics: resolvedLayout.diagnostics,
  };
}

export function currentSceneAt(compiled: CompiledVideo, time: number): CompiledScene {
  return (
    compiled.scenes.find((scene) => time >= scene.start && time < scene.end) ??
    compiled.scenes.filter((scene) => time >= scene.start).at(-1) ??
    compiled.scenes[0]
  );
}

export function currentBeatAt(scene: CompiledScene, time: number): CompiledBeat {
  return (
    scene.beats.find((beat) => time >= beat.start && time < beat.end) ??
    scene.beats.filter((beat) => beat.start <= time).at(-1) ??
    scene.beats[0]
  );
}

export const layoutConstants = {
  safeX: SAFE_X,
  titleY: TITLE_Y,
  visualY: VISUAL_Y,
  titleSafeBottom: TITLE_SAFE_BOTTOM,
  bottomSafeMargin: BOTTOM_SAFE_MARGIN,
  labelFontSize: LABEL_FONT_SIZE,
  labelLineHeight: LABEL_LINE_HEIGHT,
  labelGap: LABEL_GAP,
};
