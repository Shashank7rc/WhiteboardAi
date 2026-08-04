import assert from "node:assert/strict";
import { test } from "node:test";
import { boxesOverlap, visualElementBounds } from "./geometry";
import { composeSceneGraphPlan, type SceneGraphPlan } from "./sceneGraph";
import { flattenBeats, type VisualElement } from "./storyboard";

/**
 * From a real generated video: the spectrum's direction arrow was drawn straight
 * through the band values, so "+ POINTS" and "BIG BOOST" were struck out by a
 * black line. The arrow sat at a FIXED offset below the bands, which a two-line
 * caption's value overshot by a few pixels.
 */
const spectrum: SceneGraphPlan = {
  title: "ALTERNATIVE CREDIT DATA",
  durationSeconds: 40,
  scenes: [
    {
      title: "ALTERNATIVE CREDIT DATA",
      beats: [{ narration: "Utilities help a little, phone and web add points, and rent gives a big boost." }],
      nodes: [
        // One-line caption, then the two-line captions that caused it.
        { id: "u", kind: "icon", caption: "UTILITIES", value: "MODEST", role: "normal", beat: 0 },
        { id: "p", kind: "icon", caption: "PHONE AND WEB", value: "+ POINTS", role: "normal", beat: 0 },
        { id: "r", kind: "icon", caption: "RENT PAYMENTS", value: "BIG BOOST", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "bands", nodes: ["u", "p", "r"] }],
      edges: [],
    },
  ],
};

function elementsOf(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan)).flatMap((beat) => beat.elements ?? []);
}

test("the spectrum's direction arrow never crosses a band's caption or value", () => {
  const elements = elementsOf(spectrum);
  const arrow = elements.find((element) => /_dir$/.test(element.id));
  assert.ok(arrow, "the direction arrow composed");

  const arrowBox = visualElementBounds(arrow!);
  const texts = elements.filter((element) => element.type === "text");
  assert.ok(texts.length >= 6, "captions and values composed");

  for (const text of texts) {
    assert.ok(
      !boxesOverlap(arrowBox, visualElementBounds(text)),
      `the arrow strikes through "${text.text}"`,
    );
  }
});

test("a two-line caption pushes the arrow down rather than being struck out", () => {
  // The one-line variant is the control: with shorter captions the arrow may sit
  // at its natural offset, and must not drift lower for no reason.
  const shortCaptions: SceneGraphPlan = {
    ...spectrum,
    scenes: [
      {
        ...spectrum.scenes[0],
        nodes: spectrum.scenes[0].nodes.map((node) => ({ ...node, caption: "SHORT" })),
      },
    ],
  };

  const wide = visualElementBounds(elementsOf(spectrum).find((e) => /_dir$/.test(e.id))!);
  const narrow = visualElementBounds(elementsOf(shortCaptions).find((e) => /_dir$/.test(e.id))!);
  assert.ok(wide.y >= narrow.y, "taller caption stacks push the arrow down, never up");
});
