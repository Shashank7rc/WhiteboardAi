import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ICON_OUTLINE,
  ICON_PALETTE,
  entryPack,
  findLibraryIcon,
  setIconLibraryEntriesForTesting,
  type IconLibraryEntry,
} from "./iconLibrary";
import { DEFAULT_STYLE_PACK, allStylePacks, isStylePackId, stylePack, stylePackIds } from "./stylePacks";
import { defaultVisualBrief, inferStylePack, sanitizeVisualBrief } from "./visualBrief";
import { styleContractPrompt } from "../worker/iconLibraryGen";
import { resolveOpenMojiAssetInfo } from "./openMojiAssets";
import { validateStoryboard } from "./storyboard";

test("every pack declares a complete, distinct look", () => {
  const packs = allStylePacks();
  assert.equal(packs.length, stylePackIds.length);

  for (const pack of packs) {
    assert.ok(pack.palette.length >= 4, `${pack.id} needs a usable palette`);
    assert.ok(pack.palette.every((hex) => /^#[0-9a-f]{6}$/i.test(hex)), `${pack.id} palette must be hex`);
    assert.match(pack.outline, /^#[0-9a-f]{6}$/i);
    assert.ok(pack.anchorsDir.length > 0);
    assert.ok(pack.useWhen.length > 20, `${pack.id} must tell the director when to pick it`);
    assert.ok(
      pack.styleClause.includes("{{PALETTE}}"),
      `${pack.id} must interpolate its own palette into the contract`,
    );
  }

  // Two packs that share an anchors folder would train each other's style.
  assert.equal(new Set(packs.map((pack) => pack.anchorsDir)).size, packs.length);
  assert.equal(new Set(packs.map((pack) => pack.outline)).size, packs.length);
});

test("the doodle pack still defines the library's exported palette", () => {
  // The scene composer's accent colours are deliberately matched to these, so
  // moving them into a pack must not have changed the values.
  assert.deepEqual(ICON_PALETTE, stylePack("doodle").palette);
  assert.equal(ICON_OUTLINE, stylePack("doodle").outline);
  assert.equal(DEFAULT_STYLE_PACK, "doodle");
});

test("the generation contract carries the chosen pack's own colours", () => {
  const doodle = styleContractPrompt("load balancer", undefined, "doodle");
  const systems = styleContractPrompt("load balancer", undefined, "systems");

  assert.notEqual(doodle, systems, "the two packs must not produce the same prompt");
  for (const hex of stylePack("systems").palette) {
    assert.ok(systems.includes(hex), `systems contract is missing ${hex}`);
  }
  for (const hex of stylePack("doodle").palette) {
    assert.ok(doodle.includes(hex), `doodle contract is missing ${hex}`);
    assert.ok(!systems.includes(hex), `systems contract leaked the doodle colour ${hex}`);
  }

  // The look each pack asks for, in the model's own words.
  assert.match(doodle, /hand-drawn wobble/i);
  assert.match(systems, /NO hand-drawn wobble/i);
  assert.match(systems, /RED means failure/i);

  // Everything outside the STYLE block is shared, so both keep the hard rules.
  for (const prompt of [doodle, systems]) {
    assert.match(prompt, /PURE WHITE background/);
    assert.match(prompt, /ANY text, letters, numbers/);
    assert.match(prompt, /70–80% of the square canvas/);
  }
});

test("an unknown pack id falls back to the default rather than throwing", () => {
  // Manifest rows written before packs existed carry no pack at all.
  assert.equal(stylePack(undefined).id, DEFAULT_STYLE_PACK);
  assert.equal(isStylePackId("systems"), true);
  assert.equal(isStylePackId("watercolour"), false);
  assert.equal(isStylePackId(undefined), false);
});

test("the visual brief picks a pack per video, conservatively", () => {
  const engineering = [
    { title: "THE REQUEST PATH", intent: "how a request travels", beats: ["A client calls the API over HTTP."] },
    { title: "CACHING", intent: "why the cache helps", beats: ["The server checks the cache before the database."] },
    { title: "SCALING OUT", intent: "handling load", beats: ["A load balancer spreads traffic across replicas."] },
  ];
  const nature = [
    { title: "SUNLIGHT", intent: "where energy starts", beats: ["Leaves catch sunlight all day long."] },
    { title: "WATER", intent: "what roots do", beats: ["Roots pull water up through the stem."] },
    { title: "SUGAR", intent: "the result", beats: ["The plant turns all of that into sugar."] },
  ];

  assert.equal(defaultVisualBrief(engineering).stylePack, "systems");
  assert.equal(defaultVisualBrief(nature).stylePack, "doodle");

  // One stray technical word must not flip an entire non-technical video.
  const oneSignal = [
    { title: "MEMORY", intent: "how recall works", beats: ["Your brain stores memory a little like a network."] },
    { title: "SLEEP", intent: "why rest matters", beats: ["Sleep is when those connections settle."] },
  ];
  assert.equal(defaultVisualBrief(oneSignal).stylePack, "doodle");

  // Deterministic: the same script must never flip the whole video's look.
  assert.equal(inferStylePack(engineering), inferStylePack(engineering));
});

test("the director's pack choice is honoured, and nonsense is not", () => {
  const scenes = [
    { title: "ONE", intent: "first idea", beats: ["The first thing happens."] },
    { title: "TWO", intent: "second idea", beats: ["Then the second thing happens."] },
  ];
  assert.equal(sanitizeVisualBrief({ stylePack: "systems", scenes: [] }, scenes).stylePack, "systems");
  assert.equal(
    sanitizeVisualBrief({ stylePack: "watercolour", scenes: [] }, scenes).stylePack,
    defaultVisualBrief(scenes).stylePack,
    "an invented pack falls back to the inferred one",
  );
  assert.equal(sanitizeVisualBrief({ scenes: [] }, scenes).stylePack, defaultVisualBrief(scenes).stylePack);
});

test("the video's pack decides which library icon a scene resolves to", () => {
  // Both packs hold this concept. Whichever pack the video is locked to must be
  // the one that renders, or a systems video quietly picks up a doodle.
  const concept = "test-pack-lock-widget";
  const doodleEntry: IconLibraryEntry = {
    id: "tpl-doodle",
    concept,
    label: concept,
    synonyms: [],
    svgPath: "shared/__fixtures__/optical-bounds.svg",
    pack: "doodle",
    createdAt: new Date().toISOString(),
  };
  const systemsEntry: IconLibraryEntry = {
    id: "tpl-systems",
    concept,
    label: concept,
    synonyms: [],
    svgPath: "shared/__fixtures__/optical-bounds.svg",
    pack: "systems",
    createdAt: new Date().toISOString(),
  };
  setIconLibraryEntriesForTesting([doodleEntry, systemsEntry]);

  try {
    assert.equal(findLibraryIcon(concept, undefined, "doodle")?.id, doodleEntry.id);
    assert.equal(findLibraryIcon(concept, undefined, "systems")?.id, systemsEntry.id);
    assert.equal(
      resolveOpenMojiAssetInfo(
        concept,
        undefined,
        undefined,
        false,
        undefined,
        "icon-library",
        "systems",
      )?.iconRef,
      `iclib:${systemsEntry.id}`,
      "strict asset preflight must bind the video-wide pack",
    );
    // An entry written before packs existed reads as the default pack.
    assert.equal(entryPack({ ...doodleEntry, pack: undefined }), DEFAULT_STYLE_PACK);
  } finally {
    setIconLibraryEntriesForTesting(null);
  }
});

test("the storyboard checkpoint persists its video-wide pack", () => {
  const storyboard = validateStoryboard({
    title: "Pack checkpoint",
    durationSeconds: 20,
    stylePack: "systems",
    scenes: [{
      id: "scene_pack",
      title: "PACK",
      composition: "flow",
      beats: [{
        id: "beat_pack",
        narration: "The same visual dialect survives a resume.",
        visual: {
          type: "asset",
          assetKey: "brain",
          label: "BRAIN",
          shape: "square",
          position: "center",
        },
      }],
    }],
  });
  assert.equal(storyboard.stylePack, "systems");
});
