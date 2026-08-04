import { z } from "zod";
import { assetKeySchema } from "./assetCatalog";
import { scriptBeatId, validateStoryboard, type Beat, type Scene, type SceneComposition, type Storyboard, type VisualElement } from "./storyboard";
import { measureTextLines, measuredTextWidth } from "./textMetrics";
import { boxesOverlap, bulletsBox, splitTextLines, unionBoxList, visualElementBounds, type Box } from "./geometry";
import { resolveConnectorRoutes, resolveSpatialLayout } from "./spatialLayout";
import {
  densityScale,
  hierarchyScale,
  REFERENCE_HEIGHT,
  REFERENCE_WIDTH,
  sceneFitTokens,
  typeRhythm,
  valueBaselineBelow,
  toneToken,
  tones,
  type HierarchyTier,
  type Tone,
} from "./designTokens";

/**
 * Free-form scene-graph layout system (the flexible alternative to fixed
 * templates).
 *
 * The director emits a GRAPH per scene: nodes (icons / big numbers / notes) with
 * a role, grouped into vertically-stacked ZONES that each pick an arrangement
 * primitive (row, flow, column, grid, radial, branch, ladder, hero), plus EDGES
 * (content-aware connectors) between any two nodes. A deterministic solver places
 * every node from the graph — not from fixed pixel slots — and routes connectors
 * from the nodes' actual positions. The output is a normal `Storyboard` whose
 * beats carry positioned `elements[]`, so the existing compile + render path
 * (scene-wide collision repair + fit-to-frame scaling) is reused unchanged.
 */

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export const nodeKindSchema = z.enum(["icon", "value", "note", "bullets"]);

/**
 * A short margin note pinned beside a node ("wrong chunks / missing context").
 *
 * The reference infographics use these constantly: a red aside that says what
 * is wrong with the thing next to it, without spending a whole node on it.
 */
export const graphAnnotationSchema = z.object({
  text: z.string().min(1).max(40),
  // Defaults to `warn` — an annotation exists to flag something.
  tone: z.enum(["neutral", "good", "bad", "warn"]).optional(),
  side: z.enum(["left", "right", "top", "bottom"]).optional(),
});

/** One row of a `bullets` node. Its tone picks the mark: good ticks, bad crosses. */
export const graphBulletSchema = z.object({
  text: z.string().min(1).max(30),
  tone: z.enum(["neutral", "good", "bad", "warn"]).optional(),
});
export const nodeRoleSchema = z.enum(["hero", "primary", "normal", "supporting"]);
export const zoneArrangeSchema = z.enum([
  "row",
  "flow",
  "column",
  "stack",
  "grid",
  "radial",
  "branch",
  "ladder",
  "hero",
  // Named canonical patterns (clean, polished presets the director can pick when a
  // scene maps to one of them; otherwise it composes freely with multiple zones).
  "comparison", // two sides split by a divider (use node.side)
  "fanout", // one source -> many targets
  "convergence", // many sources -> one target
  "loopback", // a linear sequence that cycles back to the start (arc over the top)
  "cycle", // nodes arranged in a RING with arrows flowing around it
  // Professional whiteboard content primitives.
  "list", // rows of small icon + side caption (feature/factor lists)
  "checklist", // list rows with green check badges (recaps, action plans)
  "cards", // a row of icon nodes, each boxed in a rounded card
  "bands", // colored spectrum rectangles + range captions + direction arrow
  "timeline", // points along a horizontal line (icon above, caption below)
  "annotate", // one hero object with leader-line text labels around it
  "pie", // composition pie: slices from node values ("35%") + leader labels
]);
export const edgeKindSchema = z.enum(["arrow", "line", "loop"]);
export const toneSchema = z.enum(tones);

export const graphNodeSchema = z.object({
  id: z.string().min(1).max(24),
  kind: nodeKindSchema.default("icon"),
  // assetKey-style concept (what to draw). Optional for note/value-only nodes.
  concept: assetKeySchema.optional(),
  // Concrete imagery metaphor used purely to FIND the icon (never shown).
  imagery: z.string().max(40).optional(),
  // The visible caption under/next to the node.
  caption: z.string().max(28).optional(),
  // Big headline number for `value` nodes (e.g. "10X", "3.1B").
  value: z.string().max(24).optional(),
  // Render the icon as a grid of N copies to convey quantity.
  count: z.number().int().min(1).max(9).optional(),
  // Which side of a `comparison` zone this node belongs to.
  side: z.enum(["left", "right"]).optional(),
  // `bullets` nodes only: 2-4 short rows, each ticked or crossed. Far denser
  // than one icon per point, and the reference infographics lean on it heavily.
  bullets: z.array(graphBulletSchema).min(1).max(4).optional(),
  // A margin note pinned beside this node.
  annotation: graphAnnotationSchema.optional(),
  // Judgment overlay drawn ON the icon: corner badge (check = good, x = bad,
  // star = best) or full-icon negation (no = red ring+slash, strike = red diagonal).
  badge: z.enum(["check", "x", "star", "no", "strike"]).optional(),
  // What this node MEANS, which is what decides its colour: `bad` is the thing
  // that fails, `good` the thing that works, `warn` the caveat. Omit it and the
  // node keeps the rotating accent palette (fine for neutral enumerations).
  tone: toneSchema.optional(),
  // Id of the scene group this node belongs inside (see `scene.groups`).
  group: z.string().min(1).max(24).optional(),
  role: nodeRoleSchema.default("normal"),
  // Which beat (narration sentence index) reveals this node.
  beat: z.number().int().min(0).max(7).default(0),
  // Optional phrase-level cue within that beat. Omit it to preserve automatic
  // reveal ordering based on composition order.
  cue: z.number().int().min(0).max(8).optional(),
});

export const graphZoneSchema = z.object({
  arrange: zoneArrangeSchema,
  // Node ids placed in this zone, in reveal/reading order. For `radial` the first
  // node is the centre; for `branch` the order is [action, decision, ...outcomes].
  nodes: z.array(z.string().min(1)).min(1).max(8),
});

export const graphEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: edgeKindSchema.default("arrow"),
  // Long enough to carry a real clause ("blocks the retry"), not just a verb.
  label: z.string().max(40).optional(),
  // What the relationship MEANS. `bad` is the path that fails.
  tone: toneSchema.optional(),
});

export const graphBeatSchema = z.object({
  narration: z.string().min(1).max(240),
  cues: z.array(z.string().min(1).max(80)).max(9).optional(),
});

/**
 * A labelled container drawn BEHIND a set of nodes.
 *
 * This is what turns a row of floating icons into a diagram: "these three
 * things are the ingestion side, those two are the serving side". The composer
 * derives the panel's box from where its members actually landed, so a group
 * costs the designer one field per node and no layout thinking.
 */
export const graphGroupSchema = z.object({
  id: z.string().min(1).max(24),
  label: z.string().min(1).max(28).optional(),
  tone: toneSchema.optional(),
});

export const graphSceneSchema = z.object({
  title: z.string().min(1).max(40),
  density: z.enum(["focused", "balanced", "dense"]).optional(),
  // The global art director's decision. It is kept on the sanitized scene so
  // quality checks can verify that the specialist actually followed it.
  plannedPattern: zoneArrangeSchema.optional(),
  plannedEmphasis: z.string().min(1).max(120).optional(),
  beats: z.array(graphBeatSchema).min(1).max(8),
  nodes: z.array(graphNodeSchema).min(1).max(14),
  zones: z.array(graphZoneSchema).min(1).max(4),
  // Containers referenced by `node.group`. Panels are drawn only for groups
  // whose members actually landed in a separable part of the canvas.
  // Optional rather than defaulted: a defaulted field is REQUIRED in the
  // inferred output type, which would force every hand-built plan (the fallback
  // planner, fixtures, repro scripts) to spell out an empty array.
  groups: z.array(graphGroupSchema).max(4).optional(),
  edges: z.array(graphEdgeSchema).max(20).default([]),
});

export const sceneGraphPlanSchema = z.object({
  title: z.string().min(1).max(64),
  durationSeconds: z.number().int().min(40).max(210),
  scenes: z.array(graphSceneSchema).min(3).max(12),
});

export type GraphNode = z.infer<typeof graphNodeSchema>;
export type GraphZone = z.infer<typeof graphZoneSchema>;
export type GraphEdge = z.infer<typeof graphEdgeSchema>;
export type GraphGroup = z.infer<typeof graphGroupSchema>;
export type GraphBullet = z.infer<typeof graphBulletSchema>;
export type GraphAnnotation = z.infer<typeof graphAnnotationSchema>;
export type GraphScene = z.infer<typeof graphSceneSchema>;
export type SceneGraphPlan = z.infer<typeof sceneGraphPlanSchema>;
export type ZoneArrange = z.infer<typeof zoneArrangeSchema>;

export type GraphSceneQualityIssue = {
  code:
    | "too_sparse"
    | "relation_without_connector"
    | "missing_focal_point"
    | "too_many_heroes"
    | "pattern_mismatch"
    | "duplicate_concept"
    | "unbalanced_comparison"
    | "invalid_pie"
    | "beat_without_visual_delta";
  message: string;
};

const CONNECTOR_ARRANGES = new Set<ZoneArrange>([
  "flow",
  "radial",
  "branch",
  "ladder",
  "fanout",
  "convergence",
  "loopback",
  "cycle",
  "bands",
  "timeline",
  "annotate",
]);

export function graphSceneQualityIssues(scene: GraphScene): GraphSceneQualityIssue[] {
  const issues: GraphSceneQualityIssue[] = [];
  const mainZone = scene.zones[0];
  if (scene.plannedPattern && mainZone?.arrange !== scene.plannedPattern) {
    issues.push({
      code: "pattern_mismatch",
      message: `The main zone must use the globally planned ${scene.plannedPattern} pattern, not ${mainZone?.arrange ?? "none"}.`,
    });
  }

  const conceptOwners = new Map<string, string>();
  for (const node of scene.nodes) {
    const visualConcept = (node.imagery ?? node.concept ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
    if (!visualConcept) continue;
    const previous = conceptOwners.get(visualConcept);
    if (previous) {
      issues.push({
        code: "duplicate_concept",
        message: `Nodes ${previous} and ${node.id} reuse the same visual concept "${visualConcept}"; choose distinct, meaningful imagery.`,
      });
      break;
    }
    conceptOwners.set(visualConcept, node.id);
  }

  // A whiteboard explainer should visibly respond as the narration advances.
  // Previously a three-sentence scene could put every node on beat zero, leaving
  // a long, static board for the rest of the audio. A node may be an icon, note,
  // value, or bullet list; all count as a legitimate visual delta.
  const representedBeats = new Set(scene.nodes.map((node) => node.beat));
  for (let beatIndex = 0; beatIndex < scene.beats.length; beatIndex += 1) {
    if (representedBeats.has(beatIndex)) continue;
    issues.push({
      code: "beat_without_visual_delta",
      message: `Beat ${beatIndex + 1} needs a new visible node, value, note, or bullet list timed to that sentence.`,
    });
  }

  for (const zone of scene.zones.filter((candidate) => candidate.arrange === "comparison")) {
    if (!comparisonIsBalanced(scene, zone)) {
      issues.push({
        code: "unbalanced_comparison",
        message: "A comparison needs balanced, paired sides (for example 2 vs 2 or 3 vs 3).",
      });
    }
  }

  for (const zone of scene.zones.filter((candidate) => candidate.arrange === "pie")) {
    // Totals and conclusions may share the zone as a context rail; only nodes
    // with explicit percentages participate in the partition itself.
    const parts = explicitPieParts(scene, zone);
    const percentages = parts.map((node) => {
      return Number.parseFloat((node.value ?? "").replace(/[^0-9.]/g, ""));
    });
    const total = percentages.reduce(
      (sum, value) => sum + (Number.isFinite(value) ? value : 0),
      0,
    );
    if (
      parts.length < 2 ||
      Math.abs(total - 100) > 2
    ) {
      issues.push({
        code: "invalid_pie",
        message:
          "A pie needs at least two mutually exclusive percentage parts totaling about 100%. " +
          "Totals and conclusions may remain as context, but must not become wedges.",
      });
    }
  }

  const intentionallySparse = scene.zones.some(
    (zone) => zone.arrange === "hero" || zone.arrange === "annotate",
  );
  if (!intentionallySparse && scene.nodes.length < 3) {
    issues.push({
      code: "too_sparse",
      message: "Use at least three meaningful nodes, or choose a deliberate hero/annotate composition.",
    });
  }

  const relationWords =
    /\b(?:becomes?|blocks?|collides?|connects?|converts?|flows?|moves?|passes?|returns?|scatters?|sends?|splits?|turns? into)\b/i;
  const narration = scene.beats.map((beat) => beat.narration).join(" ");
  const hasConnectorStructure =
    scene.edges.length > 0 || scene.zones.some((zone) => CONNECTOR_ARRANGES.has(zone.arrange));
  if (scene.nodes.length >= 2 && relationWords.test(narration) && !hasConnectorStructure) {
    issues.push({
      code: "relation_without_connector",
      message: "Narration describes a relationship, so use a connector pattern or explicit edge.",
    });
  }
  const focalNodes = scene.nodes.filter((node) =>
    node.role === "hero" || node.role === "primary" || node.kind === "value");
  const heroes = scene.nodes.filter((node) => node.role === "hero");
  if (heroes.length > 1) {
    issues.push({
      code: "too_many_heroes",
      message: "Use one hero at most; mark other emphasized nodes primary or supporting.",
    });
  }
  if ((scene.density === "focused" || scene.plannedEmphasis) && focalNodes.length === 0) {
    issues.push({
      code: "missing_focal_point",
      message: scene.plannedEmphasis
        ? `Make "${scene.plannedEmphasis}" explicit with one hero, primary node, or headline value.`
        : "A focused scene needs one hero, primary node, or headline value as its focal point.",
    });
  }
  return issues;
}

function explicitPieParts(scene: GraphScene, zone: GraphZone): GraphNode[] {
  return zone.nodes
    .map((id) => scene.nodes.find((node) => node.id === id))
    .filter((node): node is GraphNode => {
      if (!node || !/%/.test(node.value ?? "")) return false;
      const value = Number.parseFloat((node.value ?? "").replace(/[^0-9.]/g, ""));
      return Number.isFinite(value) && value > 0;
    });
}

function comparisonIsBalanced(scene: GraphScene, zone: GraphZone): boolean {
  const compared = zone.nodes
    .map((id) => scene.nodes.find((node) => node.id === id))
    .filter((node): node is GraphNode => Boolean(node));
  const explicitlySided = compared.some((node) => Boolean(node.side));
  if (!explicitlySided) return compared.length >= 2 && compared.length % 2 === 0;
  const left = compared.filter((node) => node.side === "left").length;
  const right = compared.filter((node) => node.side === "right").length;
  return compared.every((node) => Boolean(node.side)) && left > 0 && left === right;
}

/**
 * Last deterministic semantic backstop after the scene specialist exhausts its
 * repair attempts. Valid pies are consolidated with their totals/conclusions in
 * one compact chart + context rail. Invalid pies and comparisons become a
 * readable process/cards composition instead of reaching the emergency layout
 * reducer as a structurally broken template.
 */
export function stabilizeGraphSceneSemantics(scene: GraphScene): GraphScene {
  let plannedPattern = scene.plannedPattern;
  let changed = false;
  let zones: GraphZone[] = scene.zones.map((zone) => ({ ...zone, nodes: [...zone.nodes] }));
  let retainedNodes = scene.nodes;
  let retainedEdges = scene.edges;
  let retainedGroups = scene.groups;

  const allZoneNodeIds = (): string[] => [...new Set(zones.flatMap((zone) => zone.nodes))];
  const selectVisualSentence = (candidateIds: string[]): string[] => {
    if (candidateIds.length <= 8) return candidateIds;
    const byId = new Map(scene.nodes.map((node) => [node.id, node]));
    const representedBeats = new Set<number>();
    const selected = new Set<string>();
    for (const id of candidateIds) {
      const beat = byId.get(id)?.beat;
      if (beat === undefined || representedBeats.has(beat)) continue;
      representedBeats.add(beat);
      selected.add(id);
    }
    for (const id of candidateIds) {
      if (selected.size >= 8) break;
      selected.add(id);
    }
    return candidateIds.filter((id) => selected.has(id)).slice(0, 8);
  };
  const useSingleZone = (arrange: ZoneArrange, candidateIds: string[]) => {
    const ids = selectVisualSentence(candidateIds);
    const kept = new Set(ids);
    zones = [{ arrange, nodes: ids }];
    retainedNodes = scene.nodes.filter((node) => kept.has(node.id));
    retainedEdges = scene.edges.filter((edge) => kept.has(edge.from) && kept.has(edge.to));
    const usedGroups = new Set(retainedNodes.map((node) => node.group).filter(Boolean));
    retainedGroups = scene.groups?.filter((group) => usedGroups.has(group.id));
    changed = true;
  };
  const pieIsValid = (zone: GraphZone): boolean => {
    const parts = explicitPieParts(scene, zone);
    const total = parts.reduce(
      (sum, node) => sum + Number.parseFloat((node.value ?? "").replace(/[^0-9.]/g, "")),
      0,
    );
    return parts.length >= 2 && Math.abs(total - 100) <= 2;
  };

  if (plannedPattern === "pie") {
    const ids = allZoneNodeIds();
    const combined: GraphZone = { arrange: "pie", nodes: ids };
    if (pieIsValid(combined)) {
      // `composePie` owns the compact context rail. Folding stray cards/hero
      // zones into it prevents the tall multi-zone envelope that previously
      // made headline totals illegible and triggered destructive reduction.
      useSingleZone("pie", ids);
    } else {
      const fallback: ZoneArrange = ids.length > 4 ? "list" : "cards";
      plannedPattern = fallback;
      useSingleZone(fallback, ids);
    }
  } else {
    zones = zones.map((zone) => {
      if (zone.arrange !== "pie" || pieIsValid(zone)) return zone;
      changed = true;
      return { ...zone, arrange: zone.nodes.length > 4 ? "list" : "cards" };
    });
  }

  if (plannedPattern === "comparison") {
    const comparison = zones.find((zone) => zone.arrange === "comparison");
    const narration = scene.beats.map((beat) => beat.narration).join(" ");
    const readsAsProcess = /\b(?:first|second|third|next|then|finally|step|before|after|becomes?|converts?|produces?|turns?|flows?|falls?|pulls?|moves?|returns?)\b/i.test(narration);
    const namesTrueContrast = /\b(?:compare|contrast|versus|vs|whereas|difference|alternative|pros?|cons?)\b|\brather than\b|\bon the other hand\b/i.test(narration);
    if (
      !comparison ||
      !comparisonIsBalanced(scene, comparison) ||
      (readsAsProcess && !namesTrueContrast)
    ) {
      const ids = allZoneNodeIds();
      const outDegree = new Map<string, number>();
      for (const edge of scene.edges) outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1);
      const hasDecision = [...outDegree.values()].some((count) => count >= 2);
      const fallback: ZoneArrange = hasDecision
        ? "branch"
        : readsAsProcess
          ? "flow"
          : ids.length > 4
            ? "grid"
            : "cards";
      plannedPattern = fallback;
      useSingleZone(fallback, ids);
    }
  } else {
    zones = zones.map((zone) => {
      if (zone.arrange !== "comparison" || comparisonIsBalanced(scene, zone)) return zone;
      changed = true;
      return { ...zone, arrange: zone.nodes.length > 4 ? "grid" : "cards" };
    });
  }

  /*
   * Two violations do not need the model to fix them, and re-prompting for them
   * is pure latency. A scene design round-trip is the single most expensive call
   * in the pipeline, and a measured run spent seven of them on repairs — several
   * for exactly these two codes.
   *
   * `pattern_mismatch` means the specialist ignored the globally planned pattern.
   * The plan is authoritative by construction — that is the entire premise of the
   * check — so the correct repair is to apply it, not to ask again and hope. The
   * arrangers already degrade gracefully when a pattern does not suit the node
   * count (radial falls back to a row under 3 nodes, branch under 4), so forcing
   * the planned value cannot produce an unrenderable zone.
   *
   * `too_many_heroes` has one obvious reading: the first hero in document order
   * is the hero, and the rest were meant as emphasis. Demoting them to `primary`
   * is precisely what the repair message asks the model to do.
   *
   * `duplicate_concept` is deliberately NOT handled here. Choosing a different
   * image for a node needs to know what the node MEANS, so it stays a model
   * repair; guessing a substitute icon would trade latency for a wrong picture.
   */
  if (plannedPattern && zones[0] && zones[0].arrange !== plannedPattern) {
    zones = zones.map((zone, index) => (index === 0 ? { ...zone, arrange: plannedPattern } : zone));
    changed = true;
  }

  const heroIds = retainedNodes.filter((node) => node.role === "hero").map((node) => node.id);
  if (heroIds.length > 1) {
    const demoted = new Set(heroIds.slice(1));
    retainedNodes = retainedNodes.map((node) =>
      demoted.has(node.id) ? { ...node, role: "primary" as const } : node,
    );
    changed = true;
  }

  if (!changed) return scene;
  return {
    ...scene,
    ...(plannedPattern ? { plannedPattern } : {}),
    nodes: retainedNodes,
    zones: zones.slice(0, 4),
    groups: retainedGroups,
    edges: retainedEdges,
  };
}

// ---------------------------------------------------------------------------
// Design canvas
// ---------------------------------------------------------------------------

const CENTER_X = 600;
// Wider usable band (was 200..1000): compositions can reach closer to the frame
// edges, so the fit-to-frame zoom renders everything at a large readable scale.
const X_MIN = 140;
const X_MAX = 1060;
const Y_TOP = 185;
const Y_BOT = 650;
// Saturated flat fills matching the generated icon library's palette
// (shared/iconLibrary.ts ICON_PALETTE) so bands/pies/nodes and icons agree.
const PALETTE = ["#4da3ff", "#ffd43b", "#ff6b6b", "#51cf66", "#ffa94d", "#9775fa", "#66d9e8", "#f783ac"];
const CONNECTOR_CLEARANCE = 30;
// A connector label is a short clause, not a single verb — long enough to say
// what the arrow means, short enough to stay on a chip.
const CONNECTOR_LABEL_MAX = 40;
// The renderer floors text at 28px, so composing at anything lower would make
// the chip's measured size a fiction and mis-place it.
const CONNECTOR_LABEL_FONT = typeRhythm.caption;
const CONNECTOR_LABEL_PAD = 18;
// How far off its line a chip steps when it cannot sit on it.
const CONNECTOR_LABEL_CLEARANCE = 46;
// Clear air between the lowest band caption/value and the direction arrow.
const BAND_ARROW_GAP = 30;
// visualElementSchema caps revealStep at 8.
const MAXIMUM_REVEAL_STEP = 8;
// Gap between a bullet list and the caption heading it.
/** Clear space between a bullets heading's lowest line and the first bullet. */
const BULLET_HEADING_TO_LIST = 16;
// Margin notes: small, set off to the side, never in the reading line.
const ANNOTATION_FONT = typeRhythm.caption;
const ANNOTATION_GAP = 26;
const MIN_CONNECTOR_SPAN = 34;

type Pt = { x: number; y: number };
type Placed = { node: GraphNode; cx: number; cy: number; size: number; r: number; step: number; captionH: number };
type Band = { cy: number; height: number; top: number };
type Placement = { beatIndex: number; element: VisualElement };

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}

function upper(s: string, max = 28): string {
  return s.toUpperCase().slice(0, max);
}

// Wrap a multi-word caption onto two balanced lines (narrow professional
// stacked labels) so adjacent captions don't run into each other.
function wrapCaption(caption: string): string {
  const up = caption.toUpperCase().trim().slice(0, 28);
  if (up.length <= 9 || !up.includes(" ")) return up;
  const words = up.split(/\s+/);
  let best = up;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i += 1) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = `${a}\n${b}`;
    }
  }
  return best;
}

// Longest line length of a (possibly wrapped) caption — for spacing math.
function captionMaxChars(caption?: string): number {
  if (!caption) return 0;
  return Math.max(...wrapCaption(caption).split("\n").map((l) => l.length));
}

function hierarchyTierForRole(role: GraphNode["role"]): HierarchyTier {
  if (role === "hero" || role === "primary" || role === "supporting") return role;
  return "standard";
}

function inferredSceneDensity(scene: GraphScene): "focused" | "balanced" | "dense" {
  if (scene.density) return scene.density;
  if (scene.nodes.length <= 2) return "focused";
  if (scene.nodes.length >= 6) return "dense";
  return "balanced";
}

function effectiveNodeRole(zone: GraphZone, node: GraphNode, index: number, count: number): GraphNode["role"] {
  if (node.role !== "normal") return node.role;
  if (node.kind === "value") return "primary";
  if (zone.arrange === "hero") return "hero";
  if ((zone.arrange === "radial" || zone.arrange === "fanout") && index === 0) return "primary";
  if (zone.arrange === "convergence" && index === count - 1) return "primary";
  if (zone.arrange === "branch" && index === 1) return "primary";
  if (zone.arrange === "list" || zone.arrange === "checklist") return "supporting";
  return "normal";
}

// ── Tone ────────────────────────────────────────────────────────────────────
// A toned node takes its colour from MEANING; an untoned one keeps the rotating
// accent palette, which is still right for a neutral enumeration ("five factors")
// where colour is only there to tell items apart.

/** Fill for a shape belonging to `node` — its tone if it has one, else the accent. */
function toneFill(node: GraphNode, fillIdx: number): string {
  return toneToken(node.tone)?.solid ?? PALETTE[fillIdx % PALETTE.length];
}

/** Tone fields to spread onto an element composed for `node`. */
function toneFields(node: GraphNode): { tone?: Tone; textFill?: string } {
  const token = toneToken(node.tone);
  return token ? { tone: node.tone, textFill: token.ink } : {};
}

/** Stamp a node's tone onto an element that was built without it. */
function toned(element: VisualElement, node: GraphNode): VisualElement {
  const fields = toneFields(node);
  return fields.tone ? { ...element, ...fields } : element;
}

function captionTextWidth(caption: string, fontSize: number): number {
  const lines = caption.includes("\n") ? caption.split("\n") : wrapCaption(caption).split("\n");
  return Math.max(...lines.map((line) => measuredTextWidth(line, fontSize)));
}

// ---------------------------------------------------------------------------
// Element builders (same VisualElement model the renderer already understands)
// ---------------------------------------------------------------------------

function iconElement(id: string, node: GraphNode, cx: number, cy: number, size: number, withCaption: boolean, step: number, fillIdx: number, micro = 0): VisualElement {
  return {
    id,
    type: "asset",
    assetKey: node.concept ?? "generic",
    x: Math.round(cx - size / 2),
    y: Math.round(cy - size / 2),
    width: size,
    height: size,
    layoutRole: "content",
    layoutNodeId: node.id,
    hierarchyTier: hierarchyTierForRole(node.role),
    ...(withCaption && node.caption ? { label: wrapCaption(node.caption) } : {}),
    ...(node.imagery?.trim() ? { searchHint: node.imagery.trim().slice(0, 80) } : {}),
    ...(node.badge ? { badge: node.badge } : {}),
    ...toneFields(node),
    fill: toneFill(node, fillIdx),
    delay: micro,
    revealStep: step,
  };
}

function textElement(id: string, text: string, cx: number, cy: number, fontSize: number, step: number, micro = 0): VisualElement {
  return {
    id,
    type: "text",
    text: upper(text, 56),
    x: Math.round(cx),
    y: Math.round(cy),
    fontSize,
    delay: micro,
    revealStep: step,
  };
}

function lineElement(id: string, a: Pt, b: Pt, kind: "arrow" | "line", step: number, micro = 0, strokeWidth?: number): VisualElement {
  return {
    id,
    type: kind,
    x: Math.round(a.x),
    y: Math.round(a.y),
    x2: Math.round(b.x),
    y2: Math.round(b.y),
    ...(strokeWidth ? { strokeWidth } : {}),
    delay: micro,
    revealStep: step,
  };
}

function gridIconElements(idBase: string, node: GraphNode, cx: number, cy: number, footprint: number, step: number, fillIdx: number): VisualElement[] {
  const n = Math.min(Math.max(1, node.count ?? 1), 9);
  const cols = n <= 1 ? 1 : n <= 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  const cell = footprint / Math.max(cols, rows);
  const iconSize = Math.max(26, Math.round(cell * 0.82));
  const x0 = cx - (cols * cell) / 2 + cell / 2;
  const y0 = cy - (rows * cell) / 2 + cell / 2;
  const out: VisualElement[] = [];
  for (let i = 0; i < n; i += 1) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    out.push(iconElement(`${idBase}_g${i}`, node, x0 + col * cell, y0 + row * cell, iconSize, false, step, fillIdx, Math.min(0.45, i * 0.04)));
  }
  return out;
}

function diamondElements(idBase: string, cx: number, cy: number, hw: number, hh: number, step: number): VisualElement[] {
  const t: Pt = { x: cx, y: cy - hh };
  const r: Pt = { x: cx + hw, y: cy };
  const b: Pt = { x: cx, y: cy + hh };
  const l: Pt = { x: cx - hw, y: cy };
  return [
    lineElement(`${idBase}_t`, t, r, "line", step),
    lineElement(`${idBase}_r`, r, b, "line", step),
    lineElement(`${idBase}_b`, b, l, "line", step),
    lineElement(`${idBase}_l`, l, t, "line", step),
  ];
}

// ---------------------------------------------------------------------------
// Zone vertical allocation
// ---------------------------------------------------------------------------

// Vertical px a below-icon caption block occupies (up to 2 wrapped lines + gap).
const CAPTION_PX = 104;

// How much vertical space a zone ACTUALLY needs at a given icon size — icons +
// caption blocks + pattern extras (loop arcs, ring diameter, branch spread…).
// Band allocation distributes real needs, so a caption can never spill into the
// zone below, and a one-row flow is never starved by a tall neighbour.
function zoneRequiredPx(zone: GraphZone, size: number): number {
  const n = zone.nodes.length;
  switch (zone.arrange) {
    case "column":
    case "stack":
      return n * (size + 64) + 30;
    case "list":
    case "checklist": {
      const rows = n >= 6 ? Math.ceil(n / 2) : n;
      return rows * (Math.min(size, 112) + 26) + 30;
    }
    case "comparison":
      // 4+ nodes use compact side-caption rows; smaller comparisons caption below.
      return Math.max(1, Math.ceil(n / 2)) * (size + (n >= 4 ? 36 : CAPTION_PX)) + 10;
    case "grid": {
      const cols = n <= 3 ? n : n === 4 ? 2 : 3;
      return Math.ceil(n / cols) * (size + CAPTION_PX) + 10;
    }
    case "radial":
      return Math.round(size * 2.2 + 150);
    case "branch":
      return n > 6 ? Math.ceil((n - 2) / 2) * (size + 40) + CAPTION_PX : size + CAPTION_PX + 140;
    case "fanout":
    case "convergence": {
      const peers = Math.max(1, n - 1);
      const rows = peers >= 4 ? Math.ceil(peers / 2) : peers;
      return Math.max(2, rows) * Math.round(size * 0.9 + 40) + CAPTION_PX;
    }
    case "hero":
      return n === 1 ? Math.round(size * 1.25) + CAPTION_PX : Math.round(size * 2.3) + CAPTION_PX + 60;
    case "loopback":
      return size + CAPTION_PX + 88;
    case "cycle":
      return Math.round(size * 2.4 + CAPTION_PX);
    case "cards":
      return size + CAPTION_PX + 80;
    case "bands":
      return 330;
    case "timeline":
      return Math.max(300, size + 190);
    case "annotate":
      return 350;
    case "pie":
      return 480;
    case "row":
      return size + CAPTION_PX + 16;
    case "flow":
    case "ladder":
      return n > 5 ? 2 * (size + CAPTION_PX) + 32 : size + CAPTION_PX + 16;
    default:
      return size + CAPTION_PX + 16;
  }
}

function allocateBands(reqs: number[], available: number, gap: number): Band[] {
  const total = reqs.reduce((s, r) => s + r, 0) || 1;
  // Distribute any leftover proportionally (zones keep their relative needs).
  // A band is NEVER allocated less than its content requires — if the scene is
  // genuinely too tall, bands overflow the design canvas and the global
  // fit-to-frame transform scales the whole CLEAN layout down uniformly.
  // (Compressing bands below need is how icons end up on captions.)
  const factor = Math.max(1, available / total);
  const bands: Band[] = [];
  let cursor = Y_TOP;
  for (const req of reqs) {
    const h = req * factor;
    bands.push({ top: cursor, height: h, cy: cursor + h / 2 });
    cursor += h + gap;
  }
  return bands;
}

// ---------------------------------------------------------------------------
// Arrangement primitives -> local node centres within a band
// ---------------------------------------------------------------------------

function spread(n: number, min: number, max: number): number[] {
  if (n <= 1) return [(min + max) / 2];
  const step = (max - min) / (n - 1);
  return Array.from({ length: n }, (_, i) => min + step * i);
}

/**
 * Vertical arrangements: rows at a natural pitch, CENTRED in the band.
 *
 * `spread` stretches its points across the whole band whatever the count, which
 * is right for a row (the width is there to be used) and quietly ruinous for a
 * column. Two rows spread over an 812px band land on the top and bottom edges
 * with 700px of nothing between them, and — worse — the scene's ink box is then
 * 812 tall no matter how little is in it. The board is 1752x812, so a box that
 * tall is HEIGHT-LOCKED: `sceneFitScale` takes min(fitX, fitY), fitY is 1.0, and
 * the scene renders at its composed size with most of the width dead. A real
 * generation shipped four such scenes at 8-19% ink coverage.
 *
 * Pitching the rows instead makes the ink box describe the actual content, which
 * is what lets the fit transform zoom it up to fill the frame.
 */
function stackedYs(rows: number, band: Band, pitch: number): number[] {
  if (rows <= 1) return [band.cy];
  const span = (rows - 1) * pitch;
  // Never taller than the band: fall back to sharing it out when content really
  // does need every pixel.
  if (span >= band.height - 40) return spread(rows, band.top + 20, band.top + band.height - 20);
  const top = band.cy - span / 2;
  return Array.from({ length: rows }, (_, i) => top + i * pitch);
}

// The board the composed scene is fitted into (see designTokens.sceneFitTokens).
const BOARD_W = REFERENCE_WIDTH - sceneFitTokens.marginX * 2;
const BOARD_H = REFERENCE_HEIGHT - sceneFitTokens.marginTop - sceneFitTokens.marginBottom;

/**
 * How many columns a vertical list should wrap into.
 *
 * Chosen by maximising the scene-wide fit scale rather than by a hand-tuned node
 * threshold: lay the rows out at `c` columns, measure the box that produces, and
 * keep the `c` whose box zooms largest inside the board. A 4-row list in one
 * column is a 500x530 portrait strip that zooms 1.5x; in two columns it is a
 * 1120x265 landscape block that fills the frame. Ties go to fewer columns, so a
 * list only wraps when wrapping genuinely buys screen area.
 */
function bestColumnCount(count: number, blockW: number, columnGap: number, pitch: number, maximum = 3): number {
  let best = 1;
  let bestFit = 0;
  for (let columns = 1; columns <= Math.min(maximum, count); columns += 1) {
    const rows = Math.ceil(count / columns);
    const width = columns * blockW + (columns - 1) * columnGap;
    const height = Math.max(1, (rows - 1) * pitch + pitch * 0.8);
    const fit = Math.min(BOARD_W / width, BOARD_H / height);
    // Strictly greater: equal fit keeps the simpler single column.
    if (fit > bestFit + 1e-6) {
      bestFit = fit;
      best = columns;
    }
  }
  return best;
}

// Horizontal positions that CLUSTER toward the centre when there are few nodes —
// so 2-3 big icons sit close together (short arrows, full board) instead of being
// stranded at the far edges with a giant arrow spanning the gap.
function adaptiveXs(n: number, ideal = 380): number[] {
  const half = Math.min((X_MAX - X_MIN) / 2, ((n - 1) * ideal) / 2);
  return spread(n, CENTER_X - half, CENTER_X + half);
}

function arrangeRow(nodes: GraphNode[], band: Band): Pt[] {
  // Space by the widest CAPTION (wrapped) so adjacent labels never run together.
  const maxCap = Math.max(0, ...nodes.map((nd) => captionMaxChars(nd.caption)));
  const ideal = Math.max(360, maxCap * 23 + 80);
  return adaptiveXs(nodes.length, ideal).map((x) => ({ x, y: band.cy }));
}

/** A long process becomes a compact two-row snake, preserving reading order. */
function arrangeFlow(nodes: GraphNode[], band: Band, iconSize: number): Pt[] {
  if (nodes.length <= 5) return arrangeRow(nodes, band);
  const columns = Math.ceil(nodes.length / 2);
  const xs = spread(columns, X_MIN + 90, X_MAX - 90);
  const ys = stackedYs(2, band, iconSize + CAPTION_PX + 32);
  return nodes.map((_, index) => {
    const row = Math.floor(index / columns);
    const withinRow = index % columns;
    const column = row === 0 ? withinRow : columns - 1 - withinRow;
    return { x: xs[column], y: ys[row] };
  });
}

// A stack/column is a SEQUENCE — consecutive nodes are joined by arrows — so it
// stays single-file even though that costs width. Only the pitch is fixed here:
// stretching 3 nodes over the whole band left arrows metres long and the ink box
// height-locked. The scene stays narrow and `rich_scene_underfilled` still fires,
// which is correct: the repair round should move it to a wider arrangement.
function arrangeColumn(nodes: GraphNode[], band: Band, iconSize = 150): Pt[] {
  const ys = stackedYs(nodes.length, band, iconSize + 96);
  return ys.map((y) => ({ x: CENTER_X, y }));
}

function arrangeGrid(nodes: GraphNode[], band: Band): Pt[] {
  const n = nodes.length;
  const cols = n <= 3 ? n : n === 4 ? 2 : 3;
  const rows = Math.ceil(n / cols);
  const xs = spread(cols, X_MIN + 80, X_MAX - 80);
  const ys = rows > 1 ? spread(rows, band.top + 70, band.top + band.height - 70) : [band.cy];
  return nodes.map((_, i) => ({ x: xs[i % cols], y: ys[Math.floor(i / cols)] }));
}

function arrangeRadial(nodes: GraphNode[], band: Band): Pt[] {
  if (!nodes.length) return [];
  const cx = CENTER_X;
  const cy = band.cy;
  const spokes = nodes.length - 1;
  // Whiteboard scenes are 16:9. A circular ring makes height hit the frame
  // first while half the width stays empty, so spread spokes on a wide ellipse.
  const rx = Math.min((X_MAX - X_MIN) * 0.39, 390);
  // Five or more spokes need a genuine centre-to-ring arrow lane. At 175px the
  // primary hub and standard top spoke nearly touched, forcing a 30% uniform
  // shrink and silently dropping most connectors.
  const ry = nodes.length >= 5 ? 220 : Math.min(Math.max(100, band.height / 2 - 70), 175);
  const pts: Pt[] = [{ x: cx, y: cy }];
  for (let i = 0; i < spokes; i += 1) {
    const a = (-90 + (360 / Math.max(1, spokes)) * i) * (Math.PI / 180);
    pts.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return pts;
}

function arrangeBranch(
  nodes: GraphNode[],
  band: Band,
  iconSize: number,
  decisionId?: string,
): Pt[] {
  const decisionIndex = decisionId ? nodes.findIndex((node) => node.id === decisionId) : 1;
  // A compacted multi-stage branch is a prefix flow followed by a split, not a
  // generic matrix. Preserve that reading order explicitly: cloud -> heavy ->
  // falling -> decision, then stack the outcomes at the right edge.
  if (decisionIndex >= 2 && decisionIndex <= 3 && nodes.length - decisionIndex - 1 >= 2) {
    const decisionX = X_MAX - 230;
    const prefixXs = spread(decisionIndex + 1, X_MIN, decisionX);
    const outcomeX = X_MAX;
    const outcomePitch = Math.max(240, iconSize + 70);
    const outcomeYs = stackedYs(nodes.length - decisionIndex - 1, band, outcomePitch);
    return nodes.map((_, index) =>
      index <= decisionIndex
        ? { x: prefixXs[index], y: band.cy }
        : { x: outcomeX, y: outcomeYs[index - decisionIndex - 1] },
    );
  }
  // [action, decision, positive, negative, ...extras]
  const pts: Pt[] = [];
  const actionX = X_MIN + 80;
  const decX = CENTER_X - 30;
  const cy = band.cy;
  pts.push({ x: actionX, y: cy }); // action
  pts.push({ x: decX, y: cy }); // decision (diamond)
  const outcomes = nodes.slice(2);
  if (outcomes.length >= 4) {
    const columns = 2;
    const rows = Math.ceil(outcomes.length / columns);
    // Keep both matrix columns far enough apart for an icon-to-diamond arrow,
    // and pull the first column away from the canonical decision slot. This is
    // especially important for a compacted two-stage branch whose prefix chain
    // enters the first matrix node diagonally.
    const xs = [CENTER_X + 190, X_MAX - 20];
    // A decision diamond and a semantic icon need a visible arrow lane between
    // rows. At 190px their radii consumed the whole span and the vertical branch
    // silently disappeared; 240px preserves a real connector without crowding
    // the board edges.
    const ys = stackedYs(rows, band, 240);
    outcomes.forEach((_, i) => pts.push({ x: xs[i % columns], y: ys[Math.floor(i / columns)] }));
    return pts;
  }
  const outX = X_MAX - 90;
  outcomes.forEach((_, i) => {
    const dir = i === 0 ? -1 : i === 1 ? 1 : 0;
    pts.push({ x: outX, y: cy + dir * Math.min(120, band.height / 2 - 40) });
  });
  return pts;
}

function arrangeLadder(nodes: GraphNode[], band: Band): Pt[] {
  const n = nodes.length;
  // Five steps need the full content width: the old inset left only 188px
  // between 195px icons, so every semantic arrow was discarded before the
  // collision pass could shrink them.
  const xs = spread(n, n === 5 ? X_MIN : X_MIN + 80, n === 5 ? X_MAX : X_MAX - 90);
  // Ascend bottom-left -> top-right.
  const ys = n > 1 ? spread(n, band.top + band.height - 60, band.top + 60) : [band.cy];
  return nodes.map((_, i) => ({ x: xs[i], y: ys[i] }));
}

function arrangeHero(nodes: GraphNode[], band: Band): Pt[] {
  if (nodes.length === 1) return [{ x: CENTER_X, y: band.cy }];
  // Hero centred, the rest as a small row beneath.
  const pts: Pt[] = [{ x: CENTER_X, y: band.top + band.height * 0.38 }];
  const rest = nodes.slice(1);
  const xs = spread(rest.length, X_MIN + 90, X_MAX - 90);
  rest.forEach((_, i) => pts.push({ x: xs[i], y: band.top + band.height * 0.82 }));
  return pts;
}

// Two sides split by a centre divider. Nodes carry side:"left"|"right"; if a node
// has no side, fall back to first-half-left / second-half-right.
function arrangeComparison(nodes: GraphNode[], band: Band): Pt[] {
  const half = Math.ceil(nodes.length / 2);
  const leftIdx: number[] = [];
  const rightIdx: number[] = [];
  nodes.forEach((n, i) => {
    const side = n.side ?? (i < half ? "left" : "right");
    (side === "right" ? rightIdx : leftIdx).push(i);
  });
  const pts: Pt[] = new Array(nodes.length);
  const place = (idxs: number[], x: number) => {
    const ys = spread(idxs.length, band.top + 60, band.top + band.height - 60);
    idxs.forEach((ni, r) => (pts[ni] = { x, y: ys[r] }));
  };
  place(leftIdx, CENTER_X - 232);
  place(rightIdx, CENTER_X + 232);
  return pts;
}

// One source (node 0) on the left fanning out to many targets on the right.
function arrangeFanout(nodes: GraphNode[], band: Band): Pt[] {
  const pts: Pt[] = [{ x: X_MIN + 110, y: band.cy }];
  const targets = nodes.length - 1;
  if (targets < 4) {
    const ys = spread(targets, band.top + 42, band.top + band.height - 42);
    for (let i = 1; i < nodes.length; i += 1) pts.push({ x: X_MAX - 110, y: ys[i - 1] });
    return pts;
  }
  if (targets === 4) {
    const spreadY = Math.min(170, Math.max(120, band.height / 2 - 48));
    const xs = [CENTER_X + 40, X_MAX - 80];
    const ys = [band.cy - spreadY, band.cy - spreadY * 0.5, band.cy + spreadY, band.cy + spreadY * 0.5];
    for (let i = 0; i < targets; i += 1) pts.push({ x: xs[i % 2], y: ys[i] });
    return pts;
  }
  const rows = Math.ceil(targets / 2);
  // Leave a real caption lane between the target columns. All fanout captions
  // sit on the far side of their icon (away from the incoming arrow), so the
  // inner column needs more than one icon-width before the outer column begins.
  const xs = [CENTER_X + 40, X_MAX - 80];
  const ys = stackedYs(rows, band, 190);
  for (let i = 0; i < targets; i += 1) pts.push({ x: xs[i % 2], y: ys[Math.floor(i / 2)] });
  return pts;
}

// Many sources on the left converging into one target (the LAST node) on the right.
function arrangeConvergence(nodes: GraphNode[], band: Band): Pt[] {
  const sources = nodes.length - 1;
  const pts: Pt[] = [];
  if (sources < 4) {
    const ys = spread(sources, band.top + 42, band.top + band.height - 42);
    for (let i = 0; i < sources; i += 1) pts.push({ x: X_MIN + 110, y: ys[i] });
  } else {
    const rows = Math.ceil(sources / 2);
    // Mirror the fanout caption lane: source captions sit to the left, away from
    // their outgoing arrows, with enough separation from the preceding column.
    const xs = [X_MIN + 80, CENTER_X - 40];
    const ys = stackedYs(rows, band, 190);
    for (let i = 0; i < sources; i += 1) pts.push({ x: xs[i % 2], y: ys[Math.floor(i / 2)] });
  }
  pts.push({ x: X_MAX - 110, y: band.cy }); // target
  return pts;
}

// A sequence that loops back to the start (the loop arc is drawn above the row).
function arrangeLoopback(nodes: GraphNode[], band: Band): Pt[] {
  return adaptiveXs(nodes.length, 360).map((x) => ({ x, y: band.cy + band.height * 0.16 }));
}

// Compact rows of small icon + side caption (the reference style for feature /
// factor lists). 6+ items split into two columns. The whole block is centred by
// the widest caption so it never hugs the left edge.
function arrangeList(nodes: GraphNode[], band: Band, iconSize: number): Pt[] {
  const n = nodes.length;
  const maxCap = Math.max(6, ...nodes.map((nd) => captionMaxChars(nd.caption)));
  const blockW = iconSize + 18 + maxCap * 24 * 0.6 + 10;
  const columnGap = 120;
  // Rows are pitched by their own height, so the box measures the content.
  const pitch = iconSize + 44;
  const columns = bestColumnCount(n, blockW, columnGap, pitch);
  const rows = Math.ceil(n / columns);
  const totalW = columns * blockW + (columns - 1) * columnGap;
  const colXs = Array.from(
    { length: columns },
    (_, c) => CENTER_X - totalW / 2 + c * (blockW + columnGap) + iconSize / 2,
  );
  const ys = stackedYs(rows, band, pitch);
  // Fill each column top-to-bottom before starting the next, so a wrapped list
  // still reads down one side and then the other.
  return nodes.map((_, i) => ({ x: colXs[Math.floor(i / rows)], y: ys[i % rows] }));
}

// Nodes evenly on a ring (a real cycle), arrows flow around it. A distinct loop
// visual from the linear loopback.
function arrangeCycle(
  nodes: GraphNode[],
  band: Band,
  iconSize: number,
  contextIds = cycleContextNodeIds(nodes),
): Pt[] {
  const contextSet = new Set(contextIds);
  const steps = contextIds.length ? nodes.filter((node) => !contextSet.has(node.id)) : nodes;
  const n = steps.length;
  const cx = CENTER_X;
  const cy = band.cy;
  // A compact ellipse leaves room for labels while letting the scene-wide fit
  // enlarge the semantic icons. The previous near-edge ring made 220px icons
  // dictate a 1150px envelope and produced a sparse 9% settled frame.
  const rx = Math.min((X_MAX - X_MIN) * 0.3, 285);
  // A retained centre caption occupies the same lower lane as the bottom ring
  // step. Give contextual cycles a density-aware vertical radius so the solver
  // does not have to shrink every icon by a third just to separate those boxes.
  const ry = contextIds.length
    ? clampInt(iconSize + 36, 190, 220)
    : Math.min(Math.max(110, band.height / 2 - 92), 170);
  const ring = steps.map((_, i) => {
    const a = (-90 + (360 / n) * i) * (Math.PI / 180);
    return { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) };
  });
  let ringIndex = 0;
  return nodes.map((node) => {
    const contextIndex = contextIds.indexOf(node.id);
    if (contextIndex < 0) return ring[ringIndex++];
    if (contextIds.length === 1) return { x: cx, y: cy };
    // An icon hub plus a short factual note form one compact centre lockup.
    // Keep the icon slightly high and the textual context beneath it. The 52px
    // lift leaves a real gutter to the top ring step; 58px left only 5px and
    // triggered the global asset-collision shrink for every process icon.
    return node.kind === "note" || node.kind === "bullets"
      ? { x: cx, y: cy + 42 }
      : { x: cx, y: cy - 52 + contextIndex * 16 };
  });
}

/** Metrics and explicit cycle hubs belong in the middle, not on the process ring. */
function cycleContextNodeIds(nodes: GraphNode[]): string[] {
  const ids: string[] = [];
  const first = nodes[0];
  if (
    nodes.length >= 5 &&
    first &&
    (first.role === "hero" || first.role === "primary" || /\b(?:cycle|loop|system|process)\b/i.test(first.caption ?? ""))
  ) {
    ids.push(first.id);
  }
  if (nodes.length >= 4) {
    for (const node of nodes) {
      if (ids.includes(node.id)) continue;
      if (node.kind !== "value" && node.kind !== "note" && node.kind !== "bullets") continue;
      // Keep at least three real process steps on the ring, and avoid turning
      // the centre into a second list.
      if (ids.length >= 2 || nodes.length - ids.length - 1 < 3) break;
      ids.push(node.id);
    }
  }
  return ids;
}

function arrangeNodes(
  zone: GraphZone,
  nodes: GraphNode[],
  band: Band,
  iconSize = 150,
  cycleContextIds: readonly string[] = [],
  branchDecisionId?: string,
): Pt[] {
  // A lone node always sits dead-centre of its band (never stranded in a corner).
  if (nodes.length === 1) return [{ x: CENTER_X, y: band.cy }];

  switch (zone.arrange) {
    case "column":
    case "stack":
      return arrangeColumn(nodes, band, iconSize);
    case "list":
    case "checklist":
      return arrangeList(nodes, band, iconSize);
    case "cards":
      return arrangeRow(nodes, band);
    case "grid":
      return arrangeGrid(nodes, band);
    case "radial":
      return nodes.length >= 3 ? arrangeRadial(nodes, band) : arrangeRow(nodes, band);
    case "branch":
      // A real branch needs action+decision+2 outcomes; otherwise lay out as a flow.
      return nodes.length >= 4 ? arrangeBranch(nodes, band, iconSize, branchDecisionId) : arrangeRow(nodes, band);
    case "ladder":
      return nodes.length > 5 ? arrangeFlow(nodes, band, iconSize) : arrangeLadder(nodes, band);
    case "hero":
      return arrangeHero(nodes, band);
    case "comparison":
      return arrangeComparison(nodes, band);
    case "fanout":
    case "convergence":
      // Need at least one source AND one target; else a plain row reads better.
      return nodes.length >= 2 ? (zone.arrange === "fanout" ? arrangeFanout(nodes, band) : arrangeConvergence(nodes, band)) : arrangeRow(nodes, band);
    case "loopback":
      return arrangeLoopback(nodes, band);
    case "cycle":
      return nodes.length >= 3 ? arrangeCycle(nodes, band, iconSize, [...cycleContextIds]) : arrangeLoopback(nodes, band);
    case "row":
      return arrangeRow(nodes, band);
    case "flow":
      return arrangeFlow(nodes, band, iconSize);
    default:
      return arrangeRow(nodes, band);
  }
}

// Whether a zone's auto-connectors should run (the arrange actually placed nodes
// in its canonical shape rather than degrading to a row).
function patternActive(zone: GraphZone): boolean {
  const n = zone.nodes.length;
  if (n <= 1) return false;
  switch (zone.arrange) {
    case "radial":
      return n >= 3;
    case "branch":
      return n >= 4;
    case "fanout":
    case "convergence":
      return n >= 2;
    case "cycle":
      return n >= 3;
    default:
      return true;
  }
}

function sideCaptionSide(zone: GraphZone, node: GraphNode, index: number, count: number): "left" | "right" | null {
  if (zone.arrange === "stack" || zone.arrange === "column") return "right";
  if (zone.arrange === "list" || zone.arrange === "checklist") return "right";
  if (zone.arrange === "cycle" && count >= 3 && index > 0) {
    const angle = (-90 + (360 / count) * index) * (Math.PI / 180);
    return Math.cos(angle) >= 0 ? "right" : "left";
  }
  if (zone.arrange === "radial" && count >= 4 && index > 0) {
    const spokes = count - 1;
    const angle = (-90 + (360 / spokes) * (index - 1)) * (Math.PI / 180);
    return Math.cos(angle) >= 0 ? "right" : "left";
  }
  if (zone.arrange === "convergence" && index < count - 1) {
    return "left";
  }
  if (zone.arrange === "fanout" && index > 0) {
    return "right";
  }
  // Dense comparison columns read as compact side-caption rows (captions point
  // OUTWARD, away from the divider) — below-captions would stack too tall.
  if (zone.arrange === "comparison" && count >= 4) {
    return node.side ?? (index < Math.ceil(count / 2) ? "left" : "right");
  }
  return null;
}

function sideCaptionElement(
  id: string,
  caption: string,
  pt: Pt,
  size: number,
  side: "left" | "right",
  step: number,
  // A value ("$10,000", "2X") renders as a BIGGER line under the side caption —
  // compact rows have no room for a below-icon number, but the number should
  // still pop like a headline figure.
  value?: string,
): VisualElement[] {
  const captionText = wrapCaption(caption);
  // Compose at the size that will actually be drawn, so side-caption placement
  // and de-overlap measure the real thing (see typeRhythm).
  const fontSize = typeRhythm.caption;
  const valueFontSize = typeRhythm.valueCompact;
  const width = Math.max(
    captionTextWidth(captionText, fontSize),
    value ? captionTextWidth(value, valueFontSize) : 0,
  );
  const gap = 18;
  const x =
    side === "left"
      ? pt.x - size / 2 - gap - width / 2
      : pt.x + size / 2 + gap + width / 2;
  // Centre the block (caption + value) on the icon so multi-line blocks extend
  // both ways instead of stacking down into the next row.
  const captionLines = captionText.split("\n").length;
  const totalLines = captionLines + (value ? 1.25 : 0);
  const y = pt.y + 8 - (totalLines - 1) * fontSize * 0.55;
  const out = [textElement(id, captionText, x, y, fontSize, step, 0.1)];
  if (value) {
    out.push(textElement(`${id}v`, value, x, y + captionLines * fontSize * 1.18 + 6, valueFontSize, step, 0.18));
  }
  return out;
}

// Large readable icons that fill the board (the fit transform keeps them
// roughly consistent across scenes).
function baseSizeFor(zone: GraphZone, count: number): number {
  switch (zone.arrange) {
    case "grid":
      return count > 4 ? 170 : 195;
    case "radial":
      return count >= 5 ? 165 : 155;
    case "branch":
      return 185;
    case "ladder":
      return count === 5 ? 195 : 170;
    case "hero":
      return 280;
    case "stack":
    case "column":
      return 170;
    case "comparison":
      return count <= 4 ? 185 : count <= 6 ? 152 : 135;
    case "fanout":
    case "convergence":
      return 185;
    case "cycle":
      return 170;
    case "cards":
      return count <= 3 ? 178 : 152;
    case "row":
    case "flow":
    case "loopback":
    default:
      return count <= 2 ? 235 : count === 3 ? 205 : count === 4 ? 205 : count === 5 ? 195 : 155;
  }
}

// Zones whose internal element sizes are intentionally different from normal
// icon zones (compact list rows, band rects, a pie, an annotated hero…). They
// neither contribute to nor inherit the scene-wide uniform icon size.
const SPECIAL_SIZING = new Set<ZoneArrange>(["list", "checklist", "bands", "timeline", "annotate", "pie"]);

// ---------------------------------------------------------------------------
// Connector routing (content-aware, from real node centres)
// ---------------------------------------------------------------------------

function connectorKey(from: Placed, to: Placed, kind: "arrow" | "line" | "loop"): string {
  return `${from.node.id}->${to.node.id}:${kind}`;
}

// A connector must appear with the LATER of its two endpoints — revealing it
// with `to` while `from` arrives in a later beat leaves an arrow dangling from
// empty board.
function laterEndpoint(from: Placed, to: Placed): { beat: number; step: number } {
  if (from.node.beat !== to.node.beat) {
    return from.node.beat > to.node.beat ? { beat: from.node.beat, step: from.step } : { beat: to.node.beat, step: to.step };
  }
  return { beat: to.node.beat, step: Math.max(from.step, to.step) };
}

function connect(
  idBase: string,
  from: Placed,
  to: Placed,
  kind: "arrow" | "line",
  label: string | undefined,
  tone?: Tone,
  clearance = CONNECTOR_CLEARANCE,
): Placement[] {
  const dx = to.cx - from.cx;
  const dy = to.cy - from.cy;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  // Captions sit BELOW each node, so a line leaving downward (uy>0) or arriving
  // from below (uy<0) must clear that caption instead of piercing it.
  const fromGap = from.r + clearance + (uy > 0.35 ? from.captionH : 0);
  const toGap = to.r + clearance + (uy < -0.35 ? to.captionH : 0);
  const start: Pt = { x: from.cx + ux * fromGap, y: from.cy + uy * fromGap };
  const end: Pt = { x: to.cx - ux * toGap, y: to.cy - uy * toGap };
  // If the two nodes are so close there's no clear gap, a connector would just
  // overlap them — skip it rather than draw a stub through the icons.
  const span = (end.x - start.x) * ux + (end.y - start.y) * uy;
  if (span < MIN_CONNECTOR_SPAN) return [];
  const at = laterEndpoint(from, to);
  const out: Placement[] = [
    {
      beatIndex: at.beat,
      element: {
        ...lineElement(idBase, start, end, kind, at.step, 0.16),
        layoutRole: "connector",
        connectorFrom: from.node.id,
        connectorTo: to.node.id,
        ...(tone ? { tone } : {}),
      },
    },
  ];
  if (label) {
    out.push({
      beatIndex: at.beat,
      element: connectorLabel(`${idBase}_l`, label, (start.x + end.x) / 2, (start.y + end.y) / 2, at.step, tone),
    });
  }
  return out;
}

// A loop-back connector routed up and over the two nodes (e.g. a "REPEAT" cycle).
function loopConnect(idBase: string, from: Placed, to: Placed, label: string | undefined, tone?: Tone): Placement[] {
  const topY = Math.min(from.cy, to.cy) - Math.max(from.r, to.r) - 46;
  const a: Pt = { x: from.cx, y: from.cy - from.r - 6 };
  const b: Pt = { x: from.cx, y: topY };
  const c: Pt = { x: to.cx, y: topY };
  const d: Pt = { x: to.cx, y: to.cy - to.r - 6 };
  const at = laterEndpoint(from, to);
  const toneField = tone ? { tone } : {};
  const connectorMetadata = {
    layoutRole: "connector" as const,
    connectorFrom: from.node.id,
    connectorTo: to.node.id,
  };
  const out: Placement[] = [
    {
      beatIndex: at.beat,
      element: {
        ...lineElement(`${idBase}_a`, a, b, "line", at.step, 0.16),
        ...toneField,
        ...connectorMetadata,
      },
    },
    {
      beatIndex: at.beat,
      element: {
        ...lineElement(`${idBase}_b`, b, c, "line", at.step, 0.18),
        ...toneField,
        ...connectorMetadata,
      },
    },
    {
      beatIndex: at.beat,
      element: {
        ...lineElement(`${idBase}_c`, c, d, "arrow", at.step, 0.2),
        ...toneField,
        ...connectorMetadata,
      },
    },
  ];
  if (label) {
    out.push({
      beatIndex: at.beat,
      element: connectorLabel(`${idBase}_l`, label, (from.cx + to.cx) / 2, topY, at.step, tone),
    });
  }
  return out;
}

/** Caption a top/bottom cycle step radially away from the ring. */
function verticalCycleCaptionElement(
  id: string,
  caption: string,
  pt: Pt,
  size: number,
  side: "top" | "bottom",
  step: number,
): VisualElement {
  const text = wrapCaption(caption);
  const lines = text.split("\n");
  const lineHeight = typeRhythm.caption * 1.05;
  const y = side === "top"
    ? pt.y - size / 2 - 18 - (lines.length - 1) * lineHeight
    : pt.y + size / 2 + 34;
  return textElement(id, text, pt.x, y, typeRhythm.caption, step, 0.1);
}

// A relationship between two radial spokes belongs outside the hub-and-spoke
// star. Route it beneath the ring so it cannot slash through the focal object or
// another spoke; this is the radial equivalent of a loopback perimeter edge.
function radialCrossConnect(
  idBase: string,
  from: Placed,
  to: Placed,
  label: string | undefined,
  tone?: Tone,
): Placement[] {
  const bottomY = Math.min(744, Math.max(from.cy + from.r, to.cy + to.r) + 46);
  const a: Pt = { x: from.cx, y: from.cy + from.r + 6 };
  const b: Pt = { x: from.cx, y: bottomY };
  const c: Pt = { x: to.cx, y: bottomY };
  const d: Pt = { x: to.cx, y: to.cy + to.r + 6 };
  const at = laterEndpoint(from, to);
  const metadata = {
    layoutRole: "connector" as const,
    connectorFrom: from.node.id,
    connectorTo: to.node.id,
    ...(tone ? { tone } : {}),
  };
  const out: Placement[] = [
    { beatIndex: at.beat, element: { ...lineElement(`${idBase}_a`, a, b, "line", at.step, 0.16), ...metadata } },
    { beatIndex: at.beat, element: { ...lineElement(`${idBase}_b`, b, c, "line", at.step, 0.18), ...metadata } },
    { beatIndex: at.beat, element: { ...lineElement(`${idBase}_c`, c, d, "arrow", at.step, 0.2), ...metadata } },
  ];
  if (label) {
    out.push({ beatIndex: at.beat, element: connectorLabel(`${idBase}_l`, label, (b.x + c.x) / 2, bottomY, at.step, tone) });
  }
  return out;
}

/** Join the end of a snake row to the next row without crossing either caption. */
function snakeTurnConnect(idBase: string, from: Placed, to: Placed): Placement[] {
  const at = laterEndpoint(from, to);
  const gutter = 10;
  const start: Pt = { x: from.cx + from.r + gutter, y: from.cy };
  const end: Pt = { x: to.cx + to.r + gutter, y: to.cy };
  const outerX = Math.max(start.x, end.x) + 42;
  const metadata = {
    layoutRole: "connector" as const,
    connectorFrom: from.node.id,
    connectorTo: to.node.id,
  };
  return [
    {
      beatIndex: at.beat,
      element: { ...lineElement(`${idBase}_a`, start, { x: outerX, y: start.y }, "line", at.step, 0.16), ...metadata },
    },
    {
      beatIndex: at.beat,
      element: { ...lineElement(`${idBase}_b`, { x: outerX, y: start.y }, { x: outerX, y: end.y }, "line", at.step, 0.18), ...metadata },
    },
    {
      beatIndex: at.beat,
      element: { ...lineElement(`${idBase}_c`, { x: outerX, y: end.y }, end, "arrow", at.step, 0.2), ...metadata },
    },
  ];
}

/**
 * A direct edge whose endpoints have a sibling between them cannot enter the
 * target through its facing side without crossing that sibling. Promote it to
 * a compact over-the-row arc so it uses the target's top port instead.
 */
function hasInterveningRowNode(from: Placed, to: Placed, placed: Iterable<Placed>): boolean {
  const rowTolerance = Math.max(from.r, to.r) * 0.8;
  if (Math.abs(from.cy - to.cy) > rowTolerance) return false;
  const left = Math.min(from.cx, to.cx);
  const right = Math.max(from.cx, to.cx);
  const rowY = (from.cy + to.cy) / 2;
  return [...placed].some((candidate) =>
    candidate !== from &&
    candidate !== to &&
    candidate.cx > left &&
    candidate.cx < right &&
    Math.abs(candidate.cy - rowY) <= Math.max(rowTolerance, candidate.r * 0.8),
  );
}

/**
 * A connector's label, set on a chip that sits ON the line.
 *
 * The old label floated 16px above the stroke at caption size, which read as a
 * stray word rather than as this arrow's meaning — and once labels got long
 * enough to be useful, the line ran straight through them. A chip centred on the
 * line is the infographic idiom: the arrow explains itself. Its final position
 * is decided later by placeConnectorLabels, which can see the whole board.
 */
function connectorLabel(id: string, label: string, cx: number, cy: number, step: number, tone?: Tone): VisualElement {
  const token = toneToken(tone);
  return {
    ...textElement(id, wrapConnectorLabel(label), cx, cy, CONNECTOR_LABEL_FONT, step, 0.2),
    pill: true,
    layoutRole: "decoration",
    ...(token ? { tone, textFill: token.ink } : {}),
  };
}

/** Keep a longer connector label to two short lines so the chip stays compact. */
function wrapConnectorLabel(label: string): string {
  const up = label.toUpperCase().trim().slice(0, CONNECTOR_LABEL_MAX);
  if (up.length <= 14 || !up.includes(" ")) return up;
  const words = up.split(/\s+/);
  let best = up;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i += 1) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = `${a}\n${b}`;
    }
  }
  return best;
}

/** Preserve the graph's visual grammar in the flat storyboard/checkpoint. */
function sceneCompositionForGraph(scene: GraphScene): SceneComposition {
  const arrange = scene.plannedPattern ?? scene.zones[0]?.arrange ?? "flow";
  switch (arrange) {
    case "cycle":
    case "loopback":
      return "cycle";
    case "branch":
      return "branch";
    case "comparison":
      return "compare";
    case "radial":
    case "fanout":
    case "convergence":
    case "hero":
    case "annotate":
      return "hub";
    case "column":
    case "stack":
    case "list":
    case "checklist":
      return "stack";
    case "grid":
    case "cards":
      return "scatter";
    case "bands":
    case "pie":
      return "balance";
    default:
      return "flow";
  }
}

// ---------------------------------------------------------------------------
// Compose one scene graph into positioned elements
// ---------------------------------------------------------------------------

function composeGraphScene(scene: GraphScene, sceneIndex: number): Scene {
  const sid = sceneIndex + 1;
  const sceneTitle = cleanSceneTitle(scene.title) ?? scene.title;
  // A scene title is already the strongest label on the board. Repeating it
  // beneath the first icon wastes scarce vertical space and creates the
  // title/STEP/caption pile-ups seen in generated explainers. Keep the node and
  // its value/imagery, but suppress only a caption that is semantically the same
  // as the title. Timeline points are the exception: their labels are spatially
  // attached to a marker, so removing one creates an anonymous point.
  const timelineNodeIds = new Set(
    scene.zones.filter((zone) => zone.arrange === "timeline").flatMap((zone) => zone.nodes),
  );
  const displayNodes = scene.nodes.map((node) =>
    node.kind !== "note" &&
    !timelineNodeIds.has(node.id) &&
    captionRepeatsSceneTitle(node.caption, sceneTitle)
      ? { ...node, caption: undefined }
      : node,
  );
  const nodeById = new Map(displayNodes.map((n) => [n.id, n]));
  const beatCount = scene.beats.length;
  const clampBeat = (b: number) => clampInt(b, 0, beatCount - 1);

  const placedById = new Map<string, Placed>();
  const placements: Placement[] = [];
  const autoConnectorKeys = new Set<string>();

  // Per-beat running reveal-step counter (so nodes appear in narration order).
  const stepByBeat = new Map<number, number>();
  const nextStep = (beat: number): number => {
    const cur = stepByBeat.get(beat) ?? 0;
    stepByBeat.set(beat, cur + 1);
    return Math.min(cur, 7);
  };
  const stepForNode = (node: GraphNode, beat: number): number => {
    if (node.cue === undefined) return nextStep(beat);
    const step = clampInt(node.cue, 0, 8);
    stepByBeat.set(beat, Math.max(stepByBeat.get(beat) ?? 0, step + 1));
    return step;
  };

  let fillIdx = 0;

  // ONE consistent icon size for the whole scene (the smallest any zone needs),
  // so icons don't jump between tiny and huge within a scene. Heroes get a modest
  // bump; value/grid icons derive from this too. Special-content zones (lists,
  // bands, pie…) size their own elements and don't drag the shared size down.
  const sizingZones = scene.zones.filter((z) => !SPECIAL_SIZING.has(z.arrange));
  // Seven- and eight-node comparisons deliberately request 135px icons so four
  // paired rows plus group headings remain readable after the scene-wide fit.
  // The old global 148px floor silently undid that composition-specific choice.
  const sceneSizeFloor = sizingZones.some(
    (zone) => zone.arrange === "comparison" && zone.nodes.length > 6,
  )
    ? 135
    : 148;
  const baseSceneSize = sizingZones.length
    ? clampInt(
        Math.min(...sizingZones.map((z) => baseSizeFor(z, z.nodes.length))),
        sceneSizeFloor,
        215,
      )
    : 176;

  // If the zones' true height needs exceed the canvas, shrink the shared icon
  // size by ONE uniform factor — every zone scales together (no single zone
  // collapsing into tiny icons next to full-size neighbours). No artificial
  // floor: a dense scene gets uniformly smaller icons, never overlap.
  const sceneDensity = inferredSceneDensity(scene);
  // "Dense" describes how much information the director intended, but a scene
  // that actually contains only 2-5 nodes still has ample room. Do not make a
  // four-object explanation look sparse merely because the brief used that word.
  // Cycle hubs and factual center notes are context, not extra process steps.
  // Counting them made an otherwise simple four-step cycle shrink as though it
  // contained six competing ideas (the water-cycle recap fell from 170px to
  // roughly 156px icons). Exclude only cycle-owned context from this threshold;
  // all other nodes still contribute normally.
  const cycleDensityContextIds = new Set(
    scene.zones.flatMap((zone) => {
      if (zone.arrange !== "cycle") return [];
      const zoneNodes = zone.nodes
        .map((id) => nodeById.get(id))
        .filter((node): node is GraphNode => Boolean(node));
      return cycleContextNodeIds(zoneNodes);
    }),
  );
  const densityNodeCount = Math.max(1, scene.nodes.length - cycleDensityContextIds.size);
  const densityMultiplier = sceneDensity === "dense" && densityNodeCount <= 5
    ? 1
    : densityScale[sceneDensity];
  const bandGap = scene.zones.length > 1 ? 34 : 0;
  const bandAvailable = Y_BOT - Y_TOP - bandGap * (scene.zones.length - 1);
  const baseReq = scene.zones.reduce((s, z) => s + zoneRequiredPx(z, baseSceneSize), 0) || 1;
  // A single-zone scene is hard-fitted to the safe frame after composition.
  // Shrinking it here as well applies the same constraint twice and was the
  // reason fanout icons rendered near 110px despite ample final-frame space.
  // Multi-zone scenes still need a shared pre-shrink to keep their bands sane.
  const shrink = scene.zones.length === 1 ? 1 : Math.min(1, bandAvailable / baseReq);
  const sceneSize = clampInt(baseSceneSize * densityMultiplier * shrink, 64, 240);
  const bands = allocateBands(
    scene.zones.map((z) => zoneRequiredPx(z, sceneSize)),
    bandAvailable,
    bandGap,
  );
  // An arrangement implies connectors (flow chains its nodes, radial spokes out
  // from the hub). When the designer ALSO declared that edge, they said something
  // the arrangement cannot: a label and a tone. The declared edge wins — the
  // implied one is skipped so the pair is drawn once, carrying its meaning.
  const declaredEdgeKeys = new Set(
    scene.edges.map((edge) => `${edge.from}->${edge.to}:${edge.kind === "line" || edge.kind === "loop" ? edge.kind : "arrow"}`),
  );
  const isDeclared = (from: Placed, to: Placed, kind: "arrow" | "line" | "loop"): boolean =>
    declaredEdgeKeys.has(connectorKey(from, to, kind));

  const addAutoConnector = (
    idBase: string,
    from: Placed,
    to: Placed,
    kind: "arrow" | "line",
    label: string | undefined,
    clearance?: number,
  ) => {
    if (isDeclared(from, to, kind)) return;
    autoConnectorKeys.add(connectorKey(from, to, kind));
    placements.push(...connect(idBase, from, to, kind, label, undefined, clearance));
  };
  const addAutoBranchConnector = (
    idBase: string,
    from: Placed,
    to: Placed,
    label?: string,
  ) => {
    if (isDeclared(from, to, "arrow")) return;
    autoConnectorKeys.add(connectorKey(from, to, "arrow"));
    placements.push(...connect(
      idBase,
      { ...from, captionH: 0 },
      { ...to, captionH: 0 },
      "arrow",
      label,
      undefined,
      1,
    ));
  };
  const addAutoLoop = (idBase: string, from: Placed, to: Placed, label: string | undefined) => {
    if (isDeclared(from, to, "loop")) return;
    autoConnectorKeys.add(connectorKey(from, to, "loop"));
    placements.push(...loopConnect(idBase, from, to, label));
  };

  // --- Special content zones (drawn entirely here, not via the icon path) ---

  // Colored spectrum bands + range captions + a direction arrow underneath
  // (score bands, severity levels, tiers).
  const BAND_RAMP = ["#e25b4a", "#ef8c3b", "#f2cf4a", "#8fce6f", "#5cb85c"];
  const composeBands = (zi: number, band: Band, nodes: GraphNode[]) => {
    const n = nodes.length;
    const gap = 22;
    const bandW = (X_MAX - X_MIN - gap * (n - 1)) / n;
    const bandH = clampInt(band.height * 0.34, 64, 108);
    const bandY = band.top + Math.min(26, band.height * 0.08);
    let lastPlaced: Placed | null = null;
    // Lowest ink under any band. The direction arrow used to sit at a FIXED
    // offset, which a two-line caption's value overshot by a few pixels — so the
    // arrow was drawn straight through "+ POINTS" and "BIG BOOST".
    let stackBottom = bandY + bandH;
    nodes.forEach((node, i) => {
      const beat = clampBeat(node.beat);
      const step = stepForNode(node, beat);
      const x = X_MIN + i * (bandW + gap);
      const cx = x + bandW / 2;
      const color = BAND_RAMP[n <= 1 ? 2 : Math.round((i * (BAND_RAMP.length - 1)) / (n - 1))];
      placements.push({
        beatIndex: beat,
        element: {
          id: `el_s${sid}_${node.id}`,
          type: "rect",
          x: Math.round(x),
          y: Math.round(bandY),
          width: Math.round(bandW),
          height: bandH,
          fill: toneToken(node.tone)?.solid ?? color,
          strokeWidth: 5,
          delay: 0,
          revealStep: step,
        },
      });
      if (node.caption) {
        const caption = toned(textElement(`el_s${sid}_${node.id}_c`, wrapCaption(node.caption), cx, bandY + bandH + 46, typeRhythm.caption, step, 0.12), node);
        placements.push({ beatIndex: beat, element: caption });
        const box = visualElementBounds(caption);
        stackBottom = Math.max(stackBottom, box.y + box.height);
      }
      if (node.value) {
        const capLines = node.caption ? wrapCaption(node.caption).split("\n").length : 0;
        const value = textElement(`el_s${sid}_${node.id}_v`, node.value, cx, valueBaselineBelow(bandY + bandH + 46, capLines, typeRhythm.valueCompact), typeRhythm.valueCompact, step, 0.18);
        placements.push({ beatIndex: beat, element: value });
        const box = visualElementBounds(value);
        stackBottom = Math.max(stackBottom, box.y + box.height);
      }
      const placed: Placed = { node: { ...node, beat }, cx, cy: bandY + bandH / 2, size: bandH, r: bandH / 2, step, captionH: 96 };
      placedById.set(node.id, placed);
      lastPlaced = placed;
    });
    if (lastPlaced) {
      const lp = lastPlaced as Placed;
      const y = Math.round(Math.max(bandY + bandH + 132, stackBottom + BAND_ARROW_GAP));
      placements.push({
        beatIndex: lp.node.beat,
        element: lineElement(`el_s${sid}_z${zi}_dir`, { x: X_MIN + 6, y }, { x: X_MAX - 6, y }, "arrow", lp.step, 0.3, 6),
      });
    }
  };

  // Points along a horizontal line: icon above, marker on the line, caption (and
  // value) below — oldest → newest, step N of M, eras.
  const composeTimeline = (zi: number, band: Band, nodes: GraphNode[]) => {
    const n = nodes.length;
    const lineY = band.top + band.height * 0.56;
    const xs = spread(n, X_MIN + 90, X_MAX - 90);
    const tIcon = clampInt(band.height * 0.42, 104, 165);
    const firstBeat = Math.min(...nodes.map((node) => clampBeat(node.beat)));
    placements.push({
      // Node order is spatial, not necessarily chronological. Anchor the spine
      // to the earliest narrated point so no marker can float alone for a beat.
      beatIndex: firstBeat,
      element: lineElement(`el_s${sid}_z${zi}_tl`, { x: X_MIN + 10, y: lineY }, { x: X_MAX - 10, y: lineY }, "line", 0, 0, 5),
    });
    nodes.forEach((node, i) => {
      const beat = clampBeat(node.beat);
      const step = stepForNode(node, beat);
      const myFill = fillIdx++;
      const cx = xs[i];
      const iconCy = lineY - 34 - tIcon / 2;
      if (node.concept) {
        const timelineNode = node.role === "normal" ? { ...node, role: "supporting" as const } : node;
        placements.push({ beatIndex: beat, element: iconElement(`el_s${sid}_${node.id}`, timelineNode, cx, iconCy, tIcon, false, step, myFill) });
      }
      placements.push({
        beatIndex: beat,
        element: {
          id: `el_s${sid}_${node.id}_m`,
          type: "node",
          x: Math.round(cx - 13),
          y: Math.round(lineY - 13),
          width: 26,
          height: 26,
          fill: toneFill(node, myFill),
          delay: 0.1,
          revealStep: step,
        },
      });
      if (node.caption) {
        placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}_c`, wrapCaption(node.caption), cx, lineY + 52, typeRhythm.caption, step, 0.14), node) });
      }
      if (node.value) {
        const capLines = node.caption ? wrapCaption(node.caption).split("\n").length : 0;
        placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}_v`, node.value, cx, valueBaselineBelow(lineY + 52, capLines, typeRhythm.valueCompact), typeRhythm.valueCompact, step, 0.2), node) });
      }
      placedById.set(node.id, { node: { ...node, beat }, cx, cy: iconCy, size: tIcon, r: tIcon / 2, step, captionH: 0 });
    });
  };

  // One hero object with leader-line text labels around it (product callouts,
  // labelled parts of a single thing). Node 0 = the hero; the rest are labels.
  const composeAnnotate = (zi: number, band: Band, nodes: GraphNode[]) => {
    const hero = nodes[0];
    const heroSize = clampInt(Math.min(band.height * 0.66, 360), 190, 360);
    const heroBeat = clampBeat(hero.beat);
    const heroStep = stepForNode(hero, heroBeat);
    const myFill = fillIdx++;
    const resolvedHero = { ...hero, role: "hero" as const };
    placements.push({ beatIndex: heroBeat, element: iconElement(`el_s${sid}_${hero.id}`, resolvedHero, CENTER_X, band.cy, heroSize, true, heroStep, myFill) });
    const heroCapH = hero.caption ? 44 + wrapCaption(hero.caption).split("\n").length * 32 : 0;
    placedById.set(hero.id, { node: { ...resolvedHero, beat: heroBeat }, cx: CENTER_X, cy: band.cy, size: heroSize, r: heroSize / 2, step: heroStep, captionH: heroCapH });

    const labels = nodes.slice(1);
    const rightCount = Math.ceil(labels.length / 2);
    const leftCount = labels.length - rightCount;
    const yFor = (count: number) => spread(count, band.cy - band.height * 0.3, band.cy + band.height * 0.3);
    const rightYs = yFor(rightCount);
    const leftYs = yFor(leftCount);
    let ri = 0;
    let li = 0;
    labels.forEach((node) => {
      const beat = clampBeat(node.beat);
      const step = stepForNode(node, beat);
      const right = ri < rightCount && (li >= leftCount || (ri <= li));
      const y = right ? rightYs[ri++] : leftYs[li++];
      const dir = right ? 1 : -1;
      const text = wrapCaption(node.caption ?? node.id);
      const textW = captionTextWidth(text, 26);
      const labelX = CENTER_X + dir * (heroSize / 2 + 168 + textW / 2);
      placements.push({ beatIndex: beat, element: textElement(`el_s${sid}_${node.id}`, text, labelX, y, typeRhythm.caption, step, 0.12) });
      const lineStart: Pt = { x: labelX - dir * (textW / 2 + 14), y: y - 8 };
      const lineEnd: Pt = { x: CENTER_X + dir * (heroSize / 2 + 14), y: y - 8 + (band.cy - y) * 0.22 };
      placements.push({ beatIndex: beat, element: lineElement(`el_s${sid}_${node.id}_l`, lineStart, lineEnd, "line", step, 0.18, 3.5) });
      placedById.set(node.id, { node: { ...node, beat }, cx: labelX, cy: y, size: 40, r: 20, step, captionH: 0 });
    });
  };

  // Composition pie: slice sizes from node values ("35%"), labels on leader lines
  // around the rim. Falls back to equal slices when values are missing.
  // ── Pie leader labels ────────────────────────────────────────────────────
  // A label used to be CENTRED on a fixed radial point, so a horizontal one
  // (its widest axis pointing at the pie) reached back over the slice it was
  // naming, and thin adjacent slices stacked their labels on top of each other.
  // Both are solved by measuring the label and pushing it out along its own
  // radius until it clears the pie — then until it clears its neighbours.
  // The renderer floors text at 28px (see richText), so composing at 25 only
  // hid the real size from the fit/legibility math. Compose at what is drawn.
  const PIE_LABEL_FONT = typeRhythm.caption;
  // Wide enough that a leader tick actually fits between the rim and the glyphs
  // — the label-to-slice link is the whole point of a leader label.
  const PIE_LABEL_GAP = 54;
  const PIE_LABEL_PAD = 20; // clear air between two labels
  const PIE_LABEL_MAX_PUSH = 260; // never chase a label off the canvas

  // How far a box reaches from its centre in direction (ux, uy) — the support
  // function of an axis-aligned box, exact for any direction.
  const boxSupport = (halfWidth: number, halfHeight: number, ux: number, uy: number): number =>
    Math.abs(ux) * halfWidth + Math.abs(uy) * halfHeight;

  /** The label's measured box when its text anchor sits at (ax, ay). */
  const pieLabelBox = (ax: number, ay: number, lines: string[]): Box => {
    const firstBaselineY = ay - (lines.length - 1) * PIE_LABEL_FONT * 0.58;
    return measureTextLines(lines, ax, firstBaselineY, PIE_LABEL_FONT, PIE_LABEL_FONT * 1.05);
  };

  const composePie = (zi: number, band: Band, nodes: GraphNode[]) => {
    // Only explicit percentages are allowed to become slices when at least two
    // are present. A total ("326M gallons") or conclusion ("closed system")
    // belongs beside the chart, never as a synthetic wedge.
    const percentageNodes = nodes.filter((node) => {
      if (!/%/.test(node.value ?? "")) return false;
      const value = Number.parseFloat((node.value ?? "").replace(/[^0-9.]/g, ""));
      return Number.isFinite(value) && value > 0;
    });
    const sliceNodes = percentageNodes.length >= 2 ? percentageNodes : nodes;
    const contextNodes = percentageNodes.length >= 2
      ? nodes.filter((node) => !percentageNodes.includes(node))
      : [];
    const hasContextRail = contextNodes.length > 0;
    const r = clampInt(Math.min(band.height / 2 - 26, hasContextRail ? 188 : 215), 120, hasContextRail ? 188 : 215);
    const cx = hasContextRail ? CENTER_X - 150 : CENTER_X;
    const cy = band.cy;
    const parsed = sliceNodes.map((n) => {
      const v = Number.parseFloat((n.value ?? "").replace(/[^0-9.]/g, ""));
      return Number.isFinite(v) && v > 0 ? v : 0;
    });
    const total = parsed.reduce((s, v) => s + v, 0);
    const shares = total > 0
      ? parsed.map((v) => (v > 0 ? v : total / Math.max(1, parsed.filter(Boolean).length) / 4))
      : sliceNodes.map(() => 1);
    const shareTotal = shares.reduce((s, v) => s + v, 0);

    type PieLabel = {
      node: GraphNode;
      beat: number;
      step: number;
      fill: string;
      a1: number;
      a2: number;
      mid: number; // slice mid-angle in screen radians (leader anchor on the rim)
      lines: string[];
      halfWidth: number;
      halfHeight: number;
      // Offset from the text anchor to the measured box centre — constant per
      // label, and what lets us position the BOX and derive the anchor after.
      offsetX: number;
      offsetY: number;
      angle: number; // label direction, free to drift off `mid` when crowded
      dist: number; // distance from the pie centre to the label box centre
    };

    let angle = 0;
    const labels: PieLabel[] = sliceNodes.map((node, i) => {
      const beat = clampBeat(node.beat);
      const step = stepForNode(node, beat);
      const fill = toneFill(node, fillIdx++);
      const sweep = (shares[i] / shareTotal) * 360;
      const a1 = angle;
      const a2 = angle + sweep;
      angle = a2;
      const mid = ((a1 + a2) / 2 - 90) * (Math.PI / 180);
      const caption = node.value && node.caption
        ? `${wrapCaption(node.caption)}\n${node.value}`
        : wrapCaption(node.caption ?? node.value ?? "");
      const lines = splitTextLines(upper(caption, 56), 4);
      const measured = pieLabelBox(0, 0, lines);
      const halfWidth = measured.width / 2;
      const halfHeight = measured.height / 2;
      return {
        node,
        beat,
        step,
        fill,
        a1,
        a2,
        mid,
        lines,
        halfWidth,
        halfHeight,
        offsetX: measured.x + halfWidth,
        offsetY: measured.y + halfHeight,
        angle: mid,
        // Start where the box's NEAR edge clears the rim. Centring on a fixed
        // radius is what used to lay wide horizontal labels over their slice.
        dist: r + PIE_LABEL_GAP + boxSupport(halfWidth, halfHeight, Math.cos(mid), Math.sin(mid)),
      };
    });

    const labelCentre = (label: PieLabel) => ({
      x: cx + Math.cos(label.angle) * label.dist,
      y: cy + Math.sin(label.angle) * label.dist,
    });
    const labelBox = (label: PieLabel): Box => {
      const centre = labelCentre(label);
      return {
        x: centre.x - label.halfWidth,
        y: centre.y - label.halfHeight,
        width: label.halfWidth * 2,
        height: label.halfHeight * 2,
      };
    };

    // Thin adjacent slices point their labels at nearly the same spot. Spread
    // the label directions apart first (cheap, and keeps the ring readable),
    // then push outward for whatever still overlaps.
    if (labels.length > 1) {
      const order = labels.map((_, i) => i).sort((a, b) => labels[a].angle - labels[b].angle);
      for (let pass = 0; pass < 6; pass += 1) {
        let moved = false;
        for (let k = 0; k < order.length; k += 1) {
          const a = labels[order[k]];
          const b = labels[order[(k + 1) % order.length]];
          const wrapped = k === order.length - 1;
          const gap = b.angle - a.angle + (wrapped ? Math.PI * 2 : 0);
          const needed = (a.halfHeight + b.halfHeight + PIE_LABEL_PAD) / Math.max(1, Math.min(a.dist, b.dist));
          if (gap >= needed) continue;
          const shift = (needed - gap) / 2;
          a.angle -= shift;
          b.angle += shift;
          moved = true;
        }
        if (!moved) break;
      }
      // Re-clear the rim: a rotated label presents a different width to it.
      for (const label of labels) {
        const minimum = r + PIE_LABEL_GAP +
          boxSupport(label.halfWidth, label.halfHeight, Math.cos(label.angle), Math.sin(label.angle));
        if (label.dist < minimum) label.dist = minimum;
      }

      const ceiling = labels.map((label) => label.dist + PIE_LABEL_MAX_PUSH);
      for (let pass = 0; pass < 24; pass += 1) {
        let collided = false;
        for (let i = 0; i < labels.length; i += 1) {
          for (let j = i + 1; j < labels.length; j += 1) {
            const a = labels[i];
            const b = labels[j];
            if (!boxesOverlap(labelBox(a), labelBox(b), PIE_LABEL_PAD)) continue;
            collided = true;
            // Push the outer one further out: separation grows with radius, and
            // moving the inner label would only walk it back over the pie.
            const outer = a.dist >= b.dist ? i : j;
            labels[outer].dist = Math.min(ceiling[outer], labels[outer].dist + 14);
          }
        }
        if (!collided) break;
      }
    }

    for (const label of labels) {
      const { node, beat, step } = label;
      placements.push({
        beatIndex: beat,
        element: {
          id: `el_s${sid}_${node.id}`,
          type: "pieSlice",
          x: Math.round(cx - r),
          y: Math.round(cy - r),
          width: r * 2,
          height: r * 2,
          a1: Math.round(label.a1 * 10) / 10,
          a2: Math.round(label.a2 * 10) / 10,
          fill: label.fill,
          delay: 0,
          revealStep: step,
        },
      });

      const centre = labelCentre(label);
      placements.push({
        beatIndex: beat,
        element: toned(
          textElement(
            `el_s${sid}_${node.id}_c`,
            label.lines.join("\n"),
            centre.x - label.offsetX,
            centre.y - label.offsetY,
            PIE_LABEL_FONT,
            step,
            0.16,
          ),
          node,
        ),
      });

      // Leader: from the rim at the slice's own mid-angle to just short of the
      // label's near edge — it must stop at the text, never run through it.
      const ux = Math.cos(label.angle);
      const uy = Math.sin(label.angle);
      const nearEdge = label.dist - boxSupport(label.halfWidth, label.halfHeight, ux, uy) - 12;
      const from = { x: cx + Math.cos(label.mid) * (r + 6), y: cy + Math.sin(label.mid) * (r + 6) };
      const to = { x: cx + ux * nearEdge, y: cy + uy * nearEdge };
      if (Math.hypot(to.x - from.x, to.y - from.y) > 12) {
        placements.push({
          beatIndex: beat,
          element: lineElement(`el_s${sid}_${node.id}_l`, from, to, "line", step, 0.2, 3.5),
        });
      }

      placedById.set(node.id, {
        node: { ...node, beat },
        cx: cx + Math.cos(label.mid) * r * 0.6,
        cy: cy + Math.sin(label.mid) * r * 0.6,
        size: r * 0.5,
        r: r * 0.25,
        step,
        captionH: 0,
      });
    }

    if (contextNodes.length) {
      const railX = CENTER_X + 360;
      const railTop = cy - Math.min(150, (contextNodes.length - 1) * 90);
      const railBottom = cy + Math.min(150, (contextNodes.length - 1) * 90);
      const railYs = spread(contextNodes.length, railTop, railBottom);
      contextNodes.forEach((node, index) => {
        const beat = clampBeat(node.beat);
        const step = stepForNode(node, beat);
        const y = railYs[index] ?? cy;
        if (node.value) {
          placements.push({
            beatIndex: beat,
            element: toned(
              textElement(
                `el_s${sid}_${node.id}_ctx_v`,
                node.value,
                railX,
                y - 12,
                typeRhythm.value,
                step,
              ),
              node,
            ),
          });
        }
        const caption = wrapCaption(node.caption ?? "");
        if (caption) {
          placements.push({
            beatIndex: beat,
            element: toned(
              textElement(
                `el_s${sid}_${node.id}_ctx_c`,
                caption,
                railX,
                y + (node.value ? 50 : 8),
                node.value ? typeRhythm.caption : typeRhythm.note,
                step,
                0.12,
              ),
              node,
            ),
          });
        }
        placedById.set(node.id, {
          node: { ...node, beat },
          cx: railX,
          cy: y,
          size: 120,
          r: 60,
          step,
          captionH: 0,
        });
      });
    }
  };

  scene.zones.forEach((zone, zi) => {
    const band = bands[zi];
    const nodes = zone.nodes.map((id) => nodeById.get(id)).filter((n): n is GraphNode => Boolean(n));
    // Caption de-duplication may remove the words that identify an explicit
    // cycle hub (for example a centre droplet captioned "WATER CYCLE"). Infer
    // that semantic role from the untouched graph and carry the stable id into
    // both placement and connector generation.
    const originalZoneNodes = zone.nodes
      .map((id) => scene.nodes.find((node) => node.id === id))
      .filter((node): node is GraphNode => Boolean(node));
    const zoneCycleContextIds = zone.arrange === "cycle" ? cycleContextNodeIds(originalZoneNodes) : [];
    const zoneCycleContextSet = new Set(zoneCycleContextIds);
    if (!nodes.length) return;

    // Special content zones compose all their own elements.
    if (zone.arrange === "bands") return composeBands(zi, band, nodes);
    if (zone.arrange === "timeline") return composeTimeline(zi, band, nodes);
    if (zone.arrange === "annotate" && nodes.length >= 2) return composeAnnotate(zi, band, nodes);
    if (zone.arrange === "pie" && nodes.length >= 2) return composePie(zi, band, nodes);

    // Compact list rows use their own smaller icon size; everything else shares
    // the scene-wide size.
    const isList = zone.arrange === "list" || zone.arrange === "checklist";
    const listRows = nodes.length >= 6 ? Math.ceil(nodes.length / 2) : nodes.length;
    const zoneIds = new Set(nodes.map((node) => node.id));
    const internalZoneEdges = scene.edges.filter((edge) => zoneIds.has(edge.from) && zoneIds.has(edge.to));
    const explicitBranchDecisionIds = new Set(
      nodes
        .filter((node) => internalZoneEdges.filter((edge) => edge.from === node.id).length >= 2)
        .map((node) => node.id),
    );
    // Six-node branches already occupy five logical columns. Density emphasis
    // must not enlarge them until their arrow lanes vanish; 170px remains at the
    // large-scale target while fitting the full prefix-and-split topology.
    const zoneIconSize = isList
      ? clampInt(Math.round(band.height / listRows) - 22, 56, 112)
      : zone.arrange === "branch" && nodes.length >= 6
        ? Math.min(sceneSize, 170)
        : sceneSize;
    const branchDecisionId = explicitBranchDecisionIds.size === 1
      ? [...explicitBranchDecisionIds][0]
      : undefined;
    const pts = arrangeNodes(zone, nodes, band, zoneIconSize, zoneCycleContextIds, branchDecisionId);

    nodes.forEach((node, i) => {
      const pt = pts[i] ?? { x: CENTER_X, y: band.cy };
      const beat = clampBeat(node.beat);
      const step = stepForNode(node, beat);
      const myFill = fillIdx++;
      const inferredRole =
        zone.arrange === "branch" && explicitBranchDecisionIds.size > 0 && node.role === "normal"
          ? (explicitBranchDecisionIds.has(node.id) ? "primary" : "normal")
          : effectiveNodeRole(zone, node, i, nodes.length);
      // Cycle steps are peer stages, never background decoration. Some model
      // drafts mark every non-hub node supporting; promote those ring steps to
      // the standard tier while keeping contextual centre nodes compact.
      const semanticRole = zone.arrange === "cycle" && !zoneCycleContextSet.has(node.id) && inferredRole === "supporting"
        ? "normal"
        : inferredRole;
      // A lone hub node sharing the scene with other zones takes a SIDE caption:
      // a below-caption would eat its (short) band and shrink the icon.
      let captionSide = node.caption
        ? sideCaptionSide(zone, node, i, nodes.length) ??
          (scene.zones.length > 1 && nodes.length === 1 && node.kind === "icon" ? "right" : null)
        : null;
      let cycleVerticalCaption: "top" | "bottom" | null = null;
      const suppressCycleHubCaption =
        zone.arrange === "cycle" &&
        zoneCycleContextIds.length > 1 &&
        zoneCycleContextSet.has(node.id) &&
        node.kind === "icon";
      if (captionSide && zone.arrange === "fanout" && i > 0) {
        // A fanout may contain a short explicit chain on each branch. Put an
        // intermediate node's caption opposite the direction its own outgoing
        // arrow leaves; otherwise that arrow starts by striking through its label.
        const outgoing = scene.edges.find((edge) => edge.from === node.id);
        const targetIndex = outgoing ? nodes.findIndex((candidate) => candidate.id === outgoing.to) : -1;
        const targetPoint = targetIndex >= 0 ? pts[targetIndex] : undefined;
        if (targetPoint) captionSide = targetPoint.x >= pt.x ? "left" : "right";
      }
      if (node.caption && zone.arrange === "cycle") {
        if (!zoneCycleContextSet.has(node.id)) {
          const dx = pt.x - CENTER_X;
          const dy = pt.y - band.cy;
          if (Math.abs(dy) > Math.abs(dx)) {
            captionSide = null;
            cycleVerticalCaption = dy < 0 ? "top" : "bottom";
          } else {
            captionSide = dx >= 0 ? "right" : "left";
          }
        } else if (suppressCycleHubCaption) {
          // A centre fact already labels the lockup. A second generic hub label
          // ("WATER CYCLE", "SYSTEM") competes with that fact and the adjacent
          // ring step; let the scene title and icon carry the generic identity.
          captionSide = null;
        }
      }
      const hasExternalCaption = Boolean(captionSide || cycleVerticalCaption || suppressCycleHubCaption);

      if (
        zone.arrange === "branch" &&
        (explicitBranchDecisionIds.size ? explicitBranchDecisionIds.has(node.id) : i === 1)
      ) {
        // Decision node -> diamond with caption inside.
        const hw = 104;
        const hh = 80;
        const r = Math.max(hw, hh);
        placedById.set(node.id, { node: { ...node, role: semanticRole, beat }, cx: pt.x, cy: pt.y, size: r * 2, r, step, captionH: 0 });
        for (const line of diamondElements(`el_s${sid}_${node.id}`, pt.x, pt.y, hw, hh, step)) {
          placements.push({ beatIndex: beat, element: line });
        }
        if (node.caption) {
          placements.push({ beatIndex: beat, element: textElement(`el_s${sid}_${node.id}_c`, node.caption, pt.x, pt.y + 7, node.caption.length > 8 ? 19 : 22, step, 0.12) });
        }
        return;
      }

      // Hero (oversized) icons only in a hero zone or a lone-node scene — never in
      // a multi-node flow/row, where a giant icon crowds and overlaps the arrows.
      // In a multi-zone scene the bump is modest: the hero must fit its band.
      const allowHero = zone.arrange === "hero" || nodes.length === 1;
      const effectiveRole = semanticRole === "hero" && !allowHero ? "primary" : semanticRole;
      const tier = hierarchyTierForRole(effectiveRole);
      const resolvedNode = { ...node, role: effectiveRole };
      let size = Math.round(zoneIconSize * hierarchyScale[tier]);
      if (zone.arrange === "cycle" && zoneCycleContextSet.has(node.id)) {
        // The centre is context, not another process step. Keeping it compact
        // preserves the four surrounding arrow lanes and prevents an emphasized
        // hub from colliding with the bottom step.
        size = Math.min(size, Math.max(104, Math.round(zoneIconSize * 0.68)));
      }
      // Cap by the horizontal spacing of line-type zones so icons + their gap (room
      // for an arrow) always fit without touching.
      const lineZone = zone.arrange === "row" || zone.arrange === "flow" || zone.arrange === "loopback" || zone.arrange === "ladder";
      if (lineZone && nodes.length > 1) {
        const horizontalSlots =
          (zone.arrange === "flow" || zone.arrange === "ladder") && nodes.length > 5
            ? Math.ceil(nodes.length / 2)
            : nodes.length;
        const spacing = (X_MAX - X_MIN) / Math.max(1, horizontalSlots - 1);
        const compactFiveStep = nodes.length === 5 && (zone.arrange === "flow" || zone.arrange === "ladder");
        size = Math.min(size, Math.max(84, spacing - (compactFiveStep ? 36 : 56)));
      }
      // Band heights are allocated from real zone needs (zoneRequiredPx), so this
      // is only a degenerate-case guard, not a sizing mechanism.
      size = Math.min(size, Math.round(band.height + 8));
      const r = size / 2;
      // Vertical space a caption (and value) occupy BELOW the node, so connectors
      // can be routed clear of it. Captions may wrap to 2 lines, so reserve enough.
      const capLines = node.caption ? wrapCaption(node.caption).split("\n").length : 1;
      const valueH = node.kind === "icon" && node.value ? 68 : 0;
      // A count grid spreads beyond the nominal icon radius — its caption (and any
      // connector keep-out) starts below the grid footprint, not the icon box.
      const gridExtra = (node.count ?? 1) > 1 ? Math.round(size * 0.3) : 0;
      const captionH =
        node.kind === "value" ? (captionSide ? 0 : 124)
          : node.kind === "note" || node.kind === "bullets" ? 0
            : (!hasExternalCaption && node.caption ? 44 + capLines * 32 : 0) +
              (cycleVerticalCaption === "bottom" ? 36 + capLines * 30 : 0) + valueH + gridExtra;
      placedById.set(node.id, { node: { ...resolvedNode, beat }, cx: pt.x, cy: pt.y, size, r, step, captionH });

      if (node.kind === "value") {
        if (captionSide) {
          // Dense comparisons read as two outward-facing columns. Stacking a
          // 58px number and caption beneath each icon made three-row reservoir
          // scenes shrink to ~85px icons; keep the value block beside its icon
          // just like the other comparison labels.
          const vIcon = Math.round(size * 0.82);
          if (node.concept) {
            placements.push({
              beatIndex: beat,
              element: iconElement(`el_s${sid}_${node.id}_i`, resolvedNode, pt.x, pt.y, vIcon, false, step, myFill),
            });
          }
          for (const element of sideCaptionElement(
            `el_s${sid}_${node.id}_c`,
            node.caption ?? "",
            pt,
            vIcon,
            captionSide,
            step,
            node.value,
          )) {
            placements.push({ beatIndex: beat, element: toned(element, node) });
          }
          return;
        }
        // Icon (consistent scene size) on top, the big number, then the caption.
        // The number is the STAR (large headline figure).
        const vIcon = Math.round(size * 0.82);
        if (node.concept) {
          placements.push({ beatIndex: beat, element: iconElement(`el_s${sid}_${node.id}_i`, resolvedNode, pt.x, pt.y - vIcon * 0.55, vIcon, false, step, myFill) });
        }
        if (node.value) {
          placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}_v`, node.value, pt.x, pt.y + vIcon * 0.44, typeRhythm.valueHero, step, 0.1), node) });
        }
        if (node.caption) {
          placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}_c`, node.caption, pt.x, pt.y + vIcon * 0.44 + typeRhythm.valueHero, typeRhythm.caption, step, 0.16), node) });
        }
        return;
      }

      if (node.kind === "note") {
        // Notes are often equations ("3,000 / 10,000 = 30%") — draw them at
        // headline weight like the reference explainers, not caption size.
        placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}`, node.caption ?? "", pt.x, pt.y, typeRhythm.note, step), node) });
        return;
      }

      if (node.kind === "bullets") {
        // A list is anchored top-left (its marks must line up), so the point the
        // zone gave us — a CENTRE — is converted once, here.
        const list: VisualElement = {
          id: `el_s${sid}_${node.id}`,
          type: "bullets",
          x: 0,
          y: 0,
          bullets: node.bullets ?? [],
          layoutRole: "content",
          layoutNodeId: node.id,
          delay: 0,
          revealStep: step,
        };
        const measured = bulletsBox(list);
        // The heading is CENTRED by `textElement`, so its offset must account for
        // its own height — and a wrapped caption is two lines. Assuming one line
        // put a 59px-tall heading 18px above the box, overlapping it by 11px:
        // three of the five overlaps in a real render were exactly this.
        const heading = node.caption ? wrapCaption(node.caption) : "";
        const headingLines = heading ? heading.split("\n").length : 0;
        const headingTextHeight = headingLines * typeRhythm.captionLineHeight;
        const headingHeight = headingLines ? headingTextHeight + BULLET_HEADING_TO_LIST : 0;
        const originX = pt.x - measured.width / 2;
        const originY = pt.y - (measured.height + headingHeight) / 2 + headingHeight;
        if (heading) {
          placements.push({
            beatIndex: beat,
            element: toned(
              textElement(
                `el_s${sid}_${node.id}_c`,
                heading,
                pt.x,
                originY - BULLET_HEADING_TO_LIST - headingTextHeight / 2,
                typeRhythm.caption,
                step,
              ),
              node,
            ),
          });
        }
        placements.push({
          beatIndex: beat,
          element: { ...list, x: Math.round(originX), y: Math.round(originY), width: measured.width, height: measured.height },
        });
        placedById.set(node.id, {
          node: { ...node, beat },
          cx: pt.x,
          cy: pt.y,
          size: Math.max(measured.width, measured.height),
          r: Math.max(measured.width, measured.height) / 2,
          step,
          captionH: 0,
        });
        return;
      }

      // icon node. A checklist row defaults to a literal check icon (no concept)
      // or a green check badge over its own icon (concept given).
      const effNode: GraphNode =
        zone.arrange === "checklist"
          ? { ...resolvedNode, concept: node.concept ?? "check", badge: node.badge ?? (node.concept ? "check" : undefined) }
          : resolvedNode;
      if ((node.count ?? 1) > 1) {
        for (const el of gridIconElements(`el_s${sid}_${node.id}`, effNode, pt.x, pt.y, size * 1.6, step, myFill)) {
          placements.push({ beatIndex: beat, element: el });
        }
        // Grid cells carry no label — draw the caption below the grid footprint
        // (it was silently dropped before).
        if (!hasExternalCaption && node.caption) {
          placements.push({
            beatIndex: beat,
            element: toned(textElement(`el_s${sid}_${node.id}_c`, wrapCaption(node.caption), pt.x, pt.y + size * 0.8 + 40, typeRhythm.caption, step, 0.16), node),
          });
        }
      } else {
        placements.push({ beatIndex: beat, element: iconElement(`el_s${sid}_${node.id}`, effNode, pt.x, pt.y, size, !hasExternalCaption, step, myFill) });
      }
      if (captionSide && node.caption) {
        for (const el of sideCaptionElement(`el_s${sid}_${node.id}_c`, node.caption, pt, size, captionSide, step, node.kind === "icon" ? node.value : undefined)) {
          placements.push({ beatIndex: beat, element: toned(el, node) });
        }
      }
      if (cycleVerticalCaption && node.caption) {
        placements.push({
          beatIndex: beat,
          element: toned(
            verticalCycleCaptionElement(
              `el_s${sid}_${node.id}_c`,
              node.caption,
              pt,
              size,
              cycleVerticalCaption,
              step,
            ),
            node,
          ),
        });
      }
      // A big number attached to an icon node ("LIMIT" + "$10,000") — drawn as a
      // bold value line under the caption. Side-caption rows carry the value as a
      // caption line instead (above), so only below-caption nodes emit it here.
      if (node.kind === "icon" && node.value && !hasExternalCaption) {
        const vy = pt.y + size / 2 + 14 + (node.caption ? capLines * 30 + 56 : 50);
        placements.push({ beatIndex: beat, element: toned(textElement(`el_s${sid}_${node.id}_v`, node.value, pt.x, vy, typeRhythm.value, step, 0.22), node) });
      }
    });

    // Auto-connectors implied by the arrangement.
    const placedNodes = nodes.map((n) => placedById.get(n.id)).filter((p): p is Placed => Boolean(p));
    const active = patternActive(zone);
    if ((zone.arrange === "flow" || zone.arrange === "ladder") && placedNodes.length >= 2) {
      for (let i = 1; i < placedNodes.length; i += 1) {
        const from = placedNodes[i - 1];
        const to = placedNodes[i];
        const snakeTurn = placedNodes.length > 5 && i === Math.ceil(placedNodes.length / 2);
        if (snakeTurn && !isDeclared(from, to, "arrow")) {
          autoConnectorKeys.add(connectorKey(from, to, "arrow"));
          placements.push(...snakeTurnConnect(`el_s${sid}_z${zi}_a${i}`, from, to));
        } else {
          // The final router sees every caption box. Do not let the early direct
          // span estimate erase diagonal ladder arrows merely because a target's
          // label sits below it.
          const compactFiveStep = placedNodes.length === 5;
          if (isDeclared(from, to, "arrow")) continue;
          autoConnectorKeys.add(connectorKey(from, to, "arrow"));
          placements.push(...connect(
            `el_s${sid}_z${zi}_a${i}`,
            { ...from, captionH: 0 },
            { ...to, captionH: 0 },
            "arrow",
            undefined,
            undefined,
            compactFiveStep ? 1 : 10,
          ));
        }
      }
    } else if (zone.arrange === "radial" && active) {
      const hub = placedNodes[0];
      for (let i = 1; i < placedNodes.length; i += 1) {
        // Any declared relationship owns this spoke, irrespective of whether it
        // chose `line` or `arrow`; drawing both creates a visibly doubled stroke.
        if (scene.edges.some((edge) => edge.from === hub.node.id && edge.to === placedNodes[i].node.id)) continue;
        autoConnectorKeys.add(connectorKey(hub, placedNodes[i], "line"));
        placements.push(...connect(
          `el_s${sid}_z${zi}_s${i}`,
          { ...hub, captionH: 0 },
          { ...placedNodes[i], captionH: 0 },
          "line",
          undefined,
          undefined,
          1,
        ));
      }
    } else if (zone.arrange === "branch" && active) {
      if (internalZoneEdges.length < placedNodes.length - 1) {
        const decisionIndex = branchDecisionId
          ? placedNodes.findIndex((placed) => placed.node.id === branchDecisionId)
          : 1;
        for (let i = 1; i <= Math.max(1, decisionIndex); i += 1) {
          addAutoBranchConnector(`el_s${sid}_z${zi}_p${i}`, placedNodes[i - 1], placedNodes[i]);
        }
        placedNodes.slice(decisionIndex + 1).forEach((outcome, index) =>
          addAutoBranchConnector(
            `el_s${sid}_z${zi}_o${index}`,
            placedNodes[decisionIndex],
            outcome,
            outcome.node.caption && index < 2 ? (index === 0 ? "YES" : "NO") : undefined,
          ));
      }
    } else if (zone.arrange === "comparison" && active) {
      // Centre divider line (no arrows) — spans the CONTENT's vertical extent, so
      // it never dangles into empty board below a short comparison, and appears
      // with the FIRST of its nodes (not at scene start, before any content).
      const top = Math.min(...placedNodes.map((p) => p.cy - p.size / 2)) - 22;
      const bottom = Math.max(...placedNodes.map((p) => p.cy + p.size / 2 + p.captionH)) + 6;
      const first = placedNodes.reduce((a, b) =>
        b.node.beat < a.node.beat || (b.node.beat === a.node.beat && b.step < a.step) ? b : a,
      );
      placements.push({
        beatIndex: first.node.beat,
        element: lineElement(`el_s${sid}_z${zi}_div`, { x: CENTER_X, y: Math.max(band.top, top) }, { x: CENTER_X, y: Math.min(band.top + band.height, bottom) }, "line", first.step, 0.05),
      });
    } else if (zone.arrange === "cards" && placedNodes.length) {
      // A rounded card border around each node — sized from the ACTUAL content
      // so nothing pokes over the border: value nodes stack their icon higher
      // than plain icon nodes, and a big value line ("2-5 DAYS") can be wider
      // than both the icon and the caption.
      for (const p of placedNodes) {
        // A semantic group is already the node's enclosing card. Drawing both a
        // per-node card and a group panel creates competing borders and false
        // hierarchy, especially when adjacent grouped cards differ in width.
        if (p.node.group) continue;
        const isValue = p.node.kind === "value";
        const vIcon = Math.round(p.size * 0.82);
        const capW = captionTextWidth(wrapCaption(p.node.caption ?? ""), isValue ? 27 : 25);
        const valueFs = isValue ? 58 : 44;
        const valueW = p.node.value ? p.node.value.length * valueFs * 0.62 + 20 : 0;
        // Vertical extent of what's actually drawn inside (see the value-node and
        // icon-node emitters above), plus breathing room.
        const top = isValue ? p.cy - vIcon * 0.55 - vIcon / 2 - 24 : p.cy - p.size / 2 - 26;
        const bottom = isValue
          ? p.cy + vIcon * 0.44 + (p.node.caption ? 58 + 40 : 30)
          : p.cy + p.size / 2 + p.captionH + 26;
        const cardW = Math.max(p.size + 64, capW + 40, valueW + 40);
        placements.push({
          beatIndex: p.node.beat,
          element: {
            id: `el_s${sid}_z${zi}_card_${p.node.id}`,
            type: "rect",
            x: Math.round(p.cx - cardW / 2),
            y: Math.round(top),
            width: Math.round(cardW),
            height: Math.round(bottom - top),
            ...(toneToken(p.node.tone) ? { fill: toneToken(p.node.tone)!.panel, tone: p.node.tone } : {}),
            strokeWidth: 4.6,
            layoutRole: "container",
            layoutNodeId: p.node.id,
            layoutMemberIds: [p.node.id],
            delay: 0,
            revealStep: p.step,
          },
        });
      }
    } else if (zone.arrange === "fanout" && active) {
      const src = placedNodes[0];
      for (let i = 1; i < placedNodes.length; i += 1) {
        // A specialist may use fanout for two multi-step branches. If an explicit
        // parent already feeds this target, a direct root arrow is transitive and
        // produces a giant rectangular route around the real branch.
        // Likewise, an explicit reverse relation (gravity -> fallen water) owns
        // that pair; adding the fanout's implied water -> gravity arrow would
        // draw two opposing arrows over the same lane.
        if (scene.edges.some((edge) =>
          (edge.to === placedNodes[i].node.id && edge.from !== src.node.id) ||
          (edge.from === placedNodes[i].node.id && edge.to === src.node.id)
        )) continue;
        addAutoConnector(`el_s${sid}_z${zi}_f${i}`, src, placedNodes[i], "arrow", undefined);
      }
    } else if (zone.arrange === "convergence" && active) {
      const target = placedNodes[placedNodes.length - 1];
      for (let i = 0; i < placedNodes.length - 1; i += 1) {
        addAutoConnector(`el_s${sid}_z${zi}_c${i}`, placedNodes[i], target, "arrow", undefined);
      }
    } else if (zone.arrange === "loopback" && placedNodes.length >= 2) {
      for (let i = 1; i < placedNodes.length; i += 1) {
        addAutoConnector(`el_s${sid}_z${zi}_a${i}`, placedNodes[i - 1], placedNodes[i], "arrow", undefined);
      }
      const last = placedNodes[placedNodes.length - 1];
      const first = placedNodes[0];
      addAutoLoop(`el_s${sid}_z${zi}_loop`, last, first, "REPEAT");
    } else if (zone.arrange === "cycle" && active) {
      // Arrows flow around the ring: each node -> the next, closing the loop.
      const cycleNodes = zoneCycleContextIds.length
        ? placedNodes.filter((placed) => !zoneCycleContextSet.has(placed.node.id))
        : placedNodes;
      for (let i = 0; i < cycleNodes.length; i += 1) {
        const a = cycleNodes[i];
        const b = cycleNodes[(i + 1) % cycleNodes.length];
        // Adjacent points on the compact ellipse intentionally sit close enough
        // for the icons to read as one cycle. Keep their connector gutter small:
        // the normal gutter plus two 148px icon radii leaves the two short
        // vertical arcs below MIN_CONNECTOR_SPAN and silently drops them.
        const declared = scene.edges.find((edge) => edge.from === a.node.id && edge.to === b.node.id);
        if (declared) {
          // A declared loop between adjacent cycle steps is still the closing
          // ring edge. Draw it on the ring and keep its label instead of adding
          // a second perimeter dogleg around the whole composition.
          autoConnectorKeys.add(connectorKey(a, b, declared.kind === "loop" ? "loop" : "arrow"));
          placements.push(...connect(
            `el_s${sid}_z${zi}_cy${i}`,
            { ...a, captionH: 0 },
            { ...b, captionH: 0 },
            "arrow",
            declared.label,
            declared.tone,
            1,
          ));
        } else {
          addAutoConnector(`el_s${sid}_z${zi}_cy${i}`, a, b, "arrow", undefined, 1);
        }
      }
    }
  });

  // Explicit edges (hub links, cross-zone, loops, branches the director declared).
  // A `loopback` zone already draws its own loop arc, so drop redundant explicit
  // loop edges — that double-label collision is what garbled the loop caption.
  const hasLoopbackZone = scene.zones.some((z) => z.arrange === "loopback");
  const hasComparisonZone = scene.zones.some((z) => z.arrange === "comparison");
  scene.edges.forEach((edge, ei) => {
    if (edge.kind === "loop" && hasLoopbackZone) return;
    const from = placedById.get(edge.from);
    const to = placedById.get(edge.to);
    if (!from || !to) return;
    // In a comparison scene, an arrow crossing the centre divider (one node on
    // each side) reads as a mistake and collides with the divider — drop it.
    if (hasComparisonZone && Math.sign(from.cx - CENTER_X) !== Math.sign(to.cx - CENTER_X)) return;
    const explicitKind = edge.kind === "line" || edge.kind === "loop" ? edge.kind : "arrow";
    if (autoConnectorKeys.has(connectorKey(from, to, explicitKind))) return;
    const idBase = `el_s${sid}_e${ei}`;
    const sharedCycle = scene.zones.find((zone) =>
      zone.arrange === "cycle" && zone.nodes.includes(edge.from) && zone.nodes.includes(edge.to));
    if (sharedCycle) {
      const contextIds = new Set(cycleContextNodeIds(
        sharedCycle.nodes
          .map((id) => scene.nodes.find((node) => node.id === id))
          .filter((node): node is GraphNode => Boolean(node)),
      ));
      if (contextIds.has(edge.from) || contextIds.has(edge.to)) return;
    }
    const sharedBranch = scene.zones.find((zone) =>
      zone.arrange === "branch" && zone.nodes.includes(edge.from) && zone.nodes.includes(edge.to));
    const sharedRadial = scene.zones.find((zone) =>
      zone.arrange === "radial" && zone.nodes.includes(edge.from) && zone.nodes.includes(edge.to));
    const sharedLineZone = scene.zones.find((zone) =>
      (zone.arrange === "flow" || zone.arrange === "ladder") &&
      zone.nodes.includes(edge.from) && zone.nodes.includes(edge.to));
    const snakeTurn = sharedLineZone && sharedLineZone.nodes.length > 5 && (() => {
      const toIndex = sharedLineZone.nodes.indexOf(edge.to);
      return toIndex === Math.ceil(sharedLineZone.nodes.length / 2) &&
        sharedLineZone.nodes[toIndex - 1] === edge.from;
    })();
    const radialCross = sharedRadial && edge.from !== sharedRadial.nodes[0] && edge.to !== sharedRadial.nodes[0];
    if (radialCross) {
      placements.push(...radialCrossConnect(idBase, from, to, edge.label, edge.tone));
    } else if (snakeTurn) {
      placements.push(...snakeTurnConnect(idBase, from, to));
    } else if (edge.kind === "loop" || hasInterveningRowNode(from, to, placedById.values())) {
      placements.push(...loopConnect(idBase, from, to, edge.label, edge.tone));
    } else {
      // Branch captions are real routing obstacles, but they should not prevent
      // a semantic edge from existing. The final obstacle-aware router sees the
      // actual text boxes and bends around them; seed the edge from the node
      // boundary so a diagonal link is not discarded by this early span guard.
      const captionAwareRouterZone = sharedBranch || sharedRadial || sharedLineZone;
      const connectorFrom = captionAwareRouterZone ? { ...from, captionH: 0 } : from;
      const connectorTo = captionAwareRouterZone ? { ...to, captionH: 0 } : to;
      placements.push(...connect(
        idBase,
        connectorFrom,
        connectorTo,
        edge.kind,
        edge.label,
        edge.tone,
        sharedCycle || sharedBranch || sharedRadial || (sharedLineZone?.nodes.length === 5)
          ? 1
          : sharedLineZone
            ? 10
            : undefined,
      ));
    }
  });

  // Final Phase 2 spatial pass: one solver handles icon collisions, text
  // separation, and obstacle-aware semantic connector routing.
  const spatial = resolveSpatialLayout(
    placements.map((placement) => ({ element: placement.element, data: placement.beatIndex })),
    {
      minimumGap: 8,
      connectorClearance: 14,
      maximumTextShift: 144,
      connectorArea: { x: 50, y: 40, width: 1100, height: 720 },
      // Panels and their headings do not exist yet. Routing both here and in
      // the final pass split a line into segments and then routed those pieces
      // independently (`_route3_route3`), pinning the final leg inside nearby
      // content. Route exactly once against the complete board instead.
      routeConnectors: false,
    },
  );
  placements.splice(
    0,
    placements.length,
    ...spatial.items.map((item) => ({ beatIndex: item.data, element: item.element })),
  );

  // Group containers are derived from FINAL positions — after the spatial
  // solver has moved everything — so a panel always wraps what is really there.
  const panelFreePatterns = new Set<ZoneArrange>([
    "flow",
    "radial",
    "branch",
    "ladder",
    "fanout",
    "convergence",
    "loopback",
    "cycle",
    "timeline",
  ]);
  const relationshipNodeIds = new Set(
    scene.zones
      .filter((zone) => panelFreePatterns.has(zone.arrange))
      .flatMap((zone) => zone.nodes),
  );
  const relationshipGroupIds = new Set(
    scene.nodes
      .filter((node) => node.group && relationshipNodeIds.has(node.id))
      .map((node) => node.group!),
  );
  // Native relationship patterns already make membership explicit with lanes
  // and arrows. Suppress only THEIR panels; an unrelated comparison/list group
  // in another zone still needs its container, regardless of zone order.
  const panelScene = relationshipGroupIds.size
    ? {
        ...scene,
        groups: (scene.groups ?? []).filter((group) => !relationshipGroupIds.has(group.id)),
      }
    : scene;
  placements.push(...composeGroupPanels(panelScene, sid, placements));
  // Containers and their headings do not exist during the first spatial pass.
  // Route once more now, without moving any nodes, so lines use the final lanes.
  const finalRoutes = resolveConnectorRoutes(
    placements.map((placement) => ({ element: placement.element, data: placement.beatIndex })),
    {
      connectorClearance: 18,
      connectorArea: { x: 50, y: 40, width: 1100, height: 720 },
    },
  );
  placements.splice(
    0,
    placements.length,
    ...finalRoutes.items.map((item) => ({ beatIndex: item.data, element: item.element })),
  );

  // Connector labels must see group headings before they choose a free lane.
  placeConnectorLabels(placements);

  // Margin notes are pinned after every other obstacle has settled.
  placements.push(...composeAnnotations(scene, sid, placements));

  // Group elements by beat.
  // An arrow should draw when its relationship is SPOKEN, not when its second node
  // happens to appear. Must run BEFORE the beat buckets are filled: they copy
  // element references, so a retime afterwards would never reach the output.
  const cueLists = syncConnectorsToRelationWords(scene, placements);

  const elementsByBeat: VisualElement[][] = scene.beats.map(() => []);
  for (const p of placements) {
    const bucket = elementsByBeat[clampBeat(p.beatIndex)] ?? elementsByBeat[0];
    bucket.push(p.element);
  }

  const repIcon = scene.nodes.find((n) => n.concept)?.concept ?? "generic";
  const beats: Beat[] = scene.beats.map((beat, beatIndex) => ({
    id: scriptBeatId(sceneIndex, beatIndex),
    narration: beat.narration,
    revealCues: cueLists[beatIndex]?.length ? cueLists[beatIndex] : beat.cues,
    visual: {
      type: "asset",
      assetKey: repIcon,
      label: sceneTitle.toUpperCase().slice(0, 32),
      shape: "square",
      position: "center",
      fill: "#a7c7ff",
    },
    elements: elementsByBeat[beatIndex],
  }));

  return {
    id: `scene_${sid}`,
    title: sceneTitle.toUpperCase().slice(0, 48),
    composition: sceneCompositionForGraph(scene),
    beats,
  };
}

/**
 * Final placement for every connector chip, once the whole scene is known.
 *
 * `connect` can only see its own two endpoints, so it cannot tell that the spot
 * beside a short arrow is already occupied by a loop connector arcing overhead,
 * or by another edge's chip. Placement therefore happens here, where every other
 * element is on the board: sit on the line when the chip fits there, otherwise
 * take the first offset that is genuinely clear.
 */
function placeConnectorLabels(placements: Placement[]): void {
  const chips = placements.filter((placement) => placement.element.pill);
  if (!chips.length) return;

  const isConnectorPart = (element: VisualElement) =>
    element.type === "arrow" || element.type === "line";
  const borderBoxes = (box: Box): Box[] => {
    const thickness = 8;
    return [
      { x: box.x, y: box.y, width: box.width, height: thickness },
      { x: box.x, y: box.y + box.height - thickness, width: box.width, height: thickness },
      { x: box.x, y: box.y, width: thickness, height: box.height },
      { x: box.x + box.width - thickness, y: box.y, width: thickness, height: box.height },
    ];
  };

  const placed: Box[] = [];
  for (const chip of chips) {
    const base = chip.element.id.replace(/_l$/, "");
    const ownSegments = placements.filter(
      (placement) => placement.element.id.startsWith(base) && isConnectorPart(placement.element),
    );
    // Everything the chip must avoid: its own line is the one thing it may cover.
    const obstacles = placements
      .filter(
        (placement) =>
          !placement.element.pill &&
          !ownSegments.includes(placement),
      )
      .flatMap((placement) => {
        const bounds = visualElementBounds(placement.element);
        // A relationship label may legitimately sit INSIDE a group, but never
        // across its outline. Represent only the border as blocked real estate
        // rather than treating the entire container interior as unavailable.
        return placement.element.layoutRole === "container" ? borderBoxes(bounds) : [bounds];
      });

    const longest = ownSegments
      .map((placement) => placement.element)
      .sort((a, b) => connectorLength(b) - connectorLength(a))[0];
    if (!longest) continue;

    const box = visualElementBounds(chip.element);
    const start = { x: longest.x, y: longest.y };
    const end = { x: longest.x2 ?? longest.x, y: longest.y2 ?? longest.y };
    const span = Math.hypot(end.x - start.x, end.y - start.y) || 1;
    const ux = (end.x - start.x) / span;
    const uy = (end.y - start.y) / span;
    const along = Math.abs(ux) * (box.width + CONNECTOR_LABEL_PAD * 2) +
      Math.abs(uy) * (box.height + CONNECTOR_LABEL_PAD * 2);
    const half = Math.abs(ux) * (box.height / 2) + Math.abs(uy) * (box.width / 2);
    const perpendicular = { x: uy, y: -ux };
    const midX = (start.x + end.x) / 2;
    const midY = (start.y + end.y) / 2;

    const offsets: { dx: number; dy: number }[] = [];
    // Sitting ON the line is only an option when the chip is shorter than the
    // line — otherwise it hides the arrow and both icons it points between.
    if (along <= span) offsets.push({ dx: 0, dy: 0 });
    for (const step of [1, 1.7, 2.5]) {
      const distance = (half + CONNECTOR_LABEL_PAD + CONNECTOR_LABEL_CLEARANCE) * step;
      offsets.push({ dx: perpendicular.x * distance, dy: perpendicular.y * distance });
      offsets.push({ dx: -perpendicular.x * distance, dy: -perpendicular.y * distance });
    }

    let chosen = offsets[offsets.length - 1] ?? { dx: 0, dy: 0 };
    let chosenBox = box;
    for (const offset of offsets) {
      const candidate = {
        x: box.x - (box.x + box.width / 2) + midX + offset.dx,
        y: box.y - (box.y + box.height / 2) + midY + offset.dy,
        width: box.width,
        height: box.height,
      };
      const clear = ![...obstacles, ...placed].some((other) =>
        boxesOverlap(candidate, other, CONNECTOR_LABEL_PAD),
      );
      if (!clear) continue;
      chosen = offset;
      chosenBox = candidate;
      break;
    }

    chip.element = {
      ...chip.element,
      x: Math.round(midX + chosen.dx),
      y: Math.round(chip.element.y + (midY + chosen.dy - (box.y + box.height / 2))),
    };
    placed.push(chosenBox);
  }
}

function connectorLength(element: VisualElement): number {
  return Math.hypot((element.x2 ?? element.x) - element.x, (element.y2 ?? element.y) - element.y);
}

/**
 * Retime each labelled connector to the words that describe it.
 *
 * A connector's reveal step used to be inherited from whichever endpoint appeared
 * LATER, so the arrow drew when the second icon landed. But the interesting moment
 * is the relationship: "…and then it TIMES OUT WAITING" is when the dashed red
 * arrow should appear.
 *
 * A reveal step and a narration cue are the SAME index — step k resolves to the
 * mark `beat__rk`, whose time comes from `cues[k]`. That makes this all-or-nothing
 * per beat: giving the connector its own step means every step below it also needs
 * a phrase, or those elements would silently inherit someone else's timing. So the
 * beat is only retimed when every reveal in it can be pinned to words that are
 * actually spoken — usually true, because captions are pulled from the narration by
 * contract. Otherwise the beat keeps the proportional fallback, which is no worse
 * than before.
 *
 * Returns the per-beat cue list each beat should carry (empty = keep the original).
 */
function syncConnectorsToRelationWords(scene: GraphScene, placements: Placement[]): string[][] {
  const cueLists: string[][] = scene.beats.map(() => []);

  for (let beatIndex = 0; beatIndex < scene.beats.length; beatIndex += 1) {
    const narration = scene.beats[beatIndex]?.narration ?? "";
    if (!narration) continue;
    const lower = narration.toLowerCase();
    const spokenAt = (phrase: string): number =>
      phrase ? lower.indexOf(phrase.toLowerCase()) : -1;

    const mine = placements.filter((placement) => clampInt(placement.beatIndex, 0, scene.beats.length - 1) === beatIndex);
    if (!mine.length) continue;

    // Labelled connectors whose clause is genuinely in the sentence. Nothing to
    // do without one — the endpoint timing is already the best guess.
    const chips = mine.filter(
      (placement) =>
        placement.element.pill &&
        spokenAt((placement.element.text ?? "").split("\n").join(" ").trim()) >= 0,
    );
    if (!chips.length) continue;

    const stepOf = (placement: Placement) => placement.element.revealStep ?? 0;
    let nextStep = Math.max(...mine.map(stepOf));

    // Give each connector its own step, above every node's.
    const moved = new Map<number, string>();
    let ranOut = false;
    for (const chip of chips) {
      if (nextStep + 1 > MAXIMUM_REVEAL_STEP) {
        ranOut = true;
        break;
      }
      nextStep += 1;
      moved.set(nextStep, (chip.element.text ?? "").split("\n").join(" ").trim());
    }
    if (ranOut || !moved.size) continue;

    // Every step below the new ones needs a phrase of its own, or its elements
    // would take another step's time. A node's caption is the natural phrase.
    const phrases: string[] = [];
    let complete = true;
    for (let step = 0; step <= nextStep; step += 1) {
      const relation = moved.get(step);
      if (relation) {
        phrases.push(relation);
        continue;
      }
      const candidates = mine
        .filter((placement) => stepOf(placement) === step)
        .map((placement) => placement.element.label ?? placement.element.text ?? "")
        .map((text) => text.split("\n").join(" ").trim())
        .filter((text) => spokenAt(text) >= 0);
      if (!candidates.length) {
        complete = false;
        break;
      }
      phrases.push(candidates[0]);
    }
    if (!complete) continue;

    // Commit: retime each connector (line segments AND chip) to its own step.
    let assigned = 0;
    for (const chip of chips) {
      const step = [...moved.keys()][assigned++];
      const base = chip.element.id.replace(/_l$/, "");
      for (const placement of placements) {
        if (placement.element.id !== base && !placement.element.id.startsWith(`${base}_`)) continue;
        if (clampInt(placement.beatIndex, 0, scene.beats.length - 1) !== beatIndex) continue;
        placement.element = { ...placement.element, revealStep: step };
      }
    }
    cueLists[beatIndex] = phrases;
  }

  return cueLists;
}

// ---------------------------------------------------------------------------
// Margin notes
// ---------------------------------------------------------------------------

/** Wrap a margin note onto at most two short lines. */
function wrapAnnotation(text: string): string {
  const up = text.toUpperCase().trim().slice(0, 40);
  if (up.length <= 16 || !up.includes(" ")) return up;
  const words = up.split(/\s+/);
  let best = up;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i += 1) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const diff = Math.abs(a.length - b.length);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = `${a}\n${b}`;
    }
  }
  return best;
}

/**
 * Pin each node's margin note beside it, in the first spot that is actually free.
 *
 * Like connector chips, these are placed once the whole scene exists: the point
 * of a margin note is that it sits in the MARGIN, and only the finished board
 * knows where the margin is.
 */
function composeAnnotations(scene: GraphScene, sid: number, placements: Placement[]): Placement[] {
  const annotated = scene.nodes.filter((node) => node.annotation);
  if (!annotated.length) return [];

  const out: Placement[] = [];
  const claimed: Box[] = [];
  for (const node of annotated) {
    const annotation = node.annotation!;
    const owned = elementsOfNode(placements, sid, node.id);
    const anchor = unionBoxList(owned.map((placement) => visualElementBounds(placement.element)));
    if (!anchor) continue;

    const tone: Tone = annotation.tone ?? "warn";
    const token = toneToken(tone)!;
    const beat = Math.min(...owned.map((placement) => placement.beatIndex));
    const step = Math.max(...owned.map((placement) => placement.element.revealStep ?? 0));
    const base: VisualElement = {
      ...textElement(`el_s${sid}_${node.id}_n`, wrapAnnotation(annotation.text), 0, 0, ANNOTATION_FONT, step, 0.3),
      textFill: token.ink,
      tone,
      layoutRole: "decoration",
    };
    const measured = visualElementBounds(base);
    const halfWidth = measured.width / 2;
    const halfHeight = measured.height / 2;

    const sides = {
      right: { x: anchor.x + anchor.width + ANNOTATION_GAP + halfWidth, y: anchor.y + anchor.height / 2 },
      left: { x: anchor.x - ANNOTATION_GAP - halfWidth, y: anchor.y + anchor.height / 2 },
      bottom: { x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height + ANNOTATION_GAP + halfHeight },
      top: { x: anchor.x + anchor.width / 2, y: anchor.y - ANNOTATION_GAP - halfHeight },
    } as const;
    const order: (keyof typeof sides)[] = annotation.side
      ? [annotation.side, ...(["right", "left", "bottom", "top"] as const).filter((side) => side !== annotation.side)]
      : ["right", "left", "bottom", "top"];

    const obstacles = placements.map((placement) => visualElementBounds(placement.element));
    let chosen = sides[order[0]];
    let chosenBox: Box | null = null;
    for (const side of order) {
      const centre = sides[side];
      const candidate = {
        x: centre.x - halfWidth,
        y: centre.y - halfHeight,
        width: measured.width,
        height: measured.height,
      };
      if ([...obstacles, ...claimed].some((other) => boxesOverlap(candidate, other, 12))) continue;
      chosen = centre;
      chosenBox = candidate;
      break;
    }
    // Every side is taken: a note stacked on the diagram is worse than no note.
    if (!chosenBox) continue;

    // measured was taken with the anchor at (0,0), so the offset to the wanted
    // centre is the same correction the text anchor needs.
    out.push({
      beatIndex: beat,
      element: {
        ...base,
        x: Math.round(chosen.x - (measured.x + halfWidth)),
        y: Math.round(chosen.y - (measured.y + halfHeight)),
      },
    });
    claimed.push(chosenBox);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Group containers
// ---------------------------------------------------------------------------

const GROUP_PADDING = 26;
const GROUP_HEADING_FONT = typeRhythm.caption;
const GROUP_HEADING_BAND = 46;

/** Every element composed for `nodeId` — ids are `el_s{sid}_{nodeId}` plus a suffix. */
function elementsOfNode(placements: Placement[], sid: number, nodeId: string): Placement[] {
  const base = `el_s${sid}_${nodeId}`;
  return placements.filter(
    (placement) =>
      placement.element.layoutNodeId === nodeId ||
      placement.element.layoutMemberIds?.includes(nodeId) ||
      placement.element.id === base ||
      placement.element.id.startsWith(`${base}_`),
  );
}

/**
 * One tinted panel per group, sized to its members and headed by its label.
 *
 * Panels are only drawn where they READ as containers: a group needs members,
 * and two panels may never overlap — interleaved members would produce boxes
 * that cross each other, which looks like a rendering fault rather than a
 * grouping. Losing the panel is fine; the members keep their own tone.
 */
function composeGroupPanels(scene: GraphScene, sid: number, placements: Placement[]): Placement[] {
  // Callers may hand us a plan built in code rather than parsed by zod, so the
  // schema default has not necessarily been applied.
  const groups = scene.groups ?? [];
  if (!groups.length) return [];

  const candidates: { group: GraphGroup; box: Box; beat: number; step: number; area: number }[] = [];
  for (const group of groups) {
    const members = scene.nodes.filter((node) => node.group === group.id);
    if (!members.length) continue;

    const owned = members.flatMap((node) => elementsOfNode(placements, sid, node.id));
    const box = unionBoxList(owned.map((placement) => visualElementBounds(placement.element)));
    if (!box) continue;

    const padded = {
      x: box.x - GROUP_PADDING,
      y: box.y - GROUP_PADDING - (group.label ? GROUP_HEADING_BAND : 0),
      width: box.width + GROUP_PADDING * 2,
      height: box.height + GROUP_PADDING * 2 + (group.label ? GROUP_HEADING_BAND : 0),
    };
    candidates.push({
      group,
      box: padded,
      beat: Math.min(...owned.map((placement) => placement.beatIndex)),
      // The panel lands with its first member, never after it.
      step: Math.min(...owned.map((placement) => placement.element.revealStep ?? 0)),
      area: padded.width * padded.height,
    });
  }

  // Largest first, so when two groups fight for the same region the one that
  // organises more of the scene is the one that survives.
  candidates.sort((a, b) => b.area - a.area);
  const kept: typeof candidates = [];
  for (const candidate of candidates) {
    if (kept.some((other) => boxesOverlap(candidate.box, other.box))) continue;
    kept.push(candidate);
  }

  const out: Placement[] = [];
  for (const { group, box, beat, step } of kept) {
    const token = toneToken(group.tone);
    const memberIds = scene.nodes
      .filter((node) => node.group === group.id)
      .map((node) => node.id);
    out.push({
      beatIndex: beat,
      element: {
        id: `el_s${sid}_g_${group.id}`,
        type: "rect",
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
        ...(token ? { fill: token.panel, tone: group.tone } : {}),
        strokeWidth: 4.2,
        layoutRole: "container",
        layoutMemberIds: memberIds,
        delay: 0,
        revealStep: step,
      },
    });
    if (group.label) {
      out.push({
        beatIndex: beat,
        element: {
          ...textElement(
            `el_s${sid}_g_${group.id}_h`,
            group.label,
            box.x + box.width / 2,
            box.y + GROUP_HEADING_BAND * 0.62,
            GROUP_HEADING_FONT,
            step,
            0.08,
          ),
          ...(token ? { textFill: token.ink, tone: group.tone } : {}),
          layoutRole: "decoration",
        },
      });
    }
  }
  return out;
}

export function composeSceneGraphPlan(plan: SceneGraphPlan): Storyboard {
  return validateStoryboard({
    title: plan.title.slice(0, 64),
    durationSeconds: plan.durationSeconds,
    scenes: plan.scenes.map((scene, index) => composeGraphScene(scene, index)),
  });
}

// ---------------------------------------------------------------------------
// Sanitiser — coerce arbitrary director JSON into a valid SceneGraphPlan.
// ---------------------------------------------------------------------------

const ARRANGES: ZoneArrange[] = [
  "row", "flow", "column", "stack", "grid", "radial", "branch", "ladder", "hero",
  "comparison", "fanout", "convergence", "loopback", "cycle",
  "list", "checklist", "cards", "bands", "timeline", "annotate", "pie",
];

const BADGES = new Set(["check", "x", "star", "no", "strike"]);
const TONES = new Set<string>(tones);
const SINGLE_SENTENCE_PATTERNS = new Set<ZoneArrange>([
  "flow", "fanout", "convergence", "cycle", "loopback", "ladder", "grid", "timeline", "branch",
]);

function str(v: unknown, max: number): string | undefined {
  const s = typeof v === "string" ? v.trim() : "";
  return s ? s.slice(0, max) : undefined;
}

function cleanSceneTitle(value: unknown): string | undefined {
  const title = str(value, 40);
  if (!title) return undefined;
  const cleaned = title
    .replace(/^(?:(?:scene|step)\s+)?\d{1,2}\s*(?:[.)]|[-:])\s*/i, "")
    .trim();
  return cleaned || title;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function captionRepeatsSceneTitle(caption: string | undefined, title: string): boolean {
  if (!caption) return false;
  const normalize = (value: string): string =>
    value
      .toUpperCase()
      .replace(/^(?:THE|A|AN)\s+/, "")
      .replace(/[^A-Z0-9]+/g, "");
  const normalizedCaption = normalize(caption);
  return normalizedCaption.length >= 5 && normalizedCaption === normalize(title);
}

function cleanId(v: unknown): string | undefined {
  const s = typeof v === "string" ? v.replace(/[^a-zA-Z0-9_-]/g, "") : "";
  return s ? s.slice(0, 24) : undefined;
}

function cleanConcept(v: unknown): string | undefined {
  const raw = typeof v === "string" ? v.replace(/[^a-zA-Z0-9_-]/g, "").replace(/^[^a-zA-Z]+/, "") : "";
  return raw.length >= 2 ? raw.slice(0, 64) : undefined;
}

function sanitizeNode(raw: unknown): GraphNode | null {
  const source = asRecord(raw);
  if (!source) return null;
  const id = cleanId(source.id);
  if (!id) return null;
  const bullets = Array.isArray(source.bullets)
    ? source.bullets
        .map((row: unknown) => {
          const bullet = asRecord(row);
          const text = str(typeof row === "string" ? row : bullet?.text, 30);
          if (!text) return null;
          const tone = typeof bullet?.tone === "string" && TONES.has(bullet.tone)
            ? (bullet.tone as Tone)
            : undefined;
          return tone ? { text, tone } : { text };
        })
        .filter((row: GraphBullet | null): row is GraphBullet => row !== null)
        .slice(0, 4)
    : [];
  // A bullets node IS its rows: without them there is nothing to draw, so it
  // falls back to the kind its other fields can still support.
  const kind =
    source.kind === "bullets" && bullets.length
      ? "bullets"
      : source.kind === "value" || source.kind === "note"
        ? source.kind
        : "icon";
  const node: GraphNode = {
    id,
    kind,
    role:
      source.role === "hero" || source.role === "primary" || source.role === "supporting"
        ? source.role
        : "normal",
    beat: clampInt(Number(source.beat) || 0, 0, 7),
  };
  if (typeof source.cue === "number" && Number.isFinite(source.cue)) {
    node.cue = clampInt(source.cue, 0, 8);
  }
  const concept = cleanConcept(source.concept);
  if (concept) node.concept = concept;
  const imagery = str(source.imagery, 40);
  if (imagery) node.imagery = imagery;
  const caption = str(source.caption, 28);
  if (caption) node.caption = caption;
  const value = str(source.value, 24);
  if (value) node.value = value;
  if (typeof source.count === "number" && Number.isFinite(source.count)) {
    node.count = clampInt(source.count, 1, 9);
  }
  if (source.side === "left" || source.side === "right") node.side = source.side;
  if (typeof source.badge === "string" && BADGES.has(source.badge)) {
    node.badge = source.badge as GraphNode["badge"];
  }
  if (typeof source.tone === "string" && TONES.has(source.tone)) {
    node.tone = source.tone as Tone;
  }
  const group = cleanId(source.group);
  if (group) node.group = group;
  // A note needs a caption (it is text-only); an icon needs a concept.
  if (bullets.length) node.bullets = bullets;
  const annotation = asRecord(source.annotation);
  const annotationText = str(
    typeof source.annotation === "string" ? source.annotation : annotation?.text,
    40,
  );
  if (annotationText) {
    const tone = typeof annotation?.tone === "string" && TONES.has(annotation.tone)
      ? (annotation.tone as Tone)
      : undefined;
    const side = typeof annotation?.side === "string" && ["left", "right", "top", "bottom"].includes(annotation.side)
      ? (annotation.side as GraphAnnotation["side"])
      : undefined;
    node.annotation = { text: annotationText, ...(tone ? { tone } : {}), ...(side ? { side } : {}) };
  }
  if (kind === "note" && !node.caption) return null;
  if (kind === "bullets" && !bullets.length) return null;
  if (kind === "icon" && !node.concept && !node.caption) return null;
  return node;
}

function sanitizeZone(raw: unknown, validIds: Set<string>): GraphZone | null {
  const source = asRecord(raw);
  if (!source) return null;
  const arrange: ZoneArrange =
    typeof source.arrange === "string" && ARRANGES.includes(source.arrange as ZoneArrange)
      ? (source.arrange as ZoneArrange)
      : "row";
  const ids = Array.isArray(source.nodes)
    ? source.nodes.map(cleanId).filter((id: string | undefined): id is string => Boolean(id) && validIds.has(id!)).slice(0, 8)
    : [];
  if (!ids.length) return null;
  return { arrange, nodes: ids };
}

function sanitizeGroup(raw: unknown): GraphGroup | null {
  const source = asRecord(raw);
  if (!source) return null;
  const id = cleanId(source.id);
  if (!id) return null;
  const group: GraphGroup = { id };
  const label = str(source.label, 28);
  if (label) group.label = label;
  if (typeof source.tone === "string" && TONES.has(source.tone)) group.tone = source.tone as Tone;
  return group;
}

function sanitizeEdge(raw: unknown, validIds: Set<string>): GraphEdge | null {
  const source = asRecord(raw);
  if (!source) return null;
  const from = cleanId(source.from);
  const to = cleanId(source.to);
  if (!from || !to || from === to || !validIds.has(from) || !validIds.has(to)) return null;
  const kind = source.kind === "line" || source.kind === "loop" ? source.kind : "arrow";
  const edge: GraphEdge = { from, to, kind };
  const label = str(source.label, CONNECTOR_LABEL_MAX);
  if (label) edge.label = label;
  if (typeof source.tone === "string" && TONES.has(source.tone)) edge.tone = source.tone as Tone;
  return edge;
}

export function sanitizeGraphScene(raw: unknown): GraphScene | null {
  const source = asRecord(raw);
  if (!source) return null;
  const title = cleanSceneTitle(source.title);
  if (!title) return null;
  const density = source.density === "focused" || source.density === "dense" ? source.density : "balanced";
  const plannedPattern: ZoneArrange | undefined =
    typeof source.plannedPattern === "string" &&
    ARRANGES.includes(source.plannedPattern as ZoneArrange)
      ? (source.plannedPattern as ZoneArrange)
      : undefined;
  const plannedEmphasis = str(source.plannedEmphasis, 120);

  const beats: GraphScene["beats"] = [];
  for (const beatValue of Array.isArray(source.beats) ? source.beats : []) {
    const beat = asRecord(beatValue);
    const narration = str(beat?.narration ?? beatValue, 240);
    if (!narration) continue;
    const lower = narration.toLowerCase();
    const cues = Array.isArray(beat?.cues)
      ? [...new Set<string>(
          beat.cues
            .map((cue: unknown) => str(cue, 80))
            .filter((cue: string | undefined): cue is string => Boolean(cue))
            .filter((cue: string) => lower.includes(cue.toLowerCase())),
        )].slice(0, 9)
      : undefined;
    beats.push({ narration, ...(cues?.length ? { cues } : {}) });
    if (beats.length >= 8) break;
  }
  if (beats.length < 1) return null;

  const nodes = Array.isArray(source.nodes)
    ? source.nodes.map(sanitizeNode).filter((n: GraphNode | null): n is GraphNode => n !== null)
    : [];
  // De-duplicate node ids and clamp beats into range.
  const seen = new Set<string>();
  const uniqueNodes: GraphNode[] = [];
  for (const n of nodes) {
    if (seen.has(n.id)) continue;
    seen.add(n.id);
    uniqueNodes.push({ ...n, beat: clampInt(n.beat, 0, beats.length - 1) });
  }
  if (uniqueNodes.length < 1) return null;
  const trimmedNodes = uniqueNodes.slice(0, 12);
  const trimmedIds = new Set(trimmedNodes.map((n) => n.id));
  let retainedNodes = trimmedNodes;

  let zones: GraphZone[] = Array.isArray(source.zones)
    ? source.zones.map((zone) => sanitizeZone(zone, trimmedIds)).filter((z: GraphZone | null): z is GraphZone => z !== null).slice(0, 3)
    : [];
  // A node can be positioned only once. Preserve its first declared zone when
  // model output repeats it, otherwise composition emits duplicate element ids.
  const assigned = new Set<string>();
  zones = zones
    .map((zone) => ({
      ...zone,
      nodes: zone.nodes.filter((id) => {
        if (assigned.has(id)) return false;
        assigned.add(id);
        return true;
      }),
    }))
    .filter((zone) => zone.nodes.length > 0);
  // Keep every node, but do not manufacture a trailing vertical zone when the
  // model forgot one id. That fallback turned otherwise-wide recap scenes into
  // height-locked portrait compositions with one note stranded at the bottom.
  // Absorb omissions into the primary visual sentence first.
  const referenced = new Set(zones.flatMap((z: GraphZone) => z.nodes));
  const orphans = trimmedNodes.filter((n) => !referenced.has(n.id)).map((n) => n.id);
  if (!zones.length && orphans.length) {
    zones = [{ arrange: orphans.length > 4 ? "grid" : "row", nodes: orphans.slice(0, 8) }];
  } else if (orphans.length) {
    const available = Math.max(0, 8 - zones[0].nodes.length);
    const absorbed = orphans.slice(0, available);
    if (absorbed.length) {
      zones[0] = { ...zones[0], nodes: [...zones[0].nodes, ...absorbed] };
    }
    const remaining = orphans.slice(absorbed.length);
    if (remaining.length) {
      zones.push({
        arrange: remaining.length > 4 ? "grid" : "row",
        nodes: remaining.slice(0, 8),
      });
    }
  }

  if (!zones.length) return null;
  const semanticSourceZones = zones.map((zone) => ({ ...zone, nodes: [...zone.nodes] }));

  // These canonical patterns are one visual sentence. Parallel designers often
  // added one tiny hero/row zone per narration fact, creating a tall multi-zone
  // envelope whose icons rendered at 80-110px. Merge those nodes into the
  // director's primary grammar; comparison/pie/annotate remain multi-zone-capable.
  if (plannedPattern && SINGLE_SENTENCE_PATTERNS.has(plannedPattern)) {
    const candidates = [...new Set(zones.flatMap((zone) => zone.nodes))];
    // A visual sentence may contain at most eight nodes. If parallel specialists
    // overproduce, retain one representative for every narrated beat first, then
    // fill the remaining slots in reading order. Never leave invisible nodes in
    // scene.nodes: quality checks would otherwise count their beats as visible.
    const nodeByCandidateId = new Map(trimmedNodes.map((node) => [node.id, node]));
    const onePerBeat = new Set<string>();
    const representedBeats = new Set<number>();
    for (const id of candidates) {
      const beat = nodeByCandidateId.get(id)?.beat;
      if (beat === undefined || representedBeats.has(beat)) continue;
      representedBeats.add(beat);
      onePerBeat.add(id);
    }
    const selected = new Set(onePerBeat);
    for (const id of candidates) {
      if (selected.size >= 8) break;
      selected.add(id);
    }
    const mergedIds = candidates.filter((id) => selected.has(id));
    zones = [{ arrange: plannedPattern, nodes: mergedIds }];
    retainedNodes = trimmedNodes.filter((node) => selected.has(node.id));
  }

  const retainedIds = new Set(retainedNodes.map((node) => node.id));
  const edges: GraphEdge[] = Array.isArray(source.edges)
    ? source.edges.map((edge) => sanitizeEdge(edge, trimmedIds)).filter((e: GraphEdge | null): e is GraphEdge => e !== null).slice(0, 12)
        .filter((edge: GraphEdge) => retainedIds.has(edge.from) && retainedIds.has(edge.to))
    : [];
  if (plannedPattern === "branch" && edges.length < retainedNodes.length - 1) {
    // When two branch zones are compacted into one sentence, preserve the links
    // that each original branch arrangement implied. This turns a two-stage
    // decision (cloud -> weight, then temperature -> rain/frozen) into one clean
    // topology rather than manufacturing shortcuts from the first decision.
    const inferred: GraphEdge[] = [];
    for (const zone of semanticSourceZones.filter((candidate) => candidate.arrange === "branch" && candidate.nodes.length >= 4)) {
      const [action, decision, ...outcomes] = zone.nodes;
      inferred.push({ from: action, to: decision, kind: "arrow" });
      for (const outcome of outcomes) inferred.push({ from: decision, to: outcome, kind: "arrow" });
    }
    for (const edge of inferred) {
      if (!retainedIds.has(edge.from) || !retainedIds.has(edge.to)) continue;
      if (edges.some((existing) => existing.from === edge.from && existing.to === edge.to && existing.kind === edge.kind)) continue;
      if (edges.length >= 12) break;
      edges.push(edge);
    }
  }

  // Groups are declared separately from the nodes that join them, so both sides
  // are reconciled here: a group with no members would draw an empty panel, and
  // a node pointing at a group that does not exist would silently vanish from
  // any container. Keep only pairs where both halves are real.
  const declaredGroups: GraphGroup[] = Array.isArray(source.groups)
    ? source.groups
        .map((group) => sanitizeGroup(group))
        .filter((g: GraphGroup | null): g is GraphGroup => g !== null)
        .slice(0, 4)
    : [];
  const groupIds = new Set(declaredGroups.map((group) => group.id));
  for (const node of retainedNodes) {
    if (node.group && !groupIds.has(node.group)) delete node.group;
  }
  const usedGroupIds = new Set(retainedNodes.map((node) => node.group).filter(Boolean));
  const groups = declaredGroups.filter((group) => usedGroupIds.has(group.id));

  harvestNarrationNumbers(beats, retainedNodes, zones);

  return {
    title,
    density,
    ...(plannedPattern ? { plannedPattern } : {}),
    ...(plannedEmphasis ? { plannedEmphasis } : {}),
    beats,
    nodes: retainedNodes,
    zones,
    groups,
    edges: edges.length ? edges : [],
  };
}

// ---------------------------------------------------------------------------
// Number harvesting — "numbers are stars", enforced by construction
// ---------------------------------------------------------------------------

// Salient number phrases worth drawing as a big on-screen value, most specific
// first: currency, percentages, ranges, multipliers, figures with a unit, then
// large plain/scale numbers. Bare small integers ("step 2", "one tap") are NOT
// worth a headline value, so they never match.
const NUMBER_PATTERNS: RegExp[] = [
  /[$€£₹]\s?\d[\d,.]*\s?(?:k|m|bn?|million|billion|trillion)?\b/i, // $10,000 / $1.5m
  /\b\d[\d,.]*\s?(?:%|percent)/i, // 35% / 35 percent
  /\b\d[\d,]*\s?(?:-|–|—|to)\s?\d[\d,]*\b/, // 300-850 / 580 to 669
  /\b\d+(?:\.\d+)?x\b/i, // 10x
  /\b\d[\d,.]*\s?(?:years?|days?|months?|weeks?|hours?|minutes?|seconds?|points?|coins?|steps?|times)\b/i,
  /\b\d[\d,.]*\s?(?:k|m|bn?|million|billion|trillion)\b/i, // 21 million
  /\b\d{1,3}(?:,\d{3})+\b|\b\d{3,}\b/, // 21,000,000 / 2280
];

/** Extract the most salient drawable figure from a narration line, if any. */
export function harvestValue(narration: string): string | undefined {
  for (const pattern of NUMBER_PATTERNS) {
    const match = narration.match(pattern);
    if (!match) continue;
    let v = match[0].trim().toUpperCase();
    v = v.replace(/\s?(?:TO|–|—)\s?/g, "-").replace(/\s+/g, " ");
    v = v.replace(/\bPERCENT\b/, "%").replace(/(\d)\s%/, "$1%");
    v = v.replace(/\bMILLION\b/, "M").replace(/\bBILLION\b/, "B").replace(/\bTRILLION\b/, "T");
    v = v.replace(/\bMINUTES?\b/, "MIN").replace(/\bSECONDS?\b/, "SEC").replace(/\bHOURS?\b/, "HRS");
    v = v.replace(/(\d) (M|B|T|K)\b/, "$1$2");
    return v.slice(0, 24);
  }
  return undefined;
}

// If a beat's narration carries a concrete figure but the designer left every
// node of that beat without a value, harvest the figure onto the beat's first
// icon node so it is drawn as a big on-screen number. Pie-zone nodes are
// excluded (their values drive slice sizes, not headlines).
function harvestNarrationNumbers(
  beats: { narration: string }[],
  nodes: GraphNode[],
  zones: GraphZone[],
): void {
  const pieNodeIds = new Set(zones.filter((z) => z.arrange === "pie").flatMap((z) => z.nodes));
  const existingValues = new Set(nodes.map((n) => n.value).filter(Boolean));
  beats.forEach((b, i) => {
    const beatNodes = nodes.filter((n) => n.beat === i && !pieNodeIds.has(n.id));
    if (!beatNodes.length || beatNodes.some((n) => n.value)) return;
    const target = beatNodes.find((n) => n.kind === "icon") ?? beatNodes.find((n) => n.kind === "value");
    if (!target) return;
    const value = harvestValue(b.narration);
    if (!value || existingValues.has(value)) return;
    target.value = value;
    existingValues.add(value);
  });
}

/** Coerce arbitrary director JSON into a valid SceneGraphPlan, or null if unusable. */
export function sanitizeSceneGraphPlan(raw: unknown): SceneGraphPlan | null {
  const source = asRecord(raw);
  if (!source) return null;
  const title = str(source.title, 64) ?? "Explainer";
  const durationSeconds = clampInt(Number(source.durationSeconds) || 130, 40, 210);
  const scenes = Array.isArray(source.scenes)
    ? source.scenes.map(sanitizeGraphScene).filter((s: GraphScene | null): s is GraphScene => s !== null)
    : [];
  if (scenes.length < 3) return null;
  return { title, durationSeconds, scenes: scenes.slice(0, 10) };
}
