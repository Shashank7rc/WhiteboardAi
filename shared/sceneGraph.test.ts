import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composeSceneGraphPlan,
  graphSceneQualityIssues,
  harvestValue,
  sanitizeGraphScene,
  sanitizeSceneGraphPlan,
  stabilizeGraphSceneSemantics,
  type SceneGraphPlan,
} from "./sceneGraph";
import { flattenBeats, type VisualElement } from "./storyboard";
import { compileVideo } from "./layout";
import { estimateTimepoints } from "./ssml";
import { renderFrameSvg } from "./svgFrame";
import { spatialIssues } from "./spatialLayout";
import { boxesOverlap, visualElementBounds } from "./geometry";

// A rich, multi-zone, multi-pattern plan exercising every arrangement + edges.
const PLAN: SceneGraphPlan = {
  title: "How It Works",
  durationSeconds: 110,
  scenes: [
    {
      title: "TWO APPROACHES",
      beats: [{ narration: "Old systems are slow." }, { narration: "New systems are fast." }],
      nodes: [
        { id: "a", kind: "icon", concept: "snail", caption: "OLD", role: "normal", beat: 0 },
        { id: "b", kind: "icon", concept: "rocket", caption: "NEW", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "row", nodes: ["a", "b"] }],
      edges: [],
    },
    {
      title: "THE PIPELINE",
      beats: [
        { narration: "Data comes in." },
        { narration: "It gets processed." },
        { narration: "Results come out, then repeat." },
      ],
      nodes: [
        { id: "in", kind: "icon", concept: "inbox", caption: "INPUT", role: "normal", beat: 0 },
        { id: "proc", kind: "icon", concept: "gear", caption: "PROCESS", role: "normal", beat: 1 },
        { id: "out", kind: "icon", concept: "outbox", caption: "OUTPUT", role: "normal", beat: 2 },
      ],
      zones: [{ arrange: "flow", nodes: ["in", "proc", "out"] }],
      edges: [{ from: "out", to: "in", kind: "loop", label: "REPEAT" }],
    },
    {
      title: "THE DECISION",
      beats: [
        { narration: "An action happens." },
        { narration: "It hits a check." },
        { narration: "Pass or fail." },
      ],
      nodes: [
        { id: "act", kind: "icon", concept: "play", caption: "ACT", role: "normal", beat: 0 },
        { id: "chk", kind: "icon", concept: "question", caption: "VALID", role: "normal", beat: 1 },
        { id: "yes", kind: "icon", concept: "check", caption: "PASS", role: "normal", beat: 2 },
        { id: "no", kind: "icon", concept: "cross", caption: "FAIL", role: "normal", beat: 2 },
      ],
      zones: [{ arrange: "branch", nodes: ["act", "chk", "yes", "no"] }],
      edges: [],
    },
    {
      title: "BY THE NUMBERS",
      beats: [{ narration: "The scale is huge." }, { narration: "Adoption is growing." }],
      nodes: [
        { id: "s1", kind: "value", concept: "chart", caption: "USERS", value: "3.1B", role: "normal", beat: 0 },
        { id: "s2", kind: "value", concept: "money", caption: "FUNDING", value: "$40B", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "row", nodes: ["s1", "s2"] }],
      edges: [],
    },
    {
      title: "THE ECOSYSTEM",
      beats: [
        { narration: "A core idea." },
        { narration: "Feeds many things." },
        { narration: "Across the board." },
      ],
      nodes: [
        { id: "core", kind: "icon", concept: "brain", caption: "CORE", role: "hero", beat: 0 },
        { id: "x1", kind: "icon", concept: "globe", caption: "GLOBAL", role: "normal", beat: 1 },
        { id: "x2", kind: "icon", concept: "lock", caption: "SECURE", role: "normal", beat: 1 },
        { id: "x3", kind: "icon", concept: "bolt", caption: "FAST", role: "normal", beat: 2 },
        { id: "note", kind: "note", caption: "ALL CONNECTED", role: "normal", beat: 2 },
      ],
      zones: [
        { arrange: "radial", nodes: ["core", "x1", "x2", "x3"] },
        { arrange: "row", nodes: ["note"] },
      ],
      edges: [],
    },
  ],
};

const RENDER_OPTS = { width: 1920, height: 1080, fps: 12 };

function allElements(storyboard: ReturnType<typeof composeSceneGraphPlan>): VisualElement[] {
  return flattenBeats(storyboard).flatMap((b) => b.elements ?? []);
}

test("composeSceneGraphPlan produces a schema-valid storyboard", () => {
  const sb = composeSceneGraphPlan(PLAN); // validateStoryboard throws on any violation
  assert.equal(sb.scenes.length, 5);
  assert.ok(sb.scenes.every((s) => s.beats.length >= 1));
});

test("every element id is globally unique", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const ids = allElements(sb).map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate element id found");
});

test("every icon node yields an asset element resolvable to its concept", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const assets = allElements(sb).filter((e) => e.type === "asset");
  for (const concept of ["snail", "rocket", "gear", "globe", "brain"]) {
    assert.ok(
      assets.some((e) => e.assetKey === concept),
      `expected an asset element for "${concept}"`,
    );
  }
});

test("imagery becomes a searchHint, captions are drawn", () => {
  const plan: SceneGraphPlan = {
    ...PLAN,
    scenes: [
      {
        title: "ABSTRACT",
        beats: [{ narration: "A qubit is like a spinning coin." }],
        nodes: [{ id: "q", kind: "icon", concept: "qubit", imagery: "spinning coin", caption: "QUBIT", role: "normal", beat: 0 }],
        zones: [{ arrange: "row", nodes: ["q"] }],
        edges: [],
      },
      ...PLAN.scenes.slice(1),
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const q = allElements(sb).find((e) => e.assetKey === "qubit");
  assert.ok(q, "qubit element missing");
  assert.equal(q?.searchHint, "spinning coin");
  assert.equal(q?.label, "QUBIT");
});

test("all reveal steps are within [0,7]", () => {
  const sb = composeSceneGraphPlan(PLAN);
  for (const e of allElements(sb)) {
    if (typeof e.revealStep === "number") {
      assert.ok(e.revealStep >= 0 && e.revealStep <= 7, `revealStep ${e.revealStep} out of range`);
    }
  }
});

test("branch zone draws a diamond (4 lines) plus connectors", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const scene = sb.scenes.find((s) => s.title.includes("DECISION"))!;
  const els = scene.beats.flatMap((b) => b.elements ?? []);
  const diamondLines = els.filter((e) => e.type === "line" && e.id.includes("_chk_"));
  assert.equal(diamondLines.length, 4, "decision diamond should be 4 line segments");
  const arrows = els.filter((e) => e.type === "arrow");
  assert.ok(arrows.length >= 3, "branch should have action->decision and two outcome arrows");
});

test("loop edge produces connector segments ending in an arrow", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const scene = sb.scenes.find((s) => s.title.includes("PIPELINE"))!;
  const els = scene.beats.flatMap((b) => b.elements ?? []);
  const loopArrow = els.find((e) => e.type === "arrow" && e.id.includes("_c"));
  assert.ok(loopArrow, "loop connector should end in an arrow segment");
});

test("zones stack vertically (zone 2 sits below zone 1)", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const scene = sb.scenes.find((s) => s.title.includes("ECOSYSTEM"))!;
  const els = scene.beats.flatMap((b) => b.elements ?? []);
  const radialYs = els.filter((e) => e.type === "asset").map((e) => e.y);
  const note = els.find((e) => e.type === "text" && (e.text ?? "").includes("CONNECTED"))!;
  const avgRadial = radialYs.reduce((s, y) => s + y, 0) / radialYs.length;
  assert.ok(note.y > avgRadial, "note zone should be below the radial zone");
});

test("composition is deterministic", () => {
  const a = JSON.stringify(composeSceneGraphPlan(PLAN));
  const b = JSON.stringify(composeSceneGraphPlan(PLAN));
  assert.equal(a, b);
});

test("scene numbering is removed from rendered titles", () => {
  const numbered = structuredClone(PLAN);
  numbered.scenes[0].title = "SCENE 4: THE PIPELINE";
  const storyboard = composeSceneGraphPlan(numbered);

  assert.equal(storyboard.scenes[0].title, "THE PIPELINE");
  assert.equal(storyboard.scenes[0].beats[0].visual.label, "THE PIPELINE");
});

test("a node caption that repeats the scene title is suppressed", () => {
  const repeated = structuredClone(PLAN);
  repeated.scenes[0].title = "THE TRANSPIRATION";
  repeated.scenes[0].nodes[0].caption = "TRANSPIRATION";
  const elements = composeSceneGraphPlan(repeated).scenes[0].beats.flatMap((beat) => beat.elements ?? []);

  assert.equal(
    elements.some((element) => element.type === "text" && element.text === "TRANSPIRATION"),
    false,
  );
});

test("a text-only note is never erased when it repeats the scene title", () => {
  const plan: SceneGraphPlan = {
    title: "WATER",
    durationSeconds: 20,
    scenes: [{
      title: "PRECIPITATION",
      beats: [{ narration: "This stage is precipitation." }],
      nodes: [{ id: "note", kind: "note", caption: "PRECIPITATION", role: "normal", beat: 0 }],
      zones: [{ arrange: "hero", nodes: ["note"] }],
      edges: [],
    }],
  };
  const elements = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  assert.ok(elements.some((element) => element.type === "text" && element.text === "PRECIPITATION"));
  assert.ok(elements.every((element) => element.type !== "text" || Boolean(element.text?.trim())));
});

test("compiles + renders a frame without throwing (no TTS)", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const est = estimateTimepoints(sb);
  const compiled = compileVideo(sb, est.timepoints, est.durationSeconds, RENDER_OPTS);
  // No "error" severity diagnostics => everything fits the safe area.
  const errors = compiled.layoutDiagnostics.filter((d) => d.severity === "error");
  assert.equal(errors.length, 0, `layout errors: ${JSON.stringify(errors.slice(0, 2))}`);
  // Render a frame mid-way through the second scene.
  const t = compiled.scenes[1].start + 1.5;
  const svg = renderFrameSvg(compiled, t);
  assert.ok(svg.includes("<svg"), "frame should be an SVG");
  assert.ok(svg.includes("THE PIPELINE"), "frame should show the scene title");
});

test("compiled duration and scene boundaries follow narration audio", () => {
  const sb = composeSceneGraphPlan(PLAN);
  const audioDuration = 17.25;
  const compiled = compileVideo(sb, [], audioDuration, RENDER_OPTS);

  assert.equal(compiled.duration, audioDuration);
  assert.equal(compiled.timeline.duration, audioDuration);
  assert.ok(compiled.beats.every((beat) => beat.start <= audioDuration && beat.end <= audioDuration));
  assert.ok(compiled.scenes.every((scene) => scene.start <= audioDuration && scene.end <= audioDuration));
});

test("rich layout diagnostics flag relational scenes without connectors", () => {
  const plan = structuredClone(PLAN);
  plan.scenes[0] = {
    title: "SCATTERING",
    beats: [{ narration: "Blue light collides with gas and scatters everywhere." }],
    nodes: [
      { id: "light", kind: "icon", role: "normal", concept: "light", caption: "BLUE LIGHT", beat: 0 },
      { id: "gas", kind: "icon", role: "normal", concept: "molecule", caption: "GAS", beat: 0 },
    ],
    zones: [{ arrange: "row", nodes: ["light", "gas"] }],
    edges: [],
  };
  const storyboard = composeSceneGraphPlan(plan);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER_OPTS);

  assert.ok(
    compiled.layoutDiagnostics.some(
      (diagnostic) =>
        diagnostic.sceneId === "scene_1" && diagnostic.code === "rich_relation_without_connector",
    ),
  );
});

test("graph quality requires connector structure for relational narration", () => {
  const weak = sanitizeGraphScene({
    title: "SCATTERING",
    beats: [{ narration: "Blue light collides with gas and scatters everywhere." }],
    nodes: [
      { id: "light", concept: "light", caption: "BLUE LIGHT" },
      { id: "gas", concept: "molecule", caption: "GAS" },
      { id: "sky", concept: "sky", caption: "SKY" },
    ],
    zones: [{ arrange: "row", nodes: ["light", "gas", "sky"] }],
    edges: [],
  });
  assert.ok(weak);
  assert.deepEqual(graphSceneQualityIssues(weak!).map((issue) => issue.code), ["relation_without_connector"]);

  const repaired = { ...weak!, zones: [{ arrange: "flow" as const, nodes: ["light", "gas", "sky"] }] };
  assert.deepEqual(graphSceneQualityIssues(repaired), []);
});

test("graph quality enforces the global pattern and semantic scene discipline", () => {
  const weak = sanitizeGraphScene({
    title: "OPTIONS",
    plannedPattern: "comparison",
    plannedEmphasis: "new approach",
    beats: [{ narration: "Compare the old approach with the new approach." }],
    nodes: [
      { id: "old1", concept: "clock", caption: "SLOW", side: "left" },
      { id: "old2", concept: "clock", caption: "MANUAL", side: "left" },
      { id: "new1", concept: "rocket", caption: "FAST", side: "right" },
    ],
    zones: [{ arrange: "cards", nodes: ["old1", "old2", "new1"] }],
    edges: [],
  });
  assert.ok(weak);
  assert.equal(weak!.plannedPattern, "comparison");
  assert.deepEqual(
    graphSceneQualityIssues(weak!).map((issue) => issue.code),
    ["pattern_mismatch", "duplicate_concept", "missing_focal_point"],
  );

  const unbalanced = sanitizeGraphScene({
    ...weak,
    zones: [{ arrange: "comparison", nodes: ["old1", "old2", "new1"] }],
  });
  assert.ok(unbalanced);
  assert.ok(graphSceneQualityIssues(unbalanced!).some((issue) => issue.code === "unbalanced_comparison"));

  const repaired = sanitizeGraphScene({
    title: "OPTIONS",
    plannedPattern: "comparison",
    plannedEmphasis: "new approach",
    beats: [{ narration: "Compare the old approach with the new approach." }],
    nodes: [
      { id: "old1", concept: "clock", caption: "SLOW", side: "left" },
      { id: "old2", concept: "pencil", caption: "MANUAL", side: "left" },
      { id: "new1", concept: "rocket", caption: "FAST", side: "right", role: "primary" },
      { id: "new2", concept: "robot", caption: "AUTOMATIC", side: "right" },
    ],
    zones: [{ arrange: "comparison", nodes: ["old1", "old2", "new1", "new2"] }],
    edges: [],
  });
  assert.ok(repaired);
  assert.deepEqual(graphSceneQualityIssues(repaired!), []);
});

test("a process misplanned as comparison becomes one complete flow", () => {
  const scene = sanitizeGraphScene({
    title: "PRECIPITATION",
    plannedPattern: "comparison",
    beats: [
      { narration: "Step three is precipitation." },
      { narration: "First droplets collide and grow heavy." },
      { narration: "Next gravity pulls them down." },
      { narration: "Warm air produces rain." },
      { narration: "Finally freezing air produces snow." },
    ],
    nodes: [
      { id: "cloud", concept: "cloud", caption: "CLOUD", beat: 0 },
      { id: "heavy", concept: "droplet", caption: "GROWS HEAVY", beat: 1 },
      { id: "gravity", concept: "arrowDown", caption: "GRAVITY", beat: 2 },
      { id: "rain", concept: "rain", caption: "RAIN", side: "left", beat: 3 },
      { id: "snow", concept: "snowflake", caption: "SNOW", side: "right", beat: 4 },
    ],
    zones: [
      { arrange: "comparison", nodes: ["cloud", "heavy", "gravity"] },
      { arrange: "row", nodes: ["rain", "snow"] },
    ],
    edges: [],
  });
  assert.ok(scene);

  const stabilized = stabilizeGraphSceneSemantics(scene!);
  assert.equal(stabilized.plannedPattern, "flow");
  assert.deepEqual(stabilized.zones, [{ arrange: "flow", nodes: ["cloud", "heavy", "gravity", "rain", "snow"] }]);
  assert.equal(stabilized.nodes.length, 5, "semantic stabilization keeps every narrated node");
  assert.ok(!graphSceneQualityIssues(stabilized).some((issue) => issue.code === "unbalanced_comparison"));

  const elements = sceneEls(composeSceneGraphPlan({
    title: "Water",
    durationSeconds: 60,
    scenes: [stabilized, { ...stabilized, title: "PRECIPITATION TWO" }, { ...stabilized, title: "PRECIPITATION THREE" }],
  }), "PRECIPITATION");
  assert.equal(elements.filter((element) => element.type === "asset").length, 5);
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 4);
  assert.deepEqual(spatialIssues(elements), []);
});

test("invalid contrasts degrade without changing a real balanced comparison", () => {
  const uneven = sanitizeGraphScene({
    title: "OPTIONS",
    plannedPattern: "comparison",
    beats: [{ narration: "Compare available choices." }],
    nodes: [
      { id: "a", concept: "clock", side: "left" },
      { id: "b", concept: "pencil", side: "left" },
      { id: "c", concept: "rocket", side: "right" },
    ],
    zones: [{ arrange: "comparison", nodes: ["a", "b", "c"] }],
    edges: [],
  });
  assert.ok(uneven);
  const degraded = stabilizeGraphSceneSemantics(uneven!);
  assert.equal(degraded.plannedPattern, "cards");
  assert.equal(degraded.zones[0].arrange, "cards");
  assert.equal(degraded.nodes.length, 3);

  const balanced = sanitizeGraphScene({
    title: "OLD VERSUS NEW",
    plannedPattern: "comparison",
    beats: [{ narration: "Compare the old approach versus the new approach." }],
    nodes: [
      { id: "oldA", concept: "clock", side: "left" },
      { id: "oldB", concept: "pencil", side: "left" },
      { id: "newA", concept: "rocket", side: "right" },
      { id: "newB", concept: "robot", side: "right" },
    ],
    zones: [{ arrange: "comparison", nodes: ["oldA", "oldB", "newA", "newB"] }],
    edges: [],
  });
  assert.ok(balanced);
  assert.equal(stabilizeGraphSceneSemantics(balanced!), balanced, "a true 2-v-2 contrast stays untouched");
});

test("every narrated beat contributes a visible delta", () => {
  const weak = sanitizeGraphScene({
    title: "BUILD",
    beats: [
      { narration: "First the source appears." },
      { narration: "Then it reaches the result." },
      { narration: "Finally the result is verified." },
    ],
    nodes: [
      { id: "source", concept: "input", caption: "SOURCE", beat: 0 },
      { id: "result", concept: "output", caption: "RESULT", beat: 1 },
    ],
    zones: [{ arrange: "flow", nodes: ["source", "result"] }],
    edges: [{ from: "source", to: "result" }],
  });
  assert.ok(weak);
  assert.deepEqual(
    graphSceneQualityIssues(weak!).filter((issue) => issue.code === "beat_without_visual_delta"),
    [{
      code: "beat_without_visual_delta",
      message: "Beat 3 needs a new visible node, value, note, or bullet list timed to that sentence.",
    }],
  );

  const repaired = {
    ...weak!,
    nodes: [
      ...weak!.nodes,
      { id: "check", kind: "icon" as const, concept: "check", caption: "VERIFIED", role: "normal" as const, beat: 2 },
    ],
    zones: [{ arrange: "flow" as const, nodes: ["source", "result", "check"] }],
  };
  assert.equal(
    graphSceneQualityIssues(repaired).some((issue) => issue.code === "beat_without_visual_delta"),
    false,
  );
});

test("explicit node cues become phrase-level reveal steps", () => {
  const scene = sanitizeGraphScene({
    title: "CUES",
    beats: [{ narration: "First the source reaches the result.", cues: ["source", "result"] }],
    nodes: [
      { id: "source", concept: "source", caption: "SOURCE", beat: 0, cue: 0 },
      { id: "result", concept: "result", caption: "RESULT", beat: 0, cue: 1 },
    ],
    zones: [{ arrange: "flow", nodes: ["source", "result"] }],
    edges: [],
  });
  assert.ok(scene);
  const storyboard = composeSceneGraphPlan({
    title: "Cues",
    durationSeconds: 60,
    scenes: [scene!, { ...scene!, title: "CUES TWO" }, { ...scene!, title: "CUES THREE" }],
  });
  const assets = storyboard.scenes[0].beats[0].elements?.filter((element) => element.type === "asset") ?? [];

  assert.deepEqual(assets.map((element) => element.revealStep), [0, 1]);
  assert.deepEqual(storyboard.scenes[0].beats[0].revealCues, ["source", "result"]);
});

// ----- sanitizer -----

test("sanitizer coerces partial/garbage director JSON", () => {
  const raw = {
    title: "x".repeat(200),
    durationSeconds: 9999,
    scenes: [
      {
        title: "  Messy Scene  ",
        beats: [{ narration: "One." }, "Two as a bare string."],
        nodes: [
          { id: "n 1!", kind: "icon", concept: "Rocket!!", caption: "GO", role: "normal", beat: 99 },
          { id: "n2", kind: "note", caption: "just text" },
          { id: "n3", kind: "icon" }, // no concept/caption -> dropped
        ],
        zones: [{ arrange: "nonsense", nodes: ["n1", "n2", "missing"] }],
        edges: [{ from: "n1", to: "n2", kind: "weird" }, { from: "n1", to: "n1" }],
      },
      { title: "S2", beats: [{ narration: "Hi" }], nodes: [{ id: "a", concept: "brain", caption: "A" }], zones: [{ arrange: "row", nodes: ["a"] }] },
      { title: "S3", beats: [{ narration: "Hi" }], nodes: [{ id: "a", concept: "globe", caption: "B" }], zones: [{ arrange: "row", nodes: ["a"] }] },
    ],
  };
  const plan = sanitizeSceneGraphPlan(raw);
  assert.ok(plan, "should sanitize to a usable plan");
  assert.ok(plan!.title.length <= 64);
  assert.ok(plan!.durationSeconds <= 210);
  const s0 = plan!.scenes[0];
  assert.equal(s0.title, "Messy Scene");
  // bare-string beat coerced; node id cleaned ("n 1!" -> "n1"); bad beat clamped.
  const n1 = s0.nodes.find((n) => n.id === "n1");
  assert.ok(n1, "node id should be cleaned to n1");
  assert.ok(n1!.beat <= s0.beats.length - 1, "beat clamped into range");
  assert.equal(n1!.concept, "Rocket"); // punctuation stripped
  // arrange "nonsense" -> "row"; missing/dropped node ids excluded.
  assert.equal(s0.zones[0].arrange, "row");
  assert.ok(s0.zones[0].nodes.every((id) => id === "n1" || id === "n2"));
  // self-edge and unknown ids dropped; weird kind -> arrow.
  assert.ok(s0.edges.every((e) => e.from !== e.to));
  // composes cleanly end to end.
  composeSceneGraphPlan(plan!);
});

test("named patterns: comparison/fanout/convergence/loopback render correctly", () => {
  const plan: SceneGraphPlan = {
    title: "Patterns",
    durationSeconds: 90,
    scenes: [
      {
        title: "COMPARISON",
        beats: [{ narration: "Old vs new." }],
        nodes: [
          { id: "l1", kind: "icon", concept: "snail", caption: "OLD", side: "left", role: "normal", beat: 0 },
          { id: "r1", kind: "icon", concept: "rocket", caption: "NEW", side: "right", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "comparison", nodes: ["l1", "r1"] }],
        edges: [],
      },
      {
        title: "FAN OUT",
        beats: [{ narration: "One source, many outputs." }],
        nodes: [
          { id: "s", kind: "icon", concept: "server", caption: "SOURCE", role: "normal", beat: 0 },
          { id: "a", kind: "icon", concept: "phone", caption: "A", role: "normal", beat: 0 },
          { id: "b", kind: "icon", concept: "laptop", caption: "B", role: "normal", beat: 0 },
          { id: "c", kind: "icon", concept: "tablet", caption: "C", role: "normal", beat: 0 },
          { id: "d", kind: "icon", concept: "watch", caption: "D", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "fanout", nodes: ["s", "a", "b", "c", "d"] }],
        edges: [],
      },
      {
        title: "CONVERGENCE",
        beats: [{ narration: "Many inputs, one result." }],
        nodes: [
          { id: "i1", kind: "icon", concept: "house", caption: "FAMILY", role: "normal", beat: 0 },
          { id: "i2", kind: "icon", concept: "people", caption: "FRIENDS", role: "normal", beat: 0 },
          { id: "i3", kind: "icon", concept: "globe", caption: "WORLD", role: "normal", beat: 0 },
          { id: "out", kind: "icon", concept: "person", caption: "YOU", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "convergence", nodes: ["i1", "i2", "i3", "out"] }],
        edges: [],
      },
      {
        title: "LOOPBACK",
        beats: [{ narration: "It cycles." }],
        nodes: [
          { id: "g", kind: "icon", concept: "warning", caption: "GUESS", role: "normal", beat: 0 },
          { id: "m", kind: "icon", concept: "ruler", caption: "MEASURE", role: "normal", beat: 0 },
          { id: "u", kind: "icon", concept: "gear", caption: "UPDATE", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "loopback", nodes: ["g", "m", "u"] }],
        edges: [],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan); // validateStoryboard throws on any error

  const els = (title: string) => sb.scenes.find((s) => s.title === title)!.beats.flatMap((b) => b.elements ?? []);

  // comparison: a divider line + left icon x < right icon x.
  const cmp = els("COMPARISON");
  assert.ok(cmp.some((e) => e.type === "line" && e.id.includes("_div")), "comparison needs a divider");
  const leftX = cmp.find((e) => e.type === "asset" && e.assetKey === "snail")!.x;
  const rightX = cmp.find((e) => e.type === "asset" && e.assetKey === "rocket")!.x;
  assert.ok(leftX < rightX, "left-side node should sit left of right-side node");

  // Dense fanout: four arrows and a staggered two-column target matrix. The
  // stagger keeps far-column arrows from routing around same-row icons.
  const fan = els("FAN OUT");
  assert.equal(fan.filter((e) => e.type === "arrow").length, 4, "fanout: source -> 4 targets");
  const fanTargets = fan.filter((e) => e.type === "asset" && e.layoutNodeId !== "s");
  assert.equal(new Set(fanTargets.map((e) => e.x)).size, 2, "targets use two columns");
  assert.equal(new Set(fanTargets.map((e) => e.y)).size, 4, "targets use staggered vertical lanes");
  assert.equal(
    fan.filter((e) => e.type === "line" && e.layoutRole === "connector").length,
    0,
    "a four-target fanout should not need perimeter doglegs",
  );

  // convergence: 3 arrows into the target.
  const conv = els("CONVERGENCE");
  assert.equal(conv.filter((e) => e.type === "arrow").length, 3, "convergence: 3 sources -> target");

  // loopback: 2 sequence arrows + a loop-back (which ends in an arrow segment).
  const loop = els("LOOPBACK");
  assert.ok(loop.filter((e) => e.type === "arrow").length >= 3, "loopback: sequence arrows + loop arrow");
  assert.ok(loop.some((e) => e.type === "text" && (e.text ?? "").includes("REPEAT")), "loopback shows REPEAT");
});

test("a six-node radial keeps large readable spokes and routes cross-spoke facts outside", () => {
  const nodes = [
    { id: "sun", kind: "icon" as const, concept: "sun", caption: "THE SUN", role: "primary" as const, beat: 0 },
    { id: "cycle", kind: "icon" as const, concept: "cycle", caption: "WATER CYCLE", role: "normal" as const, beat: 0 },
    { id: "heat", kind: "icon" as const, concept: "heat", caption: "SOLAR HEAT", role: "normal" as const, beat: 0 },
    { id: "ocean", kind: "icon" as const, concept: "waves", caption: "LIQUID OCEAN", role: "normal" as const, beat: 0 },
    { id: "energy", kind: "icon" as const, concept: "energy", caption: "HEAT ENERGY", role: "supporting" as const, beat: 0 },
    { id: "percent", kind: "value" as const, concept: "water", caption: "IN OCEANS", value: "97%", role: "primary" as const, beat: 0 },
  ];
  const elements = composeSceneGraphPlan({
    title: "WATER",
    durationSeconds: 30,
    scenes: [{
      title: "THE SOLAR ENGINE",
      density: "balanced",
      beats: [{ narration: "The sun powers the water cycle and oceans hold most water." }],
      nodes,
      zones: [{ arrange: "radial", nodes: nodes.map((node) => node.id) }],
      edges: [
        { from: "sun", to: "heat", kind: "arrow", label: "RADIATES" },
        { from: "ocean", to: "percent", kind: "arrow", label: "HOLDS" },
      ],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const assets = elements.filter((element) => element.type === "asset");
  assert.ok(assets.every((element) => (element.width ?? 0) >= 135));
  const terminalArrows = elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector");
  assert.equal(terminalArrows.filter((element) => element.connectorFrom === "sun" && element.connectorTo === "heat").length, 1);
  assert.equal(terminalArrows.filter((element) => element.connectorFrom === "ocean" && element.connectorTo === "percent").length, 1);
  assert.deepEqual(spatialIssues(elements), []);
});

test("dense fanout and convergence keep every relationship clear", () => {
  for (const arrange of ["fanout", "convergence"] as const) {
    for (const count of [5, 6, 7, 8]) {
      const nodes = Array.from({ length: count }, (_, index) => ({
        id: `n${index}`,
        kind: "icon" as const,
        concept: `concept${index}`,
        caption: `LONG NODE ${index}`,
        role: "normal" as const,
        beat: 0,
      }));
      const plan: SceneGraphPlan = {
        title: "RELATIONSHIPS",
        durationSeconds: 30,
        scenes: [{
          title: arrange.toUpperCase(),
          beats: [{ narration: "One side connects to every node on the other." }],
          nodes,
          zones: [{ arrange, nodes: nodes.map((node) => node.id) }],
          edges: [],
        }],
      };
      const elements = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
      const arrows = elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector");
      assert.equal(arrows.length, count - 1, `${arrange}/${count} retains every arrow`);
      const target = `n${count - 1}`;
      const expected = arrange === "fanout"
        ? nodes.slice(1).map((node) => `n0->${node.id}`)
        : nodes.slice(0, -1).map((node) => `${node.id}->${target}`);
      assert.deepEqual(
        arrows.map((arrow) => `${arrow.connectorFrom}->${arrow.connectorTo}`).sort(),
        expected.sort(),
      );
      assert.deepEqual(
        spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"),
        [],
        `${arrange}/${count} routes clear of its captions`,
      );
    }
  }
});

test("a multi-step fanout keeps explicit branches instead of transitive root routes", () => {
  const scene = sanitizeGraphScene({
    title: "RUNOFF AND INFILTRATION",
    plannedPattern: "fanout",
    beats: [{ narration: "Water follows two multi-step paths and eventually returns to the ocean." }],
    nodes: ["water", "runoff", "river", "infiltration", "soil", "ocean"].map((id) => ({
      id,
      concept: id,
      caption: id,
    })),
    zones: [{ arrange: "fanout", nodes: ["water", "runoff", "river", "infiltration", "soil", "ocean"] }],
    edges: [
      { from: "water", to: "runoff" },
      { from: "runoff", to: "river" },
      { from: "water", to: "infiltration" },
      { from: "infiltration", to: "soil" },
      { from: "soil", to: "ocean" },
    ],
  });
  assert.ok(scene);
  assert.equal(scene!.edges.length, 5, "the sanitizer retains the fifth semantic edge");
  const elements = composeSceneGraphPlan({ title: "WATER", durationSeconds: 30, scenes: [scene!] })
    .scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const pairs = elements
    .filter((element) => element.type === "arrow" && element.layoutRole === "connector")
    .map((element) => `${element.connectorFrom}->${element.connectorTo}`)
    .sort();
  assert.deepEqual(pairs, [
    "infiltration->soil",
    "runoff->river",
    "soil->ocean",
    "water->infiltration",
    "water->runoff",
  ]);
  assert.deepEqual(spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"), []);
});

test("fanout never adds an arrow opposite an explicit reverse relation", () => {
  const scene = sanitizeGraphScene({
    title: "COLLECTION",
    plannedPattern: "fanout",
    beats: [{ narration: "Gravity pulls fallen water down, then it follows surface and ground paths." }],
    nodes: ["water", "gravity", "runoff", "ground"].map((id) => ({ id, concept: id, caption: id })),
    zones: [{ arrange: "fanout", nodes: ["water", "gravity", "runoff", "ground"] }],
    edges: [{ from: "gravity", to: "water", label: "PULLS DOWN" }],
  });
  assert.ok(scene);
  const elements = composeSceneGraphPlan({ title: "WATER", durationSeconds: 30, scenes: [scene!] })
    .scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const pairs = elements
    .filter((element) => element.type === "arrow" && element.layoutRole === "connector")
    .map((element) => `${element.connectorFrom}->${element.connectorTo}`)
    .sort();
  assert.deepEqual(pairs, ["gravity->water", "water->ground", "water->runoff"]);
  assert.ok(!pairs.includes("water->gravity"));
  assert.deepEqual(spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"), []);
});

test("a six-step flow uses a readable two-row snake", () => {
  const nodes = Array.from({ length: 6 }, (_, index) => ({
    id: `n${index}`,
    kind: "icon" as const,
    concept: ["sun", "water", "leaf", "cloud", "rain", "ocean"][index],
    caption: `STEP ${index + 1}`,
    role: "normal" as const,
    beat: 0,
  }));
  const plan: SceneGraphPlan = {
    title: "PROCESS",
    durationSeconds: 40,
    scenes: [{
      title: "SIX STEPS",
      beats: [{ narration: "First one, next two, then three, four, five, and finally six." }],
      nodes,
      zones: [{ arrange: "flow", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  };

  const elements = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const icons = elements.filter((element) => element.type === "asset");
  assert.equal(new Set(icons.map((icon) => icon.y)).size, 2, "the sequence uses two rows");
  assert.equal(
    elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length,
    5,
    "every consecutive step remains connected",
  );
  assert.deepEqual(
    spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"),
    [],
  );
});

test("a five-step flow stays in one large board-filling row", () => {
  const nodes = Array.from({ length: 5 }, (_, index) => ({
    id: `f${index}`,
    kind: "icon" as const,
    concept: `step${index}`,
    caption: `STEP ${index + 1}`,
    role: "normal" as const,
    beat: 0,
  }));
  const elements = composeSceneGraphPlan({
    title: "PROCESS",
    durationSeconds: 30,
    scenes: [{
      title: "FIVE STEPS",
      beats: [{ narration: "Five steps happen in order." }],
      nodes,
      zones: [{ arrange: "flow", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const icons = elements.filter((element) => element.type === "asset");
  assert.equal(new Set(icons.map((icon) => icon.y)).size, 1);
  // The final collision pass may trim a few pixels to preserve the caption
  // gutter, but five steps must remain substantially larger than the old
  // compact-row treatment.
  assert.ok(icons.every((icon) => (icon.width ?? 0) >= 190));
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 4);
  assert.deepEqual(spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"), []);
});

test("a dense four-step flow still uses presentation-scale peers", () => {
  const nodes = Array.from({ length: 4 }, (_, index) => ({
    id: `d${index}`,
    kind: "icon" as const,
    concept: `phase${index}`,
    caption: `PHASE ${index + 1}`,
    role: "normal" as const,
    beat: 0,
  }));
  const elements = composeSceneGraphPlan({
    title: "PROCESS",
    durationSeconds: 30,
    scenes: [{
      title: "FOUR PHASES",
      density: "dense",
      beats: [{ narration: "Four phases happen in order." }],
      nodes,
      zones: [{ arrange: "flow", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  assert.ok(elements.filter((element) => element.type === "asset").every((element) => (element.width ?? 0) >= 200));
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 3);
  assert.deepEqual(spatialIssues(elements), []);
});

test("a six-step ladder becomes a connected two-row ascending snake", () => {
  const nodes = Array.from({ length: 6 }, (_, index) => ({
    id: `l${index}`,
    kind: "icon" as const,
    concept: `level${index}`,
    caption: `LEVEL ${index + 1}`,
    role: "normal" as const,
    beat: 0,
  }));
  const plan: SceneGraphPlan = {
    title: "LEVELS",
    durationSeconds: 30,
    scenes: [{
      title: "SIX LEVELS",
      beats: [{ narration: "The six levels rise in order." }],
      nodes,
      zones: [{ arrange: "ladder", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  };
  const elements = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const icons = nodes.map((node) => elements.find((element) => element.type === "asset" && element.layoutNodeId === node.id)!);
  assert.equal(new Set(icons.map((icon) => icon.y)).size, 2);
  assert.ok(icons[0].x < icons[1].x && icons[1].x < icons[2].x, "top row reads left to right");
  assert.ok(icons[3].x > icons[4].x && icons[4].x > icons[5].x, "bottom row snakes right to left");
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 5);
  assert.deepEqual(spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"), []);
});

test("a five-step ladder fills the board and keeps every diagonal arrow", () => {
  const nodes = Array.from({ length: 5 }, (_, index) => ({
    id: `l${index}`,
    kind: "icon" as const,
    concept: `level${index}`,
    caption: `LEVEL ${index + 1}`,
    role: "normal" as const,
    beat: 0,
  }));
  const elements = composeSceneGraphPlan({
    title: "LEVELS",
    durationSeconds: 30,
    scenes: [{
      title: "FIVE LEVELS",
      density: "balanced",
      beats: [{ narration: "Five levels rise in order." }],
      nodes,
      zones: [{ arrange: "ladder", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  assert.ok(elements.filter((element) => element.type === "asset").every((element) => (element.width ?? 0) >= 190));
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 4);
  assert.deepEqual(spatialIssues(elements), []);
});

test("text de-overlap separates colliding connector labels", () => {
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "COLLIDE",
        beats: [{ narration: "a to b twice." }],
        nodes: [
          { id: "a", kind: "icon", concept: "rocket", caption: "A", role: "normal", beat: 0 },
          { id: "b", kind: "icon", concept: "brain", caption: "B", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "row", nodes: ["a", "b"] }],
        // two edges between the same pair -> both labels want the same midpoint.
        edges: [
          { from: "a", to: "b", kind: "arrow", label: "ALPHA" },
          { from: "a", to: "b", kind: "arrow", label: "BETA" },
        ],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const els = sb.scenes[0].beats.flatMap((b) => b.elements ?? []);
  const alpha = els.find((e) => e.type === "text" && e.text === "ALPHA")!;
  const beta = els.find((e) => e.type === "text" && e.text === "BETA")!;
  assert.ok(alpha && beta, "both labels present");
  assert.ok(Math.abs(alpha.y - beta.y) >= 22, `labels must be separated vertically, got dy=${Math.abs(alpha.y - beta.y)}`);
});

test("connector labels never overlap icon captions", () => {
  // Reproduces "THE MIDNIGHT PANIC": a top flow + a node below with a labelled
  // edge whose label could land on a flow caption.
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "PANIC",
        beats: [{ narration: "a." }, { narration: "b." }],
        nodes: [
          { id: "t", kind: "icon", concept: "clock", caption: "2 AM", role: "normal", beat: 0 },
          { id: "h", kind: "icon", concept: "warning", caption: "HIJACKED", role: "normal", beat: 0 },
          { id: "c", kind: "icon", concept: "wheel", caption: "THE CONTROL", role: "normal", beat: 0 },
          { id: "a", kind: "icon", concept: "astronaut", caption: "ASTRONAUT", role: "normal", beat: 1 },
        ],
        zones: [
          { arrange: "flow", nodes: ["t", "h", "c"] },
          { arrange: "row", nodes: ["a"] },
        ],
        edges: [{ from: "a", to: "c", kind: "arrow", label: "STEER" }],
      },
    ],
  };
  const els = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((b) => b.elements ?? []);
  const capBoxes = els
    .filter((e) => (e.type === "asset" || e.type === "logo") && e.label && e.width && e.height)
    .map((e) => {
      const w = (e.label as string).length * 26 * 0.6 + 10;
      return { x: e.x + (e.width ?? 0) / 2 - w / 2, y: e.y + (e.height ?? 0) + 4, w, h: 32 };
    });
  const overlap = (a: any, b: any) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  for (const t of els.filter((e) => e.type === "text")) {
    const tw = (t.text ?? "").length * 24 * 0.6 + 10;
    const tb = { x: t.x - tw / 2, y: t.y - 24, w: tw, h: 30 };
    for (const cb of capBoxes) {
      assert.ok(!overlap(tb, cb), `text "${t.text}" overlaps an icon caption`);
    }
  }
});

test("comparison drops arrows that cross the divider", () => {
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "CONTRAST",
        beats: [{ narration: "left vs right." }],
        nodes: [
          { id: "l", kind: "icon", concept: "snail", caption: "OLD", side: "left", role: "normal", beat: 0 },
          { id: "r", kind: "icon", concept: "rocket", caption: "NEW", side: "right", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "comparison", nodes: ["l", "r"] }],
        edges: [{ from: "l", to: "r", kind: "arrow", label: "BECOMES" }],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const els = sb.scenes[0].beats.flatMap((b) => b.elements ?? []);
  // The cross-divider edge (el_s1_e0...) must be dropped; only the divider line remains.
  assert.ok(!els.some((e) => e.id.startsWith("el_s1_e0")), "cross-divider edge should be dropped");
  assert.ok(!els.some((e) => e.type === "text" && e.text === "BECOMES"), "its label should be gone too");
  assert.ok(els.some((e) => e.type === "line" && e.id.includes("_div")), "divider still present");
});

test("an edge declared on top of a pattern connector is drawn once, by the declaration", () => {
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "FLOW",
        beats: [{ narration: "a." }, { narration: "b." }, { narration: "c." }],
        nodes: [
          { id: "a", kind: "icon", concept: "wallet", caption: "A", role: "normal", beat: 0 },
          { id: "b", kind: "icon", concept: "database", caption: "B", role: "normal", beat: 1 },
          { id: "c", kind: "icon", concept: "lock", caption: "C", role: "normal", beat: 2 },
        ],
        zones: [{ arrange: "flow", nodes: ["a", "b", "c"] }],
        edges: [
          { from: "a", to: "b", kind: "arrow" },
          { from: "b", to: "c", kind: "arrow" },
        ],
      },
    ],
  };
  const els = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((b) => b.elements ?? []);
  assert.equal(els.filter((e) => e.type === "arrow").length, 2, "flow should draw each connector once");
  // The declaration is the side that can carry a label and a tone, so it is the
  // one that survives — the pattern's implied connector stands down.
  assert.equal(
    els.filter((e) => e.type === "arrow" && e.id.startsWith("el_s1_e")).length,
    2,
    "the declared edges are the ones drawn",
  );
});

test("convergence side labels keep arrows clear of vertical source assets", () => {
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "CROWD",
        beats: [{ narration: "many inputs become one result." }],
        nodes: [
          { id: "earth", kind: "icon", concept: "network", caption: "EARTH COMPUTERS", role: "normal", beat: 0 },
          { id: "light", kind: "icon", concept: "lightbulb", caption: "TOTAL EXPOSURE", role: "normal", beat: 0 },
          { id: "math", kind: "icon", concept: "shield", caption: "MATHEMATICS", role: "normal", beat: 0 },
          { id: "trust", kind: "icon", concept: "gear", caption: "TRUST ENGINE", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "convergence", nodes: ["earth", "light", "math", "trust"] }],
        edges: [],
      },
    ],
  };
  const els = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((b) => b.elements ?? []);
  const sourceAssets = ["earth", "light", "math"].map((id) => els.find((e) => e.id === `el_s1_${id}`)!);
  const target = els.find((e) => e.id === "el_s1_trust")!;
  const sourceLabels = ["earth", "light", "math"].map((id) => els.find((e) => e.id === `el_s1_${id}_c`)!);
  assert.ok(sourceAssets.every((e) => e.type === "asset" && !e.label), "vertical source labels should be separate side text");
  sourceLabels.forEach((label, i) => {
    assert.ok(label.type === "text" && label.x < sourceAssets[i].x, "source caption should sit left of its icon");
  });
  const arrows = els.filter((e) => e.type === "arrow");
  assert.equal(arrows.length, 3, "convergence should still draw three arrows");
  arrows.forEach((arrow, i) => {
    const source = sourceAssets[i];
    // Horizontal projection of a DIAGONAL arrow (it's >= CONNECTOR_CLEARANCE clear
    // along its own direction, which is what actually prevents overlap).
    assert.ok(arrow.x - (source.x + (source.width ?? 0)) >= 12, "arrow should leave a clear gap after the source asset");
    assert.ok(target.x - (arrow.x2 ?? 0) >= 12, "arrow should stop before the target asset");
  });
});

test("a lone node is centred (never stranded)", () => {
  const plan: SceneGraphPlan = {
    title: "T",
    durationSeconds: 90,
    scenes: [
      {
        title: "SOLO",
        beats: [{ narration: "one thing." }],
        nodes: [{ id: "n", kind: "icon", concept: "brain", caption: "IDEA", role: "hero", beat: 0 }],
        zones: [{ arrange: "row", nodes: ["n"] }],
        edges: [],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const icon = sb.scenes[0].beats.flatMap((b) => b.elements ?? []).find((e) => e.type === "asset")!;
  const cx = icon.x + (icon.width ?? 0) / 2;
  assert.ok(Math.abs(cx - 600) < 2, `lone node should be horizontally centred, got cx=${cx}`);
});

test("sanitizer keeps named patterns + node.side", () => {
  const plan = sanitizeSceneGraphPlan({
    title: "T",
    durationSeconds: 90,
    scenes: Array.from({ length: 3 }, (_, i) => ({
      title: `S${i}`,
      beats: [{ narration: "hi" }],
      nodes: [
        { id: "a", concept: "snail", caption: "A", side: "left" },
        { id: "b", concept: "rocket", caption: "B", side: "right" },
      ],
      zones: [{ arrange: "comparison", nodes: ["a", "b"] }],
    })),
  })!;
  assert.equal(plan.scenes[0].zones[0].arrange, "comparison");
  assert.equal(plan.scenes[0].nodes[0].side, "left");
});

test("sanitizer rejects fewer than 3 scenes", () => {
  assert.equal(sanitizeSceneGraphPlan({ scenes: [] }), null);
  assert.equal(sanitizeSceneGraphPlan("nope"), null);
});

test("orphan nodes (not in any zone) are placed, not dropped", () => {
  const raw = {
    title: "T",
    durationSeconds: 90,
    scenes: Array.from({ length: 3 }, (_, i) => ({
      title: `S${i}`,
      beats: [{ narration: "hi" }],
      nodes: [
        { id: "a", concept: "brain", caption: "A" },
        { id: "b", concept: "globe", caption: "B" },
      ],
      zones: [{ arrange: "row", nodes: ["a"] }], // b is orphaned
    })),
  };
  const plan = sanitizeSceneGraphPlan(raw)!;
  const referenced = new Set(plan.scenes[0].zones.flatMap((z) => z.nodes));
  assert.ok(referenced.has("b"), "orphan node b should be retained");
  assert.equal(plan.scenes[0].zones.length, 1, "an omitted id should join the main visual sentence");
  assert.deepEqual(plan.scenes[0].zones[0].nodes, ["a", "b"]);
});

test("sanitizer merges split zones into the authoritative visual sentence", () => {
  const scene = sanitizeGraphScene({
    title: "PRECIPITATION",
    plannedPattern: "grid",
    beats: [{ narration: "Rain, snow, sleet, and hail fall from clouds." }],
    nodes: [
      { id: "rain", concept: "rain", caption: "RAIN" },
      { id: "snow", concept: "snowflake", caption: "SNOW" },
      { id: "sleet", concept: "ice", caption: "SLEET" },
      { id: "hail", concept: "hail", caption: "HAIL" },
    ],
    zones: [
      { arrange: "hero", nodes: ["rain"] },
      { arrange: "row", nodes: ["snow", "sleet"] },
      { arrange: "column", nodes: ["hail"] },
    ],
  });

  assert.ok(scene);
  assert.deepEqual(scene!.zones, [{ arrange: "grid", nodes: ["rain", "snow", "sleet", "hail"] }]);
});

test("authoritative sentences never retain invisible overflow nodes", () => {
  const scene = sanitizeGraphScene({
    title: "TEN FACTS",
    plannedPattern: "grid",
    beats: Array.from({ length: 8 }, (_, index) => ({ narration: `Fact ${index}.` })),
    nodes: Array.from({ length: 10 }, (_, index) => ({
      id: `n${index}`,
      concept: `concept${index}`,
      caption: `NODE ${index}`,
      beat: index % 8,
    })),
    zones: [
      { arrange: "row", nodes: ["n0", "n1", "n2", "n3", "n4"] },
      { arrange: "column", nodes: ["n5", "n6", "n7", "n8", "n9"] },
    ],
  });
  assert.ok(scene);
  assert.equal(scene!.zones.length, 1);
  assert.equal(scene!.nodes.length, 8);
  const memberships = new Map<string, number>();
  for (const id of scene!.zones.flatMap((zone) => zone.nodes)) memberships.set(id, (memberships.get(id) ?? 0) + 1);
  assert.ok(scene!.nodes.every((node) => memberships.get(node.id) === 1));
  assert.deepEqual(new Set(scene!.nodes.map((node) => node.beat)), new Set([0, 1, 2, 3, 4, 5, 6, 7]));
});

test("a two-stage branch compacts into one readable topology", () => {
  for (const density of ["dense", "balanced", "focused"] as const) {
    const scene = sanitizeGraphScene({
      title: "FALLING PRECIPITATION",
      density,
      plannedPattern: "branch",
      beats: [{ narration: "Cloud droplets grow heavy, fall, and temperature decides rain or frozen water." }],
      nodes: ["cloud", "heavy", "falling", "temperature", "rain", "frozen"].map((id) => ({
        id,
        concept: id,
        caption: id,
      })),
      zones: [
        { arrange: "branch", nodes: ["cloud", "heavy"] },
        { arrange: "branch", nodes: ["falling", "temperature", "rain", "frozen"] },
      ],
      edges: [
        { from: "cloud", to: "heavy" },
        { from: "heavy", to: "falling" },
        { from: "temperature", to: "rain" },
        { from: "temperature", to: "frozen" },
      ],
    });
    assert.ok(scene);
    assert.deepEqual(scene!.zones, [{
      arrange: "branch",
      nodes: ["cloud", "heavy", "falling", "temperature", "rain", "frozen"],
    }]);
    assert.deepEqual(
      scene!.edges.map((edge) => `${edge.from}->${edge.to}`).sort(),
      ["cloud->heavy", "falling->temperature", "heavy->falling", "temperature->frozen", "temperature->rain"].sort(),
    );
    const elements = composeSceneGraphPlan({ title: "WATER", durationSeconds: 30, scenes: [scene!] })
      .scenes[0].beats.flatMap((beat) => beat.elements ?? []);
    assert.equal(
      elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length,
      5,
      `${density} keeps every relationship`,
    );
    assert.ok(elements.filter((element) => element.type === "asset").every((element) => (element.width ?? 0) >= 148));
    assert.deepEqual(spatialIssues(elements), [], `${density} branch has no unresolved spatial issue`);
  }
});

test("long branch prefixes never lose semantic connectors", () => {
  for (const count of [7, 8]) {
    const decisionIndex = count - 3;
    const nodes = Array.from({ length: count }, (_, index) => ({
      id: `n${index}`,
      concept: `concept${index}`,
      caption: `NODE ${index}`,
    }));
    const edges = Array.from({ length: decisionIndex }, (_, index) => ({
      from: `n${index}`,
      to: `n${index + 1}`,
    }));
    edges.push(
      { from: `n${decisionIndex}`, to: `n${decisionIndex + 1}` },
      { from: `n${decisionIndex}`, to: `n${decisionIndex + 2}` },
    );
    const scene = sanitizeGraphScene({
      title: "LONG BRANCH",
      density: "focused",
      plannedPattern: "branch",
      beats: [{ narration: "A long process reaches one decision and then splits." }],
      nodes,
      zones: [{ arrange: "branch", nodes: nodes.map((node) => node.id) }],
      edges,
    });
    assert.ok(scene);
    assert.equal(scene!.edges.length, count - 1, "a complete declared tree does not gain inferred shortcuts");
    const elements = composeSceneGraphPlan({ title: "TREE", durationSeconds: 30, scenes: [scene!] })
      .scenes[0].beats.flatMap((beat) => beat.elements ?? []);
    assert.equal(
      elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length,
      count - 1,
      `${count}-node branch keeps every declared relationship`,
    );
    assert.deepEqual(spatialIssues(elements), []);
  }
});

test("value-heavy comparisons keep presentation-scale icons", () => {
  const nodes = [
    { id: "earth", kind: "icon" as const, concept: "globe", caption: "EARTHS WATER", role: "normal" as const, beat: 0 },
    { id: "salt", kind: "value" as const, concept: "ocean", caption: "SALTY WATER", value: "97%", role: "primary" as const, beat: 0 },
    { id: "liquid", kind: "icon" as const, concept: "waves", caption: "LIQUID OCEANS", role: "normal" as const, beat: 0 },
    { id: "total", kind: "value" as const, concept: "droplet", caption: "TOTAL GALLONS", value: "326M TRILLION", role: "primary" as const, beat: 0 },
    { id: "fresh", kind: "value" as const, concept: "river", caption: "FRESH WATER", value: "3%", role: "primary" as const, beat: 0 },
    { id: "ice", kind: "icon" as const, concept: "glacier", caption: "SOLID GLACIERS", role: "normal" as const, beat: 0 },
  ];
  const elements = composeSceneGraphPlan({
    title: "WATER",
    durationSeconds: 30,
    scenes: [{
      title: "THE GLOBAL RESERVOIR",
      density: "focused",
      beats: [{ narration: "Most of Earth's water is salty, while only a small share is fresh." }],
      nodes,
      zones: [{ arrange: "comparison", nodes: nodes.map((node) => node.id) }],
      edges: [],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const assets = elements.filter((element) => element.type === "asset");
  assert.equal(assets.length, 6);
  assert.ok(assets.every((element) => (element.width ?? 0) >= 135));
  assert.deepEqual(spatialIssues(elements), []);
});

test("cycle points use the width of a 16:9 whiteboard instead of a portrait ring", () => {
  const cycleScene = {
    title: "WIDE CYCLE",
    beats: [
      { narration: "First." },
      { narration: "Second." },
      { narration: "Third." },
      { narration: "Fourth." },
      { narration: "Fifth." },
    ],
    nodes: ["a", "b", "c", "d", "e"].map((id, beat) => ({
      id,
      concept: ["calendar", "coin", "wallet", "check", "cloud"][beat],
      caption: id.toUpperCase(),
      beat,
    })),
    zones: [{ arrange: "cycle", nodes: ["a", "b", "c", "d", "e"] }],
    edges: [],
  };
  const plan = sanitizeSceneGraphPlan({
    title: "Cycle",
    durationSeconds: 60,
    scenes: [cycleScene, { ...cycleScene, title: "TWO" }, { ...cycleScene, title: "THREE" }],
  });
  assert.ok(plan);
  const storyboard = composeSceneGraphPlan(plan!);
  const assets = storyboard.scenes[0].beats
    .flatMap((beat) => beat.elements ?? [])
    .filter((element) => element.type === "asset");
  const centers = assets.map((element) => ({
    x: element.x + (element.width ?? 0) / 2,
    y: element.y + (element.height ?? 0) / 2,
  }));
  const spanX = Math.max(...centers.map((point) => point.x)) - Math.min(...centers.map((point) => point.x));
  const spanY = Math.max(...centers.map((point) => point.y)) - Math.min(...centers.map((point) => point.y));
  assert.ok(spanX > spanY * 1.7, `expected a wide cycle, got ${spanX.toFixed(1)}x${spanY.toFixed(1)}`);
  const connectors = storyboard.scenes[0].beats
    .flatMap((beat) => beat.elements ?? [])
    .filter((element) => element.layoutRole === "connector" && element.type === "arrow");
  assert.equal(connectors.length, 5, "every cycle step connects to the next, including the closing edge");
  assert.deepEqual(
    connectors.map((connector) => `${connector.connectorFrom}->${connector.connectorTo}`).sort(),
    ["a->b", "b->c", "c->d", "d->e", "e->a"].sort(),
  );
  assert.deepEqual(spatialIssues(storyboard.scenes[0].beats.flatMap((beat) => beat.elements ?? [])).filter(
    (issue) => issue.code === "connector_obstruction",
  ), []);
});

test("cycle context sits in the center while declared step links remain complete", () => {
  for (const hubRole of ["normal", "primary"] as const) {
    const plan: SceneGraphPlan = {
      title: "WATER",
      durationSeconds: 30,
      scenes: [{
        title: "THE WATER CYCLE",
        beats: [{ narration: "The four steps repeat around one water cycle." }],
        nodes: [
          { id: "hub", kind: "icon", concept: "droplet", caption: "WATER CYCLE", role: hubRole, beat: 0 },
          { id: "evap", kind: "icon", concept: "sun", caption: "EVAPORATION", role: "normal", beat: 0 },
          { id: "cond", kind: "icon", concept: "cloud", caption: "CONDENSATION", role: "normal", beat: 0 },
          { id: "rain", kind: "icon", concept: "rain", caption: "PRECIPITATION", role: "normal", beat: 0 },
          { id: "collect", kind: "icon", concept: "ocean", caption: "COLLECTION", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "cycle", nodes: ["hub", "evap", "cond", "rain", "collect"] }],
        edges: [
          { from: "evap", to: "cond", kind: "arrow" },
          { from: "cond", to: "rain", kind: "arrow" },
          { from: "rain", to: "collect", kind: "arrow" },
          { from: "collect", to: "evap", kind: "arrow" },
        ],
      }],
    };
    const elements = composeSceneGraphPlan(plan).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
    const hub = elements.find((element) => element.type === "asset" && element.layoutNodeId === "hub")!;
    assert.ok(Math.abs(hub.x + (hub.width ?? 0) / 2 - 600) <= 1);
    const arrows = elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector");
    assert.deepEqual(
      arrows.map((arrow) => `${arrow.connectorFrom}->${arrow.connectorTo}`).sort(),
      ["collect->evap", "cond->rain", "evap->cond", "rain->collect"].sort(),
    );
    assert.ok(arrows.every((arrow) => arrow.connectorFrom !== "hub" && arrow.connectorTo !== "hub"));
    assert.deepEqual(spatialIssues(elements), [], `${hubRole} hub has no unresolved spatial issue`);
  }
});

test("a retained cycle-hub caption preserves large readable ring icons", () => {
  for (const density of ["dense", "balanced", "focused"] as const) {
    const nodes = [
      { id: "hub", kind: "icon" as const, concept: "droplet", caption: "ENDLESS CYCLE", role: "primary" as const, beat: 0 },
      ...["evaporation", "condensation", "precipitation", "collection"].map((caption, index) => ({
        id: `step${index}`,
        kind: "icon" as const,
        concept: caption,
        caption,
        role: "normal" as const,
        beat: 0,
      })),
    ];
    const elements = composeSceneGraphPlan({
      title: "WATER",
      durationSeconds: 30,
      scenes: [{
        title: "REPEATING WATER",
        density,
        beats: [{ narration: "The cycle repeats." }],
        nodes,
        zones: [{ arrange: "cycle", nodes: nodes.map((node) => node.id) }],
        edges: [],
      }],
    }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
    const ring = elements.filter((element) => element.type === "asset" && element.layoutNodeId !== "hub");
    assert.ok(ring.every((element) => (element.width ?? 0) >= 150), `${density} ring remains presentation-scale`);
    assert.deepEqual(spatialIssues(elements), []);
  }
});

test("cycle hub and factual note form one center lockup, not extra process steps", () => {
  const nodes = [
    { id: "hub", kind: "icon" as const, concept: "droplet", caption: "WATER CYCLE", role: "supporting" as const, beat: 0 },
    ...["evaporation", "condensation", "precipitation", "collection"].map((caption, index) => ({
      id: `step${index}`,
      kind: "icon" as const,
      concept: caption,
      caption,
      role: "supporting" as const,
      beat: 0,
    })),
    { id: "note", kind: "note" as const, caption: "INFINITE LOOP", role: "normal" as const, beat: 0 },
  ];
  const elements = composeSceneGraphPlan({
    title: "WATER",
    durationSeconds: 30,
    scenes: [{
      title: "THE ENDLESS LOOP",
      density: "balanced",
      beats: [{ narration: "The four steps form an infinite loop." }],
      nodes,
      zones: [{ arrange: "cycle", nodes: nodes.map((node) => node.id) }],
      edges: [{ from: "step3", to: "step0", kind: "loop", label: "FLOWS BACK" }],
    }],
  }).scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const arrows = elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector");
  assert.equal(arrows.length, 4);
  assert.ok(
    arrows.every((arrow) => !arrow.id.includes("_route")),
    "the compact center lockup leaves every cycle edge on the ring",
  );
  assert.ok(arrows.every((arrow) => !["hub", "note"].includes(arrow.connectorFrom ?? "") && !["hub", "note"].includes(arrow.connectorTo ?? "")));
  assert.ok(elements.filter((element) => element.type === "asset" && element.layoutNodeId !== "hub").every((element) => (element.width ?? 0) >= 165));
  for (const id of ["step0", "step2"]) {
    const icon = elements.find((element) => element.type === "asset" && element.layoutNodeId === id)!;
    const caption = elements.find((element) => element.id.endsWith(`_${id}_c`))!;
    assert.equal(caption.x, icon.x + (icon.width ?? 0) / 2, `${id} caption is radially centered`);
  }
  assert.deepEqual(spatialIssues(elements), []);
});

test("sanitizer assigns a repeated node to only its first zone", () => {
  const scene = sanitizeGraphScene({
    title: "NO DUPLICATES",
    beats: [{ narration: "One object supports two ideas." }],
    nodes: [
      { id: "shared", concept: "brain", caption: "SHARED" },
      { id: "other", concept: "globe", caption: "OTHER" },
    ],
    zones: [
      { arrange: "hero", nodes: ["shared"] },
      { arrange: "row", nodes: ["shared", "other"] },
    ],
    edges: [],
  });
  assert.ok(scene);
  assert.deepEqual(scene!.zones.map((zone) => zone.nodes), [["shared"], ["other"]]);
  assert.doesNotThrow(() =>
    composeSceneGraphPlan({
      title: "No duplicates",
      durationSeconds: 60,
      scenes: [scene!, { ...scene!, title: "TWO" }, { ...scene!, title: "THREE" }],
    }),
  );
});

// ---------------------------------------------------------------------------
// New content primitives (bands / list / checklist / timeline / pie / annotate
// / cards / badges / value-in-caption)
// ---------------------------------------------------------------------------

const PRIMITIVES_PLAN: SceneGraphPlan = {
  title: "Primitives",
  durationSeconds: 120,
  scenes: [
    {
      title: "THE BANDS",
      beats: [{ narration: "Scores fall into bands." }, { narration: "Higher is better." }],
      nodes: [
        { id: "b1", kind: "icon", caption: "POOR", value: "BELOW 580", role: "normal", beat: 0 },
        { id: "b2", kind: "icon", caption: "FAIR", value: "580-669", role: "normal", beat: 0 },
        { id: "b3", kind: "icon", caption: "GOOD", value: "670-739", role: "normal", beat: 1 },
        { id: "b4", kind: "icon", caption: "GREAT", value: "800+", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "bands", nodes: ["b1", "b2", "b3", "b4"] }],
      edges: [],
    },
    {
      title: "THE LIST",
      beats: [{ narration: "It brings four things." }, { narration: "Each one matters." }],
      nodes: [
        { id: "f1", kind: "icon", concept: "bolt", caption: "FAST", value: "2X", role: "normal", beat: 0 },
        { id: "f2", kind: "icon", concept: "shield", caption: "SAFE", role: "normal", beat: 0, badge: "check" },
        { id: "f3", kind: "icon", concept: "star", caption: "FEATURED", role: "normal", beat: 1, badge: "star" },
        { id: "f4", kind: "icon", concept: "eye", caption: "NO TRACKING", role: "normal", beat: 1, badge: "no" },
      ],
      zones: [{ arrange: "list", nodes: ["f1", "f2", "f3", "f4"] }],
      edges: [],
    },
    {
      title: "THE RECAP",
      beats: [{ narration: "Remember these." }, { narration: "And this one." }],
      nodes: [
        { id: "c1", kind: "icon", caption: "PAY ON TIME", role: "normal", beat: 0 },
        { id: "c2", kind: "icon", concept: "lock", caption: "KEEP IT LOW", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "checklist", nodes: ["c1", "c2"] }],
      edges: [],
    },
    {
      title: "THE TIMELINE",
      beats: [{ narration: "Three stages." }, { narration: "Over the years." }],
      nodes: [
        { id: "t1", kind: "icon", concept: "seedling", caption: "START", value: "YEAR 1", role: "normal", beat: 0 },
        { id: "t2", kind: "icon", concept: "person", caption: "GROWTH", value: "YEAR 3", role: "normal", beat: 1 },
        { id: "t3", kind: "icon", concept: "globe", caption: "TODAY", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "timeline", nodes: ["t1", "t2", "t3"] }],
      edges: [],
    },
    {
      title: "THE PIE",
      beats: [{ narration: "Parts of a whole." }, { narration: "The core dominates." }],
      nodes: [
        { id: "p1", kind: "icon", caption: "CORE", value: "40%", role: "normal", beat: 0 },
        { id: "p2", kind: "icon", caption: "DATA", value: "35%", role: "normal", beat: 1 },
        { id: "p3", kind: "icon", caption: "REST", value: "25%", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "pie", nodes: ["p1", "p2", "p3"] }],
      edges: [],
    },
    {
      title: "THE DEVICE",
      beats: [{ narration: "One object, labelled." }, { narration: "Each part named." }],
      nodes: [
        { id: "h0", kind: "icon", concept: "laptop", caption: "THE DEVICE", role: "hero", beat: 0 },
        { id: "h1", kind: "note", caption: "CLEAR SCREEN", role: "normal", beat: 1 },
        { id: "h2", kind: "note", caption: "FAST ENGINE", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "annotate", nodes: ["h0", "h1", "h2"] }],
      edges: [],
    },
    {
      title: "THE CARDS",
      beats: [{ narration: "Three tools." }, { narration: "Each in its box." }],
      nodes: [
        { id: "k1", kind: "icon", concept: "magnifier", caption: "INSPECT", role: "normal", beat: 0 },
        { id: "k2", kind: "icon", concept: "gear", caption: "TUNE", role: "normal", beat: 1 },
        { id: "k3", kind: "icon", concept: "chart", caption: "MEASURE", role: "normal", beat: 1 },
      ],
      zones: [{ arrange: "cards", nodes: ["k1", "k2", "k3"] }],
      edges: [],
    },
  ],
};

function sceneEls(sb: ReturnType<typeof composeSceneGraphPlan>, title: string): VisualElement[] {
  return sb.scenes.find((s) => s.title === title)!.beats.flatMap((b) => b.elements ?? []);
}

test("bands: ramped color rects + captions + direction arrow", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE BANDS");
  const rects = els.filter((e) => e.type === "rect");
  assert.equal(rects.length, 4);
  assert.equal(rects[0].fill, "#e25b4a", "first band is red");
  assert.equal(rects[rects.length - 1].fill, "#5cb85c", "last band is green");
  // All bands share a row; an arrow runs underneath them.
  const arrow = els.find((e) => e.type === "arrow");
  assert.ok(arrow, "direction arrow exists");
  assert.ok(arrow!.y > rects[0].y + (rects[0].height ?? 0), "arrow sits below the bands");
  // Range values are drawn as text.
  assert.ok(els.some((e) => e.type === "text" && e.text?.includes("580")));
});

test("list: side captions sit to the right of small icons; values drawn", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE LIST");
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 4);
  for (const icon of icons) {
    assert.ok(!icon.label, "list icons carry no below-caption (side captions instead)");
    assert.ok((icon.width ?? 0) <= 112, "list icons are compact");
  }
  const texts = els.filter((e) => e.type === "text");
  for (const icon of icons) {
    assert.ok(
      texts.some((t) => t.x > icon.x + (icon.width ?? 0)),
      "a caption sits right of each icon",
    );
  }
  assert.ok(texts.some((t) => t.text?.includes("2X")), "icon value is drawn");
  // Badges pass through to the asset elements.
  assert.ok(icons.some((i) => i.badge === "no"));
  assert.ok(icons.some((i) => i.badge === "star"));
});

test("checklist: rows default to check icons / check badges", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE RECAP");
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 2);
  const noConcept = icons.find((i) => i.assetKey === "check");
  assert.ok(noConcept, "caption-only checklist row draws a literal check icon");
  const withConcept = icons.find((i) => i.assetKey === "lock");
  assert.ok(withConcept?.badge === "check", "concept checklist row gets a green check badge");
});

test("timeline: base line spans the row, markers + captions per point", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE TIMELINE");
  const line = els.find((e) => e.type === "line" && Math.abs((e.x2 ?? 0) - e.x) > 600);
  assert.ok(line, "long base line exists");
  const markers = els.filter((e) => e.type === "node");
  assert.equal(markers.length, 3, "one marker per point");
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 3);
  for (const icon of icons) {
    assert.ok((icon.width ?? 0) >= 160, "timeline icons remain presentation-scale");
    assert.ok(icon.y + (icon.height ?? 0) <= (line!.y ?? 0), "icons sit above the line");
  }
});

test("timeline spine and repeated point label arrive with the earliest marker", () => {
  const storyboard = composeSceneGraphPlan({
    title: "PLANTS",
    durationSeconds: 30,
    scenes: [{
      title: "TRANSPIRATION",
      density: "balanced",
      beats: [
        { narration: "Plants release water vapor." },
        { narration: "Roots pull water upward." },
      ],
      // Spatial order deliberately differs from narration order.
      nodes: [
        { id: "roots", kind: "icon", concept: "plant", caption: "ROOTS", role: "normal", beat: 1 },
        { id: "vapor", kind: "icon", concept: "vapor", caption: "TRANSPIRATION", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "timeline", nodes: ["roots", "vapor"] }],
      edges: [],
    }],
  });
  const firstBeat = storyboard.scenes[0].beats[0];
  assert.ok(firstBeat.elements?.some((element) => element.id.endsWith("_tl")), "spine starts with the earliest point");
  assert.ok(firstBeat.elements?.some((element) => element.id.endsWith("_vapor_c")), "timeline point keeps its attached label");
});

test("graph grammar survives flattening into storyboard metadata", () => {
  const storyboard = composeSceneGraphPlan({
    title: "WATER",
    durationSeconds: 30,
    scenes: [{
      title: "WATER CYCLE",
      density: "balanced",
      beats: [{ narration: "Water moves around a cycle." }],
      nodes: ["evap", "cloud", "rain", "ocean"].map((id) => ({
        id,
        kind: "icon" as const,
        concept: id,
        role: "normal" as const,
        beat: 0,
      })),
      zones: [{ arrange: "cycle", nodes: ["evap", "cloud", "rain", "ocean"] }],
      edges: [],
    }],
  });
  assert.equal(storyboard.scenes[0].composition, "cycle");
});

test("pie: slices close the circle and labels carry values", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE PIE");
  const slices = els.filter((e) => e.type === "pieSlice");
  assert.equal(slices.length, 3);
  assert.equal(slices[0].a1, 0);
  const last = slices[slices.length - 1];
  assert.ok(Math.abs((last.a2 ?? 0) - 360) < 1, "slices close the circle");
  // 40% of 100 -> 144 degrees.
  assert.ok(Math.abs((slices[0].a2 ?? 0) - 144) < 2, "slice size follows its share");
  assert.ok(els.some((e) => e.type === "text" && e.text?.includes("40%")), "labels include the value");
});

test("pie excludes totals and conclusions from slice geometry", () => {
  const plan: SceneGraphPlan = {
    title: "WATER BUDGET",
    durationSeconds: 40,
    scenes: [
      {
        title: "GLOBAL WATER BUDGET",
        beats: [
          { narration: "Earth holds a fixed total amount of water." },
          { narration: "Salty ocean water is 97 percent." },
          { narration: "Fresh water is 3 percent." },
          { narration: "The total never changes." },
        ],
        nodes: [
          { id: "total", kind: "value", caption: "TOTAL WATER", value: "326M T-GAL", role: "normal", beat: 0 },
          { id: "salty", kind: "icon", caption: "SALTY OCEAN", value: "97%", role: "normal", beat: 1 },
          { id: "fresh", kind: "icon", caption: "FRESH WATER", value: "3%", role: "normal", beat: 2 },
          { id: "closed", kind: "note", caption: "CLOSED SYSTEM", role: "normal", beat: 3 },
        ],
        zones: [{ arrange: "pie", nodes: ["total", "salty", "fresh", "closed"] }],
        edges: [],
      },
    ],
  };

  const elements = sceneEls(composeSceneGraphPlan(plan), "GLOBAL WATER BUDGET");
  const slices = elements.filter((element) => element.type === "pieSlice");
  assert.equal(slices.length, 2, "only explicit percentage parts become slices");
  assert.ok(Math.abs((slices[0].a2 ?? 0) - 349.2) < 1, "97% owns 97% of the circle");
  assert.ok(Math.abs((slices[1].a2 ?? 0) - 360) < 0.2);
  assert.ok(
    elements.some((element) => element.type === "text" && element.text === "326M T-GAL"),
    "the total remains visible in the context rail",
  );
  assert.ok(
    elements.some((element) => element.type === "text" && element.text?.includes("CLOSED")),
    "the conclusion remains visible without becoming a wedge",
  );

  assert.ok(
    !graphSceneQualityIssues(plan.scenes[0]).some((issue) => issue.code === "invalid_pie"),
    "a valid percentage partition may carry totals in the context rail",
  );

  const stabilized = stabilizeGraphSceneSemantics(plan.scenes[0]);
  assert.deepEqual(stabilized.zones, plan.scenes[0].zones);
  assert.ok(!graphSceneQualityIssues(stabilized).some((issue) => issue.code === "invalid_pie"));
});

test("a pie without a real partition deterministically degrades to a readable list", () => {
  const scene = {
    title: "TRANSPIRATION",
    plannedPattern: "pie" as const,
    beats: [{ narration: "First roots absorb water, next it rises, and finally leaves release ten percent of air moisture." }],
    nodes: [
      { id: "roots", kind: "icon" as const, concept: "roots" as const, caption: "ROOTS", role: "normal" as const, beat: 0 },
      { id: "stem", kind: "icon" as const, concept: "stem" as const, caption: "STEM", role: "normal" as const, beat: 0 },
      { id: "leaves", kind: "icon" as const, concept: "leaves" as const, caption: "LEAVES", role: "normal" as const, beat: 0 },
      { id: "vapor", kind: "value" as const, caption: "AIR MOISTURE", value: "10%", role: "primary" as const, beat: 0 },
      { id: "pores", kind: "icon" as const, concept: "grid" as const, caption: "PORES", role: "normal" as const, beat: 0 },
    ],
    zones: [{ arrange: "pie" as const, nodes: ["roots", "stem", "leaves", "vapor", "pores"] }],
    edges: [],
  };

  const stabilized = stabilizeGraphSceneSemantics(scene);
  assert.equal(stabilized.plannedPattern, "list");
  assert.equal(stabilized.zones[0].arrange, "list");
  assert.ok(!graphSceneQualityIssues(stabilized).some((issue) => issue.code === "invalid_pie"));
});

test("annotate: hero icon plus leader lines to text labels", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE DEVICE");
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 1, "only the hero draws an icon");
  const labels = els.filter((e) => e.type === "text" && e.text !== undefined && e.text.includes("SCREEN"));
  assert.equal(labels.length, 1);
  const leaders = els.filter((e) => e.type === "line");
  assert.ok(leaders.length >= 2, "each label gets a leader line");
});

test("cards: each icon is wrapped in a card rect", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const els = sceneEls(sb, "THE CARDS");
  const icons = els.filter((e) => e.type === "asset");
  const rects = els.filter((e) => e.type === "rect");
  assert.equal(rects.length, icons.length);
  for (const icon of icons) {
    assert.ok(
      rects.some((r) => r.x < icon.x && r.x + (r.width ?? 0) > icon.x + (icon.width ?? 0)),
      "a card rect encloses each icon",
    );
  }
});

test("primitives plan compiles + renders a frame", () => {
  const sb = composeSceneGraphPlan(PRIMITIVES_PLAN);
  const estimate = estimateTimepoints(sb);
  const compiled = compileVideo(sb, estimate.timepoints, estimate.durationSeconds, {
    width: 1280,
    height: 720,
    fps: 12,
  });
  for (const t of [1, 16, 32, 48, 64, 80, 100]) {
    const svg = renderFrameSvg(compiled, t);
    assert.ok(svg.includes("<svg"), `frame at ${t}s renders`);
  }
  const errors = compiled.layoutDiagnostics.filter((d: { severity: string }) => d.severity === "error");
  assert.equal(errors.length, 0, "no error-severity layout diagnostics");
});

test("hero + checklist recap: zones never overlap vertically", () => {
  const plan: SceneGraphPlan = {
    title: "Recap",
    durationSeconds: 60,
    scenes: [
      {
        title: "THE MARKET RECAP",
        beats: [
          { narration: "Let us review." },
          { narration: "Point one." },
          { narration: "Point two." },
          { narration: "Point three." },
        ],
        nodes: [
          { id: "hero", kind: "icon", concept: "bank", caption: "STOCK MARKET", role: "hero", beat: 0 },
          { id: "c1", kind: "icon", concept: "factory", caption: "ISSUE SHARES", role: "normal", beat: 1 },
          { id: "c2", kind: "icon", concept: "handshake", caption: "CONNECT BUYERS", role: "normal", beat: 2 },
          { id: "c3", kind: "icon", concept: "scale", caption: "SUPPLY DEMAND", role: "normal", beat: 3 },
          { id: "c4", kind: "icon", concept: "money", caption: "DIVIDENDS", role: "normal", beat: 3 },
        ],
        zones: [
          { arrange: "hero", nodes: ["hero"] },
          { arrange: "checklist", nodes: ["c1", "c2", "c3", "c4"] },
        ],
        edges: [],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const els = sb.scenes[0].beats.flatMap((b) => b.elements ?? []);
  const icons = els.filter((e) => e.type === "asset");
  const hero = icons.find((e) => e.assetKey === "bank")!;
  const rows = icons.filter((e) => e !== hero);
  assert.equal(rows.length, 4);
  // The hero (lone node in a multi-zone scene) takes a side caption, so its icon
  // can use the band; every checklist row starts below the hero's box.
  assert.ok(!hero.label, "multi-zone lone hero uses a side caption");
  for (const row of rows) {
    assert.ok(row.y >= hero.y + (hero.height ?? 0) - 2, "checklist rows sit below the hero");
  }
  // Rows do not overlap each other. Checked as real 2D boxes: a list wraps into
  // columns once that fills the frame better, so two rows may share a `y` and be
  // perfectly well separated horizontally. Comparing `y` alone would only be
  // testing that the list is single-file, which is not the invariant.
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      const a = rows[i];
      const b = rows[j];
      const apart =
        a.x + (a.width ?? 0) <= b.x + 2 ||
        b.x + (b.width ?? 0) <= a.x + 2 ||
        a.y + (a.height ?? 0) <= b.y + 2 ||
        b.y + (b.height ?? 0) <= a.y + 2;
      assert.ok(apart, `checklist rows ${a.id} and ${b.id} overlap`);
    }
  }
});

test("connectors reveal with the LATER endpoint (no dangling arrows)", () => {
  const plan: SceneGraphPlan = {
    title: "Edges",
    durationSeconds: 60,
    scenes: [
      {
        title: "LATE SOURCE",
        beats: [{ narration: "Target first." }, { narration: "Filler." }, { narration: "Source arrives." }],
        nodes: [
          { id: "target", kind: "icon", concept: "bank", caption: "EXCHANGE", role: "normal", beat: 0 },
          { id: "src", kind: "icon", concept: "person", caption: "SELLER", role: "normal", beat: 2 },
        ],
        zones: [{ arrange: "row", nodes: ["src", "target"] }],
        edges: [{ from: "src", to: "target", kind: "arrow" }],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  // The arrow must live in beat 2 (the source's beat), not beat 0 (the target's).
  const beatEls = sb.scenes[0].beats.map((b) => b.elements ?? []);
  assert.ok(!beatEls[0].some((e) => e.type === "arrow"), "no arrow before its source exists");
  assert.ok(beatEls[2].some((e) => e.type === "arrow"), "arrow appears with the later endpoint");
});

test("multi-zone scenes keep ONE consistent icon size (no tiny-flow regression)", () => {
  // Shape of the broken "TRADITIONAL MONEY" scene: a captioned flow row plus a
  // lone hub node in a second zone. All icons must stay big and uniform.
  const plan: SceneGraphPlan = {
    title: "Money",
    durationSeconds: 60,
    scenes: [
      {
        title: "TRADITIONAL MONEY",
        beats: [
          { narration: "You pay with money." },
          { narration: "The coffee shop calls the bank." },
          { narration: "A private server checks the ledger." },
        ],
        nodes: [
          { id: "m", kind: "icon", concept: "money", caption: "TRADITIONAL MONEY", role: "normal", beat: 0 },
          { id: "c", kind: "icon", concept: "coffee", caption: "BUY COFFEE", role: "normal", beat: 0 },
          { id: "b", kind: "icon", concept: "bank", caption: "BANK", role: "normal", beat: 1 },
          { id: "s", kind: "icon", concept: "server", caption: "PRIVATE SERVER", role: "normal", beat: 2 },
        ],
        zones: [
          { arrange: "flow", nodes: ["m", "c", "b"] },
          { arrange: "row", nodes: ["s"] },
        ],
        edges: [{ from: "b", to: "s", kind: "arrow", label: "CHECKS" }],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const icons = sb.scenes[0].beats.flatMap((b) => b.elements ?? []).filter((e) => e.type === "asset");
  assert.equal(icons.length, 4);
  const sizes = icons.map((e) => e.width ?? 0);
  const minSize = Math.min(...sizes);
  const maxSize = Math.max(...sizes);
  assert.ok(minSize >= 110, `icons stay big (got min ${minSize})`);
  assert.ok(maxSize / minSize <= 1.2, `sizes stay uniform (got ${sizes.join(",")})`);
  // The lone server (side caption) and the flow captions never overlap another
  // zone: every flow icon's caption block ends above the server's box.
  const server = icons.find((e) => e.assetKey === "server")!;
  for (const icon of icons) {
    if (icon === server) continue;
    assert.ok(icon.y + (icon.height ?? 0) + 60 <= server.y + 8, "flow captions clear the server zone");
  }
});

test("dense comparisons (5+) switch to outward side captions", () => {
  const plan: SceneGraphPlan = {
    title: "Supply",
    durationSeconds: 60,
    scenes: [
      {
        title: "LIMITED SUPPLY",
        beats: [{ narration: "Banks print endlessly." }, { narration: "Bitcoin has a hard cap." }],
        nodes: [
          { id: "l1", kind: "icon", concept: "bank", caption: "BANKS", side: "left", role: "normal", beat: 0 },
          { id: "l2", kind: "icon", concept: "printer", caption: "ENDLESS", side: "left", role: "normal", beat: 0 },
          { id: "l3", kind: "icon", concept: "money", caption: "INFLATION", side: "left", role: "normal", beat: 0 },
          { id: "r1", kind: "icon", concept: "lock", caption: "HARD LIMIT", side: "right", role: "normal", beat: 1 },
          { id: "r2", kind: "icon", concept: "coin", caption: "TOTAL SUPPLY", side: "right", role: "normal", beat: 1, value: "21M" },
          { id: "r3", kind: "icon", concept: "diamond", caption: "SCARCITY", side: "right", role: "normal", beat: 1 },
        ],
        zones: [{ arrange: "comparison", nodes: ["l1", "l2", "l3", "r1", "r2", "r3"] }],
        edges: [],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const els = sb.scenes[0].beats.flatMap((b) => b.elements ?? []);
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 6);
  for (const icon of icons) {
    assert.ok(!icon.label, "dense comparison icons use side captions");
  }
  const texts = els.filter((e) => e.type === "text");
  // Left-column captions sit LEFT of their icons; right-column captions RIGHT.
  const leftIcons = icons.filter((e) => e.x < 600 - 100);
  const rightIcons = icons.filter((e) => e.x > 600 - 100);
  assert.ok(leftIcons.length === 3 && rightIcons.length === 3);
  for (const icon of leftIcons) {
    assert.ok(texts.some((t) => Math.abs(t.y - (icon.y + (icon.height ?? 0) / 2)) < 60 && t.x < icon.x), "left captions point outward");
  }
  for (const icon of rightIcons) {
    assert.ok(texts.some((t) => Math.abs(t.y - (icon.y + (icon.height ?? 0) / 2)) < 60 && t.x > icon.x + (icon.width ?? 0)), "right captions point outward");
  }
});

test("an eight-node grouped comparison stays above the compiled text floor", () => {
  // Regression for the failed "THE OLD BANKING MAZE" generation: the
  // comparison requested 135px icons, but the scene-wide 148px floor expanded
  // four paired rows and both group panels until the final fit reduced 28px
  // captions to 25px. Keep the full rich comparison; no fallback is needed.
  const plan: SceneGraphPlan = {
    title: "Stablecoin",
    durationSeconds: 80,
    scenes: [
      {
        title: "THE OLD BANKING MAZE",
        density: "balanced",
        beats: [
          { narration: "Traditional international bank transfers are slow and expensive." },
          { narration: "Your money travels through three or four different middleman banks." },
          { narration: "This journey takes up to five business days." },
          { narration: "Average transaction fees consume over six percent of your money." },
        ],
        nodes: [
          { id: "n_legacy_bank", kind: "icon", concept: "bank", caption: "LEGACY BANK", side: "left", group: "g_legacy", tone: "bad", role: "normal", beat: 0 },
          { id: "n_legacy_hops", kind: "icon", concept: "wall", caption: "3-4 MIDDLEMEN", side: "left", group: "g_legacy", tone: "bad", role: "normal", beat: 1 },
          { id: "n_legacy_time", kind: "value", concept: "clock", caption: "SETTLEMENT DELAY", value: "5 DAYS", side: "left", group: "g_legacy", tone: "warn", role: "primary", beat: 2 },
          { id: "n_legacy_fee", kind: "value", concept: "money", caption: "AVERAGE FEE", value: "6.4%", side: "left", group: "g_legacy", tone: "bad", role: "primary", beat: 3, annotation: { text: "HIGH FRICTION", tone: "bad" } },
          { id: "n_direct_wallet", kind: "icon", concept: "wallet", caption: "DIGITAL WALLET", side: "right", group: "g_stablecoin", tone: "good", role: "normal", beat: 0 },
          { id: "n_direct_hops", kind: "icon", concept: "blockchain", caption: "PEER TO PEER", side: "right", group: "g_stablecoin", tone: "good", role: "normal", beat: 1, badge: "check" },
          { id: "n_direct_time", kind: "value", concept: "rocket", caption: "INSTANT SPEED", value: "SECONDS", side: "right", group: "g_stablecoin", tone: "good", role: "primary", beat: 2 },
          { id: "n_direct_fee", kind: "value", concept: "coin", caption: "MINIMAL COST", value: "< 1%", side: "right", group: "g_stablecoin", tone: "good", role: "primary", beat: 3 },
        ],
        zones: [{ arrange: "comparison", nodes: ["n_legacy_bank", "n_legacy_hops", "n_legacy_time", "n_legacy_fee", "n_direct_wallet", "n_direct_hops", "n_direct_time", "n_direct_fee"] }],
        groups: [
          { id: "g_legacy", label: "LEGACY MAZE", tone: "bad" },
          { id: "g_stablecoin", label: "STABLECOIN PATH", tone: "good" },
        ],
        edges: [],
      },
    ],
  };
  const storyboard = composeSceneGraphPlan(plan);
  const elements = storyboard.scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  assert.equal(elements.filter((element) => element.type === "asset").length, 8);
  assert.equal(elements.filter((element) => element.layoutRole === "container").length, 2);

  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, RENDER_OPTS);
  assert.deepEqual(
    compiled.layoutDiagnostics.filter((diagnostic) => diagnostic.severity === "error"),
    [],
  );
});

test("comparison + timeline scene: bands never compress into overlap", () => {
  // Shape of the broken "DIGITAL SCARCITY" scene: a 2v2 badged comparison with
  // values stacked above a timeline. Bands must get their full required height
  // (overflowing the canvas if needed) so no icon lands on another's caption.
  const plan: SceneGraphPlan = {
    title: "Scarcity",
    durationSeconds: 60,
    scenes: [
      {
        title: "DIGITAL SCARCITY",
        beats: [
          { narration: "Banks print endless amounts." },
          { narration: "Bitcoin is capped at 21 million." },
          { narration: "Every 4 years the reward halves." },
        ],
        nodes: [
          { id: "l1", kind: "icon", concept: "bank", caption: "TRADITIONAL BANKS", side: "left", role: "normal", beat: 0 },
          { id: "l2", kind: "icon", concept: "money", caption: "ENDLESS AMOUNTS", side: "left", badge: "x", role: "normal", beat: 0 },
          { id: "r1", kind: "icon", concept: "lock", caption: "DIGITAL SCARCITY", side: "right", badge: "check", role: "normal", beat: 1 },
          { id: "r2", kind: "icon", concept: "coin", caption: "COIN CAP", side: "right", value: "21M", role: "normal", beat: 1 },
          { id: "t1", kind: "icon", concept: "chart", caption: "REDUCED CREATION", role: "normal", beat: 2 },
          { id: "t2", kind: "icon", concept: "gear", caption: "REWARD HALVED", value: "4 YEARS", role: "normal", beat: 2 },
          { id: "t3", kind: "icon", concept: "diamond", caption: "RARE BY DESIGN", role: "normal", beat: 2 },
        ],
        zones: [
          { arrange: "comparison", nodes: ["l1", "l2", "r1", "r2"] },
          { arrange: "timeline", nodes: ["t1", "t2", "t3"] },
        ],
        edges: [],
      },
    ],
  };
  const sb = composeSceneGraphPlan(plan);
  const els = sb.scenes[0].beats.flatMap((b) => b.elements ?? []);
  const icons = els.filter((e) => e.type === "asset");
  assert.equal(icons.length, 7);
  // 2v2 comparison uses side captions, so no below-labels in the comparison.
  const comparisonIcons = icons.filter((e) => ["bank", "money", "lock", "coin"].includes(e.assetKey ?? ""));
  for (const icon of comparisonIcons) {
    assert.ok(!icon.label, `comparison icon ${icon.assetKey} uses a side caption`);
  }
  // No asset box overlaps any other asset box (with a small badge margin).
  const boxes = icons.map((e) => ({ k: e.assetKey, x: e.x, y: e.y, w: e.width ?? 0, h: e.height ?? 0 }));
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      const overlap = !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
      assert.ok(!overlap, `icons ${a.k} and ${b.k} must not overlap`);
    }
  }
  // No asset box overlaps any text (captions/values) of the scene.
  const texts = els.filter((e) => e.type === "text");
  for (const t of texts) {
    const measured = visualElementBounds(t);
    const tb = { x: measured.x, y: measured.y, w: measured.width, h: measured.height };
    for (const b of boxes) {
      const overlap = !(b.x + b.w <= tb.x || tb.x + tb.w <= b.x || b.y + b.h <= tb.y || tb.y + tb.h <= b.y);
      assert.ok(!overlap, `icon ${b.k} must not sit on text "${t.text}"`);
    }
  }
});

test("sanitizer keeps badges and new arranges", () => {
  const raw = {
    title: "T",
    durationSeconds: 120,
    scenes: Array.from({ length: 3 }, () => ({
      title: "S",
      beats: [{ narration: "hi" }],
      nodes: [
        { id: "a", concept: "shield", caption: "A", badge: "no" },
        { id: "b", caption: "B", value: "35%" },
      ],
      zones: [{ arrange: "list", nodes: ["a", "b"] }],
    })),
  };
  const plan = sanitizeSceneGraphPlan(raw)!;
  assert.ok(plan, "plan sanitizes");
  assert.equal(plan.scenes[0].zones[0].arrange, "list");
  assert.equal(plan.scenes[0].nodes.find((n) => n.id === "a")!.badge, "no");
  composeSceneGraphPlan(plan);
});

test("harvestValue extracts salient figures from narration", () => {
  const cases: [string, string | undefined][] = [
    ["Your limit is $10,000 on this card.", "$10,000"],
    ["Scores run from 300 to 850.", "300-850"],
    ["Payment history is 35 percent of your score.", "35%"],
    ["It weighs about 35% of the total.", "35%"],
    ["Bitcoin is capped at 21 million coins.", "21M"],
    ["A late mark stays for 7 years.", "7 YEARS"],
    ["The winner seals the block in about 10 minutes.", "10 MIN"],
    ["That is a 10x improvement.", "10X"],
    ["Step one, open the app.", undefined],
    ["One tap buys a slice.", undefined],
    ["You catch a falling cup.", undefined],
  ];
  for (const [narration, expected] of cases) {
    assert.equal(harvestValue(narration), expected, `harvest "${narration}"`);
  }
});

test("sanitizer harvests narration numbers onto value-less beat nodes", () => {
  const raw = {
    title: "T",
    durationSeconds: 120,
    scenes: Array.from({ length: 3 }, () => ({
      title: "S",
      beats: [
        { narration: "Your credit limit might be $10,000." },
        { narration: "A late payment can cost about 100 points." },
        { narration: "The designer already set this one at 50%." },
      ],
      nodes: [
        { id: "a", concept: "creditCard", caption: "LIMIT", beat: 0 },
        { id: "b", concept: "calendar", caption: "LATE", beat: 1 },
        { id: "c", concept: "chart", caption: "SET", value: "50%", beat: 2 },
      ],
      zones: [{ arrange: "flow", nodes: ["a", "b", "c"] }],
    })),
  };
  const plan = sanitizeSceneGraphPlan(raw)!;
  assert.ok(plan, "plan sanitizes");
  const nodes = plan.scenes[0].nodes;
  assert.equal(nodes.find((n) => n.id === "a")!.value, "$10,000", "harvested currency");
  assert.equal(nodes.find((n) => n.id === "b")!.value, "100 POINTS", "harvested unit figure");
  assert.equal(nodes.find((n) => n.id === "c")!.value, "50%", "designer value untouched");
});

test("harvester never writes into pie zones or duplicate values", () => {
  const raw = {
    title: "T",
    durationSeconds: 120,
    scenes: Array.from({ length: 3 }, () => ({
      title: "S",
      beats: [{ narration: "Payment history is 35 percent." }, { narration: "Amounts owed is 35 percent." }],
      nodes: [
        { id: "p1", concept: "history", caption: "HISTORY", value: "35%", beat: 0 },
        { id: "p2", concept: "wallet", caption: "OWED", beat: 1 },
      ],
      zones: [{ arrange: "pie", nodes: ["p1", "p2"] }],
    })),
  };
  const plan = sanitizeSceneGraphPlan(raw)!;
  assert.ok(plan, "plan sanitizes");
  // p2 is a pie slice: the harvester must not inject a value (it would resize the slice).
  assert.equal(plan.scenes[0].nodes.find((n) => n.id === "p2")!.value, undefined);
});

test("pie leader labels clear the pie, the leader, and each other", () => {
  // Long unwrappable captions are the case that broke: centring the label on a
  // fixed radius laid the widest ones over their own wedge, and the fixed-length
  // leader always ended somewhere inside the text it was pointing at.
  const storyboard = composeSceneGraphPlan({
    title: "CLOUD SPEND",
    durationSeconds: 60,
    scenes: [
      {
        title: "WHERE THE BUDGET GOES",
        beats: [{ narration: "Five line items consume the cloud budget." }],
        nodes: [
          { id: "p1", kind: "icon", concept: "server", caption: "INFRASTRUCTURE", value: "40%", role: "normal", beat: 0 },
          { id: "p2", kind: "icon", concept: "gear", caption: "ORCHESTRATION", value: "26%", role: "normal", beat: 0 },
          { id: "p3", kind: "icon", concept: "database", caption: "PERSISTENCE", value: "12%", role: "normal", beat: 0 },
          { id: "p4", kind: "icon", concept: "network", caption: "NETWORKING", value: "12%", role: "normal", beat: 0 },
          { id: "p5", kind: "icon", concept: "chart", caption: "OBSERVABILITY", value: "10%", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "pie", nodes: ["p1", "p2", "p3", "p4", "p5"] }],
        edges: [],
      },
    ],
  });

  const elements = allElements(storyboard);
  const slice = elements.find((element) => element.type === "pieSlice");
  assert.ok(slice, "pie slice composed");
  const radius = slice!.width! / 2;
  const centre = { x: slice!.x + radius, y: slice!.y + radius };

  const labels = elements
    .filter((element) => element.type === "text" && /_c$/.test(element.id))
    .map((element) => ({ id: element.id, box: visualElementBounds(element) }));
  assert.equal(labels.length, 5, "every slice keeps its label");

  for (const label of labels) {
    // Closest point of the label box to the pie centre must sit outside the rim.
    const dx = Math.max(label.box.x - centre.x, 0, centre.x - (label.box.x + label.box.width));
    const dy = Math.max(label.box.y - centre.y, 0, centre.y - (label.box.y + label.box.height));
    const clearance = Math.hypot(dx, dy) - radius;
    assert.ok(clearance > 0, `${label.id} overlaps the pie by ${(-clearance).toFixed(1)}px`);
  }

  for (let i = 0; i < labels.length; i += 1) {
    for (let j = i + 1; j < labels.length; j += 1) {
      assert.ok(
        !boxesOverlap(labels[i].box, labels[j].box),
        `${labels[i].id} overlaps ${labels[j].id}`,
      );
    }
  }

  // A leader must stop short of the text it points at, never run through it.
  for (const leader of elements.filter((element) => element.type === "line" && /_l$/.test(element.id))) {
    const label = labels.find((entry) => entry.id === leader.id.replace(/_l$/, "_c"));
    assert.ok(label, `${leader.id} belongs to a label`);
    const tip = { x: leader.x2 ?? leader.x, y: leader.y2 ?? leader.y };
    const inside = tip.x >= label!.box.x && tip.x <= label!.box.x + label!.box.width &&
      tip.y >= label!.box.y && tip.y <= label!.box.y + label!.box.height;
    assert.ok(!inside, `${leader.id} ends inside ${label!.id}`);
  }
});

/**
 * A scene-design round-trip is the most expensive call in the pipeline, and a
 * measured run spent SEVEN of them on repairs. Two of the codes that forced
 * those retries need no model at all: the planned pattern is authoritative by
 * construction, and "too many heroes" has one obvious reading. Deterministic
 * repair here is latency removed from every generation.
 */
test("a pattern mismatch is repaired deterministically, not by re-prompting", () => {
  const off = sanitizeGraphScene({
    title: "THE B-TREE STRUCTURE",
    plannedPattern: "bands",
    beats: [{ narration: "The tree splits into levels as the search narrows." }],
    nodes: [
      { id: "root", concept: "tree", caption: "ROOT" },
      { id: "branch", concept: "network", caption: "BRANCH" },
      { id: "leaf", concept: "document", caption: "LEAF" },
    ],
    zones: [{ arrange: "hero", nodes: ["root", "branch", "leaf"] }],
    edges: [],
  });
  assert.ok(off);
  assert.ok(
    graphSceneQualityIssues(off!).some((issue) => issue.code === "pattern_mismatch"),
    "precondition: the raw design really does violate the plan",
  );

  const stabilized = stabilizeGraphSceneSemantics(off!);
  assert.equal(stabilized.zones[0].arrange, "bands", "the planned pattern is applied");
  assert.ok(
    !graphSceneQualityIssues(stabilized).some((issue) => issue.code === "pattern_mismatch"),
    "so no repair round is needed for it",
  );
});

test("extra heroes are demoted deterministically, keeping the first", () => {
  const many = sanitizeGraphScene({
    title: "TWO STARS",
    beats: [{ narration: "Both of these matter more than the rest." }],
    nodes: [
      { id: "a", concept: "rocket", caption: "FIRST", role: "hero" },
      { id: "b", concept: "anchor", caption: "SECOND", role: "hero" },
      { id: "c", concept: "gear", caption: "THIRD" },
    ],
    zones: [{ arrange: "row", nodes: ["a", "b", "c"] }],
    edges: [],
  });
  assert.ok(many);
  assert.ok(
    graphSceneQualityIssues(many!).some((issue) => issue.code === "too_many_heroes"),
    "precondition: two heroes really is a violation",
  );

  const stabilized = stabilizeGraphSceneSemantics(many!);
  const heroes = stabilized.nodes.filter((node) => node.role === "hero");
  assert.deepEqual(heroes.map((node) => node.id), ["a"], "the first hero in document order survives");
  assert.equal(stabilized.nodes.find((node) => node.id === "b")?.role, "primary", "the rest become primary");
  assert.ok(!graphSceneQualityIssues(stabilized).some((issue) => issue.code === "too_many_heroes"));
});

test("a duplicate concept still goes back to the model", () => {
  // Deliberately NOT repaired deterministically: choosing a different image for a
  // node needs to know what the node MEANS. Guessing would trade latency for a
  // wrong picture, which is the opposite of the trade worth making.
  const dupe = sanitizeGraphScene({
    title: "TWO GEARS",
    beats: [{ narration: "One process feeds the other in a steady loop." }],
    nodes: [
      { id: "a", concept: "gear", caption: "INGEST" },
      { id: "b", concept: "gear", caption: "DELIVER" },
      { id: "c", concept: "database", caption: "STORE" },
    ],
    zones: [{ arrange: "row", nodes: ["a", "b", "c"] }],
    edges: [],
  });
  assert.ok(dupe);
  const stabilized = stabilizeGraphSceneSemantics(dupe!);
  assert.ok(
    graphSceneQualityIssues(stabilized).some((issue) => issue.code === "duplicate_concept"),
    "the model must still be asked to choose distinct imagery",
  );
});
