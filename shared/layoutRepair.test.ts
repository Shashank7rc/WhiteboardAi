import assert from "node:assert/strict";
import { test } from "node:test";
import { compileVideo } from "./layout";
import { layoutRepairFeedback, mergeRepairFeedback } from "./layoutRepair";
import { estimateTimepoints } from "./ssml";
import { validateStoryboard, type VisualElement } from "./storyboard";

function asset(id: string, x: number): VisualElement {
  return { id, type: "asset", assetKey: "gear", x, y: 500, width: 100, height: 100, revealStep: 0 };
}

// Three small icons clustered in the middle of the canvas: the fit transform
// cannot zoom them past the icon ceiling, so the scene ships mostly empty.
const underfilled = validateStoryboard({
  title: "Sparse scene",
  durationSeconds: 24,
  scenes: [
    {
      id: "scene_1",
      title: "THREE THINGS",
      composition: "flow",
      beats: [
        {
          id: "beat_1",
          narration: "Three small things sit in the middle of an empty board.",
          visual: { type: "asset", assetKey: "gear", label: "ONE", shape: "square", position: "center" },
          elements: [asset("el_a", 800), asset("el_b", 910), asset("el_c", 1020)],
        },
      ],
    },
  ],
});

test("underfilled scenes become deterministic repair instructions", () => {
  const estimate = estimateTimepoints(underfilled);
  const compiled = compileVideo(underfilled, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  assert.ok(
    compiled.layoutDiagnostics.some((diagnostic) => diagnostic.code === "rich_scene_underfilled"),
    "fixture reproduces the underfilled diagnostic",
  );

  // Before this wiring the diagnostic existed and nothing consumed it.
  const feedback = layoutRepairFeedback(underfilled);
  assert.deepEqual([...feedback.keys()], [0], "keyed by scene index for the repair pass");
  assert.ok(
    feedback.get(0)!.some((issue) => /fills less than half the frame width/.test(issue)),
    `underfill instruction missing: ${JSON.stringify(feedback.get(0))}`,
  );
});

test("repair feedback stays short: one instruction per code, capped per scene", () => {
  const feedback = layoutRepairFeedback(underfilled);
  const issues = feedback.get(0)!;
  assert.equal(new Set(issues).size, issues.length, "no repeated instructions");
  assert.ok(issues.length <= 4, `expected at most 4 instructions, got ${issues.length}`);
});

test("a clean scene asks for no repairs", () => {
  const spread = validateStoryboard({
    title: "Composed scene",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "THREE THINGS",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "Three things sit across the board.",
            visual: { type: "asset", assetKey: "gear", label: "ONE", shape: "square", position: "center" },
            // A genuinely composed scene: captioned icons joined by connectors.
            // The original fixture was three BARE icons in a line, which measures
            // at 19% ink coverage — it was never a good example of "clean", and
            // the sparse check was right to reject it.
            elements: [
              { ...asset("el_a", 200), width: 300, height: 300, label: "INGEST" },
              { ...asset("el_b", 800), width: 300, height: 300, label: "PROCESS" },
              { ...asset("el_c", 1400), width: 300, height: 300, label: "DELIVER" },
              {
                id: "el_ab", type: "arrow" as const, x: 520, y: 650, x2: 780, y2: 650,
                layoutRole: "connector" as const, connectorFrom: "el_a", connectorTo: "el_b", revealStep: 0,
              },
              {
                id: "el_bc", type: "arrow" as const, x: 1120, y: 650, x2: 1380, y2: 650,
                layoutRole: "connector" as const, connectorFrom: "el_b", connectorTo: "el_c", revealStep: 0,
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(layoutRepairFeedback(spread).size, 0);
});

test("layout and vision feedback merge without duplicating instructions", () => {
  const merged = mergeRepairFeedback(
    new Map([[0, ["Spread the nodes."]], [2, ["Add a connector."]]]),
    new Map([[0, ["Spread the nodes.", "Raise contrast."]]]),
  );
  assert.deepEqual(merged.get(0), ["Spread the nodes.", "Raise contrast."]);
  assert.deepEqual(merged.get(2), ["Add a connector."]);
});

test("a scene that fails validation still produces repair feedback", () => {
  // compileVideo refuses to compile an error-level scene, because the RENDER path
  // must never draw one. But the repair pass compiles in order to find out what is
  // wrong — so an unguarded call meant the pass built to fix broken scenes was
  // killed by the first broken scene it met. This is the regression that took down
  // a real generation at scene_4.
  const overfull = validateStoryboard({
    title: "Overfull scene",
    durationSeconds: 24,
    scenes: [
      {
        id: "scene_1",
        title: "TOO MUCH",
        composition: "flow",
        beats: [
          {
            id: "beat_1",
            narration: "This scene carries far more than the board can hold.",
            visual: { type: "asset", assetKey: "gear", label: "ONE", shape: "square", position: "center" },
            // Deliberately taller than the frame: forces a hard layout error.
            elements: Array.from({ length: 8 }, (_, index) => ({
              id: `el_tall_${index}`,
              type: "asset" as const,
              assetKey: "gear",
              label: "A VERY LONG CAPTION INDEED",
              x: 200,
              y: 200 + index * 700,
              width: 700,
              height: 700,
              revealStep: 0,
            })),
          },
        ],
      },
    ],
  });

  const estimate = estimateTimepoints(overfull);

  // The render path still refuses it, and now says WHY.
  assert.throws(
    () => compileVideo(overfull, estimate.timepoints, estimate.durationSeconds, {
      width: 1920, height: 1080, fps: 12,
    }),
    /Rich layout validation failed in scene_1: \w+/,
  );

  // The repair path measures it instead of dying, and returns something actionable.
  const feedback = layoutRepairFeedback(overfull);
  assert.ok(feedback.size > 0, "a broken scene must yield repair instructions");
  assert.ok((feedback.get(0) ?? []).length > 0, "and they must be attached to that scene");
});
