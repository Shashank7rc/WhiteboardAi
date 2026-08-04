import { DEFAULT_STYLE_PACK, isStylePackId, type StylePackId } from "./stylePacks";

export const visualBriefPatterns = [
  "flow",
  "comparison",
  "list",
  "checklist",
  "cards",
  "bands",
  "timeline",
  "pie",
  "annotate",
  "fanout",
  "convergence",
  "loopback",
  "cycle",
  "branch",
  "radial",
  "ladder",
  "grid",
  "hero",
] as const;

export type VisualBriefPattern = (typeof visualBriefPatterns)[number];
export type VisualDensity = "focused" | "balanced" | "dense";

export type SceneVisualBrief = {
  sceneIndex: number;
  pattern: VisualBriefPattern;
  density: VisualDensity;
  emphasis: string;
  continuity: string;
  avoid: string[];
};

export type VideoVisualBible = {
  /** A recurring visual metaphor or shape language tying scenes together. */
  motif: string;
  /** One immutable header treatment so parallel designers do not invent styles. */
  titleTreatment: string;
  /** Whole-video reveal/cut cadence. */
  transitionRhythm: string;
  /** Stable concept-to-picture choices reused whenever the concept returns. */
  symbolMap: Array<{ concept: string; imagery: string }>;
};

export type VideoVisualBrief = {
  /**
   * The icon style pack this whole video is drawn in. One pack per video: mixing
   * a hand-drawn doodle with a flat technical icon in the same frame is the most
   * visible way a generated video looks assembled rather than designed.
   */
  stylePack: StylePackId;
  visualBible: VideoVisualBible;
  scenes: SceneVisualBrief[];
};

export type VisualBriefSceneInput = {
  title: string;
  intent: string;
  beats: string[];
};

export type VisualBriefRhythmIssue = {
  code: "adjacent_pattern_repeat" | "pattern_overuse" | "incompatible_pattern" | "ungrounded_emphasis";
  sceneIndex: number;
  message: string;
};

function sceneText(scene: VisualBriefSceneInput): string {
  return `${scene.title} ${scene.intent} ${scene.beats.join(" ")}`.toLowerCase();
}

const EMPHASIS_STOP_WORDS = new Set([
  "about", "after", "again", "also", "before", "from", "into", "more", "most", "that", "their",
  "then", "there", "these", "thing", "this", "those", "through", "video", "with", "your",
]);

function semanticWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9%$]+/g, " ")
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !EMPHASIS_STOP_WORDS.has(word));
}

function isEmphasisGrounded(scene: VisualBriefSceneInput, emphasis: string): boolean {
  const sceneWords = new Set(semanticWords(sceneText(scene)));
  const emphasisWords = semanticWords(emphasis);
  return emphasisWords.length > 0 && emphasisWords.some((word) => sceneWords.has(word));
}

const comparisonSignal = /\bcompare\b|\bcontrast\b|\bversus\b|\bvs\b|\bbefore\b.*\bafter\b|\bpros?\b.*\bcons?\b/;
const rangeSignal = /\brange\b|\bspectrum\b|\bbands?\b|\btiers?\b|\blevels?\b|\bscore\b/;
const timelineSignal = /\bhistory\b|\btimeline\b|over time|\byears?\b|\beras?\b|chronolog/;
// Merely saying "water cycle" does not make every water-cycle scene a ring.
// A cycle layout requires explicit closed-loop topology in this scene.
const cycleSignal =
  /\b(?:repeating|closed|endless|infinite) (?:loop|cycle)\b|\bcircular\b|\bcycle repeats?\b|repeats? forever|\brecycles?\b|\brecycled\b|\bnever (?:ends?|stops?)\b|returns? to (?:the )?(?:start|beginning|origin)/;
const branchingSignal =
  /\b(?:two|three|four) (?:main )?(?:paths?|pathways?|routes?|outcomes?)\b|\bpath (?:one|1)\b.*\bpath (?:two|2)\b|\bsplits? into\b|\bbranches? into\b/;
const processSignal =
  /\bsteps?\b|\bpipeline\b|\bprocess\b|\bflows?\b|\bbecomes?\b|\bturns?(?:\s+\w+){0,4}\s+into\b|\bfirst\b.*\b(?:then|next|finally)\b|\bnext\b.*\bfinally\b/;
const partWholeSignal =
  /parts? of (?:a|the) whole|\bcomposition\b|\bproportion\b|\bshares? of\b|accounts? for .*?(?:percent|%)|(?:percent|%) of (?:all|this|the)/;

function patternCandidates(
  scene: VisualBriefSceneInput,
  index: number,
  total: number,
): VisualBriefPattern[] {
  const text = sceneText(scene);
  if (branchingSignal.test(text)) return ["fanout", "branch", "flow"];
  // A recurring process stays a cycle even in its recap. "Final scene" is a
  // presentation role, not permission to replace the topic's topology with an
  // unrelated checklist.
  if (cycleSignal.test(text)) return ["cycle", "loopback", "flow"];
  if (index === total - 1 || /recap|summary|action plan|checklist/.test(text)) return ["checklist", "list", "cards"];
  if (comparisonSignal.test(text)) return ["comparison", "cards", "list"];
  if (timelineSignal.test(text)) return ["timeline", "flow", "ladder"];
  // Relation beats an incidental statistic or altitude/level word. A causal
  // transformation remains a process even when one beat names a percentage or
  // a ground level.
  if (processSignal.test(text)) return ["flow", "timeline", "ladder"];
  // Bands are exclusively ordered ranges/tiers. They are not a generic escape
  // hatch for any scene containing a number or percentage.
  if (rangeSignal.test(text)) return ["bands", "ladder", "timeline"];
  if (partWholeSignal.test(text)) return ["pie", "cards", "annotate"];
  if (/feedback|iteration|returns? to (?:the )?(?:start|beginning|origin)/.test(text)) return ["loopback", "cycle", "flow"];
  if (/one.to.many|fan.?out|produces many|broadcast|distributes?/.test(text)) return ["fanout", "radial", "flow"];
  if (/many.to.one|converge|combine|aggregate|merges?/.test(text)) return ["convergence", "radial", "flow"];
  if (/decision|yes\/?no|branch|if.*then/.test(text)) return ["branch", "flow", "comparison"];
  if (/parts?|anatomy|inside|annotat|components? of/.test(text)) return ["annotate", "radial", "cards"];
  if (/hub|core|ecosystem|drivers?|surrounds?/.test(text)) return ["radial", "fanout", "cards"];
  if (/factors?|features?|ingredients?|benefits?|reasons?|types?/.test(text)) return ["list", "cards", "grid"];
  if (/\d|amount|total|cost|price|rate/.test(text)) return ["cards", "list", "annotate"];
  return scene.beats.length <= 2 ? ["hero", "annotate", "cards"] : ["grid", "list", "cards"];
}

// Vocabulary that means "this is an engineering topic". The systems pack is the
// deliberate, narrower choice, so it has to be EARNED by several signals — a
// stray "network" in a biology script must not turn the whole video technical.
const SYSTEMS_SIGNALS: RegExp[] = [
  /\bapis?\b/,
  /\bservers?\b/,
  /\bdatabase|\bsql\b|\bquery\b/,
  /\bcach(e|ing)\b/,
  /\bqueue|kafka|message broker/,
  /latency|throughput|bandwidth/,
  /\bdeploy|kubernetes|docker\b/,
  /microservice|architecture|infrastructure/,
  /\bprotocol|\btcp\b|\bhttps?\b|\bdns\b|\btls\b/,
  /\bencrypt|\bcipher|\bauth\b|\btoken|credential/,
  /load balanc|\bshard|\breplica|failover/,
  /\bcompiler\b|\bruntime\b|\bkernel\b/,
  /\bpacket|\bproxy\b|\bcdn\b/,
  /\bcpu\b|\bgpu\b|\bdisk\b/,
];

/**
 * The pack a video defaults to when the director does not choose one.
 *
 * Deterministic, so a rerun of the same script never flips the whole video's
 * look — and conservative: doodle unless the script is clearly about systems.
 */
export function inferStylePack(scenes: VisualBriefSceneInput[]): StylePackId {
  const text = scenes.map(sceneText).join(" ");
  const hits = SYSTEMS_SIGNALS.filter((pattern) => pattern.test(text)).length;
  return hits >= 3 ? "systems" : DEFAULT_STYLE_PACK;
}

function requiredPattern(scene: VisualBriefSceneInput, index: number, total: number): VisualBriefPattern | undefined {
  const text = sceneText(scene);
  if (branchingSignal.test(text)) return "fanout";
  if (cycleSignal.test(text)) return "cycle";
  if (index === total - 1 || /recap|summary|checklist/.test(text)) return "checklist";
  if (comparisonSignal.test(text)) return "comparison";
  if (timelineSignal.test(text)) return "timeline";
  if (processSignal.test(text)) return undefined;
  if (rangeSignal.test(text)) return "bands";
  if (partWholeSignal.test(text)) return "pie";
  return undefined;
}

export function isPatternCompatible(
  scene: VisualBriefSceneInput,
  pattern: VisualBriefPattern,
  index = 0,
  total = 1,
): boolean {
  const candidates = patternCandidates(scene, index, total);
  if (candidates.includes(pattern)) return true;
  // Collection patterns are interchangeable enough to remain safe fallbacks.
  return (pattern === "list" || pattern === "cards" || pattern === "grid") && scene.beats.length >= 3;
}

/**
 * How many times one diagram pattern may appear in a single video.
 *
 * Two is a deliberate ceiling: a pattern used twice reads as a motif, three
 * times reads as the generator only knowing one trick.
 */
export const PATTERN_USE_LIMIT = 2;

function normalizePatternRhythm(
  rows: SceneVisualBrief[],
  scenes: VisualBriefSceneInput[],
): SceneVisualBrief[] {
  const usage = new Map<VisualBriefPattern, number>();
  const normalized: SceneVisualBrief[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const scene = scenes[index];
    const row = rows[index];
    const candidates = patternCandidates(scene, index, rows.length);
    const required = requiredPattern(scene, index, rows.length);
    let pattern = required ?? (isPatternCompatible(scene, row.pattern, index, rows.length) ? row.pattern : candidates[0]);
    const previous = normalized.at(-1)?.pattern;
    const leastCandidateUse = Math.min(...candidates.map((candidate) => usage.get(candidate) ?? 0));

    // A "required" pattern earns first refusal, not immunity. It used to skip
    // the cap entirely, which is how a credit-score video shipped FIVE
    // consecutive pie charts: every scene mentioned a percentage, so every scene
    // "required" a pie. The cap is the invariant; the requirement is a preference.
    const exhausted = (candidate: VisualBriefPattern) =>
      candidate === previous || (usage.get(candidate) ?? 0) >= PATTERN_USE_LIMIT;

    if (exhausted(pattern)) {
      pattern = candidates.find((candidate) => !exhausted(candidate))
        // Every candidate is spent too: take anything that at least breaks the
        // adjacent repeat, since two in a row is the most visible failure.
        ?? visualBriefPatterns.find((candidate) =>
          candidate !== previous && (usage.get(candidate) ?? 0) < PATTERN_USE_LIMIT)
        ?? pattern;
    } else if (!required && (usage.get(pattern) ?? 0) > leastCandidateUse) {
      pattern = candidates.find((candidate) =>
        candidate !== previous && (usage.get(candidate) ?? 0) === leastCandidateUse) ?? pattern;
    }
    usage.set(pattern, (usage.get(pattern) ?? 0) + 1);
    const avoid = [...new Set([
      ...row.avoid,
      ...(previous ? [`repeat the previous ${previous} layout`] : []),
    ])].slice(0, 4);
    normalized.push({
      ...row,
      sceneIndex: index,
      pattern,
      continuity: index === 0
        ? row.continuity
        : `Shift from ${previous} to ${pattern}; keep the visual language, not the previous layout.`,
      avoid,
    });
  }
  return normalized;
}

function inferredPattern(scene: VisualBriefSceneInput, index: number, total: number): VisualBriefPattern {
  return patternCandidates(scene, index, total)[0];
}

export function defaultVisualBrief(scenes: VisualBriefSceneInput[]): VideoVisualBrief {
  const rows = scenes.map((scene, sceneIndex) => ({
    sceneIndex,
    pattern: inferredPattern(scene, sceneIndex, scenes.length),
    density: scene.beats.length >= 5 ? "dense" as const : scene.beats.length <= 2 ? "focused" as const : "balanced" as const,
    emphasis: scene.intent || scene.title,
    continuity: sceneIndex === 0 ? "Establish the visual vocabulary." : "Build on the previous scene without repeating it.",
    avoid: ["disconnected symbols", "duplicate icons", "decorative objects"],
  }));
  return {
    stylePack: inferStylePack(scenes),
    visualBible: {
      motif: "Use one recurring accent arrow and the same object vocabulary across scenes.",
      titleTreatment: "Centered uppercase title in the fixed header band.",
      transitionRhythm: "Build 2-5 semantic units, then hold the finished board before a clean reset.",
      symbolMap: [],
    },
    scenes: normalizePatternRhythm(rows, scenes),
  };
}

export function sanitizeVisualBrief(raw: unknown, scenes: VisualBriefSceneInput[]): VideoVisualBrief {
  const fallback = defaultVisualBrief(scenes);
  const rawBible =
    raw && typeof raw === "object" && (raw as { visualBible?: unknown }).visualBible &&
    typeof (raw as { visualBible?: unknown }).visualBible === "object"
      ? (raw as { visualBible: Record<string, unknown> }).visualBible
      : {};
  const bibleText = (value: unknown, max: number, fallbackValue: string): string => {
    const normalized = typeof value === "string" ? value.trim() : "";
    return (normalized || fallbackValue).slice(0, max);
  };
  const symbolMap = Array.isArray(rawBible.symbolMap)
    ? rawBible.symbolMap
        .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object")
        .map((row) => ({
          concept: bibleText(row.concept, 40, ""),
          imagery: bibleText(row.imagery, 40, ""),
        }))
        .filter((row) => row.concept.length > 0 && row.imagery.length > 0)
        .slice(0, 8)
    : fallback.visualBible.symbolMap;
  const rows = raw && typeof raw === "object" && Array.isArray((raw as { scenes?: unknown }).scenes)
    ? (raw as { scenes: unknown[] }).scenes
    : [];
  const allowedPatterns = new Set<string>(visualBriefPatterns);
  const allowedDensities = new Set<VisualDensity>(["focused", "balanced", "dense"]);

  const sanitizedRows = fallback.scenes.map((base, sceneIndex) => {
    const row = rows[sceneIndex];
    if (!row || typeof row !== "object") return base;
    const value = row as Record<string, unknown>;
    const text = (input: unknown, max: number, defaultValue: string): string => {
      const normalized = typeof input === "string" ? input.trim() : "";
      return (normalized || defaultValue).slice(0, max);
    };
    const avoid = Array.isArray(value.avoid)
      ? value.avoid
          .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim().slice(0, 60))
          .slice(0, 4)
      : base.avoid;
    return {
      sceneIndex,
      pattern: allowedPatterns.has(String(value.pattern))
        ? (value.pattern as VisualBriefPattern)
        : base.pattern,
      density: allowedDensities.has(value.density as VisualDensity)
        ? (value.density as VisualDensity)
        : base.density,
      emphasis: (() => {
        const candidate = text(value.emphasis, 120, base.emphasis);
        return isEmphasisGrounded(scenes[sceneIndex], candidate) ? candidate : base.emphasis;
      })(),
      continuity: text(value.continuity, 120, base.continuity),
      avoid,
    };
  });

  const requested = (raw as { stylePack?: unknown } | null)?.stylePack;
  return {
    stylePack: isStylePackId(requested) ? requested : fallback.stylePack,
    visualBible: {
      motif: bibleText(rawBible.motif, 160, fallback.visualBible.motif),
      titleTreatment: bibleText(
        rawBible.titleTreatment,
        120,
        fallback.visualBible.titleTreatment,
      ),
      transitionRhythm: bibleText(
        rawBible.transitionRhythm,
        160,
        fallback.visualBible.transitionRhythm,
      ),
      symbolMap,
    },
    scenes: normalizePatternRhythm(sanitizedRows, scenes),
  };
}

export function visualBriefRhythmIssues(
  brief: VideoVisualBrief,
  scenes: VisualBriefSceneInput[],
): VisualBriefRhythmIssue[] {
  const issues: VisualBriefRhythmIssue[] = [];
  const usage = new Map<VisualBriefPattern, number>();
  brief.scenes.forEach((row, index) => {
    if (index > 0 && brief.scenes[index - 1].pattern === row.pattern) {
      issues.push({
        code: "adjacent_pattern_repeat",
        sceneIndex: index,
        message: `Scene ${index + 1} repeats the previous ${row.pattern} layout.`,
      });
    }
    const count = (usage.get(row.pattern) ?? 0) + 1;
    usage.set(row.pattern, count);
    if (count > PATTERN_USE_LIMIT) {
      issues.push({
        code: "pattern_overuse",
        sceneIndex: index,
        message: `${row.pattern} is used more than ${PATTERN_USE_LIMIT} times in one video.`,
      });
    }
    if (!isPatternCompatible(scenes[index], row.pattern, index, brief.scenes.length)) {
      issues.push({
        code: "incompatible_pattern",
        sceneIndex: index,
        message: `${row.pattern} does not match the scene's semantic structure.`,
      });
    }
    if (!isEmphasisGrounded(scenes[index], row.emphasis)) {
      issues.push({
        code: "ungrounded_emphasis",
        sceneIndex: index,
        message: `The emphasis "${row.emphasis}" is not grounded in this scene's narration.`,
      });
    }
  });
  return issues;
}
