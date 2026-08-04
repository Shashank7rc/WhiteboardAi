import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { compileVideo } from "../shared/layout";
import { scriptBeatId, validateStoryboard } from "../shared/storyboard";
import { renderFrameSvg } from "../shared/svgFrame";
import {
  mergeApprovedOpening,
  openingStoryboardPrefix,
  planProgressiveOpening,
  selectProgressivePrefixSceneCount,
} from "../worker/progressive";
import type { Outline } from "../worker/agents";
import type { ScriptAudioResult } from "../worker/google";

const script: Outline = {
  title: "Water",
  durationSeconds: 40,
  scenes: [
    { title: "Opening", intent: "Introduce", beats: [{ narration: "Water moves.", cues: [] }] },
    { title: "Next", intent: "Continue", beats: [{ narration: "Clouds form.", cues: [] }] },
  ],
};

const audio: ScriptAudioResult = {
  audioPath: "narration.wav",
  beatTimepoints: [
    { markName: "beat_1", timeSeconds: 0.5 },
    { markName: "beat_9", timeSeconds: 17.4 },
  ],
  durationSeconds: 40,
  source: "google-tts",
};

test("prefix selection uses the smallest conservative opening within its configured ceiling", () => {
  const words = (count: number) =>
    Array.from({ length: count }, (_, index) => `word${index}`).join(" ");
  const makeScript = (counts: number[]): Outline => ({
    title: "Adaptive opening",
    durationSeconds: 60,
    scenes: counts.map((count, index) => ({
      title: `Scene ${index + 1}`,
      intent: "Explain",
      beats: [{ narration: words(count), cues: [] }],
    })),
  });
  assert.equal(
    selectProgressivePrefixSceneCount({
      script: makeScript([45, 5, 5]),
      minimumPlayableSeconds: 12,
      maximumScenes: 3,
    }),
    1,
  );
  assert.equal(
    selectProgressivePrefixSceneCount({
      script: makeScript([15, 30, 5]),
      minimumPlayableSeconds: 12,
      maximumScenes: 3,
    }),
    2,
  );
  assert.equal(
    selectProgressivePrefixSceneCount({
      script: makeScript([5, 5, 5]),
      minimumPlayableSeconds: 12,
      maximumScenes: 3,
    }),
    3,
  );
});

test("progressive opening publishes only complete segments before scene two", () => {
  const plan = planProgressiveOpening({
    script,
    audio,
    fps: 12,
    segmentSeconds: 6,
    minimumPlayableSeconds: 12,
  });
  assert.equal(plan.boundarySeconds, 17.4);
  assert.equal(plan.segmentCount, 2);
  assert.equal(plan.playableSeconds, 12);
  assert.equal(plan.canPublish, true);
});

test("progressive opening waits when the first scene cannot fill the startup buffer", () => {
  const short = {
    ...audio,
    beatTimepoints: audio.beatTimepoints.map((point) =>
      point.markName === "beat_9" ? { ...point, timeSeconds: 9.5 } : point,
    ),
  };
  const plan = planProgressiveOpening({ script, audio: short, fps: 12 });
  assert.equal(plan.segmentCount, 1);
  assert.equal(plan.canPublish, false);
});

test("approved opening bindings merge without changing later scenes", () => {
  const storyboard = validateStoryboard({
    title: "Water",
    durationSeconds: 40,
    scenes: [
      {
        id: "scene_1",
        title: "OPENING",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Water moves.",
            visual: {
              type: "asset",
              assetKey: "water",
              label: "WATER",
              shape: "square",
              position: "center",
            },
          },
        ],
      },
      {
        id: "scene_2",
        title: "NEXT",
        composition: "flow",
        beats: [
          {
            id: "beat_9",
            narration: "Clouds form.",
            visual: {
              type: "asset",
              assetKey: "cloud",
              label: "CLOUD",
              shape: "square",
              position: "center",
            },
          },
        ],
      },
    ],
  });
  const prefix = openingStoryboardPrefix(storyboard, 17.4);
  const approved = validateStoryboard({
    ...prefix,
    scenes: [
      {
        ...prefix.scenes[0],
        title: "APPROVED OPENING",
      },
    ],
  });
  const merged = mergeApprovedOpening(storyboard, approved);
  assert.equal(merged.durationSeconds, 40);
  assert.equal(merged.scenes[0].title, "APPROVED OPENING");
  assert.deepEqual(merged.scenes[1], storyboard.scenes[1]);
});

const longScript: Outline = {
  title: "Water",
  durationSeconds: 40,
  scenes: Array.from({ length: 4 }, (_, sceneIndex) => ({
    title: `Scene ${sceneIndex + 1}`,
    intent: "Explain",
    beats: [{ narration: `Narration ${sceneIndex + 1}.`, cues: [] }],
  })),
};

const longAudio: ScriptAudioResult = {
  audioPath: "narration.wav",
  beatTimepoints: Array.from({ length: 4 }, (_, sceneIndex) => ({
    markName: scriptBeatId(sceneIndex, 0),
    timeSeconds: sceneIndex * 8,
  })),
  durationSeconds: 32,
  source: "google-tts",
};

const longStoryboard = validateStoryboard({
  title: "Water",
  durationSeconds: 40,
  scenes: Array.from({ length: 4 }, (_, sceneIndex) => ({
    id: `scene_${sceneIndex + 1}`,
    title: `SCENE ${sceneIndex + 1}`,
    composition: "flow",
    beats: [
      {
        id: scriptBeatId(sceneIndex, 0),
        narration: `Narration ${sceneIndex + 1}.`,
        visual: {
          type: "asset",
          assetKey: sceneIndex % 2 ? "cloud" : "water",
          label: `IDEA ${sceneIndex + 1}`,
          shape: "square",
          position: "center",
        },
        elements: [
          {
            id: `el_label_${sceneIndex + 1}`,
            type: "text",
            text: `IDEA ${sceneIndex + 1}`,
            x: 360,
            y: 300,
            fontSize: 52,
            revealStep: 0,
          },
        ],
      },
    ],
  })),
});

test("a multi-scene opening ends on the next stable scene mark", () => {
  const plan = planProgressiveOpening({
    script: longScript,
    audio: longAudio,
    fps: 12,
    prefixSceneCount: 3,
    segmentSeconds: 6,
    minimumPlayableSeconds: 12,
  });
  assert.equal(plan.boundarySeconds, 24);
  assert.equal(plan.segmentCount, 4);
  assert.equal(plan.playableSeconds, 24);
  assert.equal(plan.canPublish, true);
  assert.equal(openingStoryboardPrefix(longStoryboard, plan.boundarySeconds, 3).scenes.length, 3);
});

test("a one-scene opening keeps every published frame identical after final merge", () => {
  const boundarySeconds = 8;
  const prefix = openingStoryboardPrefix(longStoryboard, boundarySeconds, 1);
  const approved = validateStoryboard({
    ...prefix,
    scenes: [{ ...prefix.scenes[0], title: "APPROVED OPENING" }],
  });
  const merged = mergeApprovedOpening(longStoryboard, approved);
  const render = { width: 1280, height: 720, fps: 2 };
  const prefixCompiled = compileVideo(approved, longAudio.beatTimepoints, boundarySeconds, render, {
    tolerateLayoutErrors: true,
  });
  const finalCompiled = compileVideo(merged, longAudio.beatTimepoints, 32, render, {
    tolerateLayoutErrors: true,
  });
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  for (let frame = 0; frame < boundarySeconds * render.fps; frame += 1) {
    const time = frame / render.fps;
    assert.equal(
      hash(renderFrameSvg(prefixCompiled, time)),
      hash(renderFrameSvg(finalCompiled, time)),
    );
  }
});

test("every published prefix frame is byte-identical in the merged final video", () => {
  const boundarySeconds = 24;
  const prefix = openingStoryboardPrefix(longStoryboard, boundarySeconds, 3);
  const approved = validateStoryboard({
    ...prefix,
    scenes: prefix.scenes.map((scene, sceneIndex) => ({
      ...scene,
      title: `APPROVED ${sceneIndex + 1}`,
    })),
  });
  const merged = mergeApprovedOpening(longStoryboard, approved);
  const render = { width: 1280, height: 720, fps: 2 };
  const prefixCompiled = compileVideo(approved, longAudio.beatTimepoints, boundarySeconds, render, {
    tolerateLayoutErrors: true,
  });
  const finalCompiled = compileVideo(merged, longAudio.beatTimepoints, 32, render, {
    tolerateLayoutErrors: true,
  });
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const frameCount = boundarySeconds * render.fps;
  for (let frame = 0; frame < frameCount; frame += 1) {
    const time = frame / render.fps;
    assert.equal(
      hash(renderFrameSvg(prefixCompiled, time)),
      hash(renderFrameSvg(finalCompiled, time)),
      `frame ${frame} at ${time}s diverged`,
    );
  }
});

test("rolling cumulative prefixes preserve every previously published frame in the final merge", () => {
  const render = { width: 1280, height: 720, fps: 2 };
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const published: Array<{
    boundarySeconds: number;
    compiled: ReturnType<typeof compileVideo>;
  }> = [];

  let committedPrefix = validateStoryboard({
    ...openingStoryboardPrefix(longStoryboard, 8, 1),
    scenes: [
      {
        ...longStoryboard.scenes[0],
        title: "ROLLING APPROVED 1",
      },
    ],
  });
  published.push({
    boundarySeconds: 8,
    compiled: compileVideo(committedPrefix, longAudio.beatTimepoints, 8, render, {
      tolerateLayoutErrors: true,
    }),
  });

  const threeSceneBase = openingStoryboardPrefix(
    mergeApprovedOpening(longStoryboard, committedPrefix),
    24,
    3,
  );
  committedPrefix = validateStoryboard({
    ...threeSceneBase,
    scenes: threeSceneBase.scenes.map((scene, sceneIndex) =>
      sceneIndex === 0
        ? scene
        : {
            ...scene,
            title: `ROLLING APPROVED ${sceneIndex + 1}`,
          },
    ),
  });
  published.push({
    boundarySeconds: 24,
    compiled: compileVideo(committedPrefix, longAudio.beatTimepoints, 24, render, {
      tolerateLayoutErrors: true,
    }),
  });

  const fourSceneBase = openingStoryboardPrefix(
    mergeApprovedOpening(longStoryboard, committedPrefix),
    32,
    4,
  );
  committedPrefix = validateStoryboard({
    ...fourSceneBase,
    scenes: fourSceneBase.scenes.map((scene, sceneIndex) =>
      sceneIndex < 3
        ? scene
        : {
            ...scene,
            title: "ROLLING APPROVED 4",
          },
    ),
  });
  published.push({
    boundarySeconds: 32,
    compiled: compileVideo(committedPrefix, longAudio.beatTimepoints, 32, render, {
      tolerateLayoutErrors: true,
    }),
  });

  const finalStoryboard = mergeApprovedOpening(longStoryboard, committedPrefix);
  const finalCompiled = compileVideo(finalStoryboard, longAudio.beatTimepoints, 32, render, {
    tolerateLayoutErrors: true,
  });

  for (const stage of published) {
    const frameCount = stage.boundarySeconds * render.fps;
    for (let frame = 0; frame < frameCount; frame += 1) {
      const time = frame / render.fps;
      assert.equal(
        hash(renderFrameSvg(stage.compiled, time)),
        hash(renderFrameSvg(finalCompiled, time)),
        `rolling prefix ending at ${stage.boundarySeconds}s diverged at frame ${frame}`,
      );
    }
  }
});
