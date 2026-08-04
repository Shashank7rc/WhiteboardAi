import assert from "node:assert/strict";
import { test } from "node:test";
import { sceneFitTokens } from "./designTokens";
import { sceneFitScale, sceneFitTarget, sceneInkCoverage, sceneMaxIconPx, sceneMinTextPx, visualSceneBounds } from "./geometry";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, type SceneGraphPlan } from "./sceneGraph";
import { estimateTimepoints } from "./ssml";
import { flattenBeats } from "./storyboard";

/**
 * The sparse check was calibrated against a real generated video. These are the
 * scenes it was measured on: three that visibly read as unfinished, two that read
 * as designed, and three that are sparse ON PURPOSE and must never be flagged.
 *
 * The numbers in the comments are what each measured — if a change moves them,
 * the floor needs re-deriving, not nudging.
 */
const RENDER = { width: 1920, height: 1080, fps: 12 } as const;

function scene(nodes: unknown[], zones: unknown[], extra: Record<string, unknown> = {}): SceneGraphPlan {
  return {
    title: "T",
    durationSeconds: 40,
    scenes: [{
      title: "SCENE",
      beats: [{ narration: "A sentence long enough to carry the beat properly." }],
      nodes: nodes as never,
      zones: zones as never,
      edges: [],
      ...extra,
    } as never],
  };
}

function coverage(plan: SceneGraphPlan): number {
  const elements = flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
  const target = sceneFitTarget(RENDER.width, RENDER.height);
  const bounds = visualSceneBounds(elements)!;
  const scale = sceneFitScale(bounds, target, RENDER.height, sceneMaxIconPx(elements), sceneMinTextPx(elements));
  return sceneInkCoverage(elements, target, scale);
}

function sparseCodes(plan: SceneGraphPlan): string[] {
  const storyboard = composeSceneGraphPlan(plan);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER, {
    tolerateLayoutErrors: true,
  });
  return compiled.layoutDiagnostics.filter((d) => d.code === "rich_scene_sparse").map((d) => d.code);
}

const icon = (id: string, caption: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind: "icon", concept: id, caption, role: "normal", beat: 0, ...extra });

test("scenes that read as unfinished are flagged", () => {
  // Measured 11.8%, 18.9% and 22.7% on the real render.
  const cases: [string, SceneGraphPlan][] = [
    ["one checklist row + a value", scene(
      [icon("calendar", "PAY ON TIME", { value: "35%" }), { id: "v", kind: "value", concept: "chart", caption: "TARGET", value: "850", role: "primary", beat: 0 }],
      [{ arrange: "checklist", nodes: ["calendar"] }, { arrange: "row", nodes: ["v"] }],
    )],
    ["a four-step ladder", scene(
      ["seed", "plant", "tree", "trophy"].map((id, i) => icon(id, `STEP ${i + 1}`)),
      [{ arrange: "ladder", nodes: ["seed", "plant", "tree", "trophy"] }],
    )],
  ];
  for (const [name, plan] of cases) {
    assert.ok(coverage(plan) < sceneFitTokens.minimumInkCoverage, `${name} should measure below the floor`);
    assert.deepEqual(sparseCodes(plan), ["rich_scene_sparse"], `${name} should be flagged`);
  }
});

test("a scene that reads as designed is left alone", () => {
  // Two groups of bullets measured 100%; the labelled flow measured 44%.
  const dense = scene(
    [
      { id: "dl", kind: "bullets", caption: "DEMO", group: "d", role: "normal", beat: 0,
        bullets: [{ text: "CONSISTENT SCHEMA", tone: "good" }, { text: "ONE HAPPY PATH", tone: "good" }, { text: "HAND PICKED", tone: "good" }] },
      { id: "pl", kind: "bullets", caption: "REAL", group: "p", role: "normal", beat: 0,
        bullets: [{ text: "MISSING FIELDS", tone: "bad" }, { text: "DUPLICATE ROWS", tone: "bad" }, { text: "SCHEMA DRIFT", tone: "warn" }] },
    ],
    [{ arrange: "comparison", nodes: ["dl", "pl"] }],
    { groups: [{ id: "d", label: "THE DEMO", tone: "good" }, { id: "p", label: "PRODUCTION", tone: "bad" }] },
  );
  assert.ok(coverage(dense) > sceneFitTokens.minimumInkCoverage);
  assert.deepEqual(sparseCodes(dense), []);
});

test("arrangements that are sparse on purpose are never flagged", () => {
  // A hero measures 12% and an annotate 14% — as low as a genuinely empty scene.
  // They carry ONE content object, which is the gate that tells them apart.
  const hero = scene([icon("brain", "TRUST", { role: "hero" })], [{ arrange: "hero", nodes: ["brain"] }]);
  assert.ok(coverage(hero) < sceneFitTokens.minimumInkCoverage, "a hero really does measure low");
  assert.deepEqual(sparseCodes(hero), [], "but a hero is correct as designed");

  const annotate = scene(
    [
      icon("document", "REPORT", { role: "hero" }),
      { id: "l1", kind: "icon", caption: "HEADER", role: "normal", beat: 0 },
      { id: "l2", kind: "icon", caption: "HISTORY", role: "normal", beat: 0 },
    ],
    [{ arrange: "annotate", nodes: ["document", "l1", "l2"] }],
  );
  assert.deepEqual(sparseCodes(annotate), []);
});

/**
 * A real generation shipped four scenes at 8-19% ink coverage. The cause was not
 * the model — it asked for a perfectly ordinary list — but two compounding bugs
 * in the composer:
 *
 *   1. `spread` stretched N rows across the WHOLE 812px band whatever N was, so
 *      two rows landed on the top and bottom edges with 700px of void between,
 *      and the ink box was 812 tall however little was in it.
 *   2. `arrangeList` only wrapped to two columns at n >= 6, so 4- and 5-row lists
 *      stayed a ~500px strip in a 1752px-wide board.
 *
 * Together they made the box PORTRAIT. `sceneFitScale` takes min(fitX, fitY), a
 * full-height box pins fitY to 1.0, and the scene renders at composed size with
 * the right 58% of the frame dead. No amount of prompting fixes that; it is
 * geometry.
 */
function listOf(rowCount: number): SceneGraphPlan {
  const ids = Array.from({ length: rowCount }, (_, index) => `row${index}`);
  return scene(
    ids.map((id, index) => icon(id, `BARRIER ${index + 1}`)),
    [{ arrange: "list", nodes: ids }],
  );
}

function box(plan: SceneGraphPlan) {
  const elements = flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
  const target = sceneFitTarget(RENDER.width, RENDER.height);
  const bounds = visualSceneBounds(elements)!;
  const scale = sceneFitScale(bounds, target, RENDER.height, sceneMaxIconPx(elements), sceneMinTextPx(elements));
  return { bounds, target, scale, elements };
}

for (const rowCount of [4, 5, 6, 8]) {
  test(`a ${rowCount}-row list fills the board instead of sitting in a narrow strip`, () => {
    const { bounds, target, scale } = box(listOf(rowCount));

    // The box must not be height-locked: a full-height box forces fitY == 1 and
    // kills the zoom, which is the entire defect.
    assert.ok(
      bounds.height < target.height * 0.95,
      `${rowCount} rows composed ${Math.round(bounds.width)}x${Math.round(bounds.height)} — ` +
        `${Math.round((bounds.height / target.height) * 100)}% of the board height, height-locked`,
    );
    assert.ok(scale > 1.5, `${rowCount} rows only zoom ${scale.toFixed(2)}x, so the frame stays empty`);

    // And the zoom must actually buy width. `rich_scene_underfilled` fires below
    // 45%; the real broken scene measured 42%.
    const fittedWidth = (bounds.width * scale) / target.width;
    assert.ok(
      fittedWidth > 0.65,
      `${rowCount} rows fill only ${Math.round(fittedWidth * 100)}% of the board width`,
    );

    // Ink coverage is bounded by CONTENT, not geometry: four small icons and four
    // short words cannot paint 26% of a frame however far they are zoomed, and
    // `rich_scene_sparse` rightly keeps flagging that so the designer adds groups
    // and bullet rows. What the fit must deliver is the zoom itself — so this
    // measures the gain against the height-locked layout the bug produced.
    const { elements } = box(listOf(rowCount));
    const locked = sceneInkCoverage(elements, target, 1);
    const fitted = sceneInkCoverage(elements, target, scale);
    assert.ok(
      fitted > locked * 1.8,
      `${rowCount} rows: ${Math.round(fitted * 100)}% ink vs ${Math.round(locked * 100)}% height-locked — ` +
        `the fit is barely helping`,
    );
  });
}

test("a wrapped list reads down one column before starting the next", () => {
  // Column-major fill. Row-major would interleave the items and destroy the
  // reading order the narration follows.
  const assets = box(listOf(6)).elements.filter((element) => element.type === "asset");
  assert.equal(assets.length, 6);

  const xs = [...new Set(assets.map((element) => Math.round(element.x)))].sort((a, b) => a - b);
  assert.equal(xs.length, 2, `expected 2 columns, got ${xs.length}: ${xs.join(", ")}`);

  const left = assets.filter((element) => Math.round(element.x) === xs[0]);
  assert.equal(left.length, 3, "the columns are balanced");
  assert.deepEqual(
    left.map((element) => element.id),
    assets.slice(0, 3).map((element) => element.id),
    "the left column holds the first three rows, in order",
  );
});

test("a vertical stack is pitched, not stretched across the band", () => {
  // A stack is a SEQUENCE joined by arrows, so it stays single-file — but its
  // rows must sit at a natural pitch. Stretching three nodes over the whole band
  // left metre-long arrows and an ink box that could never zoom.
  const ids = ["ingest", "train", "serve"];
  const stack = scene(
    ids.map((id) => icon(id, id.toUpperCase())),
    [{ arrange: "stack", nodes: ids }],
  );
  const { bounds, target } = box(stack);
  assert.ok(
    bounds.height < target.height * 0.95,
    `a 3-node stack composed ${Math.round(bounds.height)}px tall of ${target.height} — still height-locked`,
  );
});

test("a bullets heading clears its own list, however many lines it wraps to", () => {
  // `textElement` places text by its CENTRE, but the heading offset assumed one
  // line. A caption long enough to wrap is 59px tall, so centring it 18px above
  // the list overlapped by 11px — three of the five overlaps in a real render.
  for (const caption of ["REAL", "WHAT PRODUCTION DATA ACTUALLY LOOKS LIKE"]) {
    const plan = scene(
      [{ id: "b", kind: "bullets", caption, role: "normal", beat: 0,
        bullets: [{ text: "MISSING FIELDS" }, { text: "DUPLICATE ROWS" }, { text: "SCHEMA DRIFT" }] }],
      [{ arrange: "list", nodes: ["b"] }],
    );
    const elements = flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
    const list = elements.find((element) => element.type === "bullets")!;
    const heading = elements.find((element) => element.id.endsWith("_c"))!;
    const lines = (heading.text ?? "").split("\n").length;
    const headingBottom = heading.y + (lines * 30) / 2;
    assert.ok(
      headingBottom <= list.y,
      `a ${lines}-line heading ends at ${Math.round(headingBottom)} but the list starts at ${list.y}`,
    );
  }
});

test("the floor sits between the worst acceptable scene and the best bad one", () => {
  // Guards the calibration itself: 23% (worst flagged) < floor < 30% (a plain but
  // legitimate captioned flow). Moving the floor outside that band makes the
  // check either useless or a nuisance.
  assert.ok(sceneFitTokens.minimumInkCoverage > 0.23, "must still catch the four-step ladder");
  assert.ok(sceneFitTokens.minimumInkCoverage < 0.30, "must not flag a plain captioned flow");
});
