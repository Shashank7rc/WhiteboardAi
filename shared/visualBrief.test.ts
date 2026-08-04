import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PATTERN_USE_LIMIT,
  defaultVisualBrief,
  sanitizeVisualBrief,
  visualBriefRhythmIssues,
  type VideoVisualBrief,
} from "./visualBrief";

const scenes = [
  { title: "THE INPUTS", intent: "three ingredients", beats: ["One.", "Two.", "Three."] },
  { title: "THE PROCESS", intent: "step-by-step pipeline", beats: ["First.", "Then."] },
  { title: "RECAP", intent: "checklist summary", beats: ["One.", "Two.", "Three."] },
];

test("default visual brief assigns scene-specific patterns", () => {
  assert.deepEqual(defaultVisualBrief(scenes).scenes.map((scene) => scene.pattern), ["list", "flow", "checklist"]);
});

test("visual brief sanitizer repairs malformed and missing rows", () => {
  const brief = sanitizeVisualBrief(
    { scenes: [{ pattern: "pie", density: "dense", emphasis: "Percentages" }, { pattern: "invalid" }] },
    scenes,
  );
  assert.equal(brief.scenes.length, scenes.length);
  assert.equal(brief.scenes[0].pattern, "list");
  assert.equal(brief.scenes[0].density, "dense");
  assert.equal(brief.scenes[0].emphasis, "three ingredients");
  assert.equal(brief.scenes[1].pattern, "flow");
  assert.equal(brief.scenes[2].pattern, "checklist");
  assert.deepEqual(visualBriefRhythmIssues(brief, scenes), []);
});

test("visual brief carries a sanitized cross-scene visual bible", () => {
  const brief = sanitizeVisualBrief({
    visualBible: {
      motif: "A recurring blue current",
      titleTreatment: "Centered uppercase",
      transitionRhythm: "Build, hold, reset",
      symbolMap: [
        { concept: "risk", imagery: "cracked shield" },
        { concept: "", imagery: "ignored" },
        { concept: "growth", imagery: "sprouting plant" },
      ],
    },
    scenes: [],
  }, scenes);
  assert.equal(brief.visualBible.motif, "A recurring blue current");
  assert.deepEqual(brief.visualBible.symbolMap, [
    { concept: "risk", imagery: "cracked shield" },
    { concept: "growth", imagery: "sprouting plant" },
  ]);
});

test("semantic compatibility overrides plausible-looking but wrong patterns", () => {
  const brief = sanitizeVisualBrief(
    { scenes: [{ pattern: "flow" }, { pattern: "pie" }, { pattern: "hero" }] },
    scenes,
  );
  assert.deepEqual(brief.scenes.map((scene) => scene.pattern), ["list", "flow", "checklist"]);
});

test("video-wide rhythm prevents adjacent repeats and excessive reuse", () => {
  const processScenes = [
    { title: "INGEST", intent: "step-by-step process", beats: ["First input.", "Then parse."] },
    { title: "TRANSFORM", intent: "pipeline steps", beats: ["First map.", "Then reduce."] },
    { title: "DELIVER", intent: "process flow", beats: ["First send.", "Then arrive."] },
    { title: "RECAP", intent: "summary checklist", beats: ["Ingest.", "Transform.", "Deliver."] },
  ];
  const brief = sanitizeVisualBrief(
    { scenes: processScenes.map(() => ({ pattern: "flow", density: "balanced" })) },
    processScenes,
  );
  assert.deepEqual(brief.scenes.map((scene) => scene.pattern), ["flow", "timeline", "ladder", "checklist"]);
  assert.match(brief.scenes[1].continuity, /Shift from flow to timeline/);
  assert.deepEqual(visualBriefRhythmIssues(brief, processScenes), []);
});

test("rhythm audit reports raw cross-scene violations", () => {
  const raw: VideoVisualBrief = {
    stylePack: "doodle",
    visualBible: defaultVisualBrief(scenes).visualBible,
    scenes: scenes.map((_, sceneIndex) => ({
      sceneIndex,
      pattern: "pie",
      density: "balanced",
      emphasis: "THING",
      continuity: "Same again.",
      avoid: [],
    })),
  };
  const codes = visualBriefRhythmIssues(raw, scenes).map((issue) => issue.code);
  assert.ok(codes.includes("adjacent_pattern_repeat"));
  assert.ok(codes.includes("pattern_overuse"));
  assert.ok(codes.includes("incompatible_pattern"));
});

test("no video ships more than two of any pattern, or two in a row", () => {
  // The credit-score video shipped FIVE consecutive pies: every scene mentioned
  // a percentage, so every scene "required" a pie, and a required pattern used
  // to skip the cap entirely.
  const allPies = Array.from({ length: 6 }, (_, index) => ({
    title: `SHARE ${index + 1}`,
    intent: "what share of the whole this part is",
    beats: ["This part is a percent share of the composition of the whole."],
  }));

  const brief = defaultVisualBrief(allPies);
  const patterns = brief.scenes.map((scene) => scene.pattern);

  const counts = new Map<string, number>();
  for (const pattern of patterns) counts.set(pattern, (counts.get(pattern) ?? 0) + 1);
  for (const [pattern, count] of counts) {
    assert.ok(count <= PATTERN_USE_LIMIT, `${pattern} used ${count} times (limit ${PATTERN_USE_LIMIT}): ${patterns}`);
  }
  for (let i = 1; i < patterns.length; i += 1) {
    assert.notEqual(patterns[i], patterns[i - 1], `scenes ${i} and ${i + 1} repeat ${patterns[i]}`);
  }

  // The scene's real semantics still win where they can: this IS a pie video.
  assert.ok(patterns.includes("pie"), "the required pattern is still used, just not exclusively");
  assert.deepEqual(visualBriefRhythmIssues(brief, allPies), [], "the audit agrees with the normaliser");
});

test("the cap holds even when a whole video is one comparison", () => {
  const allComparisons = Array.from({ length: 5 }, (_, index) => ({
    title: `ROUND ${index + 1}`,
    intent: "contrast the old way with the new way",
    beats: ["Compare the old approach versus the new approach."],
  }));
  const patterns = defaultVisualBrief(allComparisons).scenes.map((scene) => scene.pattern);
  const comparisons = patterns.filter((pattern) => pattern === "comparison").length;
  assert.ok(comparisons <= PATTERN_USE_LIMIT, `comparison used ${comparisons} times: ${patterns}`);
  for (let i = 1; i < patterns.length; i += 1) {
    assert.notEqual(patterns[i], patterns[i - 1]);
  }
});

test("semantic topology outranks percentages and the final-scene default", () => {
  const waterCycle = [
    {
      title: "GLOBAL WATER BUDGET",
      intent: "show the parts of Earth's total water",
      beats: ["Salty ocean water is 97 percent of this water.", "Fresh water is 3 percent of this water."],
    },
    {
      title: "EVAPORATION",
      intent: "show the causal process from solar heat to ocean vapor",
      beats: [
        "Step one is evaporation.",
        "The sun heats the ocean surface.",
        "Heat turns liquid water into invisible gas.",
        "Oceans provide 86 percent of this rising vapor.",
      ],
    },
    {
      title: "THE WATER CYCLE RECAP",
      intent: "close the repeating water cycle through every step",
      beats: [
        "Evaporation and transpiration lift water.",
        "Condensation forms clouds.",
        "Precipitation and collection return water.",
        "The cycle repeats forever.",
      ],
    },
  ];

  assert.deepEqual(
    defaultVisualBrief(waterCycle).scenes.map((scene) => scene.pattern),
    ["pie", "flow", "cycle"],
  );
});

test("water-cycle subtopics use causal grammar instead of keyword templates", () => {
  const scenes = [
    {
      title: "THE SOLAR ENGINE",
      intent: "show three main pathways driven by solar heat",
      beats: [
        "The sun drives the entire water cycle.",
        "This heat creates three main pathways. Path one warms oceans. Path two melts glaciers.",
      ],
    },
    {
      title: "EVAPORATION",
      intent: "compare liquid water with invisible vapor",
      beats: ["Evaporation turns liquid water into invisible vapor.", "Molecules absorb heat and break free."],
    },
    {
      title: "TRANSPIRATION",
      intent: "follow water through a plant",
      beats: ["First roots pull water from soil. Next it travels up the stem. Finally pores release vapor, about 10 percent of air moisture."],
    },
    {
      title: "CONDENSATION",
      intent: "show vapor cooling into droplets",
      beats: ["Condensation turns water vapor back into liquid as it rises from ground level."],
    },
    {
      title: "PRECIPITATION",
      intent: "show the ordered precipitation process",
      beats: ["First droplets grow heavy. Next gravity pulls them down. Finally they fall as rain or snow."],
    },
    {
      title: "RUNOFF AND INFILTRATION",
      intent: "show two main paths on land",
      beats: ["Path one is surface runoff. Path two is infiltration into soil."],
    },
    {
      title: "THE REPEATING LOOP",
      intent: "close the repeating water cycle",
      beats: ["Runoff returns water to the ocean and the cycle repeats forever."],
    },
  ];

  assert.deepEqual(
    defaultVisualBrief(scenes).scenes.map((scene) => scene.pattern),
    ["fanout", "comparison", "flow", "timeline", "ladder", "fanout", "cycle"],
  );
});

test("the word process followed by condensation is not mistaken for pros and cons", () => {
  const processScenes = [
    {
      title: "CONDENSATION",
      intent: "show the process that converts vapor into droplets",
      beats: ["First vapor cools. Next the process converts vapor into droplets."],
    },
    {
      title: "RECAP",
      intent: "summarize the result",
      beats: ["Vapor cools into droplets."],
    },
  ];
  assert.equal(defaultVisualBrief(processScenes).scenes[0].pattern, "flow");
});

test("an endless-loop finale is a cycle, never a generic checklist", () => {
  const scenes = [
    {
      title: "EVAPORATION",
      intent: "show liquid water becoming vapor",
      beats: ["Heat turns liquid water into vapor."],
    },
    {
      title: "THE ENDLESS LOOP",
      intent: "review the same four water-cycle steps",
      beats: ["The same water keeps moving through evaporation, condensation, precipitation, and collection."],
    },
  ];
  assert.equal(defaultVisualBrief(scenes).scenes[1].pattern, "cycle");
});

test("a recycled-water recap is a cycle, not a final-scene checklist", () => {
  const scenes = [
    {
      title: "COLLECTION",
      intent: "return water to the ocean",
      beats: ["Collection returns water to the sea."],
    },
    {
      title: "RECAP OF THE WATER CYCLE",
      intent: "review the five linked water-cycle steps",
      beats: [
        "Water evaporates and transpires, condenses, precipitates, and collects.",
        "This same water has recycled for four billion years.",
      ],
    },
  ];
  assert.equal(defaultVisualBrief(scenes).scenes[1].pattern, "cycle");
});
