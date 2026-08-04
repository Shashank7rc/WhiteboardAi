import assert from "node:assert/strict";
import test from "node:test";
import { compiledVideoToWebVtt, compiledVideoTranscript } from "./captions";
import type { CompiledVideo } from "./layout";

function fixture(): CompiledVideo {
  const beat = (
    id: string,
    narration: string,
    start: number,
    end: number,
    sceneId: string,
    sceneTitle: string,
  ) => ({
    id,
    narration,
    sceneId,
    sceneTitle,
    sceneIndex: 0,
    beatIndex: 0,
    visual: {
      type: "asset" as const,
      assetKey: "idea",
      label: "IDEA",
      shape: "square" as const,
      position: "center" as const,
    },
    start,
    end,
    box: { x: 0, y: 0, width: 100, height: 100 },
    renderBounds: { x: 0, y: 0, width: 100, height: 100 },
    labelLines: ["IDEA"],
  });
  const first = beat("beat_a", "Water rises.", 0, 1.25, "scene_a", "Evaporation");
  const second = beat("beat_b", "Clouds form --> then rain falls.", 1.25, 3, "scene_b", "Return");
  return {
    width: 1_920,
    height: 1_080,
    fps: 12,
    duration: 3,
    title: "Water cycle",
    background: "plain",
    scenes: [
      {
        id: "scene_a",
        title: "Evaporation",
        composition: "flow",
        start: 0,
        end: 1.25,
        beats: [first],
      },
      { id: "scene_b", title: "Return", composition: "flow", start: 1.25, end: 3, beats: [second] },
    ],
    beats: [first, second],
    timeline: {
      version: 1,
      width: 1_920,
      height: 1_080,
      fps: 12,
      duration: 3,
      title: "Water cycle",
      scenes: [],
      diagnostics: [],
    },
    layoutDiagnostics: [],
  };
}

test("captions use the renderer's exact TTS-aligned beat boundaries", () => {
  const vtt = compiledVideoToWebVtt(fixture());
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:00\.000 --> 00:00:01\.250/);
  assert.match(vtt, /00:00:01\.250 --> 00:00:03\.000/);
  assert.match(vtt, /Clouds form → then rain falls\./);
});

test("transcript groups narration under human-readable scene headings", () => {
  assert.equal(
    compiledVideoTranscript(fixture()),
    "Evaporation\nWater rises.\n\nReturn\nClouds form → then rain falls.",
  );
});
