import { validateStoryboard, type Storyboard } from "../shared/storyboard";
import { scriptBeatId } from "../shared/storyboard";
import type { Outline } from "./agents";
import type { ScriptAudioResult } from "./google";

export type ProgressiveOpeningPlan = {
  boundarySeconds: number;
  segmentSeconds: number;
  segmentCount: number;
  playableSeconds: number;
  canPublish: boolean;
};

/**
 * Pick the smallest likely opening that can hold the startup runway before any
 * scene-design requests are launched. The estimate intentionally assumes a
 * fast narrator; measured TTS marks remain authoritative before publication.
 * `maximumScenes` is a ceiling, so an existing value of 3 normally designs one
 * opening scene but still protects unusually terse introductions.
 */
export function selectProgressivePrefixSceneCount(input: {
  script: Outline;
  minimumPlayableSeconds: number;
  maximumScenes?: number;
}): number {
  const sceneTotal = Math.max(1, input.script.scenes.length);
  const parsedMaximum = Number(input.maximumScenes ?? 3);
  const maximumScenes = Math.min(
    sceneTotal,
    Math.max(1, Number.isFinite(parsedMaximum) ? Math.floor(parsedMaximum) : 3),
  );
  const targetSeconds = Math.max(1, finitePositive(input.minimumPlayableSeconds, 12)) + 0.5;
  const fastNarrationWordsPerSecond = 3.25;
  const leadSeconds = 0.3;
  const beatGapSeconds = 0.25;
  const sceneGapSeconds = 0.6;
  let cursor = leadSeconds;
  let hasPreviousBeat = false;

  for (let sceneIndex = 0; sceneIndex < maximumScenes; sceneIndex += 1) {
    const scene = input.script.scenes[sceneIndex];
    scene.beats.forEach((beat, beatIndex) => {
      if (hasPreviousBeat) cursor += beatIndex === 0 ? sceneGapSeconds : beatGapSeconds;
      hasPreviousBeat = true;
      const narration = typeof beat === "string" ? beat : beat.narration;
      const words = narration.trim().match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
      cursor += Math.max(1, words) / fastNarrationWordsPerSecond;
    });
    // The next scene's first beat begins after this gap, which is the immutable
    // boundary used by planProgressiveOpening.
    const estimatedBoundary = cursor + sceneGapSeconds;
    if (estimatedBoundary >= targetSeconds) return sceneIndex + 1;
  }
  return maximumScenes;
}

/**
 * Find the immutable boundary between scene one and scene two from the measured
 * narration marks, then retain only complete HLS windows before that boundary.
 * Publishing a partial final window would create a gap when the full render
 * later resumes at the next absolute segment index.
 */
export function planProgressiveOpening(input: {
  script: Outline;
  audio: ScriptAudioResult;
  fps: number;
  prefixSceneCount?: number;
  segmentSeconds?: number;
  minimumPlayableSeconds?: number;
}): ProgressiveOpeningPlan {
  const segmentSeconds = Math.max(2, finitePositive(input.segmentSeconds, 6));
  const minimumPlayableSeconds = Math.max(
    segmentSeconds,
    finitePositive(input.minimumPlayableSeconds, 12),
  );
  const prefixSceneCount = Math.max(
    1,
    Math.min(input.script.scenes.length, Math.floor(finitePositive(input.prefixSceneCount, 1))),
  );
  const nextSceneMark =
    input.script.scenes.length > prefixSceneCount ? scriptBeatId(prefixSceneCount, 0) : null;
  const measuredBoundary = nextSceneMark
    ? input.audio.beatTimepoints.find((point) => point.markName === nextSceneMark)?.timeSeconds
    : input.audio.durationSeconds;
  const boundarySeconds = Math.max(0, Math.min(input.audio.durationSeconds, measuredBoundary ?? 0));
  const fps = Math.max(1, Math.round(finitePositive(input.fps, 12)));
  const segmentFrames = Math.max(1, Math.round(segmentSeconds * fps));
  const availableFrames = Math.max(0, Math.floor(boundarySeconds * fps));
  const segmentCount = Math.floor(availableFrames / segmentFrames);
  const playableSeconds = (segmentCount * segmentFrames) / fps;
  return {
    boundarySeconds,
    segmentSeconds,
    segmentCount,
    playableSeconds,
    canPublish: segmentCount > 0 && playableSeconds + 1e-6 >= minimumPlayableSeconds,
  };
}

export function openingStoryboardPrefix(
  storyboard: Storyboard,
  boundarySeconds: number,
  prefixSceneCount = 1,
): Storyboard {
  const sceneCount = Math.max(
    1,
    Math.min(storyboard.scenes.length, Math.floor(finitePositive(prefixSceneCount, 1))),
  );
  const scenes = storyboard.scenes.slice(0, sceneCount);
  if (!scenes.length)
    throw new Error("Cannot create a progressive opening from an empty storyboard.");
  return validateStoryboard({
    ...storyboard,
    // Storyboard metadata is integer-valued; compileVideo receives the exact
    // measured audio boundary separately.
    durationSeconds: Math.max(20, Math.ceil(boundarySeconds)),
    scenes,
  });
}

/** Merge the asset-bound, QA-approved opening back into the final storyboard. */
export function mergeApprovedOpening(finalStoryboard: Storyboard, opening: Storyboard): Storyboard {
  if (!opening.scenes.length || opening.scenes.length > finalStoryboard.scenes.length) {
    throw new Error("Opening merge requires a non-empty prefix of the final storyboard.");
  }
  opening.scenes.forEach((approved, sceneIndex) => {
    const expected = finalStoryboard.scenes[sceneIndex];
    const expectedNarration = expected?.beats.map((beat) => `${beat.id}:${beat.narration}`);
    const approvedNarration = approved.beats.map((beat) => `${beat.id}:${beat.narration}`);
    if (
      !expected ||
      expected.id !== approved.id ||
      JSON.stringify(expectedNarration) !== JSON.stringify(approvedNarration)
    ) {
      throw new Error("Approved opening no longer matches the final script structure.");
    }
  });
  return validateStoryboard({
    ...finalStoryboard,
    scenes: [...opening.scenes, ...finalStoryboard.scenes.slice(opening.scenes.length)],
  });
}

function finitePositive(value: number | undefined, fallback: number): number {
  return Number.isFinite(value) && (value ?? 0) > 0 ? Number(value) : fallback;
}
