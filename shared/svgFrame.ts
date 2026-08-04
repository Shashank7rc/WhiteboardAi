import type { CompiledBeat, CompiledScene, CompiledVideo } from "./layout";
import { currentSceneAt } from "./layout";
import type { VisualElement } from "./storyboard";
import { renderSvgAsset } from "./svgAssets";
import { resolveSceneIcons } from "./iconResolver";
import { renderOpenMojiEntry, type OpenMojiAssetResolution } from "./openMojiAssets";
import { DRAW_FONT_FAMILY, REFERENCE_HEIGHT, toneToken, typographyTokens } from "./designTokens";
import {
  assetLabelBaselineY,
  bulletTokens,
  cornerBadgeGeometry,
  assetLabelFontSize as richAssetLabelFontSize,
  elementBox,
  sceneFitScale,
  sceneFitTarget,
  sceneMaxIconPx,
  sceneFitAnchor,
  sceneInkBounds,
  sceneMinTextPx,
  splitTextLines,
  visualSceneBounds,
  type Box,
} from "./geometry";
import { inferredMotionKind, motionDurationForElement } from "./motion";
import { measureTextLines } from "./textMetrics";

type IconMap = Map<string, OpenMojiAssetResolution | null>;

// The board colour. Anything that has to punch a hole through what is behind it
// (a connector-label chip) fills with this so it reads as part of the page.
const PAGE_BACKGROUND = "#fbfbfa";


// The title's drawn metrics. Anything measuring the title must use these or it
// under-reports its width badly at length.
const TITLE_LETTER_SPACING = 2;
const TITLE_STROKE_RATIO = 0.062;

// Bullet-row metrics come from the shared tokens so a list's measured box and
// its drawn rows can never disagree.
const BULLET_FONT_SIZE = bulletTokens.fontSize;
const BULLET_ROW_RATIO = bulletTokens.rowHeightRatio;
const BULLET_GAP = bulletTokens.markGap;

const DRAW_FONT = DRAW_FONT_FAMILY;
const LABEL_FONT_SIZE = 28;
const LABEL_LINE_HEIGHT = 31;
const LABEL_GAP = 28;

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function easeOut(value: number): number {
  const t = clamp(value);
  return 1 - Math.pow(1 - t, 3);
}

function textLines(
  lines: string[],
  x: number,
  y: number,
  fontSize: number,
  lineHeight: number,
  attrs = "",
  ink = "#121212",
): string {
  const tspans = lines
    .map((line, index) => `<tspan x="${x}" y="${y + index * lineHeight}">${esc(line)}</tspan>`)
    .join("");
  const stroke = (fontSize * 0.05).toFixed(2);
  return `<text font-family="${DRAW_FONT}" font-size="${fontSize}" font-weight="900" letter-spacing="0.5" text-anchor="middle" fill="${ink}" stroke="${ink}" stroke-width="${stroke}" paint-order="stroke" stroke-linejoin="round" ${attrs}>${tspans}</text>`;
}

function boxCenter(box: Box): { x: number; y: number } {
  return {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
}

function iconFootprint(box: Box): Box {
  const size = Math.min(box.width, box.height);
  return {
    x: box.x + (box.width - size) / 2,
    y: box.y + (box.height - size) / 2,
    width: size,
    height: size,
  };
}

function edgePoint(box: Box, toward: { x: number; y: number }, pad = 20): { x: number; y: number } {
  const center = boxCenter(box);
  const dx = toward.x - center.x || 0.001;
  const dy = toward.y - center.y || 0.001;
  const sx = (box.width / 2 + pad) / Math.abs(dx);
  const sy = (box.height / 2 + pad) / Math.abs(dy);
  const scale = Math.min(sx, sy);
  return {
    x: center.x + dx * scale,
    y: center.y + dy * scale,
  };
}

function connector(
  from: Box,
  to: Box,
  progress: number,
  style: "arrow" | "line" | "dashed" = "arrow",
): string {
  const drawProgress = clamp((progress - 0.08) / 0.92);
  if (drawProgress <= 0) return "";
  const fromIcon = iconFootprint(from);
  const toIcon = iconFootprint(to);
  const fromCenter = boxCenter(fromIcon);
  const toCenter = boxCenter(toIcon);
  const start = edgePoint(fromIcon, toCenter, 18);
  const end = edgePoint(toIcon, fromCenter, 18);
  const visibleProgress = easeOut(drawProgress);
  const visibleEndX = start.x + (end.x - start.x) * visibleProgress;
  const visibleEndY = start.y + (end.y - start.y) * visibleProgress;
  const angle = (Math.atan2(end.y - start.y, end.x - start.x) * 180) / Math.PI;
  const headVisible = style === "arrow" ? clamp((drawProgress - 0.84) / 0.16) : 0;
  const dash = style === "dashed" ? `stroke-dasharray="10 12"` : "";
  return `
    <line x1="${start.x}" y1="${start.y}" x2="${visibleEndX}" y2="${visibleEndY}" stroke="#111" stroke-width="5.4" stroke-linecap="round" ${dash} />
    <g opacity="${headVisible}">
      <path d="M -14 -12 L 6 0 L -14 12" transform="translate(${end.x} ${end.y}) rotate(${angle})" fill="none" stroke="#111" stroke-width="5.4" stroke-linecap="round" stroke-linejoin="round" />
    </g>`;
}

function sceneConnectors(scene: CompiledScene, time: number): string {
  const beats = scene.beats;
  const connect = (
    fromIndex: number,
    toIndex: number,
    style: "arrow" | "line" | "dashed" = "arrow",
    delay = 0,
  ): string => {
    const from = beats[fromIndex];
    const to = beats[toIndex];
    if (!from || !to || time < from.start) return "";
    const triggerTime = toIndex <= fromIndex ? from.start + delay : to.start + delay;
    if (time < triggerTime) return "";
    return connector(from.box, to.box, clamp((time - triggerTime) / 0.52), style);
  };

  if (beats.length < 2) return "";

  switch (scene.composition) {
    case "hub":
      return "";
    case "branch":
      return [connect(0, 1), connect(0, 2)].join("");
    case "cycle":
      return [connect(0, 1), connect(1, 2), connect(2, 0, "arrow", 0.3)].join("");
    case "compare":
      return [connect(0, 2, "line"), connect(1, 2, "line")].join("");
    case "scatter":
      return [connect(0, 1, "dashed"), connect(1, 2, "dashed")].join("");
    case "equation":
      return "";
    case "flow":
    case "balance":
    case "stack":
    default:
      return beats
        .slice(1)
        .map((_, index) => connect(index, index + 1))
        .join("");
  }
}

function compositionBackdrop(scene: CompiledScene, time: number, width: number): string {
  const opacity = clamp((time - scene.start) / 0.45) * 0.78;
  const centerX = width / 2;
  const beatOne = scene.beats[0];
  const beatTwo = scene.beats[1];
  const beatThree = scene.beats[2];

  switch (scene.composition) {
    case "compare":
      return `
        <line x1="${centerX}" y1="178" x2="${centerX}" y2="548" stroke="#e0e5e8" stroke-width="3" stroke-dasharray="12 14" opacity="${opacity}" />
        <text x="${centerX}" y="295" font-family="${DRAW_FONT}" font-size="38" font-weight="900" text-anchor="middle" fill="#202124" opacity="${opacity * 0.55}">VS</text>`;
    case "balance":
      return `
        <g opacity="${opacity * 0.5}" stroke="#111" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round" fill="none">
          <path d="M ${centerX} 318 V 535 M ${centerX - 310} 405 H ${centerX + 310}" />
          <path d="M ${centerX - 250} 405 L ${centerX - 295} 480 H ${centerX - 205} Z" />
          <path d="M ${centerX + 250} 405 L ${centerX + 205} 480 H ${centerX + 295} Z" />
        </g>`;
    case "cycle":
      return `
        <path d="M ${centerX - 255} 404 C ${centerX - 205} 178 ${centerX + 205} 178 ${centerX + 255} 404 C ${centerX + 210} 565 ${centerX - 210} 565 ${centerX - 255} 404 Z" fill="none" stroke="#e7ddd1" stroke-width="5" stroke-linecap="round" stroke-dasharray="14 16" opacity="${opacity * 0.62}" />`;
    case "hub":
      if (!beatOne) return "";
      return `
        <circle cx="${boxCenter(beatOne.box).x}" cy="${boxCenter(beatOne.box).y}" r="${Math.max(beatOne.box.width, beatOne.box.height) / 2 + 34}" fill="none" stroke="#e7ebef" stroke-width="5" opacity="${opacity}" />`;
    case "stack":
      if (!beatOne || !beatThree) return "";
      return `
        <path d="M ${boxCenter(beatOne.box).x - 72} ${boxCenter(beatOne.box).y + 88} C ${centerX - 10} 340 ${boxCenter(beatThree.box).x + 74} ${boxCenter(beatThree.box).y - 88} ${boxCenter(beatThree.box).x + 95} ${boxCenter(beatThree.box).y - 58}" fill="none" stroke="#e2e8ee" stroke-width="12" stroke-linecap="round" opacity="${opacity * 0.82}" />`;
    case "scatter":
      return `
        <g opacity="${opacity * 0.4}" fill="#111">
          <circle cx="${centerX - 165}" cy="300" r="5" />
          <circle cx="${centerX + 200}" cy="250" r="4" />
          <circle cx="${centerX + 85}" cy="488" r="6" />
          <circle cx="${centerX - 295}" cy="456" r="4" />
        </g>`;
    case "equation":
      if (!beatOne || !beatTwo || !beatThree) return "";
      return `
        <g font-family="${DRAW_FONT}" font-weight="900" text-anchor="middle" fill="#111">
          <text x="${(boxCenter(beatOne.box).x + boxCenter(beatTwo.box).x) / 2}" y="382" font-size="52" opacity="${time >= beatTwo.start ? opacity : 0}">+</text>
          <text x="${(boxCenter(beatTwo.box).x + boxCenter(beatThree.box).x) / 2}" y="382" font-size="52" opacity="${time >= beatThree.start ? opacity : 0}">=</text>
        </g>`;
    case "branch":
    case "flow":
    default:
      return "";
  }
}

function assetVisual(beat: CompiledBeat, time: number, seed: number): string {
  const { box } = beat;
  const revealDelay = beat.beatIndex === 0 ? 0 : 0.18;
  const local = time - beat.start - revealDelay;
  const outlineProgress = easeOut(local / 0.35);
  const fillProgress = easeOut((local - 0.25) / 0.55);
  const labelOpacity = clamp((local - 0.65) / 0.25);
  const fill = beat.visual.fill ?? "#4da3ff";
  const clipId = `asset_clip_${beat.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const labelCenterX = box.x + box.width / 2;
  const labelCenterY = box.y + box.height + LABEL_GAP - (beat.labelLines.length - 1) * (LABEL_LINE_HEIGHT / 2);
  const center = boxCenter(box);
  const pop = 0.965 + easeOut(local / 0.42) * 0.035;
  const haloOpacity = local > 0 ? clamp((0.7 - Math.abs(local - 0.35)) / 0.7) * 0.16 : 0;

  return `
    <g transform="translate(${center.x} ${center.y}) scale(${pop}) translate(${-center.x} ${-center.y})">
      <rect x="${box.x - 14}" y="${box.y - 14}" width="${box.width + 28}" height="${box.height + 28}" rx="28" fill="${fill}" opacity="${haloOpacity}" />
      ${renderSvgAsset({
        key: beat.visual.assetKey,
        label: beat.visual.label,
        box,
        color: fill,
        progress: fillProgress,
        opacity: outlineProgress,
        seed,
        clipId,
      })}
    </g>
    ${textLines(beat.labelLines, labelCenterX, labelCenterY, LABEL_FONT_SIZE, LABEL_LINE_HEIGHT, `opacity="${labelOpacity}"`)}
  `;
}

function elementTextLines(text: string): string[] {
  return splitTextLines(text, 3);
}

// Captions support the icon — they must never visually outweigh it (the icon is
// the star, like the reference explainers). Smaller than the old 28-36 band.
function richSceneBounds(beats: CompiledBeat[]): Box | null {
  return visualSceneBounds(beats.flatMap((beat) => beat.elements ?? []));
}

function sceneElements(beats: CompiledBeat[]): VisualElement[] {
  return beats.flatMap((beat) => beat.elements ?? []);
}

function richSceneTransform(
  bounds: Box | null,
  compiled: CompiledVideo,
  maxIconPx = 0,
  minTextPx = 0,
  ink: Box | null = null,
): string {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return "";

  // FILL THE FRAME, but never at the cost of readable type — sceneFitScale owns
  // that trade, and shared/layout.ts predicts sizes through the same helper.
  const target = sceneFitTarget(compiled.width, compiled.height);
  const scale = sceneFitScale(bounds, target, compiled.height, maxIconPx, minTextPx);
  const targetCx = target.x + target.width / 2;
  const targetCy = target.y + target.height / 2;
  // Centre on what is DRAWN, not on the box the layout reserved — see
  // sceneFitAnchor. Falls back to the bbox centre when there is no slack.
  const anchor = sceneFitAnchor(bounds, ink, target, scale);

  return `translate(${targetCx} ${targetCy}) scale(${scale}) translate(${-anchor.x} ${-anchor.y})`;
}

function richArrow(element: VisualElement, progress: number): string {
  const x2 = element.x2 ?? element.x + 100;
  const y2 = element.y2 ?? element.y;
  const draw = easeOut(progress);
  const visibleX = element.x + (x2 - element.x) * draw;
  const visibleY = element.y + (y2 - element.y) * draw;
  const angle = (Math.atan2(y2 - element.y, x2 - element.x) * 180) / Math.PI;
  const head = element.type === "arrow" ? clamp((draw - 0.78) / 0.22) : 0;
  const sw = element.strokeWidth ?? 6.4;
  // A toned connector says what KIND of relationship this is: the failure path
  // is red and dashed, so a viewer can trace "what goes wrong" without reading
  // a single label. Untoned connectors stay the ordinary black pen stroke.
  const token = toneToken(element.tone);
  const stroke = token?.edge ?? "#111";
  const dash = element.tone === "bad" ? ` stroke-dasharray="${(sw * 2.1).toFixed(1)} ${(sw * 1.5).toFixed(1)}"` : "";
  return `
    <line x1="${element.x}" y1="${element.y}" x2="${visibleX}" y2="${visibleY}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"${dash} />
    <g opacity="${head}">
      <path d="M -16 -13 L 7 0 L -16 13" transform="translate(${x2} ${y2}) rotate(${angle})" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" />
    </g>`;
}

// Judgment overlay drawn on top of an icon: a corner badge (check / x / star) or
// a full-icon negation (no = red prohibition ring + slash, strike = red diagonal).
function badgeOverlay(
  badge: NonNullable<VisualElement["badge"]>,
  box: Box,
  local: number,
  duration: number,
): string {
  const p = easeOut(clamp((local - duration * 0.7) / Math.max(0.18, duration * 0.3)));
  if (p <= 0) return "";
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  if (badge === "no") {
    const r = Math.max(box.width, box.height) / 2 + 12;
    const sw = Math.max(6, box.width * 0.07);
    const d = r * 0.707;
    return `<g opacity="${p}">
      <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#d64545" stroke-width="${sw.toFixed(1)}"/>
      <line x1="${cx - d}" y1="${cy - d}" x2="${cx + d}" y2="${cy + d}" stroke="#d64545" stroke-width="${sw.toFixed(1)}" stroke-linecap="round"/>
    </g>`;
  }
  if (badge === "strike") {
    const sw = Math.max(5.5, box.width * 0.06);
    return `<g opacity="${p}">
      <line x1="${box.x - 8}" y1="${box.y - 8}" x2="${box.x + box.width + 8}" y2="${box.y + box.height + 8}" stroke="#d64545" stroke-width="${sw.toFixed(1)}" stroke-linecap="round"/>
    </g>`;
  }
  // Corner badges: a filled circle (or star) at the icon's top-right.
  const { radius: r, centerX: bx, centerY: by } = cornerBadgeGeometry(box);
  const pop = 0.6 + 0.4 * p;
  if (badge === "star") {
    const pts: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const ang = (-90 + i * 36) * (Math.PI / 180);
      const rad = i % 2 === 0 ? r * 1.12 : r * 0.48;
      pts.push(`${(Math.cos(ang) * rad).toFixed(1)},${(Math.sin(ang) * rad).toFixed(1)}`);
    }
    return `<g transform="translate(${bx} ${by}) scale(${pop})" opacity="${p}">
      <polygon points="${pts.join(" ")}" fill="#f5b942" stroke="#111" stroke-width="3.4" stroke-linejoin="round"/>
    </g>`;
  }
  const fill = badge === "check" ? "#3aa655" : "#d64545";
  const glyph =
    badge === "check"
      ? `<path d="M ${-r * 0.42} ${r * 0.02} L ${-r * 0.08} ${r * 0.36} L ${r * 0.46} ${-r * 0.34}" fill="none" stroke="#fff" stroke-width="${(r * 0.26).toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<g stroke="#fff" stroke-width="${(r * 0.26).toFixed(1)}" stroke-linecap="round"><line x1="${-r * 0.34}" y1="${-r * 0.34}" x2="${r * 0.34}" y2="${r * 0.34}"/><line x1="${r * 0.34}" y1="${-r * 0.34}" x2="${-r * 0.34}" y2="${r * 0.34}"/></g>`;
  return `<g transform="translate(${bx} ${by}) scale(${pop})" opacity="${p}">
    <circle r="${r}" fill="${fill}" stroke="#111" stroke-width="3.4"/>
    ${glyph}
  </g>`;
}

// Hand-placed rectangle: colored spectrum band, card/container border, etc.
// Draw the complete outline as one continuous stroke, then wash in the fill.
// A hard horizontal clip used to leave three-sided brackets and chopped fills
// during the reveal, which looked like broken geometry rather than pen motion.
function richRect(element: VisualElement, _beat: CompiledBeat, local: number, duration: number): string {
  const box = elementBox(element);
  const p = easeOut(clamp(local / duration));
  if (p <= 0) return "";
  const sw = element.strokeWidth ?? 5;
  const fill = element.fill ?? "none";
  const outline = easeOut(clamp(p / 0.78));
  const fillOpacity = fill === "none" ? 0 : clamp((p - 0.28) / 0.72);
  return `
    ${fill !== "none"
      ? `<rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="14" fill="${fill}" opacity="${fillOpacity.toFixed(3)}"/>`
      : ""}
    <rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="14"
      fill="none" stroke="#111" stroke-width="${sw}" stroke-linecap="round"
      pathLength="1" stroke-dasharray="1" stroke-dashoffset="${(1 - outline).toFixed(4)}"/>`;
}

// One slice of a composition pie: sweeps open from its start angle. Angles are
// degrees with 0 at 12 o'clock, clockwise.
function richPie(element: VisualElement, local: number, duration: number): string {
  const box = elementBox(element);
  const p = easeOut(clamp(local / duration));
  if (p <= 0) return "";
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const r = box.width / 2;
  const a1 = element.a1 ?? 0;
  const a2 = element.a2 ?? 120;
  const sweep = (a2 - a1) * p;
  const end = a1 + sweep;
  const toPt = (deg: number) => {
    const rad = ((deg - 90) * Math.PI) / 180;
    return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
  };
  const s = toPt(a1);
  const e = toPt(end);
  const largeArc = sweep > 180 ? 1 : 0;
  return `<path d="M ${cx} ${cy} L ${s.x.toFixed(1)} ${s.y.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${e.x.toFixed(1)} ${e.y.toFixed(1)} Z" fill="${element.fill ?? "#4da3ff"}" stroke="#111" stroke-width="4.6" stroke-linejoin="round"/>`;
}

function richNode(element: VisualElement, beat: CompiledBeat, time: number, duration: number): string {
  const box = elementBox(element);
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const r = box.width / 2;
  const local = time - beat.start - (element.delay ?? 0);
  if (local <= 0) return "";
  const p = easeOut(clamp(local / duration));
  const opacity = clamp(local / 0.2);
  const fill = element.fill ?? "#4da3ff";
  const scale = 0.55 + 0.45 * p;
  const sw = Math.max(2.6, r * 0.16);
  return `<g transform="translate(${cx} ${cy}) scale(${scale})" opacity="${opacity}"><circle r="${r}" fill="${fill}" stroke="#111" stroke-width="${sw.toFixed(1)}"/></g>`;
}

/**
 * A short stacked list — "✓ consistent schema / ✗ missing fields".
 *
 * Rows are LEFT-aligned, unlike every other text in the frame: a list whose
 * marks do not line up vertically stops reading as a list. Each row lands in
 * turn so the list builds rather than appearing whole.
 */
function richBullets(element: VisualElement, local: number, duration: number): string {
  const rows = element.bullets ?? [];
  if (!rows.length) return "";
  const fontSize = element.fontSize ?? BULLET_FONT_SIZE;
  const rowHeight = fontSize * BULLET_ROW_RATIO;
  const markRadius = fontSize * 0.42;
  const textX = element.x + markRadius * 2 + BULLET_GAP;
  const stroke = (fontSize * 0.05).toFixed(2);

  return rows
    .map((row, index) => {
      // Each row gets its own slice of the reveal, in order.
      const rowStart = (index / rows.length) * duration * 0.75;
      const rowProgress = clamp((local - rowStart) / Math.max(0.14, duration * 0.4));
      if (rowProgress <= 0) return "";
      const token = toneToken(row.tone);
      const markColour = token?.edge ?? "#4a4a4a";
      const centreY = element.y + rowHeight * (index + 0.5);
      const cx = element.x + markRadius;
      const glyph = bulletGlyph(row.tone, cx, centreY, markRadius);
      return `<g opacity="${rowProgress.toFixed(3)}">
      <circle cx="${cx.toFixed(1)}" cy="${centreY.toFixed(1)}" r="${markRadius.toFixed(1)}" fill="none" stroke="${markColour}" stroke-width="${(markRadius * 0.34).toFixed(1)}"/>
      ${glyph}
      <text x="${textX.toFixed(1)}" y="${(centreY + fontSize * 0.34).toFixed(1)}" font-family="${DRAW_FONT}" font-size="${fontSize}" font-weight="900" letter-spacing="0.5" text-anchor="start" fill="${token?.ink ?? "#121212"}" stroke="${token?.ink ?? "#121212"}" stroke-width="${stroke}" paint-order="stroke" stroke-linejoin="round">${esc(row.text.toUpperCase())}</text>
    </g>`;
    })
    .join("");
}

/** The mark inside a bullet's ring: a tick for good, a cross for bad, a dot otherwise. */
function bulletGlyph(tone: VisualElement["tone"], cx: number, cy: number, r: number): string {
  const colour = toneToken(tone)?.edge ?? "#4a4a4a";
  const width = (r * 0.34).toFixed(1);
  if (tone === "good") {
    return `<path d="M ${(cx - r * 0.42).toFixed(1)} ${cy.toFixed(1)} L ${(cx - r * 0.08).toFixed(1)} ${(cy + r * 0.36).toFixed(1)} L ${(cx + r * 0.46).toFixed(1)} ${(cy - r * 0.38).toFixed(1)}" fill="none" stroke="${colour}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (tone === "bad") {
    return `<g stroke="${colour}" stroke-width="${width}" stroke-linecap="round"><line x1="${(cx - r * 0.36).toFixed(1)}" y1="${(cy - r * 0.36).toFixed(1)}" x2="${(cx + r * 0.36).toFixed(1)}" y2="${(cy + r * 0.36).toFixed(1)}"/><line x1="${(cx + r * 0.36).toFixed(1)}" y1="${(cy - r * 0.36).toFixed(1)}" x2="${(cx - r * 0.36).toFixed(1)}" y2="${(cy + r * 0.36).toFixed(1)}"/></g>`;
  }
  if (tone === "warn") {
    return `<line x1="${cx.toFixed(1)}" y1="${(cy - r * 0.4).toFixed(1)}" x2="${cx.toFixed(1)}" y2="${(cy + r * 0.14).toFixed(1)}" stroke="${colour}" stroke-width="${width}" stroke-linecap="round"/><circle cx="${cx.toFixed(1)}" cy="${(cy + r * 0.42).toFixed(1)}" r="${(r * 0.14).toFixed(1)}" fill="${colour}"/>`;
  }
  return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.3).toFixed(1)}" fill="${colour}"/>`;
}

function richText(
  element: VisualElement,
  beat: CompiledBeat,
  progress: number,
  opacity: number,
): string {
  const fontSize = Math.max(28, element.fontSize ?? 28);
  const lines = elementTextLines(element.text ?? element.label ?? "");
  const y = element.y - ((lines.length - 1) * fontSize * 0.58);
  const ink = element.textFill ?? "#121212";
  // A connector label sits ON its line. Without a chip behind it the stroke runs
  // straight through the words; the chip is drawn from the same measurements as
  // the text, so it can never end up somewhere else.
  const chip = element.pill
    ? pillBackground(measureTextLines(lines, element.x, y, fontSize, fontSize * 1.05), element, opacity)
    : "";
  if (inferredMotionKind(element) !== "write") {
    return chip + textLines(lines, element.x, y, fontSize, fontSize * 1.05, `opacity="${opacity}"`, ink);
  }
  // A text element's x/y is its ANCHOR (centre-x, first baseline-y) — NOT a
  // top-left corner. Using elementBox here sliced the glyphs' top and left off
  // (the box started at the baseline and defaulted to a 120px square), so the
  // wipe clip must come from real text metrics instead.
  const lineHeight = fontSize * 1.05;
  const box = measureTextLines(lines, element.x, y, fontSize, lineHeight);
  const clipId = `text_clip_${beat.id}_${element.id}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  // Only the WIDTH animates (the left-to-right write-on). Vertically the clip is
  // padded well past the glyphs — the paint-order stroke and the settle offset
  // both draw outside the measured box, and a clipped letter is never acceptable.
  const settleY = (1 - progress) * 7;
  const padY = fontSize * 0.35 + 10;
  const wipeWidth = (box.width + 16) * progress;
  return `${chip}
    <defs><clipPath id="${clipId}"><rect x="${(box.x - 8).toFixed(1)}" y="${(box.y - padY).toFixed(1)}" width="${wipeWidth.toFixed(1)}" height="${(box.height + padY * 2).toFixed(1)}"/></clipPath></defs>
    <g clip-path="url(#${clipId})" transform="translate(0 ${settleY.toFixed(1)})">
      ${textLines(lines, element.x, y, fontSize, lineHeight, `opacity="${opacity}"`, ink)}
    </g>`;
}

/** The rounded chip a `pill` text element is set on, sized from its own metrics. */
function pillBackground(box: Box, element: VisualElement, opacity: number): string {
  const padX = 14;
  const padY = 8;
  const stroke = toneToken(element.tone)?.edge ?? "#111";
  return `<rect x="${(box.x - padX).toFixed(1)}" y="${(box.y - padY).toFixed(1)}" ` +
    `width="${(box.width + padX * 2).toFixed(1)}" height="${(box.height + padY * 2).toFixed(1)}" ` +
    `rx="${((box.height + padY * 2) / 2).toFixed(1)}" fill="${PAGE_BACKGROUND}" stroke="${stroke}" ` +
    `stroke-width="3" opacity="${opacity}"/>`;
}

function logoCard(element: VisualElement, progress: number, opacity: number): string {
  const box = elementBox(element);
  const fill = element.fill ?? "#fdfcf7";
  const centerX = box.x + box.width / 2;
  const centerY = box.y + box.height / 2;
  const scale = 0.96 + progress * 0.04;
  const markWidth = Math.min(58, box.width - 18);
  const text = element.text ?? element.label ?? "LOGO";
  const lines = elementTextLines(text);
  const fontSize = Math.max(22, element.fontSize ?? 22);
  return `
    <g opacity="${opacity}" transform="translate(${centerX} ${centerY}) scale(${scale}) translate(${-centerX} ${-centerY})">
      <rect x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}" rx="5" fill="#fff" stroke="#111" stroke-width="4.2" filter="url(#softShadow)" />
      <rect x="${box.x + 12}" y="${box.y + 12}" width="${markWidth}" height="${Math.min(34, box.height - 24)}" rx="4" fill="${fill}" stroke="#111" stroke-width="2.8" opacity="0.92" />
      ${textLines(lines, centerX, box.y + box.height + 26, fontSize, fontSize * 1.08, "")}
    </g>`;
}

/**
 * A quiet marker spot behind a resolved illustration.
 *
 * The house doodles deliberately contain plenty of white/transparent space.
 * Against the white board that made a correctly sized icon read like a faint
 * outline, especially in cycles. A border or card would add false hierarchy;
 * this soft, borderless spot gives the illustration one coherent colour mass
 * without participating in layout or collision geometry.
 */
function richAssetBackplate(
  element: VisualElement,
  box: Box,
  drawProgress: number,
  opacity: number,
): string {
  const reveal = easeOut(clamp((drawProgress - 0.18) / 0.56));
  if (reveal <= 0) return "";
  const center = boxCenter(box);
  const size = Math.min(box.width, box.height);
  return `<ellipse data-icon-backplate="${esc(element.id)}" ` +
    `cx="${center.x.toFixed(1)}" cy="${(center.y + size * 0.025).toFixed(1)}" ` +
    `rx="${(size * 0.50).toFixed(1)}" ry="${(size * 0.45).toFixed(1)}" ` +
    `fill="${element.fill ?? "#4da3ff"}" opacity="${(opacity * reveal * 0.26).toFixed(3)}"/>`;
}

function richAsset(
  element: VisualElement,
  beat: CompiledBeat,
  time: number,
  progress: number,
  opacity: number,
  duration: number,
  iconMap?: IconMap,
): string {
  const box = elementBox(element);
  const clipId = `rich_clip_${beat.id}_${element.id}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const center = boxCenter(box);
  const scale = 0.965 + progress * 0.035;
  const label = element.label ? elementTextLines(element.label.toUpperCase()) : [];
  // Bigger, bolder captions. Scale with the icon a little so a big
  // hero gets a proportionally bigger label.
  const fontSize = richAssetLabelFontSize(element, box.width);
  // First line's baseline sits a clear gap BELOW the icon AND below any badge
  // that overhangs it; extra lines stack downward (textLines draws top-down).
  // Shared with the measurement side so the two can never disagree.
  const labelY = assetLabelBaselineY(element, box, fontSize);
  const seed = beat.sceneIndex * 97 + beat.beatIndex * 31 + element.id.length;
  // Slow, dedicated draw progress (~1s) so the outline-then-fill reveal is visible,
  // and hold the caption back until the icon is mostly drawn.
  const drawLocal = time - beat.start - (element.delay ?? 0);
  // Steady (near-linear) draw so the outline reads as a deliberate pen-stroke
  // before the colour floods in, then bring the caption in just behind it. The
  // duration comes from hierarchy-aware Phase 5 motion tokens: heroes breathe,
  // while supporting icons finish more quickly.
  const drawProgress = clamp(drawLocal / duration);
  const labelOpacity = clamp((drawLocal - duration * 0.67) / Math.max(0.18, duration * 0.3));
  // The scene-resolved (de-duplicated, synonym-matched) icon: house library
  // first, OpenMoji fallback. When nothing matched, draw the label alone —
  // an honest gap beats a generic placeholder blob.
  const resolved = iconMap?.get(element.id) ?? null;
  const icon = resolved ? renderOpenMojiEntry(resolved, {
    box,
    progress: drawProgress,
    opacity,
    seed,
    clipId,
    opticalBounds: element.resolvedAsset?.opticalBounds,
  }) : "";
  return `
    <g transform="translate(${center.x} ${center.y}) scale(${scale}) translate(${-center.x} ${-center.y})">
      ${resolved ? richAssetBackplate(element, box, drawProgress, opacity) : ""}
      ${icon}
      ${element.badge && resolved ? badgeOverlay(element.badge, box, drawLocal, duration) : ""}
    </g>
    ${label.length ? textLines(label, center.x, labelY, fontSize, fontSize * 1.08, `opacity="${labelOpacity}"`, element.textFill ?? "#121212") : ""}`;
}

function richElement(beat: CompiledBeat, element: VisualElement, time: number, iconMap?: IconMap): string {
  const local = time - beat.start - (element.delay ?? 0);
  if (local <= 0) return "";
  const duration = motionDurationForElement(element);
  const rawProgress = clamp(local / duration);
  const progress = easeOut(rawProgress);
  const opacity = clamp(local / Math.min(0.26, duration * 0.6));

  switch (element.type) {
    case "asset":
      return richAsset(element, beat, time, progress, opacity, duration, iconMap);
    case "logo":
      return logoCard(element, progress, opacity);
    case "text":
      return richText(element, beat, progress, opacity);
    case "line":
    case "arrow":
      return richArrow(element, rawProgress);
    case "node":
      return richNode(element, beat, time, duration);
    case "rect":
      return richRect(element, beat, local, duration);
    case "pieSlice":
      return richPie(element, local, duration);
    case "bullets":
      return richBullets(element, local, duration);
    default:
      return "";
  }
}

// A container (a card, a group panel) is the BACKDROP for the things inside it.
// SVG paints in document order, so an untinted container was invisibly harmless
// but a tone-washed one covered its own contents — the panel must go down first.
// This is paint order only: every element keeps its own reveal timing.
function paintOrder(elements: VisualElement[]): VisualElement[] {
  if (!elements.some((element) => element.layoutRole === "container")) return elements;
  const containers = elements.filter((element) => element.layoutRole === "container");
  const rest = elements.filter((element) => element.layoutRole !== "container");
  return [...containers, ...rest];
}

function richBeatElements(beat: CompiledBeat, time: number, iconMap?: IconMap): string {
  return paintOrder(beat.elements ?? [])
    .map((element) => richElement(beat, element, time, iconMap))
    .join("");
}

function hasRichElements(scene: CompiledScene): boolean {
  return scene.beats.some((beat) => (beat.elements?.length ?? 0) > 0);
}

function frameChrome(): string {
  // Watermarks removed (top-left "Case Study Compiler" mark + footer
  // "Generated locally by finalwhite"). The top and footer bands are left
  // intentionally blank — the title and scene content keep their own fixed
  // positions, so nothing reflows.
  return "";
}

// The scene heading WRITES IN (left-to-right wipe + fade + small settle) at the
// start of each scene, so a new concept feels like it's being introduced rather
// than the title instantly swapping.
function renderTitle(scene: CompiledScene, compiled: CompiledVideo, time: number, s: number): string {
  const t = time - scene.start;
  const reveal = easeOut(clamp(t / 0.6));
  const opacity = clamp(t / 0.4).toFixed(2);
  const wipeW = (compiled.width * reveal).toFixed(1);
  const dy = ((1 - reveal) * -12).toFixed(1);
  const id = `title_${scene.id}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  // Keep the heading subordinate to the diagram, shrinking further only when a long title would
  // overflow the frame (~0.62em average glyph width for this bold caps font).
  const titleScale = compiled.height / REFERENCE_HEIGHT;
  const fs = Math.min(
    typographyTokens.title * titleScale,
    (compiled.width * 0.92) / (0.62 * Math.max(6, scene.title.length)),
  );
  return `
    <defs><clipPath id="${id}"><rect x="0" y="0" width="${wipeW}" height="${compiled.height}"/></clipPath></defs>
    <g clip-path="url(#${id})" opacity="${opacity}" transform="translate(0 ${dy})">
      <text x="${compiled.width / 2}" y="${110 * s}" font-family="${DRAW_FONT}" font-size="${fs.toFixed(1)}" font-weight="900" text-anchor="middle" letter-spacing="${(TITLE_LETTER_SPACING * titleScale).toFixed(1)}" fill="#111" stroke="#111" stroke-width="${(fs * TITLE_STROKE_RATIO).toFixed(2)}" paint-order="stroke" stroke-linejoin="round">${esc(scene.title)}</text>
    </g>`;
}

export function renderFrameSvg(compiled: CompiledVideo, time: number): string {
  const scene = currentSceneAt(compiled, time);
  const richMode = hasRichElements(scene);
  const visibleBeats = scene.beats.filter((beat) => time >= beat.start);
  const s = compiled.height / 720;

  const backdrop = richMode ? "" : compositionBackdrop(scene, time, compiled.width);
  const arrows = richMode ? "" : sceneConnectors(scene, time);

  const allElements = richMode ? sceneElements(scene.beats) : [];
  const richTransform = richMode
    ? richSceneTransform(
        richSceneBounds(scene.beats),
        compiled,
        sceneMaxIconPx(allElements),
        sceneMinTextPx(allElements),
        sceneInkBounds(allElements),
      )
    : "";
  const iconMap = richMode ? resolveSceneIcons(allElements) : undefined;
  const assets = richMode
    ? `<g transform="${richTransform}">${visibleBeats.map((beat) => richBeatElements(beat, time, iconMap)).join("")}</g>`
    : visibleBeats
        .map((beat, index) => assetVisual(beat, time, beat.sceneIndex * 17 + beat.beatIndex * 31 + index))
        .join("");

  return `<?xml version="1.0" encoding="UTF-8"?>
  <svg xmlns="http://www.w3.org/2000/svg" width="${compiled.width}" height="${compiled.height}" viewBox="0 0 ${compiled.width} ${compiled.height}">
    <defs>
      <filter id="softShadow" x="-15%" y="-15%" width="130%" height="130%">
        <feDropShadow dx="0" dy="3" stdDeviation="2.2" flood-color="#1d2939" flood-opacity="0.12"/>
      </filter>
      <pattern id="bgGrid" width="${Math.round(54 * s)}" height="${Math.round(54 * s)}" patternUnits="userSpaceOnUse">
        <path d="M ${Math.round(54 * s)} 0 L 0 0 0 ${Math.round(54 * s)}" fill="none" stroke="#d7dce2" stroke-width="${(1.4 * s).toFixed(1)}"/>
      </pattern>
    </defs>
    <rect width="100%" height="100%" fill="${PAGE_BACKGROUND}"/>
    ${compiled.background === "grid" ? `<rect width="100%" height="100%" fill="url(#bgGrid)"/>` : ""}
    ${frameChrome()}
    ${renderTitle(scene, compiled, time, s)}
    ${backdrop}
    ${arrows}
    ${assets}
  </svg>`;
}
