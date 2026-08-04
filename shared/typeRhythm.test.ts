import assert from "node:assert/strict";
import { test } from "node:test";
import { typeRhythm, typographyTokens, valueBaselineBelow } from "./designTokens";
import { composeSceneGraphPlan, type SceneGraphPlan } from "./sceneGraph";
import { flattenBeats, type VisualElement } from "./storyboard";

/**
 * Every arrangement that draws type goes through here. The composer used to pick
 * a size per call site, so the same role read at three sizes across arrangements
 * — and sizes below the renderer's floor made the layout measure something the
 * frame never drew.
 */
const everyArrangement: SceneGraphPlan = {
  title: "TYPE RHYTHM",
  durationSeconds: 90,
  scenes: [
    {
      title: "SPECTRUM",
      beats: [{ narration: "Scores run from poor to excellent across four bands." }],
      nodes: [
        { id: "b1", kind: "icon", caption: "POOR", value: "300-579", role: "normal", beat: 0 },
        { id: "b2", kind: "icon", caption: "GOOD", value: "670-739", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "bands", nodes: ["b1", "b2"] }],
      edges: [],
    },
    {
      title: "HISTORY",
      beats: [{ narration: "The standard arrived in two stages over a decade." }],
      nodes: [
        { id: "t1", kind: "icon", concept: "scroll", caption: "DRAFT", value: "2014", role: "normal", beat: 0 },
        { id: "t2", kind: "icon", concept: "trophy", caption: "FINAL", value: "2024", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "timeline", nodes: ["t1", "t2"] }],
      edges: [],
    },
    {
      title: "THE NUMBER",
      beats: [{ narration: "Ten thousand requests arrive every second." }],
      nodes: [
        { id: "v1", kind: "value", concept: "rocket", caption: "PER SECOND", value: "10,000", role: "primary", beat: 0 },
        { id: "n1", kind: "note", caption: "3,000 / 10,000 = 30%", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "row", nodes: ["v1", "n1"] }],
      edges: [],
    },
    {
      title: "FACTORS",
      beats: [{ narration: "Three factors decide the result, each worth naming." }],
      nodes: [
        { id: "l1", kind: "icon", concept: "clock", caption: "TIMING", value: "35%", role: "normal", beat: 0 },
        { id: "l2", kind: "icon", concept: "wallet", caption: "AMOUNT", value: "30%", role: "normal", beat: 0 },
        { id: "l3", kind: "icon", concept: "shield", caption: "SAFETY", value: "35%", role: "normal", beat: 0 },
      ],
      zones: [{ arrange: "list", nodes: ["l1", "l2", "l3"] }],
      edges: [],
    },
  ],
};

function composedText(plan: SceneGraphPlan): VisualElement[] {
  return flattenBeats(composeSceneGraphPlan(plan))
    .flatMap((beat) => beat.elements ?? [])
    .filter((element) => element.type === "text");
}

test("no composed text is smaller than the size the renderer will draw", () => {
  // richText floors at typographyTokens.textMinimum. Composing below it meant
  // layout measured 25px while the frame drew 28 — every downstream decision
  // (fit scale, de-overlap, legibility) was solving against a fiction.
  for (const element of composedText(everyArrangement)) {
    const size = element.fontSize ?? typographyTokens.textMinimum;
    assert.ok(
      size >= typographyTokens.textMinimum,
      `${element.id} composes at ${size}px but renders at ${typographyTokens.textMinimum}px`,
    );
  }
});

test("every composed size is a role in the rhythm, not a one-off", () => {
  const allowed = new Set<number>([
    typeRhythm.caption,
    typeRhythm.note,
    typeRhythm.valueCompact,
    typeRhythm.value,
    typeRhythm.valueHero,
  ]);
  const used = new Set<number>();
  for (const element of composedText(everyArrangement)) {
    const size = element.fontSize ?? typeRhythm.caption;
    used.add(size);
    assert.ok(allowed.has(size), `${element.id} uses ${size}px, which is not a rhythm role`);
  }
  assert.ok(used.size >= 3, `expected several roles across these arrangements, saw ${[...used]}`);
});

test("the rhythm is a ladder: each role is distinctly larger than the last", () => {
  const ladder = [
    typeRhythm.caption,
    typeRhythm.valueCompact,
    typeRhythm.note,
    typeRhythm.value,
    typeRhythm.valueHero,
  ];
  for (let i = 1; i < ladder.length; i += 1) {
    assert.ok(ladder[i] > ladder[i - 1], `${ladder[i]} must exceed ${ladder[i - 1]}`);
    assert.ok(
      ladder[i] / ladder[i - 1] >= 1.15,
      `${ladder[i - 1]} -> ${ladder[i]} is too small a step to read as a different role`,
    );
  }
  assert.equal(typeRhythm.caption, typographyTokens.textMinimum, "the base IS the legibility floor");
});

test("a value sits below its caption by the rhythm's gap, whatever the line count", () => {
  const oneLine = valueBaselineBelow(100, 1, typeRhythm.value);
  const twoLine = valueBaselineBelow(100, 2, typeRhythm.value);
  assert.ok(twoLine > oneLine, "a second caption line pushes the value down");
  assert.equal(
    twoLine - oneLine,
    typeRhythm.captionLineHeight,
    "each extra line costs exactly one line height — no ad-hoc fudge",
  );
});
