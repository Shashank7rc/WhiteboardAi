import assert from "node:assert/strict";
import { test } from "node:test";
import { toneTokens } from "./designTokens";
import { boxesOverlap, visualElementBounds } from "./geometry";
import { composeSceneGraphPlan, sanitizeGraphScene, type SceneGraphPlan } from "./sceneGraph";
import { flattenBeats, type VisualElement } from "./storyboard";

const retrieval: SceneGraphPlan = {
  title: "WHY RAG ANSWERS GO WRONG",
  durationSeconds: 40,
  scenes: [
    {
      title: "WHERE RETRIEVAL BREAKS",
      beats: [{ narration: "The chunker splits badly, so retrieval returns the wrong context." }],
      nodes: [
        {
          id: "ch",
          kind: "icon",
          concept: "scissors",
          caption: "CHUNKER",
          role: "normal",
          beat: 0,
          annotation: { text: "splits mid sentence", tone: "bad" },
        },
        { id: "rt", kind: "icon", concept: "magnifier", caption: "RETRIEVAL", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "flow", nodes: ["ch", "rt"] }],
      edges: [],
    },
  ],
};

function elementsOf(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
}

test("a margin note is pinned beside its node in the note's tone", () => {
  const elements = elementsOf(retrieval);
  const note = elements.find((element) => element.id.endsWith("_ch_n"));
  assert.ok(note, "the annotation composed");
  assert.equal(note!.textFill, toneTokens.bad.ink);
  assert.equal(note!.tone, "bad");
  assert.equal(note!.layoutRole, "decoration", "the solver must not slide a note off its node");
  assert.match(note!.text ?? "", /SPLITS MID/);
});

test("a margin note never lands on top of the diagram", () => {
  const elements = elementsOf(retrieval);
  const note = elements.find((element) => element.id.endsWith("_ch_n"))!;
  const box = visualElementBounds(note);
  for (const other of elements) {
    if (other.id === note.id) continue;
    assert.ok(
      !boxesOverlap(box, visualElementBounds(other)),
      `the note overlaps ${other.id}`,
    );
  }
});

test("a note sits closer to the node it annotates than to any other", () => {
  const elements = elementsOf(retrieval);
  const note = visualElementBounds(elements.find((element) => element.id.endsWith("_ch_n"))!);
  const noteCentre = { x: note.x + note.width / 2, y: note.y + note.height / 2 };
  const distanceTo = (nodeId: string) => {
    const icon = visualElementBounds(elements.find((element) => element.id.endsWith(`_${nodeId}`))!);
    return Math.hypot(noteCentre.x - (icon.x + icon.width / 2), noteCentre.y - (icon.y + icon.height / 2));
  };
  assert.ok(distanceTo("ch") < distanceTo("rt"), "the note belongs to the chunker");
});

test("an annotation defaults to the warning tone and accepts a bare string", () => {
  const scene = sanitizeGraphScene({
    title: "NOTES",
    beats: [{ narration: "This step is the one that quietly loses data." }],
    nodes: [{ id: "a", concept: "gear", caption: "STEP", annotation: "quietly drops rows" }],
    zones: [{ arrange: "row", nodes: ["a"] }],
  });
  assert.ok(scene);
  assert.equal(scene!.nodes[0].annotation?.text, "quietly drops rows");
  assert.equal(scene!.nodes[0].annotation?.tone, undefined, "tone stays unset in the plan");

  const elements = flattenBeats(
    composeSceneGraphPlan({ title: "NOTES", durationSeconds: 40, scenes: [scene!] }),
  ).flatMap((beat) => beat.elements ?? []);
  const note = elements.find((element) => element.id.endsWith("_a_n"));
  assert.ok(note, "the note composed");
  assert.equal(note!.tone, "warn", "an unset tone renders as a warning — a note exists to flag something");
});
