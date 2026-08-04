import assert from "node:assert/strict";
import { test } from "node:test";
import { boxesOverlap, visualElementBounds } from "./geometry";
import {
  resolveSpatialLayout,
  segmentIntersectsBox,
  spatialIssues,
  type SpatialItem,
} from "./spatialLayout";
import type { Storyboard, VisualElement } from "./storyboard";
import { composeSceneGraphPlan, type SceneGraphPlan } from "./sceneGraph";
import { compileVideo } from "./layout";
import { estimateTimepoints } from "./ssml";

function item(element: VisualElement): SpatialItem<number> {
  return { element, data: 0 };
}

test("overlapping icon groups shrink uniformly until their canonical bounds clear", () => {
  const result = resolveSpatialLayout([
    item({ id: "el_a", type: "asset", assetKey: "generic", x: 40, y: 80, width: 160, height: 160 }),
    item({ id: "el_b", type: "asset", assetKey: "generic", x: 160, y: 80, width: 160, height: 160 }),
  ], { minimumGap: 8 });

  const assets = result.items.map((entry) => entry.element);
  assert.equal(assets[0].width, assets[1].width, "the scene keeps one icon scale");
  assert.ok((assets[0].width ?? 0) < 160);
  assert.equal(result.issues.filter((issue) => issue.code === "element_overlap").length, 0);
  assert.ok(result.repairs.some((repair) => repair.kind === "asset-scale"));
});

test("text repair is deterministic and separates content from labels", () => {
  const source = [
    item({
      id: "el_icon",
      type: "asset",
      assetKey: "generic",
      x: 100,
      y: 100,
      width: 140,
      height: 140,
    }),
    item({ id: "el_text_a", type: "text", text: "FIRST LABEL", x: 170, y: 175, fontSize: 28 }),
    item({ id: "el_text_b", type: "text", text: "SECOND LABEL", x: 170, y: 175, fontSize: 28 }),
  ];
  const first = resolveSpatialLayout(source, { minimumGap: 8, maximumTextShift: 144 });
  const second = resolveSpatialLayout(source, { minimumGap: 8, maximumTextShift: 144 });
  assert.deepEqual(first.items, second.items);
  assert.ok(first.repairs.filter((repair) => repair.kind === "text-move").length >= 2);
  assert.equal(first.issues.filter((issue) => issue.code === "element_overlap").length, 0);
});

test("an obstructed semantic arrow becomes a clear deterministic dogleg", () => {
  const result = resolveSpatialLayout([
    item({
      id: "el_source",
      type: "asset",
      assetKey: "generic",
      x: 20,
      y: 50,
      width: 100,
      height: 100,
      layoutRole: "content",
      layoutNodeId: "source",
    }),
    item({
      id: "el_obstacle",
      type: "asset",
      assetKey: "generic",
      x: 200,
      y: 50,
      width: 100,
      height: 100,
      layoutRole: "content",
      layoutNodeId: "middle",
    }),
    item({
      id: "el_target",
      type: "asset",
      assetKey: "generic",
      x: 380,
      y: 50,
      width: 100,
      height: 100,
      layoutRole: "content",
      layoutNodeId: "target",
    }),
    item({
      id: "el_arrow",
      type: "arrow",
      x: 134,
      y: 100,
      x2: 366,
      y2: 100,
      layoutRole: "connector",
      connectorFrom: "source",
      connectorTo: "target",
    }),
  ], { minimumGap: 8, connectorClearance: 14 });

  const route = result.items.map((entry) => entry.element).filter((element) => element.id.startsWith("el_arrow_route"));
  assert.equal(route.length, 3);
  assert.equal(route.at(-1)?.type, "arrow");
  assert.ok(route.slice(0, -1).every((element) => element.type === "line"));
  assert.ok(result.repairs.some((repair) => repair.kind === "connector-route"));
  assert.equal(result.issues.filter((issue) => issue.code === "connector_obstruction").length, 0);
});

test("decorative lines stay untouched and obstruction checks use segment geometry", () => {
  const decoration: VisualElement = {
    id: "el_divider",
    type: "line",
    x: 0,
    y: 100,
    x2: 400,
    y2: 100,
    layoutRole: "decoration",
  };
  const result = resolveSpatialLayout([item(decoration)]);
  assert.deepEqual(result.items[0].element, decoration);
  assert.equal(spatialIssues([decoration]).length, 0);
  assert.equal(segmentIntersectsBox({ x: 0, y: 50 }, { x: 200, y: 50 }, { x: 80, y: 20, width: 40, height: 60 }), true);
  assert.equal(segmentIntersectsBox({ x: 0, y: 5 }, { x: 200, y: 5 }, { x: 80, y: 20, width: 40, height: 60 }), false);
});

test("spatial diagnostics report unresolved overlaps using canonical bounds", () => {
  const a: VisualElement = { id: "el_a", type: "text", text: "SAME", x: 100, y: 100, fontSize: 30 };
  const b: VisualElement = { id: "el_b", type: "text", text: "PLACE", x: 100, y: 100, fontSize: 30 };
  const issues = spatialIssues([a, b], { minimumGap: 8 });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].code, "element_overlap");
  assert.ok(issues[0].bounds.width >= visualElementBounds(a).width);
});

test("scene composition routes an explicit edge around an intervening node", () => {
  const plan: SceneGraphPlan = {
    title: "Routing",
    durationSeconds: 60,
    scenes: [{
      title: "CLEAR ROUTE",
      beats: [{ narration: "The first system reaches the last without crossing the middle." }],
      nodes: [
        { id: "source", kind: "icon", concept: "bank", caption: "SOURCE", role: "normal", beat: 0 },
        { id: "middle", kind: "icon", concept: "lock", caption: "MIDDLE", role: "normal", beat: 0 },
        { id: "target", kind: "icon", concept: "coin", caption: "TARGET", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "row", nodes: ["source", "middle", "target"] }],
      edges: [{ from: "source", to: "target", kind: "arrow" }],
    }],
  };
  const storyboard = composeSceneGraphPlan(plan);
  const elements = storyboard.scenes[0].beats.flatMap((beat) => beat.elements ?? []);
  const route = elements.filter((element) =>
    element.layoutRole === "connector" &&
    element.connectorFrom === "source" &&
    element.connectorTo === "target");
  assert.equal(route.length, 3);
  assert.equal(route.at(-1)?.type, "arrow");
  assert.equal(spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction").length, 0);
});

test("compiled layout diagnostics expose unresolved rich-element collisions", () => {
  const storyboard: Storyboard = {
    title: "Collision diagnostic",
    durationSeconds: 20,
    scenes: [{
      id: "scene_collision",
      title: "COLLISION",
      composition: "flow",
      beats: [{
        id: "beat_collision",
        narration: "Two elements occupy the same position.",
        visual: {
          type: "asset",
          assetKey: "generic",
          label: "COLLISION",
          shape: "square",
          position: "center",
        },
        elements: [
          { id: "el_left", type: "asset", assetKey: "generic", x: 100, y: 100, width: 160, height: 160 },
          { id: "el_right", type: "asset", assetKey: "generic", x: 180, y: 100, width: 160, height: 160 },
        ],
      }],
    }],
  };
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 30,
  }, { tolerateLayoutErrors: true });
  assert.ok(compiled.layoutDiagnostics.some((diagnostic) => diagnostic.code === "rich_element_overlap"));
});

test("a caption is pushed off a connector it would otherwise sit across", () => {
  // Connectors were invisible to the label solver: it saw only icons and other
  // text, so it would happily leave a caption lying across an arrow.
  const arrow: VisualElement = {
    id: "el_arrow",
    type: "arrow",
    x: 200,
    y: 300,
    x2: 800,
    y2: 300,
    layoutRole: "connector",
    connectorFrom: "a",
    connectorTo: "b",
  };
  const caption: VisualElement = {
    id: "el_caption",
    type: "text",
    text: "STRAIGHT THROUGH THE ARROW",
    x: 500,
    y: 300,
    fontSize: 30,
  };

  const result = resolveSpatialLayout([item(arrow), item(caption)], {
    minimumGap: 8,
    maximumTextShift: 144,
  });

  const movedCaption = result.items.find((entry) => entry.element.id === "el_caption")!.element;
  const movedArrow = result.items.find((entry) => entry.element.id === "el_arrow")!.element;
  assert.ok(
    !boxesOverlap(visualElementBounds(movedCaption), visualElementBounds(movedArrow)),
    "the caption must end up clear of the connector",
  );
  assert.equal(movedArrow.y, 300, "the connector itself is not moved by label repair");
});

test("a connector chip is left on its own line", () => {
  // The opposite case: decoration text is placed deliberately ON a connector and
  // must survive the same pass untouched.
  const arrow: VisualElement = {
    id: "el_e0",
    type: "arrow",
    x: 200,
    y: 300,
    x2: 800,
    y2: 300,
    layoutRole: "connector",
  };
  const chip: VisualElement = {
    id: "el_e0_l",
    type: "text",
    text: "SENDS REQUEST",
    x: 500,
    y: 300,
    fontSize: 28,
    pill: true,
    layoutRole: "decoration",
  };

  const result = resolveSpatialLayout([item(arrow), item(chip)], { minimumGap: 8 });
  const moved = result.items.find((entry) => entry.element.id === "el_e0_l")!.element;
  assert.equal(moved.x, 500);
  assert.equal(moved.y, 300, "a chip stays on the line it explains");
});

test("a bullet list is real estate the solver can see", () => {
  const list: VisualElement = {
    id: "el_list",
    type: "bullets",
    x: 300,
    y: 200,
    width: 400,
    height: 240,
    bullets: [{ text: "FIRST ROW" }, { text: "SECOND ROW" }],
  };
  const caption: VisualElement = {
    id: "el_caption",
    type: "text",
    text: "ON TOP OF THE LIST",
    x: 500,
    y: 320,
    fontSize: 30,
  };

  const result = resolveSpatialLayout([item(list), item(caption)], {
    minimumGap: 8,
    maximumTextShift: 200,
  });
  const movedCaption = result.items.find((entry) => entry.element.id === "el_caption")!.element;
  assert.ok(
    !boxesOverlap(visualElementBounds(movedCaption), visualElementBounds(list)),
    "a whole list used to be invisible to the solver",
  );
});
