import { compileVideo, type CompiledVideo, type RenderOptions } from "./layout";
import { estimateTimepoints } from "./ssml";
import type { Storyboard } from "./storyboard";

/**
 * Deterministic scene repair triggers.
 *
 * `compileVideo` already measures every scene and reports what is wrong with it,
 * but nothing consumed those diagnostics: a half-empty scene, or one too crowded
 * to keep type readable, shipped exactly as designed. This turns the subset of
 * diagnostics a REDESIGN can actually fix into instructions for the scene
 * designer, keyed by scene index so they merge with the vision-QA feedback.
 *
 * Unlike the vision pass this costs nothing, is deterministic, and still runs
 * when SCENE_VISUAL_QA is off — so the floor holds on every video.
 */

/** Diagnostics a scene designer can act on, and what to tell it. */
const REPAIR_INSTRUCTIONS: Record<string, string> = {
  rich_scene_clipped_after_fit:
    "The scene cannot fit in frame without clipping. Cut nodes or zones until it fits — do not shrink the diagram.",
  rich_scene_below_frame:
    "The scene is taller than the board and runs off the bottom edge. Cut nodes or drop a zone — " +
    "shrinking it further would make the type unreadable.",
  rich_scene_text_illegible:
    "The scene is too crowded to keep type readable. Reduce the node count (or drop a zone) so captions render large.",
  rich_scene_cut_before_settle:
    "The scene cuts almost as soon as its last element finishes drawing, so the finished diagram is never " +
    "held on screen. Move a reveal to an earlier beat, or drop one, so the closing beat lands sooner.",
  rich_scene_sparse:
    "This scene will read as unfinished — most of the frame is empty. Fill it the way the grammar " +
    "intends: build one coherent relationship from concrete objects, a focal metaphor, and the arrows, " +
    "value, or callout that explains it. Use labelled groups only for a real semantic boundary.",
  rich_scene_underfilled:
    "The diagram fills less than half the frame width. Enlarge the focal object and spread its supporting nodes " +
    "across the usable board with a wider arrangement (row, flow, fan-out, or comparison).",
  rich_scene_low_occupancy:
    "The diagram occupies a small fraction of the available area. Use a fuller arrangement, or add a supporting node " +
    "or annotation, so the frame reads as composed rather than sparse.",
  rich_relation_without_connector:
    "The narration describes a relationship but the diagram has no connector. Add edges between the nodes it relates.",
  rich_hierarchy_inconsistent:
    "Nodes of the same importance render at different sizes. Give equally important nodes the same role.",
  rich_element_overlap:
    "Elements still overlap after automatic spacing. Reduce the node count or choose a simpler arrangement.",
  rich_connector_obstruction:
    "A connector crosses another element. Relate adjacent nodes instead, or reduce the number of edges.",
  rich_container_collision:
    "A card or group border cuts through another container, label, or icon. Use one containment level, " +
    "remove redundant cards, and keep every child fully inside its parent.",
  rich_decoration_overlap:
    "Two headings, connector chips, or callouts overlap. Shorten one label or remove the less important decoration.",
  rich_asset_too_small:
    "Icons render too small to read. Reduce the number of nodes in this scene.",
  rich_label_too_small:
    "Captions render too small to read. Shorten them, or reduce the number of nodes in this scene.",
};

/** How many deterministic instructions one scene may carry (keeps prompts sharp). */
const MAXIMUM_PER_SCENE = 4;

const DEFAULT_OPTIONS: RenderOptions = { width: 1920, height: 1080, fps: 12 };

export function layoutRepairFeedback(
  storyboard: Storyboard,
  options: RenderOptions = DEFAULT_OPTIONS,
): Map<number, string[]> {
  const estimate = estimateTimepoints(storyboard);
  // Tolerate errors: a scene that fails validation is the one that most needs
  // repairing, so its diagnostics must reach the designer rather than abort the
  // job. The try/catch covers anything else compileVideo can refuse outright —
  // losing deterministic feedback is survivable, killing the render is not.
  let compiled: CompiledVideo;
  try {
    compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, options, {
      tolerateLayoutErrors: true,
    });
  } catch (error) {
    console.warn(`Layout repair feedback unavailable: ${String(error)}`);
    return new Map();
  }

  const sceneIndexById = new Map(storyboard.scenes.map((scene, index) => [scene.id, index]));
  const seen = new Map<number, Set<string>>();
  const feedback = new Map<number, string[]>();

  for (const diagnostic of compiled.layoutDiagnostics) {
    const instruction = REPAIR_INSTRUCTIONS[diagnostic.code];
    if (!instruction || diagnostic.sceneId === undefined) continue;
    const sceneIndex = sceneIndexById.get(diagnostic.sceneId);
    if (sceneIndex === undefined) continue;

    // One instruction per code per scene: `rich_asset_too_small` fires per
    // element, and ten copies of the same sentence teaches the designer nothing.
    const codes = seen.get(sceneIndex) ?? new Set<string>();
    if (codes.has(diagnostic.code)) continue;
    codes.add(diagnostic.code);
    seen.set(sceneIndex, codes);

    const issues = feedback.get(sceneIndex) ?? [];
    if (issues.length >= MAXIMUM_PER_SCENE) continue;
    issues.push(instruction);
    feedback.set(sceneIndex, issues);
  }

  return feedback;
}

/** Union of repair instructions per scene, preserving order and dropping duplicates. */
export function mergeRepairFeedback(...sources: Map<number, string[]>[]): Map<number, string[]> {
  const merged = new Map<number, string[]>();
  for (const source of sources) {
    for (const [sceneIndex, issues] of source) {
      const existing = merged.get(sceneIndex) ?? [];
      for (const issue of issues) {
        if (!existing.includes(issue)) existing.push(issue);
      }
      merged.set(sceneIndex, existing);
    }
  }
  return merged;
}
