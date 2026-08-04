import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultVisualBrief } from "../shared/visualBrief";
import { buildWholeVideoDesignMap, startAllConcurrentMap, type Outline } from "../worker/agents";

test("the parallel scene blueprint is ordered and compact", () => {
  const long = "word ".repeat(100);
  const outline: Outline = {
    title: "Parallel story",
    durationSeconds: 90,
    scenes: [
      {
        title: "Cause",
        intent: `Establish the cause ${long}`,
        beats: [{ narration: long, cues: ["spark"] }],
      },
      {
        title: "Effect",
        intent: `Show the effect ${long}`,
        beats: [{ narration: long, cues: ["result"] }],
      },
    ],
  };

  const visualBrief = defaultVisualBrief(
    outline.scenes.map((scene) => ({
      ...scene,
      beats: scene.beats.map((beat) => beat.narration),
    })),
  );
  const sceneMap = buildWholeVideoDesignMap(outline, visualBrief);
  const rows = sceneMap.split("\n");
  assert.equal(rows.length, 2);
  assert.match(rows[0], /^1\/2 Cause \| purpose: Establish the cause/);
  assert.match(rows[0], /\| visual: /);
  assert.match(rows[0], /beat path: 1:spark$/);
  assert.match(rows[1], /^2\/2 Effect /);
  assert.match(rows[1], /beat path: 1:result$/);
  assert.ok(rows.every((row) => row.length < 360));
});

test("the blueprint retains every beat handoff in a normal six-beat scene", () => {
  const outline: Outline = {
    title: "Complete map",
    durationSeconds: 90,
    scenes: [
      {
        title: "All beats",
        intent: "Keep the complete local progression visible to every specialist",
        beats: Array.from({ length: 6 }, (_, index) => ({
          narration: `Narration for beat ${index + 1}`,
          cues: [`cue ${index + 1}`],
        })),
      },
    ],
  };

  const sceneMap = buildWholeVideoDesignMap(outline);
  for (let beat = 1; beat <= 6; beat += 1) {
    assert.match(sceneMap, new RegExp(`${beat}:cue ${beat}`));
  }
});

test("all initial scene tasks dispatch before any scene completes", async () => {
  const started: number[] = [];
  const releases: Array<() => void> = [];
  const tasks = startAllConcurrentMap(["opening", "middle", "tail"], async (_, index) => {
    started.push(index);
    await new Promise<void>((resolve) => {
      releases[index] = resolve;
    });
    return `scene-${index}`;
  });

  assert.deepEqual(started, [0, 1, 2]);

  releases[2]();
  releases[0]();
  releases[1]();
  assert.deepEqual(await Promise.all(tasks), ["scene-0", "scene-1", "scene-2"]);
});

test("an early consumer does not create a barrier for later scene dispatch", async () => {
  const events: string[] = [];
  let releaseOpening!: () => void;
  const tasks = startAllConcurrentMap(["opening", "tail-1", "tail-2"], async (scene) => {
    events.push(`start:${scene}`);
    if (scene === "opening") {
      await new Promise<void>((resolve) => {
        releaseOpening = resolve;
      });
    }
    events.push(`finish:${scene}`);
    return scene;
  });

  const opening = Promise.all(tasks.slice(0, 1)).then(([scene]) => {
    events.push(`qa:${scene}`);
  });

  assert.deepEqual(events, [
    "start:opening",
    "start:tail-1",
    "finish:tail-1",
    "start:tail-2",
    "finish:tail-2",
  ]);
  releaseOpening();
  await opening;
  assert.equal(events.at(-1), "qa:opening");
});
