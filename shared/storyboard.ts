import { z } from "zod";
import { assetKeySchema } from "./assetCatalog";
import { stylePackIds } from "./stylePacks";

export const visualPositionSchema = z.enum([
  "left",
  "center",
  "right",
  "topLeft",
  "topRight",
  "bottomLeft",
  "bottomRight",
]);

export const visualShapeSchema = z.enum(["square", "rectangle"]);

export const motionKindSchema = z.enum(["draw", "fade", "pop", "write", "wipe", "sweep", "line-draw"]);

export const sceneCompositionSchema = z.enum([
  "flow",
  "hub",
  "branch",
  "cycle",
  "compare",
  "balance",
  "stack",
  "scatter",
  "equation",
]);

export const resolvedAssetSchema = z.object({
  provider: z.enum(["icon-library", "local-openmoji"]),
  iconRef: z.string().min(1),
  svgPath: z.string().min(1),
  label: z.string().min(1).optional(),
  // Captured at bind time so the reference is self-describing (tooling and the
  // scene critic can reason about the exact asset without re-opening files).
  viewBox: z.string().min(1).optional(),
  // 0..1 confidence from generation-time QA (library icons: bbox coverage).
  qaScore: z.number().min(0).max(1).optional(),
  // Normalized visible-ink footprint inside the rendered asset box. Keeping
  // this with the binding lets layout reason about a wide icon and a tall icon
  // consistently even when their SVG viewBoxes are identical.
  opticalBounds: z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    width: z.number().positive().max(1),
    height: z.number().positive().max(1),
  }).optional(),
  opticalCenter: z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
  }).optional(),
});

export const visualSchema = z.object({
  type: z.union([z.literal("asset"), z.literal("box")]),
  assetKey: assetKeySchema.default("generic"),
  label: z.string().min(1).max(32),
  shape: visualShapeSchema,
  position: visualPositionSchema,
  fill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  resolvedAsset: resolvedAssetSchema.optional(),
});

export const visualElementSchema = z.object({
  id: z.string().regex(/^el_[a-zA-Z0-9_-]+$/),
  type: z.enum(["asset", "text", "logo", "arrow", "line", "node", "rect", "pieSlice", "bullets"]),
  assetKey: assetKeySchema.optional(),
  text: z.string().min(1).max(96).optional(),
  label: z.string().min(1).max(48).optional(),
  x: z.number(),
  y: z.number(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  fill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  // Ink for this element's own type. Set from a semantic tone so a failing node
  // reads red even when it is a bare icon with no shape behind it to fill.
  textFill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  // The semantic tone this element was composed from. `fill`/`textFill` already
  // carry the resulting colours; this survives so renderers that need a tone's
  // OTHER variants (a group's wash, a dashed failure connector) can look them up.
  tone: z.enum(["neutral", "good", "bad", "warn"]).optional(),
  // Text only: draw the label on a rounded chip so the connector it annotates
  // runs behind it instead of through the words. It travels ON the text element
  // rather than as a separate rect, so the spatial solver can never move a
  // label away from its own background.
  pill: z.boolean().optional(),
  // `bullets` only: the stacked rows, each with its own mark. A row's tone picks
  // the glyph — good is a check, bad a cross — so a short list can carry
  // "what works / what does not" without a second element.
  bullets: z
    .array(
      z.object({
        text: z.string().min(1).max(30),
        tone: z.enum(["neutral", "good", "bad", "warn"]).optional(),
      }),
    )
    .min(1)
    .max(4)
    .optional(),
  fontSize: z.number().positive().optional(),
  strokeWidth: z.number().positive().optional(),
  // Internal spatial metadata. The renderer ignores these fields; the Phase 2
  // solver uses them to distinguish semantic connectors and their endpoints
  // from decorative lines and container borders.
  layoutRole: z.enum(["content", "connector", "decoration", "container"]).optional(),
  layoutNodeId: z.string().min(1).max(24).optional(),
  // Containers retain the graph nodes they enclose. This makes hierarchy
  // explicit after graph composition, when only flat visual elements remain:
  // connector routing can ignore the cards that own its endpoints while still
  // treating every unrelated card/panel as an obstacle, and structural QA can
  // distinguish valid containment from two borders cutting through each other.
  layoutMemberIds: z.array(z.string().min(1).max(24)).min(1).max(8).optional(),
  hierarchyTier: z.enum(["hero", "primary", "standard", "supporting"]).optional(),
  connectorFrom: z.string().min(1).max(24).optional(),
  connectorTo: z.string().min(1).max(24).optional(),
  // Semantic judgment overlay drawn ON an asset icon: corner badge (check/x/star)
  // or a full-icon negation (no = red ring + slash, strike = red diagonal).
  badge: z.enum(["check", "x", "star", "no", "strike"]).optional(),
  // pieSlice only: start/end angle in degrees (0 = 12 o'clock, clockwise).
  a1: z.number().optional(),
  a2: z.number().optional(),
  // A concrete imagery hint used ONLY for icon search (not drawn). Lets an icon
  // resolve by what it should DEPICT (e.g. "light switch") while the visible
  // caption stays the abstract concept (e.g. "CLASSICAL BIT").
  searchHint: z.string().max(80).optional(),
  delay: z.number().min(0).max(6).optional(),
  // Phase 5 temporal contract. These are normally assigned deterministically
  // after narration marks are resolved; explicit values remain checkpoint-safe.
  motion: motionKindSchema.optional(),
  motionDuration: z.number().min(0.1).max(2).optional(),
  // Reveal index within the beat: which narration word-group this element is
  // synced to. Resolved to an absolute time from TTS marks in compileVideo.
  revealStep: z.number().int().min(0).max(8).optional(),
  // Exact preflighted asset. Once present, rendering must not resolve the
  // semantic key again; this makes checkpoints and final frames deterministic.
  resolvedAsset: resolvedAssetSchema.optional(),
});

export const beatSchema = z.object({
  id: z.string().regex(/^beat_[a-zA-Z0-9_-]+$/),
  narration: z.string().min(1).max(240),
  revealCues: z.array(z.string().min(1).max(80)).max(9).optional(),
  visual: visualSchema,
  elements: z.array(visualElementSchema).max(80).optional(),
});

export const sceneSchema = z.object({
  id: z.string().regex(/^scene_[a-zA-Z0-9_-]+$/),
  title: z.string().min(1).max(48),
  composition: sceneCompositionSchema.default("flow"),
  beats: z.array(beatSchema).min(1).max(6),
});

export const storyboardSchema = z.object({
  title: z.string().min(1).max(64),
  durationSeconds: z.number().int().min(20).max(210),
  // Persist the art director's video-wide visual dialect in the render
  // checkpoint. Resume must not silently fall back to the default pack.
  stylePack: z.enum(stylePackIds).optional(),
  scenes: z.array(sceneSchema).min(1).max(12),
});

export type VisualPosition = z.infer<typeof visualPositionSchema>;
export type VisualShape = z.infer<typeof visualShapeSchema>;
export type MotionKind = z.infer<typeof motionKindSchema>;
export type SceneComposition = z.infer<typeof sceneCompositionSchema>;
export type ResolvedAsset = z.infer<typeof resolvedAssetSchema>;
export type Visual = z.infer<typeof visualSchema>;
export type VisualElement = z.infer<typeof visualElementSchema>;
export type Beat = z.infer<typeof beatSchema>;
export type Scene = z.infer<typeof sceneSchema>;
export type Storyboard = z.infer<typeof storyboardSchema>;

export type FlatBeat = Beat & {
  sceneId: string;
  sceneTitle: string;
  sceneIndex: number;
  beatIndex: number;
};

// Deterministic beat id shared by the scene-graph composer AND the early
// (pre-design) narration SSML: the narration is fixed once the script is
// written, so TTS can run in parallel with scene design and its beat marks
// still line up with the storyboard composed later. Keep both sides on this.
export function scriptBeatId(sceneIndex: number, beatIndex: number): string {
  return `beat_${sceneIndex * 8 + beatIndex + 1}`;
}

export function flattenBeats(storyboard: Storyboard): FlatBeat[] {
  return storyboard.scenes.flatMap((scene, sceneIndex) =>
    scene.beats.map((beat, beatIndex) => ({
      ...beat,
      sceneId: scene.id,
      sceneTitle: scene.title,
      sceneIndex,
      beatIndex,
    })),
  );
}

export function validateStoryboard(input: unknown): Storyboard {
  const parsed = storyboardSchema.parse(input);
  const ids = new Set<string>();
  const elementIds = new Set<string>();
  for (const beat of flattenBeats(parsed)) {
    if (ids.has(beat.id)) {
      throw new Error(`Duplicate beat id: ${beat.id}`);
    }
    ids.add(beat.id);
    for (const element of beat.elements ?? []) {
      if (elementIds.has(element.id)) {
        throw new Error(`Duplicate visual element id: ${element.id}`);
      }
      elementIds.add(element.id);
    }
  }
  return parsed;
}
