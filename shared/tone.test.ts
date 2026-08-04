import assert from "node:assert/strict";
import { test } from "node:test";
import { toneTokens } from "./designTokens";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, type SceneGraphPlan } from "./sceneGraph";
import { estimateTimepoints } from "./ssml";
import { flattenBeats, type VisualElement } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

function plan(nodes: SceneGraphPlan["scenes"][number]["nodes"]): SceneGraphPlan {
  return {
    title: "PIPELINE HEALTH",
    durationSeconds: 40,
    scenes: [
      {
        title: "THREE STAGES",
        beats: [{ narration: "Ingest works, validation fails, and delivery is at risk." }],
        nodes,
        zones: [{ arrange: "row", nodes: nodes.map((node) => node.id) }],
        edges: [],
      },
    ],
  };
}

function elements(graph: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(graph)).flatMap((beat) => beat.elements ?? []);
}

function assetFor(graph: SceneGraphPlan, nodeId: string): VisualElement {
  const element = elements(graph).find(
    (candidate) => candidate.type === "asset" && candidate.layoutNodeId === nodeId,
  );
  assert.ok(element, `${nodeId} composed an icon`);
  return element!;
}

test("a tone binds colour to meaning, not to position", () => {
  // The same failing node in two different slots must come out the same red.
  // Under the rotating accent palette its colour depended on where it happened
  // to sit, so "the thing that breaks" could be green in the very next scene.
  const first = assetFor(
    plan([
      { id: "n1", kind: "icon", concept: "cross", caption: "VALIDATION", tone: "bad", role: "normal", beat: 0 },
      { id: "n2", kind: "icon", concept: "inbox", caption: "INGEST", role: "normal", beat: 0 },
      { id: "n3", kind: "icon", concept: "outbox", caption: "DELIVERY", role: "normal", beat: 0 },
    ]),
    "n1",
  );
  const third = assetFor(
    plan([
      { id: "n1", kind: "icon", concept: "inbox", caption: "INGEST", role: "normal", beat: 0 },
      { id: "n2", kind: "icon", concept: "outbox", caption: "DELIVERY", role: "normal", beat: 0 },
      { id: "n3", kind: "icon", concept: "cross", caption: "VALIDATION", tone: "bad", role: "normal", beat: 0 },
    ]),
    "n3",
  );

  assert.equal(first.fill, toneTokens.bad.solid);
  assert.equal(third.fill, toneTokens.bad.solid);
  assert.equal(first.tone, "bad");
  assert.equal(first.textFill, toneTokens.bad.ink);
});

test("untoned nodes keep the rotating accent palette", () => {
  const graph = plan([
    { id: "n1", kind: "icon", concept: "inbox", caption: "INGEST", role: "normal", beat: 0 },
    { id: "n2", kind: "icon", concept: "gear", caption: "PROCESS", role: "normal", beat: 0 },
  ]);
  const one = assetFor(graph, "n1");
  const two = assetFor(graph, "n2");
  assert.notEqual(one.fill, two.fill, "neutral enumerations still read as distinct items");
  assert.equal(one.tone, undefined);
  assert.equal(one.textFill, undefined, "no tone means the ordinary page ink");
});

test("tone reaches the rendered frame as caption ink", () => {
  const graph = plan([
    { id: "n1", kind: "icon", concept: "cross", caption: "VALIDATION", tone: "bad", role: "normal", beat: 0 },
    { id: "n2", kind: "icon", concept: "check", caption: "DELIVERY", tone: "good", role: "normal", beat: 0 },
  ]);
  const storyboard = composeSceneGraphPlan(graph);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const beat = compiled.scenes[0].beats.at(-1)!;
  const svg = renderFrameSvg(compiled, beat.end - 0.05);

  const validation = /<text[^>]*fill="([^"]+)"[^>]*>(?:(?!<\/text>).)*VALIDATION/s.exec(svg);
  const delivery = /<text[^>]*fill="([^"]+)"[^>]*>(?:(?!<\/text>).)*DELIVERY/s.exec(svg);
  assert.ok(validation, "VALIDATION caption rendered");
  assert.ok(delivery, "DELIVERY caption rendered");
  assert.equal(validation![1], toneTokens.bad.ink);
  assert.equal(delivery![1], toneTokens.good.ink);
});

test("a scene title is never recoloured by a node's tone", () => {
  // Tone belongs to the thing it describes; a red failure node must not bleed
  // into the scene's own heading.
  const storyboard = composeSceneGraphPlan(
    plan([{ id: "n1", kind: "icon", concept: "cross", caption: "VALIDATION", tone: "bad", role: "normal", beat: 0 }]),
  );
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);
  const title = /<text[^>]*>(?:(?!<\/text>).)*THREE STAGES/s.exec(svg);
  assert.ok(title, "scene title rendered");
  assert.doesNotMatch(title![0], new RegExp(toneTokens.bad.ink));
});

test("a tinted container paints behind its contents, not over them", () => {
  // SVG paints in document order. An untinted card was invisibly harmless, but
  // the moment a container carries a tone wash it hides everything inside it.
  const storyboard = composeSceneGraphPlan({
    title: "PIPELINE HEALTH",
    durationSeconds: 40,
    scenes: [
      {
        title: "THREE STAGES",
        beats: [{ narration: "Ingest works but validation fails." }],
        nodes: [
          { id: "a", kind: "icon", concept: "inbox", caption: "INGEST", tone: "good", role: "normal", beat: 0 },
          { id: "b", kind: "icon", concept: "cross", caption: "VALIDATION", tone: "bad", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "cards", nodes: ["a", "b"] }],
        edges: [],
      },
    ],
  });
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);

  const panel = svg.indexOf(toneTokens.good.panel);
  const firstIcon = svg.indexOf("data-icon=");
  const firstCaption = svg.indexOf("INGEST");
  assert.ok(panel > -1, "the toned card panel rendered");
  assert.ok(firstIcon > -1, "an icon rendered inside the cards");
  assert.ok(panel < firstIcon, "container panel must be painted before the icons");
  assert.ok(panel < firstCaption, "container panel must be painted before the captions");
});
