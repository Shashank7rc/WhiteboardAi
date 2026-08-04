import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeCompositionQuality } from "./compositionQuality";
import {
  composeSceneGraphPlan,
  graphSceneQualityIssues,
  sanitizeGraphScene,
  type SceneGraphPlan,
} from "./sceneGraph";
import type { Storyboard, VisualElement } from "./storyboard";
import { compileVideo } from "./layout";
import { estimateTimepoints } from "./ssml";

test("composition metrics count focal nodes and compare sizes only within a tier", () => {
  const elements: VisualElement[] = [
    { id: "el_hero", type: "asset", x: 0, y: 0, width: 240, height: 240, hierarchyTier: "hero", layoutNodeId: "hero" },
    { id: "el_primary", type: "asset", x: 300, y: 20, width: 190, height: 190, hierarchyTier: "primary", layoutNodeId: "primary" },
    { id: "el_standard_a", type: "asset", x: 540, y: 40, width: 150, height: 150, hierarchyTier: "standard", layoutNodeId: "a" },
    { id: "el_standard_b", type: "asset", x: 730, y: 40, width: 150, height: 150, hierarchyTier: "standard", layoutNodeId: "b" },
    { id: "el_support", type: "asset", x: 920, y: 60, width: 100, height: 100, hierarchyTier: "supporting", layoutNodeId: "support" },
  ];
  const metrics = analyzeCompositionQuality(elements, { x: 0, y: 0, width: 1100, height: 400 });
  assert.equal(metrics.assetNodeCount, 5);
  assert.equal(metrics.focalCount, 2);
  assert.equal(metrics.supportingCount, 1);
  assert.equal(metrics.maximumSameTierSizeRatio, 1);
  assert.ok(metrics.horizontalUseRatio > 0.9);
});

test("semantic arrangements infer a focal tier while peer arrangements stay uniform", () => {
  const plan: SceneGraphPlan = {
    title: "Hierarchy",
    durationSeconds: 60,
    scenes: [{
      title: "HUB",
      density: "balanced",
      beats: [{ narration: "A hub connects three parts." }],
      nodes: [
        { id: "hub", kind: "icon", concept: "server", caption: "HUB", role: "normal", beat: 0 },
        { id: "a", kind: "icon", concept: "bank", caption: "A", role: "normal", beat: 0 },
        { id: "b", kind: "icon", concept: "lock", caption: "B", role: "normal", beat: 0 },
        { id: "c", kind: "icon", concept: "coin", caption: "C", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "radial", nodes: ["hub", "a", "b", "c"] }],
      edges: [],
    }],
  };
  const storyboard = composeSceneGraphPlan(plan);
  const assets = storyboard.scenes[0].beats.flatMap((beat) => beat.elements ?? []).filter((element) => element.type === "asset");
  const hub = assets.find((element) => element.layoutNodeId === "hub");
  const peers = assets.filter((element) => element.layoutNodeId !== "hub");
  assert.equal(hub?.hierarchyTier, "primary");
  assert.ok(peers.every((element) => element.hierarchyTier === "standard"));
  assert.ok((hub?.width ?? 0) > (peers[0]?.width ?? Infinity));
  assert.ok(peers.every((element) => element.width === peers[0].width));
});

test("scene density changes scale predictably without changing peer consistency", () => {
  const scene = (density: "focused" | "dense") => ({
    title: density.toUpperCase(),
    density,
    beats: [{ narration: "Three peers sit together." }],
    nodes: [
      { id: "a", kind: "icon" as const, concept: "bank", caption: "A", role: "normal" as const, beat: 0 },
      { id: "b", kind: "icon" as const, concept: "lock", caption: "B", role: "normal" as const, beat: 0 },
      { id: "c", kind: "icon" as const, concept: "coin", caption: "C", role: "normal" as const, beat: 0 },
    ],
    zones: [{ arrange: "row" as const, nodes: ["a", "b", "c"] }],
    edges: [],
  });
  const plan: SceneGraphPlan = { title: "Density", durationSeconds: 60, scenes: [scene("focused"), scene("dense")] };
  const storyboard = composeSceneGraphPlan(plan);
  const sizes = storyboard.scenes.map((entry) => entry.beats
    .flatMap((beat) => beat.elements ?? [])
    .filter((element) => element.type === "asset")
    .map((element) => element.width ?? 0));
  assert.ok(sizes[0][0] > sizes[1][0]);
  assert.ok(sizes.every((values) => values.every((value) => value === values[0])));
});

test("sanitizer preserves hierarchy and focused scenes require a focal point", () => {
  const scene = sanitizeGraphScene({
    title: "Focus",
    density: "focused",
    beats: [{ narration: "One object matters." }],
    nodes: [{ id: "n1", kind: "icon", concept: "lock", caption: "LOCK", role: "supporting", beat: 0 }],
    zones: [{ arrange: "hero", nodes: ["n1"] }],
    edges: [],
  });
  assert.ok(scene);
  assert.equal(scene.density, "focused");
  assert.equal(scene.nodes[0].role, "supporting");
  assert.deepEqual(graphSceneQualityIssues(scene).map((issue) => issue.code), ["missing_focal_point"]);
  const repaired = { ...scene, nodes: [{ ...scene.nodes[0], role: "hero" as const }] };
  assert.deepEqual(graphSceneQualityIssues(repaired), []);
});

test("compiled diagnostics flag low occupancy and inconsistent same-tier sizing", () => {
  const storyboard: Storyboard = {
    title: "Hierarchy diagnostics",
    durationSeconds: 20,
    scenes: [{
      id: "scene_hierarchy",
      title: "HIERARCHY",
      composition: "flow",
      beats: [{
        id: "beat_hierarchy",
        narration: "Two peers should use one consistent visual scale.",
        visual: {
          type: "asset",
          assetKey: "generic",
          label: "HIERARCHY",
          shape: "square",
          position: "center",
        },
        elements: [
          { id: "el_a", type: "asset", assetKey: "generic", x: 100, y: 100, width: 40, height: 40, hierarchyTier: "standard", layoutNodeId: "a" },
          { id: "el_b", type: "asset", assetKey: "generic", x: 640, y: 100, width: 70, height: 70, hierarchyTier: "standard", layoutNodeId: "b" },
        ],
      }],
    }],
  };
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const codes = new Set(compiled.layoutDiagnostics.map((diagnostic) => diagnostic.code));
  assert.ok(codes.has("rich_scene_low_occupancy"));
  assert.ok(codes.has("rich_hierarchy_inconsistent"));
});
