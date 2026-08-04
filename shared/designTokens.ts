/**
 * Geometry and typography tokens for the 1920x1080 design canvas.
 *
 * Phase 1 deliberately preserves the renderer's existing sizes. Later visual
 * phases can change these values once and have composition, validation, and
 * rendering move together.
 */
export const REFERENCE_WIDTH = 1920;
export const REFERENCE_HEIGHT = 1080;

export const DRAW_FONT_FAMILY = "'Patrick Hand', 'Comic Sans MS', cursive, sans-serif";
export const DRAW_FONT_FILE = "assets/fonts/PatrickHand-Regular.ttf";

export const typographyTokens = {
  title: 72,
  textMinimum: 28,
  logoLabelMinimum: 22,
  assetLabelMinimum: 23,
  assetLabelMaximum: 33,
  assetLabelWidthRatio: 0.15,
  letterSpacing: 0.5,
  strokeRatio: 0.05,
  lineHeightRatio: 1.05,
  assetLabelLineHeightRatio: 1.08,
} as const;

/**
 * Typographic rhythm.
 *
 * Every piece of type in a scene plays one of a few ROLES, and each role has one
 * size. The composer used to pick a number per call site — 25 here, 26 there, 27
 * and 31 and 37 elsewhere — which had two costs. Visually, the same role read at
 * three different sizes across arrangements. Worse, the renderer floors text at
 * `textMinimum`, so composing a 25px caption meant the layout measured 25 while
 * the frame drew 28: the legibility zoom in sceneFitScale was solving against a
 * size that never existed.
 *
 * Every value here is therefore at or above the render floor, and stated as a
 * ratio of the caption so the ladder stays a ladder if the base ever moves.
 */
/*
 * The ladder steps by ~1.2 at every rung. Anything closer than about 1.15 does
 * not read as a different role — it reads as the same size drawn inconsistently,
 * which is the exact problem the rhythm exists to remove.
 */
export const typeRhythm = {
  /** The base: an icon's caption, and the smallest type the design allows. */
  caption: 28,
  /** A figure inside a dense row (timeline point, spectrum band). */
  valueCompact: 34, // 1.21x caption
  /** An equation or standalone note. */
  note: 40, // 1.18x valueCompact
  /** A figure attached to its own icon. */
  value: 48, // 1.20x note
  /** The headline number of a `value` node — the star of its scene. */
  valueHero: 58, // 1.21x value
  /** Gap from the last caption line's baseline to a value's baseline. */
  captionToValue: 14,
  /** Line height used when stacking caption lines before a value. */
  captionLineHeight: 30,
} as const;

/** Baseline for a value set beneath a caption of `captionLines` lines. */
export function valueBaselineBelow(captionBaselineY: number, captionLines: number, size: number): number {
  return captionBaselineY + captionLines * typeRhythm.captionLineHeight + typeRhythm.captionToValue + size * 0.5;
}

export const geometryTokens = {
  defaultElementSize: 120,
  connectorHeadWidth: 23,
  connectorHeadHalfHeight: 13,
  connectorMinimumPadding: 24,
  assetLabelGap: 14,
  logoLabelGap: 26,
  sceneTarget: {
    x: 84,
    y: 220,
    right: 84,
    bottom: 72,
  },
  maximumRenderedIcon: 400,
  opticalFillRatio: 0.82,
} as const;

/**
 * Semantic tones.
 *
 * Fills used to come from an index-rotating palette, so the colour a viewer saw
 * carried no meaning: the failure path could be green and the success path pink,
 * scene to scene. A tone binds colour to MEANING instead — red is always the
 * thing that breaks, green is always the thing that works — which is most of
 * what makes a reference infographic readable at a glance.
 *
 * `solid` fills shapes, `panel`/`edge` are the group container's wash and border,
 * and `ink` is text set on the page (never on `solid`, which stays dark-on-light).
 */
export const tones = ["neutral", "good", "bad", "warn"] as const;
export type Tone = (typeof tones)[number];

export type ToneToken = {
  solid: string;
  panel: string;
  edge: string;
  ink: string;
};

export const toneTokens = {
  // Neutral's ink is the ordinary page ink: declaring `tone: "neutral"` should
  // colour shapes without recolouring the type it sits next to.
  neutral: { solid: "#4da3ff", panel: "#eaf2fc", edge: "#2f7dc4", ink: "#121212" },
  good: { solid: "#51cf66", panel: "#ecf9ef", edge: "#2f9e44", ink: "#1b5e2a" },
  bad: { solid: "#ff6b6b", panel: "#fdeeee", edge: "#c92a2a", ink: "#8c1d1d" },
  warn: { solid: "#ffa94d", panel: "#fff4e8", edge: "#e8590c", ink: "#7a3708" },
} as const satisfies Record<Tone, ToneToken>;

export function toneToken(tone: Tone | undefined): ToneToken | undefined {
  return tone ? toneTokens[tone] : undefined;
}

export const hierarchyTiers = ["hero", "primary", "standard", "supporting"] as const;
export type HierarchyTier = (typeof hierarchyTiers)[number];

export const hierarchyScale = {
  hero: 1.4,
  primary: 1.14,
  standard: 1,
  supporting: 0.82,
} as const satisfies Record<HierarchyTier, number>;

export const densityScale = {
  focused: 1.12,
  balanced: 1,
  dense: 0.92,
} as const;

// Visual targets for later phases. They are documented here but are not yet
// applied, so Phase 1 remains a geometry-only compatibility refactor.
export const qualityTargets1080 = {
  primaryLabel: 32,
  secondaryLabel: 26,
  heroIcon: 300,
  standardIcon: 170,
  supportingIcon: 96,
  minimumGap: 24,
  preferredGap: 40,
} as const;

/**
 * How the scene-wide fit transform trades zoom against legibility.
 *
 * A caption that renders below `minimumRenderedTextPx` (at 1080p) is unreadable
 * on screen, so the fit is allowed to zoom PAST the icon-size ceiling to keep
 * text legible — the ceiling only exists to keep icons consistent between
 * scenes, and a sparse scene with big icons beats a tidy one nobody can read.
 * Legibility never wins over `fit` itself: clipping content is always worse.
 */
export const sceneFitTokens = {
  marginX: 84,
  marginTop: 220,
  marginBottom: 72,
  minimumScale: 0.62,
  maximumScale: 2.4,
  maximumIconPx: 400,
  minimumRenderedTextPx: 26,
  /**
   * Least ink a multi-object scene may cover before it reads as empty.
   *
   * Calibrated against real output. Scenes that read as unfinished measured
   * 12%, 19% and 23%; a plain-but-acceptable captioned flow measures 30%, and
   * scenes that read as designed measure 44-100%. 26% sits between the worst
   * acceptable case and the best bad one, with 3-4 points of margin either way —
   * a false positive here costs a wasted repair round, so the floor is set where
   * the evidence is unambiguous rather than as high as taste might prefer.
   *
   * Arrangements that are sparse ON PURPOSE (a single hero object, one annotated
   * diagram) carry one content object and are exempt by the caller's gate.
   */
  minimumInkCoverage: 0.26,
} as const;
