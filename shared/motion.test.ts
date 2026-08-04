import assert from "node:assert/strict";
import { test } from "node:test";
import { compileVideo } from "./layout";
import {
  choreographBeatElements,
  inferredMotionKind,
  motionDurationForElement,
  motionQualityIssues,
} from "./motion";
import { validateStoryboard, type VisualElement } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";
import { storyboardToVideoPlan } from "./videoPlan";

function asset(
  id: string,
  nodeId: string,
  hierarchyTier: VisualElement["hierarchyTier"] = "standard",
): VisualElement {
  return {
    id,
    type: "asset",
    assetKey: nodeId,
    x: 100,
    y: 200,
    width: 100,
    height: 100,
    layoutRole: "content",
    layoutNodeId: nodeId,
    hierarchyTier,
    revealStep: 0,
  };
}

test("motion profiles follow visual semantics and hierarchy", () => {
  assert.equal(inferredMotionKind(asset("el_asset", "idea")), "draw");
  assert.equal(inferredMotionKind({ id: "el_value", type: "text", text: "42%", x: 0, y: 0, fontSize: 52 }), "write");
  assert.equal(inferredMotionKind({ id: "el_note", type: "text", text: "NOTE", x: 0, y: 0, fontSize: 28 }), "fade");
  assert.equal(inferredMotionKind({ id: "el_edge", type: "arrow", x: 0, y: 0, x2: 100, y2: 0 }), "line-draw");
  assert.ok(motionDurationForElement(asset("el_hero", "hero", "hero")) > motionDurationForElement(asset("el_support", "support", "supporting")));
});

test("choreography establishes the focal point, staggers peers, then draws connectors", () => {
  const elements: VisualElement[] = [
    { id: "el_card", type: "rect", x: 50, y: 150, width: 500, height: 220, layoutRole: "container", revealStep: 0 },
    asset("el_focal", "source", "primary"),
    asset("el_peer_1", "one"),
    asset("el_peer_2", "two"),
    asset("el_peer_3", "target"),
    { id: "el_label", type: "text", text: "RESULT", x: 300, y: 400, fontSize: 44, revealStep: 0 },
    {
      id: "el_connector",
      type: "arrow",
      x: 200,
      y: 250,
      x2: 500,
      y2: 250,
      layoutRole: "connector",
      connectorFrom: "source",
      connectorTo: "target",
      revealStep: 0,
    },
  ];
  const timed = choreographBeatElements(elements, { beatDuration: 3, isSceneOpening: true });
  const byId = new Map(timed.map((element) => [element.id, element]));
  const delay = (id: string) => byId.get(id)?.delay ?? -1;

  assert.ok(delay("el_card") < delay("el_focal"));
  assert.ok(delay("el_focal") < delay("el_peer_1"));
  assert.ok(delay("el_peer_1") < delay("el_peer_2"));
  assert.ok(delay("el_peer_2") < delay("el_peer_3"));
  assert.ok(delay("el_connector") > delay("el_peer_3"));
  assert.equal(byId.get("el_label")?.motion, "write");
  assert.deepEqual(motionQualityIssues(timed, 3), []);
});

test("motion audit catches simultaneous peer dumps and premature connectors", () => {
  const raw: VisualElement[] = [
    asset("el_a", "a"),
    asset("el_b", "b"),
    asset("el_c", "c"),
    {
      id: "el_arrow",
      type: "arrow",
      x: 0,
      y: 0,
      x2: 100,
      y2: 0,
      layoutRole: "connector" as const,
      connectorFrom: "a",
      connectorTo: "c",
      delay: 0,
    },
  ];
  const codes = motionQualityIssues(raw, 3).map((issue) => issue.code);
  assert.ok(codes.includes("simultaneous_peer_dump"));
  assert.ok(codes.includes("connector_too_early"));
});

test("a late narration cue is never pulled earlier to satisfy animation timing", () => {
  const timed = choreographBeatElements(
    [{ ...asset("el_late", "late"), delay: 2.8 }],
    { beatDuration: 3 },
  );
  assert.ok((timed[0].delay ?? 0) >= 2.8);
  assert.ok(motionQualityIssues(timed, 3).some((issue) => issue.code === "late_unsettled_entry"));
});

test("compiled choreography stays anchored to narration cues and renderer writes headline text", () => {
  const storyboard = validateStoryboard({
    title: "Motion",
    durationSeconds: 20,
    scenes: [{
      id: "scene_1",
      title: "MOTION",
      composition: "flow",
      beats: [{
        id: "beat_1",
        narration: "First the source reaches the target.",
        revealCues: ["First", "target"],
        visual: { type: "asset", assetKey: "idea", label: "IDEA", shape: "square", position: "center" },
        elements: [
          { id: "el_value", type: "text", text: "42%", x: 600, y: 360, fontSize: 54, revealStep: 0 },
          { ...asset("el_source", "source", "primary"), revealStep: 1 },
          { ...asset("el_target", "target"), x: 700, revealStep: 1 },
          {
            id: "el_link",
            type: "arrow",
            x: 250,
            y: 300,
            x2: 750,
            y2: 300,
            layoutRole: "connector",
            connectorFrom: "source",
            connectorTo: "target",
            revealStep: 1,
          },
        ],
      }],
    }],
  });
  const compiled = compileVideo(
    storyboard,
    [
      { markName: "beat_1", timeSeconds: 0 },
      { markName: "beat_1__r0", timeSeconds: 0 },
      { markName: "beat_1__r1", timeSeconds: 1.5 },
    ],
    4,
    { width: 1280, height: 720, fps: 12 },
  );
  const elements = compiled.beats[0].elements ?? [];
  assert.deepEqual(
    compiled.layoutDiagnostics.filter((diagnostic) =>
      diagnostic.code === "connector_too_early" ||
      diagnostic.code === "simultaneous_peer_dump" ||
      diagnostic.code === "late_unsettled_entry"),
    [],
  );
  const source = elements.find((element) => element.id === "el_source")!;
  const target = elements.find((element) => element.id === "el_target")!;
  const link = elements.find((element) => element.id === "el_link")!;
  assert.ok((source.delay ?? 0) >= 1.5);
  assert.ok((target.delay ?? 0) > (source.delay ?? 0));
  assert.ok((link.delay ?? 0) > (target.delay ?? 0));
  assert.equal(compiled.timeline.scenes[0].beats[0].elements.find((element) => element.id === "el_value")?.motion, "write");

  const partialTextFrame = renderFrameSvg(compiled, 0.38);
  assert.match(partialTextFrame, /text_clip_beat_1_el_value/);

  const plan = storyboardToVideoPlan(storyboard);
  const plannedValue = plan.scenes[0].beats[0].elements.find((element) => element.id === "el_value")!;
  assert.equal(plannedValue.animation.kind, "write");
  assert.equal(plannedValue.animation.durationSeconds, 0.48);
});
