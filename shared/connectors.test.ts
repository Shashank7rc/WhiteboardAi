import assert from "node:assert/strict";
import { test } from "node:test";
import { toneTokens } from "./designTokens";
import { boxesOverlap, elementBox, visualElementBounds, visualElementGeometry } from "./geometry";
import { compileVideo } from "./layout";
import { composeSceneGraphPlan, sanitizeGraphScene, type SceneGraphPlan } from "./sceneGraph";
import { estimateTimepoints } from "./ssml";
import { spatialIssues } from "./spatialLayout";
import { flattenBeats, type VisualElement } from "./storyboard";
import { renderFrameSvg } from "./svgFrame";

const retryStorm: SceneGraphPlan = {
  title: "RETRY STORM",
  durationSeconds: 40,
  scenes: [
    {
      title: "HOW A RETRY STORM STARTS",
      beats: [{ narration: "The service times out, and the retries overwhelm the database." }],
      nodes: [
        { id: "c", kind: "icon", concept: "laptop", caption: "CLIENT", role: "normal", beat: 0 },
        { id: "s", kind: "icon", concept: "gear", caption: "SERVICE", role: "normal", beat: 0 },
        { id: "d", kind: "icon", concept: "database", caption: "DATABASE", tone: "bad", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "flow", nodes: ["c", "s", "d"] }],
      edges: [
        { from: "c", to: "s", kind: "arrow", label: "sends request" },
        { from: "s", to: "d", kind: "arrow", label: "times out waiting", tone: "bad" },
      ],
    },
  ],
};

function elementsOf(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
}

test("a loop is routed around intermediate recap nodes", () => {
  const recap: SceneGraphPlan = {
    title: "CYCLE",
    durationSeconds: 40,
    scenes: [
      {
        title: "RECAP",
        beats: [{ narration: "The cycle repeats forever." }],
        nodes: [
          { id: "n0", kind: "icon", concept: "droplet", caption: "ONE", role: "normal", beat: 0 },
          { id: "n1", kind: "icon", concept: "cloud", caption: "TWO", role: "normal", beat: 0 },
          { id: "n2", kind: "icon", concept: "leaf", caption: "THREE", role: "normal", beat: 0 },
          { id: "n3", kind: "icon", concept: "sun", caption: "EVAPORATION", role: "normal", beat: 0 },
          { id: "n4", kind: "icon", concept: "rain", caption: "PRECIPITATION", role: "normal", beat: 0 },
          { id: "n5", kind: "icon", concept: "waves", caption: "COLLECTION", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "checklist", nodes: ["n0", "n1", "n2", "n3", "n4", "n5"] }],
        edges: [{ from: "n5", to: "n3", kind: "loop", label: "REPEATS FOREVER" }],
      },
    ],
  };

  const elements = elementsOf(recap);
  const loop = elements.filter(
    (element) =>
      (element.type === "line" || element.type === "arrow") &&
      element.connectorFrom === "n5" &&
      element.connectorTo === "n3",
  );
  assert.ok(loop.length >= 3, "the loop keeps an orthogonal routed path");
  assert.ok(loop.every((element) => element.layoutRole === "connector"));
  assert.deepEqual(
    spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"),
    [],
    "the loop must not bisect the node between its endpoints",
  );
});

test("a long row edge arcs over an intervening node and is routed only once", () => {
  // Reproduces the generated Precipitation scene that used to produce
  // `..._route3_route3` and then fail the final obstruction gate at the snow
  // icon between FREEZING POINT and RAIN.
  const precipitation: SceneGraphPlan = {
    title: "PRECIPITATION",
    durationSeconds: 40,
    scenes: [
      {
        title: "PRECIPITATION",
        beats: [{ narration: "Above freezing, droplets fall as rain, and the process repeats." }],
        nodes: [
          { id: "cloud", kind: "icon", concept: "cloud", caption: "CLOUD DROPLETS", role: "normal", beat: 0 },
          { id: "gravity", kind: "icon", concept: "weight", caption: "GRAVITY PULLS", role: "normal", beat: 0 },
          { id: "temp", kind: "value", concept: "thermometer", caption: "FREEZING POINT", value: "0 C", role: "primary", beat: 0 },
          { id: "snow", kind: "icon", concept: "snowflake", caption: "FALLS AS SNOW", role: "normal", beat: 0 },
          { id: "rain", kind: "icon", concept: "rain", caption: "FALLS AS RAIN", role: "normal", beat: 0 },
          { id: "ground", kind: "icon", concept: "soil", caption: "THE GROUND", role: "supporting", beat: 0 },
        ],
        zones: [{ arrange: "loopback", nodes: ["cloud", "gravity", "temp", "snow", "rain", "ground"] }],
        edges: [{ from: "temp", to: "rain", kind: "arrow", label: "ABOVE FREEZING", tone: "good" }],
      },
    ],
  };

  const elements = elementsOf(precipitation);
  const longEdge = elements.filter(
    (element) => element.layoutRole === "connector" && element.connectorFrom === "temp" && element.connectorTo === "rain",
  );
  assert.ok(longEdge.length >= 3, "the skip edge uses an orthogonal top-port arc");
  assert.ok(longEdge.every((element) => !/_route\d+_route\d+/.test(element.id)), "segments are never recursively routed");
  assert.deepEqual(
    spatialIssues(elements).filter((issue) => issue.code === "connector_obstruction"),
    [],
    "the arc must clear the snow node between its endpoints",
  );
});

test("a declared edge beats the connector its arrangement implies", () => {
  // `flow` already chains its nodes, and the implied connector used to win —
  // silently discarding the label and tone the designer wrote on that same pair.
  const elements = elementsOf(retryStorm);
  const connectors = elements.filter(
    (element) => (element.type === "arrow" || element.type === "line") && element.layoutRole === "connector",
  );
  assert.equal(connectors.length, 2, "one connector per pair, not two stacked");

  const failing = connectors.find((element) => element.connectorFrom === "s" && element.connectorTo === "d");
  assert.ok(failing, "the service -> database connector exists");
  assert.equal(failing!.tone, "bad", "the declared tone survived");

  const labels = elements.filter((element) => element.pill);
  assert.equal(labels.length, 2, "both declared labels survived");
  assert.ok(labels.some((label) => /TIMES OUT/.test(label.text ?? "")));
});

test("a connector label never covers the icons it runs between", () => {
  // An icon's layout bounds are the union of its drawing AND the caption hung
  // below it, so they cover the empty band between the two — what must stay
  // clear is the drawing itself and the caption, checked separately.
  const elements = elementsOf(retryStorm);
  const icons = elements.filter((element) => element.type === "asset");
  for (const label of elements.filter((element) => element.pill)) {
    const box = visualElementBounds(label);
    for (const icon of icons) {
      const geometry = visualElementGeometry(icon);
      assert.ok(!boxesOverlap(box, elementBox(icon)), `${label.id} covers the ${icon.id} drawing`);
      if (geometry.labelBounds) {
        assert.ok(!boxesOverlap(box, geometry.labelBounds), `${label.id} covers the ${icon.id} caption`);
      }
    }
  }
});

test("a connector label stays with the connector it annotates", () => {
  // The spatial solver used to slide labels to the nearest free space, which
  // detached a chip from the very line it explains. A chip may legitimately step
  // aside to clear the icons, so the property that matters is association: it
  // must stay nearer its OWN connector than any other one in the scene.
  const elements = elementsOf(retryStorm);
  const connectors = elements.filter(
    (element) => (element.type === "arrow" || element.type === "line") && element.layoutRole === "connector",
  );
  const midpoint = (element: VisualElement) => ({
    x: (element.x + (element.x2 ?? element.x)) / 2,
    y: (element.y + (element.y2 ?? element.y)) / 2,
  });

  for (const label of elements.filter((element) => element.pill)) {
    const own = connectors.find((element) => element.id === label.id.replace(/_l$/, ""));
    assert.ok(own, `${label.id} has its connector`);
    const box = visualElementBounds(label);
    const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const distance = (element: VisualElement) => {
      const mid = midpoint(element);
      return Math.hypot(centre.x - mid.x, centre.y - mid.y);
    };
    const ownDistance = distance(own!);
    for (const other of connectors) {
      if (other.id === own!.id) continue;
      assert.ok(
        ownDistance < distance(other),
        `${label.id} sits closer to ${other.id} than to its own ${own!.id}`,
      );
    }
  }
});

test("the failure path renders as a dashed red connector", () => {
  const storyboard = composeSceneGraphPlan(retryStorm);
  const estimate = estimateTimepoints(storyboard);
  const compiled = compileVideo(storyboard, estimate.timepoints, estimate.durationSeconds, {
    width: 1920,
    height: 1080,
    fps: 12,
  });
  const svg = renderFrameSvg(compiled, compiled.scenes[0].beats.at(-1)!.end - 0.05);
  const dashed = new RegExp(`<line[^>]*stroke="${toneTokens.bad.edge}"[^>]*stroke-dasharray=`);
  assert.match(svg, dashed, "the bad-toned connector is dashed and red");
  assert.match(svg, /<line[^>]*stroke="#111"/, "untoned connectors stay the plain pen stroke");
});

test("edge labels carry a clause, not just a verb", () => {
  const scene = sanitizeGraphScene({
    title: "EDGES",
    beats: [{ narration: "The queue backs up and blocks every downstream retry." }],
    nodes: [
      { id: "a", concept: "inbox", caption: "QUEUE" },
      { id: "b", concept: "gear", caption: "WORKER" },
    ],
    zones: [{ arrange: "row", nodes: ["a", "b"] }],
    edges: [{ from: "a", to: "b", kind: "arrow", label: "backs up and blocks every retry", tone: "bad" }],
  });
  assert.ok(scene);
  assert.equal(scene!.edges[0].label, "backs up and blocks every retry");
  assert.equal(scene!.edges[0].tone, "bad");
});

test("chips step clear of other connectors, not just of the line they label", () => {
  // A loop connector arcs over the row, occupying exactly the band a short
  // arrow's chip wants to step into. Placement has to see the whole board.
  const withLoop: SceneGraphPlan = {
    ...retryStorm,
    scenes: [
      {
        ...retryStorm.scenes[0],
        edges: [
          ...retryStorm.scenes[0].edges,
          { from: "d", to: "c", kind: "loop", label: "retries pile up", tone: "bad" },
        ],
      },
    ],
  };

  const elements = elementsOf(withLoop);
  const chips = elements.filter((element) => element.pill);
  assert.equal(chips.length, 3, "every edge kept its label");

  const connectors = elements.filter(
    (element) => element.type === "arrow" || element.type === "line",
  );
  for (const chip of chips) {
    const box = visualElementBounds(chip);
    const ownBase = chip.id.replace(/_l$/, "");
    for (const connector of connectors) {
      if (connector.id.startsWith(ownBase)) continue; // a chip may cover its own line
      assert.ok(
        !boxesOverlap(box, visualElementBounds(connector)),
        `${chip.id} sits on top of ${connector.id}`,
      );
    }
    for (const other of chips) {
      if (other.id === chip.id) continue;
      assert.ok(
        !boxesOverlap(box, visualElementBounds(other)),
        `${chip.id} overlaps ${other.id}`,
      );
    }
  }
});

test("a labelled connector draws when its relation is spoken, not when its second node lands", () => {
  // The connector used to inherit the reveal step of whichever endpoint appeared
  // LATER, so the arrow drew with the second icon. The interesting moment is the
  // relationship itself: "...and then it times out waiting".
  const plan: SceneGraphPlan = {
    title: "RETRY STORM",
    durationSeconds: 40,
    scenes: [
      {
        title: "WHERE IT BREAKS",
        beats: [
          {
            narration: "The client sends a request, the service times out waiting, and the retries pile up.",
          },
        ],
        nodes: [
          { id: "c", kind: "icon", concept: "laptop", caption: "CLIENT", role: "normal", beat: 0 },
          { id: "s", kind: "icon", concept: "gear", caption: "SERVICE", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "flow", nodes: ["c", "s"] }],
        edges: [{ from: "c", to: "s", kind: "arrow", label: "times out waiting", tone: "bad" }],
      },
    ],
  };

  const storyboard = composeSceneGraphPlan(plan);
  const beat = flattenBeats(storyboard)[0];
  const elements = beat.elements ?? [];

  // The relation phrase became a narration cue, so it has a time of its own.
  assert.ok(
    beat.revealCues?.some((cue) => cue.toLowerCase() === "times out waiting"),
    `expected the relation phrase as a cue, got ${JSON.stringify(beat.revealCues)}`,
  );
  const cueStep = beat.revealCues!.findIndex((cue) => cue.toLowerCase() === "times out waiting");

  const connector = elements.find(
    (element) => element.layoutRole === "connector" && element.connectorFrom === "c",
  );
  const chip = elements.find((element) => element.pill);
  assert.ok(connector && chip, "the connector and its chip composed");
  assert.equal(connector!.revealStep, cueStep, "the arrow is cued to the relation phrase");
  assert.equal(chip!.revealStep, cueStep, "and so is its label, or they arrive apart");
});

test("a connector whose label is not in the narration keeps endpoint timing", () => {
  // A cue that does not occur in the sentence has no time, so inventing one would
  // be worse than the endpoint fallback.
  const plan: SceneGraphPlan = {
    title: "RETRY STORM",
    durationSeconds: 40,
    scenes: [
      {
        title: "WHERE IT BREAKS",
        beats: [{ narration: "The client calls the service and everything is fine." }],
        nodes: [
          { id: "c", kind: "icon", concept: "laptop", caption: "CLIENT", role: "normal", beat: 0 },
          { id: "s", kind: "icon", concept: "gear", caption: "SERVICE", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "flow", nodes: ["c", "s"] }],
        edges: [{ from: "c", to: "s", kind: "arrow", label: "collapses under load" }],
      },
    ],
  };

  const beat = flattenBeats(composeSceneGraphPlan(plan))[0];
  assert.ok(
    !(beat.revealCues ?? []).some((cue) => /collapses/i.test(cue)),
    "a phrase absent from the narration must not become a cue",
  );
});

test("a beat is only retimed when every reveal in it can be pinned to spoken words", () => {
  // Reveal step and cue index are the same thing, so giving a connector its own
  // step means every step below it needs a phrase too — otherwise those elements
  // would silently inherit another step's time. When that cannot be satisfied the
  // whole beat keeps the proportional fallback.
  const unpinnable: SceneGraphPlan = {
    title: "PARTIAL",
    durationSeconds: 40,
    scenes: [
      {
        title: "WHERE IT BREAKS",
        beats: [
          // "SERVICE" is spoken; "GATEWAY" is not, so step 1 has no phrase.
          { narration: "The client reaches the service, which then times out waiting." },
        ],
        nodes: [
          { id: "c", kind: "icon", concept: "laptop", caption: "CLIENT", role: "normal", beat: 0 },
          { id: "g", kind: "icon", concept: "shield", caption: "GATEWAY", role: "normal", beat: 0 },
          { id: "s", kind: "icon", concept: "gear", caption: "SERVICE", role: "normal", beat: 0 },
        ],
        zones: [{ arrange: "flow", nodes: ["c", "g", "s"] }],
        edges: [{ from: "g", to: "s", kind: "arrow", label: "times out waiting", tone: "bad" }],
      },
    ],
  };

  const beat = flattenBeats(composeSceneGraphPlan(unpinnable))[0];
  assert.deepEqual(
    beat.revealCues,
    undefined,
    "an incomplete cue list is worse than none — it would mistime the other reveals",
  );
});
