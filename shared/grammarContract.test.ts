import assert from "node:assert/strict";
import { test } from "node:test";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, sanitizeGraphScene } from "./sceneGraph";
import { estimateTimepoints } from "./ssml";
import { flattenBeats } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

/**
 * The scene designer is taught this grammar by DESIGN_LANGUAGE in worker/agents.ts.
 * These fixtures are the prompt's own worked examples, written the way the model
 * is told to write them. If the sanitizer ever stops accepting a documented field
 * the prompt goes on asking for it and the feature quietly disappears from every
 * video — with no error anywhere.
 */

test("worked example A — a failure traced through a pipeline — survives sanitizing", () => {
  const scene = sanitizeGraphScene({
    title: "HOW A RETRY STORM STARTS",
    beats: [{ narration: "The service times out, and the retries pile up until the database falls over." }],
    nodes: [
      { id: "client", kind: "icon", concept: "laptop", caption: "CLIENT" },
      { id: "service", kind: "icon", concept: "gear", caption: "SERVICE", tone: "warn" },
      {
        id: "database",
        kind: "icon",
        concept: "database",
        caption: "DATABASE",
        tone: "bad",
        annotation: { text: "connection pool exhausted", tone: "bad" },
      },
    ],
    zones: [{ arrange: "flow", nodes: ["client", "service", "database"] }],
    edges: [
      { from: "client", to: "service", label: "sends request" },
      { from: "service", to: "database", label: "times out waiting", tone: "bad" },
      { from: "database", to: "client", kind: "loop", label: "retries pile up", tone: "bad" },
    ],
  });
  assert.ok(scene, "the scene sanitizes");

  assert.equal(scene!.nodes.find((node) => node.id === "service")!.tone, "warn");
  assert.equal(scene!.nodes.find((node) => node.id === "database")!.annotation?.text, "connection pool exhausted");
  const failing = scene!.edges.find((edge) => edge.to === "database");
  assert.equal(failing?.label, "times out waiting", "a clause-length label is kept whole");
  assert.equal(failing?.tone, "bad");

  const elements = flattenBeats(
    composeSceneGraphPlan({ title: "RETRY STORM", durationSeconds: 40, scenes: [scene!] }),
  ).flatMap((beat) => beat.elements ?? []);
  assert.ok(elements.some((element) => element.pill && /TIMES OUT/.test(element.text ?? "")), "the labelled arrow drew its chip");
  assert.ok(elements.some((element) => element.id.endsWith("_database_n")), "the margin note drew");
  assert.ok(
    elements.some((element) => (element.type === "arrow" || element.type === "line") && element.tone === "bad"),
    "the failure path is toned",
  );
});

test("worked example B — two groups of bullets — survives sanitizing and renders", () => {
  const scene = sanitizeGraphScene({
    title: "DEMO VS PRODUCTION",
    beats: [{ narration: "The demo runs on clean data; production does not." }],
    nodes: [
      {
        id: "demoList",
        kind: "bullets",
        group: "demo",
        side: "left",
        caption: "DEMO DATA",
        bullets: [
          { text: "CONSISTENT SCHEMA", tone: "good" },
          { text: "ONE HAPPY PATH", tone: "good" },
        ],
      },
      {
        id: "prodList",
        kind: "bullets",
        group: "prod",
        side: "right",
        caption: "REAL DATA",
        bullets: [
          { text: "MISSING FIELDS", tone: "bad" },
          { text: "SCHEMA DRIFTS WEEKLY", tone: "warn" },
        ],
      },
    ],
    zones: [{ arrange: "comparison", nodes: ["demoList", "prodList"] }],
    groups: [
      { id: "demo", label: "THE DEMO", tone: "good" },
      { id: "prod", label: "IN PRODUCTION", tone: "bad" },
    ],
  });
  assert.ok(scene, "the scene sanitizes");
  assert.deepEqual((scene!.groups ?? []).map((group) => group.id), ["demo", "prod"]);
  assert.equal(scene!.nodes[0].kind, "bullets");
  assert.equal(scene!.nodes[0].bullets?.length, 2);

  const storyboard = composeSceneGraphPlan({ title: "AI DEMOS", durationSeconds: 40, scenes: [scene!] });
  const elements = flattenBeats(storyboard).flatMap((beat) => beat.elements ?? []);
  assert.equal(elements.filter((element) => element.type === "bullets").length, 2);
  assert.equal(
    elements.filter((element) => element.layoutRole === "container" && /_g_/.test(element.id)).length,
    2,
    "both group panels drew",
  );

  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);
  assert.match(svg, /CONSISTENT SCHEMA/);
  assert.match(svg, /IN PRODUCTION/);
  assert.equal(
    compiled.layoutDiagnostics.filter((diagnostic) => diagnostic.severity === "error").length,
    0,
    `the grammar's own example must compose cleanly: ${JSON.stringify(compiled.layoutDiagnostics)}`,
  );
});
