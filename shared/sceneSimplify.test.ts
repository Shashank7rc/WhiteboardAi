import assert from "node:assert/strict";
import { test } from "node:test";
import { compileVideo } from "./layout";
import { simplifyUnrenderableScenes } from "./sceneSimplify";
import { estimateTimepoints } from "./ssml";
import { validateStoryboard, type Storyboard, type VisualElement } from "./storyboard";

const RENDER = { width: 1920, height: 1080, fps: 12 } as const;

/**
 * A real generation died here: after the designer's repair round scene_1 was
 * still `rich_scene_text_illegible`, and the unguarded compile threw. Script,
 * narration, twelve scene designs and every icon binding — gone, because one
 * scene was too crowded.
 */
function overcrowded(elementCount: number): Storyboard {
  const elements: VisualElement[] = Array.from({ length: elementCount }, (_, index) => ({
    id: `el_node_${index}`,
    type: "asset" as const,
    assetKey: "gear",
    label: "A LONG CAPTION THAT NEEDS ROOM",
    x: 120 + (index % 3) * 640,
    y: 160 + Math.floor(index / 3) * 900,
    width: 620,
    height: 620,
    revealStep: Math.min(8, index),
  }));
  return validateStoryboard({
    title: "Overcrowded",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "TOO MUCH AT ONCE",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "This scene carries far more than the board can possibly hold.",
            visual: {
              type: "asset",
              assetKey: "gear",
              label: "ONE",
              shape: "square",
              position: "center",
            },
            elements,
          },
        ],
      },
    ],
  });
}

function timing(storyboard: Storyboard) {
  const estimate = estimateTimepoints(storyboard);
  return { timepoints: estimate.timepoints, duration: estimate.durationSeconds };
}

test("a scene that cannot render is reduced instead of killing the job", () => {
  const storyboard = overcrowded(9);
  const { timepoints, duration } = timing(storyboard);

  // Precondition: this really is fatal today.
  assert.throws(
    () => compileVideo(storyboard, timepoints, duration, RENDER),
    /Rich layout validation failed/,
    "the fixture must actually be unrenderable",
  );

  const result = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  assert.equal(result.reductions.length, 1, "the offending scene was reduced");
  assert.ok(result.reductions[0].droppedElementIds.length > 0, "something came off the board");
  assert.ok(result.reductions[0].codes.length > 0, "and the reason is recorded");

  // The whole point: it now compiles.
  assert.doesNotThrow(() => compileVideo(result.storyboard, timepoints, duration, RENDER));
});

test("an unresolved routed connector is removed without dropping scene content", () => {
  const storyboard = validateStoryboard({
    title: "Obstructed relation",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "PRECIPITATION",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Above freezing, droplets fall as rain.",
            visual: {
              type: "asset",
              assetKey: "rain",
              label: "RAIN",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_temp",
                type: "asset",
                assetKey: "thermometer",
                x: 300,
                y: 340,
                width: 160,
                height: 160,
                layoutRole: "content",
                layoutNodeId: "temp",
                revealStep: 0,
              },
              {
                id: "el_snow",
                type: "asset",
                assetKey: "snowflake",
                x: 720,
                y: 340,
                width: 160,
                height: 160,
                layoutRole: "content",
                layoutNodeId: "snow",
                revealStep: 0,
              },
              {
                id: "el_rain",
                type: "asset",
                assetKey: "rain",
                x: 1120,
                y: 340,
                width: 160,
                height: 160,
                layoutRole: "content",
                layoutNodeId: "rain",
                revealStep: 0,
              },
              {
                id: "el_relation_route3_route3",
                type: "arrow",
                x: 460,
                y: 420,
                x2: 1120,
                y2: 420,
                layoutRole: "connector",
                connectorFrom: "temp",
                connectorTo: "rain",
                revealStep: 0,
              },
              {
                id: "el_relation_l",
                type: "text",
                text: "ABOVE FREEZING",
                x: 790,
                y: 300,
                fontSize: 28,
                pill: true,
                layoutRole: "decoration",
                revealStep: 0,
              },
            ],
          },
        ],
      },
    ],
  });
  const { timepoints, duration } = timing(storyboard);
  assert.throws(
    () => compileVideo(storyboard, timepoints, duration, RENDER),
    /rich_connector_obstruction/,
  );

  const result = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  const kept = result.storyboard.scenes[0].beats[0].elements ?? [];
  assert.deepEqual(
    kept.filter((element) => element.type === "asset").map((element) => element.id),
    ["el_temp", "el_snow", "el_rain"],
  );
  assert.ok(
    !kept.some((element) => element.id.startsWith("el_relation")),
    "the failed relation and its chip are removed together",
  );
  assert.ok(result.reductions[0].codes.includes("rich_connector_obstruction"));
  assert.doesNotThrow(() => compileVideo(result.storyboard, timepoints, duration, RENDER));
});

test("reduction takes the LAST reveal group, keeping the scene's opening", () => {
  const storyboard = overcrowded(9);
  const { timepoints, duration } = timing(storyboard);
  const result = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);

  const kept = new Set(
    (result.storyboard.scenes[0].beats[0].elements ?? []).map((element) => element.id),
  );
  const dropped = result.reductions[0].droppedElementIds;

  // Whatever survives must start at the beginning: the first element is never
  // dropped before a later one.
  assert.ok(kept.has("el_node_0"), "the scene's opening survives");
  const droppedIndexes = dropped.map((id) => Number(id.replace("el_node_", "")));
  const keptIndexes = [...kept].map((id) => Number(id.replace("el_node_", "")));
  assert.ok(
    Math.min(...droppedIndexes) > Math.max(...keptIndexes),
    `dropped ${droppedIndexes} should all come after kept ${keptIndexes}`,
  );
});

test("a scene that already renders is left completely alone", () => {
  const fine = validateStoryboard({
    title: "Fine",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "JUST RIGHT",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Two things sit comfortably on the board.",
            visual: {
              type: "asset",
              assetKey: "gear",
              label: "ONE",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_a",
                type: "asset",
                assetKey: "gear",
                label: "INGEST",
                x: 400,
                y: 400,
                width: 300,
                height: 300,
                revealStep: 0,
              },
              {
                id: "el_b",
                type: "asset",
                assetKey: "gear",
                label: "DELIVER",
                x: 1100,
                y: 400,
                width: 300,
                height: 300,
                revealStep: 1,
              },
            ],
          },
        ],
      },
    ],
  });
  const { timepoints, duration } = timing(fine);
  const result = simplifyUnrenderableScenes(fine, timepoints, duration, RENDER);
  assert.deepEqual(result.reductions, [], "nothing to reduce");
  assert.equal(result.storyboard, fine, "and the storyboard is returned untouched");
});

test("reduction is deterministic", () => {
  // Same input, same output — a video that re-renders differently each time is
  // not a video you can debug.
  const storyboard = overcrowded(9);
  const { timepoints, duration } = timing(storyboard);
  const first = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  const second = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  assert.deepEqual(first.reductions, second.reductions);
});

test("tail reduction never retimes elements in a published prefix scene", () => {
  const overcrowdedTail = overcrowded(9).scenes[0];
  const storyboard = validateStoryboard({
    title: "Protected opening",
    durationSeconds: 48,
    scenes: [
      {
        id: "scene_1",
        title: "OPENING",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "The opening establishes the idea.",
            visual: {
              type: "asset",
              assetKey: "idea",
              label: "IDEA",
              shape: "square",
              position: "center",
            },
            elements: [],
          },
          {
            id: "beat_2",
            narration: "Then its label appears.",
            visual: {
              type: "asset",
              assetKey: "label",
              label: "LABEL",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_opening_later",
                type: "text",
                text: "PUBLISHED",
                x: 600,
                y: 420,
                fontSize: 64,
                revealStep: 0,
              },
            ],
          },
        ],
      },
      {
        ...overcrowdedTail,
        id: "scene_2",
        beats: overcrowdedTail.beats.map((beat) => ({ ...beat, id: "beat_9" })),
      },
    ],
  });
  const openingBefore = structuredClone(storyboard.scenes[0]);
  const { timepoints, duration } = timing(storyboard);
  const result = simplifyUnrenderableScenes(
    storyboard,
    timepoints,
    duration,
    RENDER,
    12,
    new Set(["scene_1"]),
  );
  assert.ok(result.reductions.some((reduction) => reduction.sceneId === "scene_2"));
  assert.deepEqual(result.storyboard.scenes[0], openingBefore);
});

test("capacity reduction keeps a visual opening and at least two semantic anchors", () => {
  const storyboard = overcrowded(9);
  const source = storyboard.scenes[0];
  const distributed = validateStoryboard({
    ...storyboard,
    scenes: [
      {
        ...source,
        beats: [0, 1, 2].map((beatIndex) => ({
          id: `beat_${beatIndex + 1}`,
          narration: `Narrated concept ${beatIndex + 1} must remain visible.`,
          visual: {
            type: "asset" as const,
            assetKey: "gear" as const,
            label: `CONCEPT ${beatIndex + 1}`,
            shape: "square" as const,
            position: "center" as const,
          },
          elements: (source.beats[0].elements ?? [])
            .slice(beatIndex * 3, beatIndex * 3 + 3)
            .map((element, index) => ({ ...element, revealStep: index })),
        })),
      },
    ],
  });
  const { timepoints, duration } = timing(distributed);
  const result = simplifyUnrenderableScenes(distributed, timepoints, duration, RENDER);

  const compiled = compileVideo(result.storyboard, timepoints, duration, RENDER);
  const beats = compiled.timeline.scenes[0].beats;
  assert.ok(beats[0].elements.length > 0, "the narration never opens on an empty board");
  assert.ok(
    beats.flatMap((beat) => beat.elements).length >= 2,
    "the resolved timeline keeps at least two visible semantic anchors",
  );
});

test("a single impossible rich element falls back to a readable beat visual", () => {
  // The strict compiler still refuses the raw scene. The production simplifier
  // clears only its rich mode and lets the bounded beat-card renderer preserve
  // the narration instead of failing the whole video.
  const single = validateStoryboard({
    title: "Impossible",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "ONE HUGE THING",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "A single object far larger than the entire board.",
            visual: {
              type: "asset",
              assetKey: "gear",
              label: "ONE",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_huge",
                type: "asset",
                assetKey: "gear",
                label: "HUGE",
                x: 0,
                y: 0,
                width: 6000,
                height: 6000,
                revealStep: 0,
              },
            ],
          },
        ],
      },
    ],
  });
  const { timepoints, duration } = timing(single);
  assert.throws(
    () => compileVideo(single, timepoints, duration, RENDER),
    /Rich layout validation failed/,
  );
  const result = simplifyUnrenderableScenes(single, timepoints, duration, RENDER);
  assert.equal((result.storyboard.scenes[0].beats[0].elements ?? []).length, 0);
  assert.equal(result.reductions[0].fallbackMode, "simple-beat-grid");
  assert.equal(result.storyboard.scenes[0].beats[0].narration, single.scenes[0].beats[0].narration);
  assert.doesNotThrow(() => compileVideo(result.storyboard, timepoints, duration, RENDER));
});

test("an unfixable comparison degrades atomically instead of deleting one side", () => {
  const storyboard = validateStoryboard({
    title: "Protected comparison",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "OLD VERSUS NEW",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Compare the old approach versus the new approach.",
            visual: {
              type: "asset",
              assetKey: "clock",
              label: "OLD",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_old_a",
                type: "asset",
                assetKey: "clock",
                label: "OLD MANUAL PROCESS",
                x: 80,
                y: 100,
                width: 700,
                height: 700,
                revealStep: 0,
              },
              {
                id: "el_old_b",
                type: "asset",
                assetKey: "pencil",
                label: "OLD SLOW PROCESS",
                x: 80,
                y: 1000,
                width: 700,
                height: 700,
                revealStep: 1,
              },
              {
                id: "el_s1_z0_div",
                type: "line",
                x: 960,
                y: 100,
                x2: 960,
                y2: 1700,
                revealStep: 0,
              },
              {
                id: "el_new_a",
                type: "asset",
                assetKey: "rocket",
                label: "NEW FAST PROCESS",
                x: 1140,
                y: 100,
                width: 700,
                height: 700,
                revealStep: 0,
              },
              {
                id: "el_new_b",
                type: "asset",
                assetKey: "robot",
                label: "NEW AUTOMATED PROCESS",
                x: 1140,
                y: 1000,
                width: 700,
                height: 700,
                revealStep: 1,
              },
            ],
          },
        ],
      },
    ],
  });
  const { timepoints, duration } = timing(storyboard);
  assert.throws(
    () => compileVideo(storyboard, timepoints, duration, RENDER),
    /Rich layout validation failed/,
  );
  const result = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  const kept = result.storyboard.scenes[0].beats[0].elements ?? [];
  assert.equal(result.reductions.length, 1);
  assert.equal(result.reductions[0].fallbackMode, "simple-beat-grid");
  assert.equal(
    kept.length,
    0,
    "the rich comparison is replaced atomically, never shaved one side at a time",
  );
  assert.equal(result.storyboard.scenes[0].beats.length, storyboard.scenes[0].beats.length);
  assert.equal(
    result.storyboard.scenes[0].beats[0].narration,
    storyboard.scenes[0].beats[0].narration,
  );
  assert.ok(
    (storyboard.scenes[0].beats[0].elements ?? []).some((element) => element.id === "el_s1_z0_div"),
    "the input storyboard is not mutated",
  );
  assert.doesNotThrow(() => compileVideo(result.storyboard, timepoints, duration, RENDER));
});

test("a protected multi-beat comparison keeps every narration beat in its fallback grid", () => {
  const labels = ["SLOW AND EXPENSIVE", "MIDDLEMAN BANKS", "FIVE BUSINESS DAYS", "SIX PERCENT"];
  const storyboard = validateStoryboard({
    title: "Stablecoin payments",
    durationSeconds: 32,
    scenes: [
      {
        id: "scene_1",
        title: "THE OLD BANKING MAZE",
        composition: "compare",
        beats: labels.map((label, index) => ({
          id: `beat_${index + 1}`,
          narration: `Narration for ${label.toLowerCase()}.`,
          revealCues: [label.toLowerCase()],
          visual: {
            type: "asset" as const,
            assetKey: "bank" as const,
            label: "THE OLD BANKING MAZE",
            shape: "square" as const,
            position: "center" as const,
          },
          elements: [
            {
              id: `el_left_${index}`,
              type: "asset" as const,
              assetKey: "bank" as const,
              label: "LEGACY BANK NETWORK",
              x: 80,
              y: 100 + index * 900,
              width: 700,
              height: 700,
              revealStep: 0,
            },
            ...(index === 0
              ? [
                  {
                    id: "el_s1_z0_div",
                    type: "line" as const,
                    x: 960,
                    y: 100,
                    x2: 960,
                    y2: 3500,
                    revealStep: 0,
                  },
                ]
              : []),
            {
              id: `el_right_${index}`,
              type: "asset" as const,
              assetKey: "wallet" as const,
              label: "DIRECT STABLECOIN",
              x: 1140,
              y: 100 + index * 900,
              width: 700,
              height: 700,
              revealStep: 0,
            },
          ],
        })),
      },
    ],
  });
  const { timepoints, duration } = timing(storyboard);
  const raw = compileVideo(storyboard, timepoints, duration, RENDER, {
    tolerateLayoutErrors: true,
  });
  assert.ok(
    raw.layoutDiagnostics.some(
      (diagnostic) =>
        diagnostic.severity === "error" && diagnostic.code === "rich_scene_text_illegible",
    ),
    "the regression fixture must exercise the original illegible-text failure",
  );
  assert.throws(
    () => compileVideo(storyboard, timepoints, duration, RENDER),
    /Rich layout validation failed/,
  );

  const result = simplifyUnrenderableScenes(storyboard, timepoints, duration, RENDER);
  const scene = result.storyboard.scenes[0];
  assert.equal(result.reductions[0].fallbackMode, "simple-beat-grid");
  assert.deepEqual(
    scene.beats.map((beat) => beat.visual.label),
    labels,
  );
  assert.deepEqual(
    scene.beats.map((beat) => beat.visual.assetKey),
    ["bank", "bank", "bank", "bank"],
    "fallback never borrows a semantically opposite comparison icon",
  );
  assert.ok(scene.beats.every((beat) => (beat.elements ?? []).length === 0));
  assert.deepEqual(
    scene.beats.map((beat) => beat.narration),
    storyboard.scenes[0].beats.map((beat) => beat.narration),
  );
  assert.ok(result.reductions[0].codes.includes("rich_scene_text_illegible"));
  const compiled = compileVideo(result.storyboard, timepoints, duration, RENDER);
  assert.deepEqual(
    compiled.scenes[0].beats.map((beat) => beat.labelLines.join(" ")),
    labels,
    "every fallback label reaches the renderer without a silently discarded word",
  );
  assert.ok(
    compiled.timeline.scenes[0].beats.every((beat) => beat.elements.length === 1),
    "every narration beat resolves to one visible card",
  );
  assert.deepEqual(
    compiled.layoutDiagnostics.filter((diagnostic) => diagnostic.severity === "error"),
    [],
  );
});
