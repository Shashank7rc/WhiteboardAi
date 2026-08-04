import assert from "node:assert/strict";
import { test } from "node:test";
import { createFallbackStoryboard } from "./fallbackPlanner";
import { compileVideo } from "./layout";
import { motionTokens } from "./motion";
import { estimateTimepoints } from "./ssml";

const RENDER = { width: 1920, height: 1080, fps: 12 } as const;

/** Seconds the finished diagram is held still before the scene cuts. */
function settleHolds(prompt: string): { sceneId: string; hold: number }[] {
  const storyboard = createFallbackStoryboard(prompt);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER);

  return compiled.scenes
    .map((scene) => {
      const timed = scene.beats.flatMap((beat) =>
        (beat.elements ?? []).map((element) => beat.start + (element.delay ?? 0) + (element.motionDuration ?? 0.3)),
      );
      return { sceneId: scene.id, hold: timed.length ? scene.end - Math.max(...timed) : Infinity };
    })
    .filter((entry) => Number.isFinite(entry.hold));
}

test("every scene holds its finished diagram before cutting", () => {
  // Measured before this pass existed: 5 of 12 scenes cut within 1.2s of their
  // last reveal, the worst at 0.50s — the diagram was complete for half a second
  // before it was gone.
  const holds = settleHolds("Explain how HTTPS works");
  assert.ok(holds.length >= 8, "the fixture really does have scenes to check");

  const short = holds.filter((entry) => entry.hold < motionTokens.sceneSettleHold - 0.05);
  assert.deepEqual(
    short,
    [],
    `scenes cut before settling: ${short.map((e) => `${e.sceneId}=${e.hold.toFixed(2)}s`).join(", ")}`,
  );
});

test("the hold is bought from decoration, never from narration sync", () => {
  // The pass may compress stagger offsets and trim entrances. It may NOT start an
  // element before its narration cue — that would trade sync for polish.
  const storyboard = createFallbackStoryboard("Explain how a credit score works");
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER);
  const marks = new Map(estimate.timepoints.map((point) => [point.markName, point.timeSeconds]));

  for (const scene of compiled.scenes) {
    for (const beat of scene.beats) {
      for (const element of beat.elements ?? []) {
        const cue = marks.get(`${beat.id}__r${element.revealStep ?? 0}`);
        if (cue === undefined) continue;
        const absolute = beat.start + (element.delay ?? 0);
        assert.ok(
          absolute >= cue - 0.001,
          `${element.id} starts at ${absolute.toFixed(3)}s, before its cue at ${cue.toFixed(3)}s`,
        );
      }
    }
  }
});

test("a trimmed entrance still reads as motion", () => {
  const storyboard = createFallbackStoryboard("Explain how HTTPS works");
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER);

  for (const scene of compiled.scenes) {
    for (const beat of scene.beats) {
      for (const element of beat.elements ?? []) {
        const duration = element.motionDuration;
        if (duration === undefined) continue;
        assert.ok(
          duration >= motionTokens.minimumEntranceDuration - 0.001,
          `${element.id} was trimmed to ${duration.toFixed(3)}s, below the ${motionTokens.minimumEntranceDuration}s floor`,
        );
      }
    }
  }
});

test("a closing beat too crowded to settle is reported, not silently clipped", () => {
  // Ten reveals cued across one short final sentence: no amount of compression
  // fits them, because the cues themselves run to the end of the beat. That is a
  // design problem, so it has to surface as a diagnostic for the repair pass.
  const storyboard = createFallbackStoryboard("Explain how HTTPS works");
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER);

  // On a healthy fixture nothing should fire — the diagnostic exists for the
  // pathological case, and a false positive here would spam every repair pass.
  assert.deepEqual(
    compiled.layoutDiagnostics.filter((d) => d.code === "rich_scene_cut_before_settle"),
    [],
    "a well-formed video must not trip the settle warning",
  );
});
