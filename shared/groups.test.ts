import assert from "node:assert/strict";
import { test } from "node:test";
import { toneTokens } from "./designTokens";
import { boxesOverlap, unionBoxList, visualElementBounds } from "./geometry";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, sanitizeGraphScene, type SceneGraphPlan } from "./sceneGraph";
import { spatialIssues } from "./spatialLayout";
import { estimateTimepoints } from "./ssml";
import { flattenBeats, type VisualElement } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

function elementsOf(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
}

const panels = (elements: VisualElement[]) => elements.filter((element) => /_g_[^_]+$/.test(element.id));

const twoSides: SceneGraphPlan = {
  title: "WHY AI DEMOS FAIL",
  durationSeconds: 40,
  scenes: [
    {
      title: "DEMO VS PRODUCTION",
      beats: [{ narration: "A demo runs on clean data, but production has none of that." }],
      nodes: [
        { id: "d1", kind: "icon", concept: "laptop", caption: "CLEAN DATA", group: "demo", role: "normal", beat: 0 },
        { id: "d2", kind: "icon", concept: "check", caption: "ONE USER", group: "demo", role: "normal", beat: 0 },
        { id: "p1", kind: "icon", concept: "database", caption: "MESSY DATA", group: "prod", role: "normal", beat: 0 },
        { id: "p2", kind: "icon", concept: "people", caption: "MANY USERS", group: "prod", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "comparison", nodes: ["d1", "d2", "p1", "p2"] }],
      groups: [
        { id: "demo", label: "THE DEMO", tone: "good" },
        { id: "prod", label: "PRODUCTION", tone: "bad" },
      ],
      edges: [],
    },
  ],
};

test("a group panel contains every one of its members", () => {
  const elements = elementsOf(twoSides);
  const drawn = panels(elements);
  assert.equal(drawn.length, 2, "both groups drew a panel");

  for (const [groupId, memberIds] of [["demo", ["d1", "d2"]], ["prod", ["p1", "p2"]]] as const) {
    const panel = drawn.find((element) => element.id.endsWith(`_g_${groupId}`));
    assert.ok(panel, `${groupId} panel composed`);
    assert.equal(panel!.layoutRole, "container");

    const members = elements.filter((element) =>
      memberIds.some((id) => element.id.includes(`_${id}`) && !element.id.includes("_g_")),
    );
    assert.ok(members.length >= memberIds.length, "members composed");
    const memberBox = unionBoxList(members.map(visualElementBounds))!;
    const box = visualElementBounds(panel!);
    assert.ok(
      box.x <= memberBox.x && box.y <= memberBox.y &&
        box.x + box.width >= memberBox.x + memberBox.width &&
        box.y + box.height >= memberBox.y + memberBox.height,
      `${groupId} panel ${JSON.stringify(box)} does not contain its members ${JSON.stringify(memberBox)}`,
    );
  }
});

test("group panels never overlap each other", () => {
  // Interleaving the members is what produces crossing boxes: d, p, d, p across
  // one row means neither group occupies a separable region. A panel that cuts
  // through another group's icons reads as a rendering fault, so it is dropped
  // rather than drawn — the members keep their own tone either way.
  const interleaved: SceneGraphPlan = {
    ...twoSides,
    scenes: [
      {
        ...twoSides.scenes[0],
        nodes: [
          { id: "d1", kind: "icon", concept: "laptop", caption: "CLEAN", group: "demo", role: "normal", beat: 0 },
          { id: "p1", kind: "icon", concept: "database", caption: "MESSY", group: "prod", role: "normal", beat: 0 },
          { id: "d2", kind: "icon", concept: "check", caption: "ONE USER", group: "demo", role: "normal", beat: 0 },
          { id: "p2", kind: "icon", concept: "people", caption: "MANY", group: "prod", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "row", nodes: ["d1", "p1", "d2", "p2"] }],
      },
    ],
  };

  const drawn = panels(elementsOf(interleaved));
  assert.ok(drawn.length <= 1, `expected at most one panel, got ${drawn.length}`);
  for (let i = 0; i < drawn.length; i += 1) {
    for (let j = i + 1; j < drawn.length; j += 1) {
      assert.ok(!boxesOverlap(visualElementBounds(drawn[i]), visualElementBounds(drawn[j])));
    }
  }
});

test("a group heading sits inside its panel and clear of the members", () => {
  const elements = elementsOf(twoSides);
  const heading = elements.find((element) => element.id.endsWith("_g_demo_h"));
  const panel = elements.find((element) => element.id.endsWith("_g_demo"));
  assert.ok(heading && panel, "heading and panel composed");

  const headingBox = visualElementBounds(heading!);
  const panelBox = visualElementBounds(panel!);
  assert.ok(
    headingBox.y >= panelBox.y && headingBox.y + headingBox.height <= panelBox.y + panelBox.height,
    "heading is inside its own panel",
  );

  const members = elements.filter((element) => /_d[12]/.test(element.id));
  for (const member of members) {
    assert.ok(
      !boxesOverlap(headingBox, visualElementBounds(member)),
      `heading collides with ${member.id}`,
    );
  }
});

test("the sanitizer drops empty groups and dangling group references", () => {
  const scene = sanitizeGraphScene({
    title: "GROUPS",
    beats: [{ narration: "Only one of these groups has members." }],
    nodes: [
      { id: "a", concept: "gear", caption: "REAL", group: "used" },
      { id: "b", concept: "cog", caption: "DANGLING", group: "nonexistent" },
    ],
    zones: [{ arrange: "row", nodes: ["a", "b"] }],
    groups: [{ id: "used", label: "USED" }, { id: "empty", label: "EMPTY" }],
  });
  assert.ok(scene);
  assert.deepEqual((scene!.groups ?? []).map((group) => group.id), ["used"], "empty group dropped");
  assert.equal(scene!.nodes.find((node) => node.id === "b")!.group, undefined, "dangling ref cleared");
});

test("a group panel is painted behind its members in the rendered frame", () => {
  const storyboard = composeSceneGraphPlan(twoSides);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);
  const wash = svg.indexOf(toneTokens.good.panel);
  const firstIcon = svg.indexOf("data-icon=");
  assert.ok(wash > -1 && firstIcon > -1);
  assert.ok(wash < firstIcon, "the panel wash must be laid down before any icon");
});

test("grouped nodes in a cards zone use one containment level", () => {
  // Regression from the water-cycle Collection scene: every grouped node got
  // both a card and a group panel, while a connector chip overwrote the heading.
  const collection: SceneGraphPlan = {
    title: "WATER",
    durationSeconds: 40,
    scenes: [
      {
        title: "COLLECTION",
        beats: [
          { narration: "Fallen water gathers on Earth." },
          { narration: "Runoff flows over soil into rivers." },
          { narration: "Infiltration sinks water into the ground." },
          { narration: "Groundwater accumulates slowly." },
        ],
        nodes: [
          { id: "n0", kind: "icon", concept: "droplet", caption: "COLLECTION", role: "normal", beat: 0 },
          { id: "n1", kind: "icon", concept: "waves", caption: "RUNOFF", group: "surface", role: "normal", beat: 1 },
          { id: "n2", kind: "icon", concept: "arrowDown", caption: "INFILTRATION", group: "ground", role: "normal", beat: 2 },
          { id: "n3", kind: "value", concept: "hourglass", caption: "GROUNDWATER", value: "10,000 YRS", group: "ground", role: "normal", beat: 3 },
        ],
        zones: [{ arrange: "cards", nodes: ["n0", "n1", "n2", "n3"] }],
        groups: [
          { id: "surface", label: "SURFACE WATER", tone: "neutral" },
          { id: "ground", label: "GROUNDWATER SYSTEM", tone: "good" },
        ],
        edges: [
          { from: "n0", to: "n1", kind: "arrow", label: "FLOWS OVER SOIL" },
          { from: "n0", to: "n2", kind: "arrow", label: "SINKS DOWN" },
          { from: "n2", to: "n3", kind: "arrow", label: "SLOW ACCUMULATION", tone: "good" },
        ],
      },
    ],
  };

  const elements = elementsOf(collection);
  const nodeCards = elements.filter((element) => element.id.includes("_card_"));
  assert.deepEqual(
    nodeCards.map((element) => element.layoutNodeId),
    ["n0"],
    "group panels replace, rather than duplicate, member cards",
  );

  const containers = elements.filter((element) => element.layoutRole === "container");
  for (let i = 0; i < containers.length; i += 1) {
    for (let j = i + 1; j < containers.length; j += 1) {
      assert.ok(
        !boxesOverlap(visualElementBounds(containers[i]), visualElementBounds(containers[j])),
        `${containers[i].id} overlaps ${containers[j].id}`,
      );
    }
  }

  const structural = spatialIssues(elements).filter(
    (issue) => issue.code === "container_collision" || issue.code === "decoration_overlap",
  );
  assert.deepEqual(structural, [], "no border or heading/chip collisions remain");
});

test("relationship layouts do not add redundant group panels", () => {
  const fanout: SceneGraphPlan = {
    title: "WATER",
    durationSeconds: 30,
    scenes: [{
      title: "TWO PATHS",
      beats: [{ narration: "Water either runs over land or sinks underground." }],
      nodes: [
        { id: "water", kind: "icon", concept: "droplet", caption: "WATER", role: "normal", beat: 0 },
        { id: "runoff", kind: "icon", concept: "river", caption: "RUNOFF", group: "surface", role: "normal", beat: 0 },
        { id: "infiltration", kind: "icon", concept: "roots", caption: "INFILTRATION", group: "ground", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "fanout", nodes: ["water", "runoff", "infiltration"] }],
      groups: [
        { id: "surface", label: "SURFACE" },
        { id: "ground", label: "UNDERGROUND" },
      ],
      edges: [],
    }],
  };

  const elements = elementsOf(fanout);
  assert.equal(
    elements.filter((element) => element.layoutRole === "container").length,
    0,
    "fanout arrows already express membership; panels would shrink and clutter the composition",
  );
  assert.equal(
    elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length,
    2,
  );
});

test("a connected ladder does not wrap its final steps in a redundant panel", () => {
  const nodes = ["fallen", "runoff", "soil", "rocks", "storage"];
  const plan: SceneGraphPlan = {
    title: "WATER",
    durationSeconds: 40,
    scenes: [{
      title: "COLLECTION AND RUNOFF",
      beats: nodes.map((id) => ({ narration: `${id} advances the collection process.` })),
      nodes: nodes.map((id, index) => ({
        id,
        kind: "icon" as const,
        concept: index === 4 ? "water" : id,
        caption: id.toUpperCase(),
        ...(index >= 3 ? { group: "underground" } : {}),
        role: index === 0 || index === 4 ? "primary" as const : "normal" as const,
        beat: index,
      })),
      zones: [{ arrange: "ladder", nodes }],
      groups: [{ id: "underground", label: "UNDERGROUND" }],
      edges: [],
    }],
  };
  const elements = elementsOf(plan);
  const icons = elements.filter((element) => element.type === "asset");
  assert.equal(panels(elements).length, 0, "the ladder already communicates membership and direction");
  assert.equal(elements.filter((element) => element.type === "arrow" && element.layoutRole === "connector").length, 4);
  assert.ok(icons.every((icon) => (icon.width ?? 0) >= 190), "five ladder steps stay presentation scale");
  assert.deepEqual(spatialIssues(elements), []);
});

test("relationship suppression is local to its zone and independent of zone order", () => {
  for (const relationFirst of [true, false]) {
    const relationship = { arrange: "fanout" as const, nodes: ["source", "pathA", "pathB"] };
    const context = { arrange: "row" as const, nodes: ["soil", "river"] };
    const plan: SceneGraphPlan = {
      title: "WATER",
      durationSeconds: 30,
      scenes: [{
        title: "PATHS AND CONTEXT",
        beats: [{ narration: "Water takes two paths while soil and rivers provide context." }],
        nodes: [
          { id: "source", kind: "icon", concept: "droplet", caption: "WATER", role: "normal", beat: 0 },
          { id: "pathA", kind: "icon", concept: "river", caption: "RUNOFF", group: "paths", role: "normal", beat: 0 },
          { id: "pathB", kind: "icon", concept: "roots", caption: "INFILTRATION", group: "paths", role: "normal", beat: 0 },
          { id: "soil", kind: "icon", concept: "soil", caption: "SOIL", group: "context", role: "normal", beat: 0 },
          { id: "river", kind: "icon", concept: "waves", caption: "RIVERS", group: "context", role: "normal", beat: 0 },
        ],
        zones: relationFirst ? [relationship, context] : [context, relationship],
        groups: [
          { id: "paths", label: "TWO PATHS" },
          { id: "context", label: "LANDSCAPE" },
        ],
        edges: [],
      }],
    };
    const drawn = panels(elementsOf(plan));
    assert.deepEqual(
      drawn.map((panel) => panel.id.split("_g_")[1]).sort(),
      ["context"],
      `only the unrelated context panel remains when relationFirst=${relationFirst}`,
    );
  }
});
