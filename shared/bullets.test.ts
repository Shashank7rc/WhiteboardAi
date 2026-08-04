import assert from "node:assert/strict";
import { test } from "node:test";
import { toneTokens } from "./designTokens";
import { bulletsBox, visualElementBounds } from "./geometry";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, sanitizeGraphScene, type SceneGraphPlan } from "./sceneGraph";
import { estimateTimepoints } from "./ssml";
import { flattenBeats, type VisualElement } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

const comparison: SceneGraphPlan = {
  title: "WHY AI DEMOS FAIL",
  durationSeconds: 40,
  scenes: [
    {
      title: "DEMO DATA VS REAL DATA",
      beats: [{ narration: "Demo data is clean and small; real data is none of those things." }],
      nodes: [
        {
          id: "dl",
          kind: "bullets",
          caption: "DEMO DATA",
          role: "normal",
          beat: 0,
          bullets: [
            { text: "Consistent schema", tone: "good" },
            { text: "Hand picked rows", tone: "good" },
          ],
        },
        {
          id: "pl",
          kind: "bullets",
          caption: "REAL DATA",
          role: "normal",
          beat: 0,
          bullets: [
            { text: "Missing fields", tone: "bad" },
            { text: "Schema drifts weekly", tone: "warn" },
          ],
        },
      ],
      zones: [{ arrange: "comparison", nodes: ["dl", "pl"] }],
      edges: [],
    },
  ],
};

function elementsOf(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
}

test("a bullets node composes one list element carrying its rows", () => {
  const lists = elementsOf(comparison).filter((element) => element.type === "bullets");
  assert.equal(lists.length, 2);

  const demo = lists.find((element) => element.layoutNodeId === "dl");
  assert.ok(demo);
  assert.deepEqual(
    demo!.bullets?.map((row) => [row.text, row.tone]),
    [["Consistent schema", "good"], ["Hand picked rows", "good"]],
    "row text and per-row tone survive composition",
  );
});

test("a list's measured box matches the rows it will draw", () => {
  // The composer sizes the list and the renderer draws it. If the two disagree
  // the list either collides with its neighbour or leaves a hole in the layout.
  for (const list of elementsOf(comparison).filter((element) => element.type === "bullets")) {
    const measured = bulletsBox({ ...list, width: undefined, height: undefined });
    assert.ok(
      Math.abs((list.width ?? 0) - measured.width) < 1,
      `width ${list.width} does not match the measured ${measured.width}`,
    );
    assert.ok(
      Math.abs((list.height ?? 0) - measured.height) < 1,
      `height ${list.height} does not match the measured ${measured.height}`,
    );
  }
});

test("the two lists never overlap each other", () => {
  const lists = elementsOf(comparison).filter((element) => element.type === "bullets");
  const [a, b] = lists.map(visualElementBounds);
  assert.ok(a.x + a.width < b.x || b.x + b.width < a.x, "lists share no horizontal space");
});

test("rows render left-aligned with a tick, a cross, or a caution mark", () => {
  const storyboard = composeSceneGraphPlan(comparison);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);

  // Left-anchored is the whole point: marks that do not line up stop reading
  // as a list.
  assert.match(svg, /text-anchor="start"[^>]*>CONSISTENT SCHEMA/);
  assert.match(svg, new RegExp(`stroke="${toneTokens.good.edge}"`), "good rows tick in green");
  assert.match(svg, new RegExp(`stroke="${toneTokens.bad.edge}"`), "bad rows cross in red");
  assert.match(svg, new RegExp(`stroke="${toneTokens.warn.edge}"`), "warn rows carry the amber mark");

  const rowXs = [...svg.matchAll(/text x="([\d.]+)"[^>]*text-anchor="start"/g)].map((match) => Number(match[1]));
  assert.ok(rowXs.length >= 4, "every row rendered");
  assert.equal(new Set(rowXs).size, 2, "each list's rows share one left edge");
});

test("a bullets node without rows is not composed as an empty list", () => {
  const scene = sanitizeGraphScene({
    title: "EMPTY",
    beats: [{ narration: "This list has nothing in it." }],
    nodes: [
      { id: "a", kind: "bullets", caption: "NOTHING" },
      { id: "b", kind: "icon", concept: "gear", caption: "REAL" },
    ],
    zones: [{ arrange: "row", nodes: ["a", "b"] }],
  });
  assert.ok(scene);
  const empty = scene!.nodes.find((node) => node.id === "a");
  assert.ok(!empty || empty.kind !== "bullets", "an empty list never survives as a bullets node");
});

test("string rows are accepted and default to a neutral mark", () => {
  const scene = sanitizeGraphScene({
    title: "LOOSE",
    beats: [{ narration: "Three plain rows with no tone at all." }],
    nodes: [{ id: "a", kind: "bullets", caption: "STEPS", bullets: ["first", "second", "third"] }],
    zones: [{ arrange: "row", nodes: ["a"] }],
  });
  assert.ok(scene);
  const node = scene!.nodes[0];
  assert.equal(node.kind, "bullets");
  assert.deepEqual(node.bullets?.map((row) => row.text), ["first", "second", "third"]);
  assert.equal(node.bullets?.[0].tone, undefined);
});
