import { compileVideo, isRichLayoutErrorCode, type RenderOptions } from "./layout";
import type { Timepoint } from "./ssml";
import type { Beat, Storyboard, VisualElement } from "./storyboard";

/**
 * Last-resort reduction for a scene the board cannot hold.
 *
 * `compileVideo` refuses to compile a scene with error-level diagnostics, which
 * is right for the render path — drawing a clipped or illegible frame is worse
 * than not drawing it. But the pipeline called it unguarded, so ONE stubborn
 * scene destroyed an entire generation: script, narration, twelve scene designs
 * and every icon binding, thrown away because one scene was a few pixels too
 * crowded. That is a terrible trade.
 *
 * The scene designer already gets a repair round. This runs after it, when the
 * scene STILL cannot render, and does the one thing that always helps: takes
 * content out. The capacity codes — clipped, below-frame, illegible — mean
 * "too much on the board", and all three ease as content is removed.
 *
 * Structural failures are targeted first: an obstructed connector (and its
 * chip) or a colliding decorative container can be removed without deleting
 * the scene's semantic objects. Capacity failures then take the LAST removable
 * reveal group. If no selective edit is safe, the whole rich scene becomes one
 * simple visual card per narrated beat instead of leaving any beat invisible.
 */

export type SceneReduction = {
  sceneId: string;
  /** Ids of the elements taken off the board. */
  droppedElementIds: string[];
  /** The diagnostic codes that forced it. */
  codes: string[];
  /** A whole-scene readable fallback used only when selective reduction cannot succeed. */
  fallbackMode?: "simple-beat-grid";
};

export type SimplifyResult = {
  storyboard: Storyboard;
  reductions: SceneReduction[];
};

function fatalScenes(
  storyboard: Storyboard,
  timepoints: Timepoint[],
  duration: number,
  options: RenderOptions,
) {
  const compiled = compileVideo(storyboard, timepoints, duration, options, {
    tolerateLayoutErrors: true,
  });
  const bySceneId = new Map<string, { codes: string[]; elementIds: string[] }>();
  for (const diagnostic of compiled.layoutDiagnostics) {
    if (
      diagnostic.severity !== "error" ||
      !isRichLayoutErrorCode(diagnostic.code) ||
      !diagnostic.sceneId
    ) {
      continue;
    }
    const failure = bySceneId.get(diagnostic.sceneId) ?? { codes: [], elementIds: [] };
    if (!failure.codes.includes(diagnostic.code)) failure.codes.push(diagnostic.code);
    if (diagnostic.elementId && !failure.elementIds.includes(diagnostic.elementId)) {
      failure.elementIds.push(diagnostic.elementId);
    }
    bySceneId.set(diagnostic.sceneId, failure);
  }
  return bySceneId;
}

function isSemanticElement(element: VisualElement): boolean {
  if (
    element.layoutRole === "connector" ||
    element.layoutRole === "decoration" ||
    element.layoutRole === "container"
  ) {
    return false;
  }
  return element.type !== "arrow" && element.type !== "line";
}

type RemovableGroup = {
  beatIndex: number;
  elementIds: Set<string>;
};

function connectorRoot(id: string): string {
  return id.replace(/(?:_route\d+)+$/, "").replace(/_(?:a|b|c|l)$/, "");
}

function isComparisonDivider(element: VisualElement): boolean {
  return element.type === "line" && /_div(?:_route\d+)?$/.test(element.id);
}

function hasComparisonDivider(beats: Beat[]): boolean {
  return beats.some((beat) => (beat.elements ?? []).some(isComparisonDivider));
}

/** Remove the exact structural ornament named by diagnostics, not later content. */
function structuralFailureGroup(beats: Beat[], failingIds: string[]): RemovableGroup | null {
  for (let beatIndex = 0; beatIndex < beats.length; beatIndex += 1) {
    const elements = beats[beatIndex].elements ?? [];
    for (const failingId of failingIds) {
      const failing = elements.find((element) => element.id === failingId);
      if (!failing) continue;

      // The divider is structural grammar, not an optional connector. Removing
      // it leaves two unexplained columns; subsequent rounds then delete one
      // side node-by-node and can ship a one-sided "comparison".
      if (isComparisonDivider(failing)) continue;

      if (
        failing.layoutRole === "connector" ||
        failing.type === "arrow" ||
        failing.type === "line"
      ) {
        const root = connectorRoot(failing.id);
        const ids = new Set(
          elements
            .filter((element) => connectorRoot(element.id) === root)
            .map((element) => element.id),
        );
        if (
          ids.size &&
          elements.some((element) => !ids.has(element.id) && isSemanticElement(element))
        ) {
          return { beatIndex, elementIds: ids };
        }
      }

      if (failing.layoutRole === "container" || failing.layoutRole === "decoration") {
        const ids = new Set(
          elements
            .filter(
              (element) =>
                element.id === failing.id ||
                element.id === `${failing.id}_h` ||
                failing.id === `${element.id}_h`,
            )
            .map((element) => element.id),
        );
        if (
          ids.size &&
          elements.some((element) => !ids.has(element.id) && isSemanticElement(element))
        ) {
          return { beatIndex, elementIds: ids };
        }
      }
    }
  }
  return null;
}

/**
 * Find the last coherent group that can be removed without erasing a narrated
 * beat's only semantic visual. Connector and annotation details go first.
 */
function lastRemovableRevealGroup(beats: Beat[]): RemovableGroup | null {
  for (let beatIndex = beats.length - 1; beatIndex >= 0; beatIndex -= 1) {
    const elements = beats[beatIndex].elements ?? [];
    if (!elements.length) continue;
    const steps = [...new Set(elements.map((element) => element.revealStep ?? 0))].sort(
      (a, b) => b - a,
    );

    for (const step of steps) {
      const group = elements.filter((element) => (element.revealStep ?? 0) === step);
      const optional = group.filter(
        (element) =>
          element.layoutRole === "connector" ||
          element.layoutRole === "decoration" ||
          element.type === "arrow" ||
          element.type === "line",
      );
      if (optional.length) {
        const optionalIds = new Set(optional.map((element) => element.id));
        const kept = elements.filter((element) => !optionalIds.has(element.id));
        if (kept.some(isSemanticElement)) {
          return { beatIndex, elementIds: optionalIds };
        }
      }

      const groupIds = new Set(group.map((element) => element.id));
      const kept = elements.filter((element) => !groupIds.has(element.id));
      if (kept.some(isSemanticElement)) {
        return { beatIndex, elementIds: groupIds };
      }
    }
  }
  return null;
}

/**
 * If every late beat is one rigid compound, preserving a new visual for every
 * sentence can make an otherwise good chart impossible to read. Drop a late
 * redundant compound while keeping at least two semantic objects in the scene.
 * Pie slices are protected until every non-slice context compound is exhausted.
 */
function lastRedundantBeatGroup(beats: Beat[]): RemovableGroup | null {
  const semanticCount = beats.reduce(
    (count, beat) => count + (beat.elements ?? []).filter(isSemanticElement).length,
    0,
  );
  if (semanticCount <= 2) return null;

  const candidates = beats
    .map((beat, beatIndex) => ({ beatIndex, elements: beat.elements ?? [] }))
    .filter(({ elements }) => elements.some(isSemanticElement))
    .reverse();
  const choose = (allowPie: boolean): RemovableGroup | null => {
    for (const candidate of candidates) {
      const semantic = candidate.elements.filter(isSemanticElement);
      if (!allowPie && semantic.some((element) => element.type === "pieSlice")) continue;
      if (semanticCount - semantic.length < 2) continue;
      return {
        beatIndex: candidate.beatIndex,
        elementIds: new Set(candidate.elements.map((element) => element.id)),
      };
    }
    return null;
  };
  return choose(false) ?? choose(true);
}

/** Total elements across a scene — the stop condition for reducing. */
function elementCount(beats: Beat[]): number {
  return beats.reduce((sum, beat) => sum + (beat.elements?.length ?? 0), 0);
}

const FALLBACK_LABEL_MAX_CHARS = 32;
// A 4-6 beat fallback uses 228px-wide rectangle cards. The simple renderer
// allocates floor(width / 16) = 14 characters per line and draws two lines.
const FALLBACK_LABEL_LINE_CHARS = 14;

function fallbackLabelLineCount(label: string): number {
  const words = label.split(/\s+/).filter(Boolean);
  let lines = 0;
  let line = "";
  for (const word of words) {
    const renderedWord =
      word.length > FALLBACK_LABEL_LINE_CHARS
        ? `${word.slice(0, FALLBACK_LABEL_LINE_CHARS - 3)}...`
        : word;
    const next = line ? `${line} ${renderedWord}` : renderedWord;
    if (next.length > FALLBACK_LABEL_LINE_CHARS && line) {
      lines += 1;
      line = renderedWord;
    } else {
      line = next;
    }
  }
  return lines + (line ? 1 : 0);
}

function compactFallbackLabel(beat: Beat, index: number): string {
  const source =
    [...(beat.revealCues ?? [])].reverse().find((cue) => cue.trim()) ??
    beat.visual.label ??
    beat.narration ??
    `KEY POINT ${index + 1}`;
  const normalized = source.replace(/\s+/g, " ").trim().toUpperCase();
  if (!normalized) return `KEY POINT ${index + 1}`;
  if (normalized.length <= FALLBACK_LABEL_MAX_CHARS && fallbackLabelLineCount(normalized) <= 2) {
    return normalized;
  }

  // Prefer a meaningful suffix (units and outcome words tend to live at the
  // end of reveal cues), then retain the longest contiguous phrase that the
  // renderer can show in full. No hidden third line is silently discarded.
  const words = normalized.split(" ");
  const candidates: Array<{ label: string; wordCount: number; includesLast: boolean }> = [];
  for (let start = 0; start < words.length; start += 1) {
    for (let end = start + 1; end <= words.length; end += 1) {
      const label = words.slice(start, end).join(" ");
      if (label.length <= FALLBACK_LABEL_MAX_CHARS && fallbackLabelLineCount(label) <= 2) {
        candidates.push({
          label,
          wordCount: end - start,
          includesLast: end === words.length,
        });
      }
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.includesLast) - Number(a.includesLast) ||
      b.wordCount - a.wordCount ||
      b.label.length - a.label.length,
  );
  return candidates[0]?.label ?? normalized.slice(0, FALLBACK_LABEL_MAX_CHARS).trim();
}

/**
 * Replace a still-fatal rich scene with the renderer's bounded simple mode.
 *
 * This is intentionally atomic: shaving one side off a comparison would change
 * its meaning, while clearing the rich elements makes every narrated beat a
 * separate, synchronized visual card. Keep the beat's original semantic asset
 * key: a resolved icon from the opposite side of a comparison can mean the
 * exact opposite thing (for example, blockchain for "middleman banks").
 */
function simpleBeatFallback(scene: Storyboard["scenes"][number]): Storyboard["scenes"][number] {
  const beats = scene.beats.map((beat, index) => ({
    ...beat,
    visual: {
      ...beat.visual,
      label: compactFallbackLabel(beat, index),
      // Rectangle cards give the two-line label measurer enough width to keep
      // cues such as "FIVE BUSINESS DAYS" complete.
      shape: "rectangle" as const,
      position: "center" as const,
    },
    elements: [],
  }));
  return {
    ...scene,
    // One card is centred, two are balanced, and 3+ use the flow/grid slots.
    composition: beats.length === 1 ? "hub" : beats.length === 2 ? "compare" : "flow",
    beats,
  };
}

function fillLeadingEmptyBeat(
  storyboard: Storyboard,
  protectedSceneIds: ReadonlySet<string>,
): Storyboard {
  let changed = false;
  const scenes = storyboard.scenes.map((scene) => {
    if (protectedSceneIds.has(scene.id)) return scene;
    if ((scene.beats[0]?.elements?.length ?? 0) > 0) return scene;
    const sourceIndex = scene.beats.findIndex(
      (beat, index) => index > 0 && (beat.elements?.length ?? 0) > 0,
    );
    if (sourceIndex < 1) return scene;
    const source = scene.beats[sourceIndex];
    changed = true;
    return {
      ...scene,
      beats: scene.beats.map((beat, index) => {
        if (index === 0) {
          return {
            ...beat,
            elements: (source.elements ?? []).map((element) => ({ ...element, revealStep: 0 })),
          };
        }
        if (index === sourceIndex) return { ...beat, elements: [] };
        return beat;
      }),
    };
  });
  return changed ? { ...storyboard, scenes } : storyboard;
}

/**
 * Reduce every scene that cannot render until it can.
 *
 * Returns the storyboard to render and a record of what was taken off, so the
 * loss is reported rather than silent. If selective reduction cannot preserve a
 * valid rich scene, that scene is atomically replaced by one simple visual card
 * per narrated beat. The strict compiler still rejects invalid raw storyboards;
 * the production pipeline simply never discards a whole video for one scene.
 */
export function simplifyUnrenderableScenes(
  storyboard: Storyboard,
  timepoints: Timepoint[],
  duration: number,
  options: RenderOptions,
  maximumRounds = 12,
  protectedSceneIds: ReadonlySet<string> = new Set<string>(),
): SimplifyResult {
  let current = storyboard;
  const reductions = new Map<string, SceneReduction>();

  for (let round = 0; round < maximumRounds; round += 1) {
    const fatal = fatalScenes(current, timepoints, duration, options);
    if (!fatal.size) break;

    let changed = false;
    const scenes = current.scenes.map((scene) => {
      if (protectedSceneIds.has(scene.id)) return scene;
      const failure = fatal.get(scene.id);
      if (!failure) return scene;

      // One content element left and still unrenderable: nothing useful remains
      // to remove selectively, so leave it for the atomic simple-mode fallback.
      if (elementCount(scene.beats) <= 1) return scene;
      const structural = structuralFailureGroup(scene.beats, failure.elementIds);
      // A comparison must change atomically. Storyboard-level deletion cannot
      // safely infer paired rows, so selective rounds may remove a failing
      // ornament but leave divider/content for the whole-scene fallback below.
      const group =
        structural ??
        (hasComparisonDivider(scene.beats)
          ? null
          : (lastRemovableRevealGroup(scene.beats) ?? lastRedundantBeatGroup(scene.beats)));
      if (!group) return scene;

      const dropped: string[] = [];
      const beats = scene.beats.map((beat, beatIndex) => {
        if (beatIndex !== group.beatIndex || !beat.elements?.length) return beat;
        const kept = beat.elements.filter((element: VisualElement) => {
          const drop = group.elementIds.has(element.id);
          if (drop) dropped.push(element.id);
          return !drop;
        });
        return { ...beat, elements: kept };
      });
      if (!dropped.length) return scene;

      changed = true;
      const existing = reductions.get(scene.id);
      reductions.set(scene.id, {
        sceneId: scene.id,
        droppedElementIds: [...(existing?.droppedElementIds ?? []), ...dropped],
        codes: [...new Set([...(existing?.codes ?? []), ...failure.codes])],
      });
      return { ...scene, beats };
    });

    if (!changed) break;
    current = { ...current, scenes };
  }

  current = reductions.size ? fillLeadingEmptyBeat(current, protectedSceneIds) : current;

  // A protected comparison cannot safely lose one side, and a single gigantic
  // compound has no selective group left to remove. Both used to escape this
  // reducer and crash the final compile. Degrade only the scenes that remain
  // fatal, preserving every beat and leaving healthy scenes byte-for-byte alone.
  const remaining = fatalScenes(current, timepoints, duration, options);
  if (remaining.size) {
    current = {
      ...current,
      scenes: current.scenes.map((scene) => {
        if (protectedSceneIds.has(scene.id)) return scene;
        const failure = remaining.get(scene.id);
        if (!failure) return scene;
        const dropped = scene.beats.flatMap((beat) =>
          (beat.elements ?? []).map((element) => element.id),
        );
        const existing = reductions.get(scene.id);
        reductions.set(scene.id, {
          sceneId: scene.id,
          droppedElementIds: [...new Set([...(existing?.droppedElementIds ?? []), ...dropped])],
          codes: [...new Set([...(existing?.codes ?? []), ...failure.codes])],
          fallbackMode: "simple-beat-grid",
        });
        return simpleBeatFallback(scene);
      }),
    };
  }

  return { storyboard: current, reductions: [...reductions.values()] };
}
