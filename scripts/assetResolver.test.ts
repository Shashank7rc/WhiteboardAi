import assert from "node:assert/strict";
import { test } from "node:test";
import type { Storyboard } from "../shared/storyboard";
import { iconLibraryEntryById } from "../shared/iconLibrary";
import { setLibraryMatches } from "../shared/iconLibraryEmbeddings";
import { resolveOpenMojiAssetInfo } from "../shared/openMojiAssets";
import { contextualIconQuery, setQueryMatches } from "../shared/openMojiEmbeddings";
import { opticalMetadataOf, prepareStoryboardAssets } from "../worker/assetResolver";

const fixturePath = "shared/__fixtures__/optical-bounds.svg";

test("asset preflight records normalized optical bounds and center", async () => {
  const metadata = await opticalMetadataOf(fixturePath);
  assert.ok(metadata.opticalBounds);
  assert.ok(metadata.opticalCenter);
  assert.ok(Math.abs(metadata.opticalBounds.x - 0.25) < 0.01);
  assert.ok(Math.abs(metadata.opticalBounds.y - 0.1) < 0.01);
  assert.ok(Math.abs(metadata.opticalBounds.width - 0.5) < 0.01);
  assert.ok(Math.abs(metadata.opticalBounds.height - 0.8) < 0.01);
  assert.ok(Math.abs(metadata.opticalCenter.x - 0.5) < 0.01);
  assert.ok(Math.abs(metadata.opticalCenter.y - 0.5) < 0.01);
});
test("existing deterministic bindings are upgraded with optical metadata", async () => {
  const storyboard: Storyboard = {
    title: "Fixture",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_fixture",
        title: "FIXTURE",
        composition: "flow",
        beats: [
          {
            id: "beat_fixture",
            narration: "A deterministic fixture is already bound.",
            visual: {
              type: "asset",
              assetKey: "generic",
              label: "FIXTURE",
              shape: "square",
              position: "center",
              resolvedAsset: {
                provider: "local-openmoji",
                iconRef: "fixture",
                svgPath: fixturePath,
              },
            },
          },
        ],
      },
    ],
  };
  const prepared = await prepareStoryboardAssets(storyboard, { stylePolicy: "house" });
  const binding = prepared.storyboard.scenes[0].beats[0].visual.resolvedAsset;
  assert.ok(binding?.opticalBounds);
  assert.ok(binding?.opticalCenter);
  assert.equal(
    prepared.records.length,
    1,
    "checkpoint bindings must be represented in the style audit",
  );
  assert.equal(prepared.records[0].strategy, "checkpoint-bound");
  assert.equal(prepared.style.preferredProvider, "icon-library");
  assert.equal(
    prepared.style.exceptions.length,
    1,
    "an immutable cross-style checkpoint is an explicit exception",
  );
});

test("strict provider resolution never leaks across icon dialects", () => {
  const house = resolveOpenMojiAssetInfo(
    "brain",
    undefined,
    undefined,
    false,
    undefined,
    "icon-library",
  );
  const openMoji = resolveOpenMojiAssetInfo(
    "brain",
    undefined,
    undefined,
    false,
    undefined,
    "local-openmoji",
  );
  assert.equal(house?.provider, "icon-library");
  assert.equal(openMoji?.provider, "local-openmoji");

  const houseOnly = resolveOpenMojiAssetInfo(
    "piggyBank",
    undefined,
    undefined,
    false,
    undefined,
    "icon-library",
  );
  assert.ok(!houseOnly || houseOnly.provider === "icon-library");
});

test("semantic cache keys include scene meaning, not only the noun", () => {
  const finance = contextualIconQuery("bank", "BANK", "Interest is paid on a savings account.");
  const river = contextualIconQuery("bank", "BANK", "The river overflowed its eastern bank.");
  assert.notEqual(finance, river);
  assert.equal(
    contextualIconQuery("bank", "BANK", "Interest is paid on a savings account."),
    finance,
    "the contextual key must be deterministic",
  );
});

test("preflight assigns distinct glyphs to distinct concepts inside one scene", async () => {
  const storyboard: Storyboard = {
    title: "No duplicate glyphs",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_distinct",
        title: "TWO IDEAS",
        composition: "flow",
        beats: [
          {
            id: "beat_distinct",
            narration: "A general idea becomes one bright insight.",
            visual: {
              type: "asset",
              assetKey: "generic",
              label: "IDEAS",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_idea_a",
                type: "asset",
                assetKey: "generic",
                label: "GENERAL IDEA",
                x: 300,
                y: 360,
                width: 180,
                height: 180,
              },
              {
                id: "el_idea_b",
                type: "asset",
                assetKey: "lightbulb",
                label: "INSIGHT",
                x: 900,
                y: 360,
                width: 180,
                height: 180,
              },
            ],
          },
        ],
      },
    ],
  };
  const prepared = await prepareStoryboardAssets(storyboard, { stylePolicy: "openmoji" });
  const elements = prepared.storyboard.scenes[0].beats[0].elements ?? [];
  const refs = elements.map((element) => element.resolvedAsset?.iconRef).filter(Boolean);
  assert.equal(refs.length, 2);
  assert.equal(new Set(refs).size, 2, "two different concepts must not share one glyph");
});

test("house policy binds known assets coherently before persistence", async () => {
  const storyboard: Storyboard = {
    title: "House lock",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_house",
        title: "HOUSE",
        composition: "flow",
        beats: [
          {
            id: "beat_house",
            narration: "The brain explains the idea.",
            visual: {
              type: "asset",
              assetKey: "brain",
              label: "BRAIN",
              shape: "square",
              position: "center",
            },
          },
        ],
      },
    ],
  };
  const prepared = await prepareStoryboardAssets(storyboard, { stylePolicy: "house" });
  assert.equal(
    prepared.storyboard.scenes[0].beats[0].visual.resolvedAsset?.provider,
    "icon-library",
  );
  assert.equal(prepared.style.cohesionScore, 1);
  assert.equal(prepared.style.meetsTarget, true);
  assert.deepEqual(prepared.style.exceptions, []);
});

test("best-match policy remains an explicit compatibility escape hatch", async () => {
  const storyboard: Storyboard = {
    title: "Compatibility",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_compat",
        title: "COMPATIBILITY",
        composition: "flow",
        beats: [
          {
            id: "beat_compat",
            narration: "A piggy bank stores savings.",
            visual: {
              type: "asset",
              assetKey: "piggyBank",
              label: "SAVINGS",
              shape: "square",
              position: "center",
            },
          },
        ],
      },
    ],
  };
  const prepared = await prepareStoryboardAssets(storyboard, { stylePolicy: "best-match" });
  assert.equal(
    prepared.storyboard.scenes[0].beats[0].visual.resolvedAsset?.provider,
    "local-openmoji",
  );
  assert.equal(prepared.style.policy, "best-match");
  assert.equal(prepared.style.strict, false);
});

test("rich scenes do not resolve their hidden legacy representative visual", async () => {
  const storyboard: Storyboard = {
    title: "Rich",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_rich",
        title: "RICH",
        composition: "flow",
        beats: [
          {
            id: "beat_rich",
            narration: "Only the positioned rich element is rendered.",
            visual: {
              type: "asset",
              assetKey: "unrenderedLegacyPlaceholder",
              label: "HIDDEN",
              shape: "square",
              position: "center",
            },
            elements: [
              {
                id: "el_bound",
                type: "asset",
                assetKey: "brain",
                x: 200,
                y: 200,
                width: 160,
                height: 160,
                resolvedAsset: {
                  provider: "icon-library",
                  iconRef: "iclib:brain",
                  svgPath: "assets/generated/icon-library/svg/brain.svg",
                },
              },
            ],
          },
        ],
      },
    ],
  };
  const prepared = await prepareStoryboardAssets(storyboard, { stylePolicy: "house" });
  assert.equal(prepared.records.length, 1);
  assert.equal(prepared.records[0].assetKey, "brain");
  assert.equal(prepared.storyboard.scenes[0].beats[0].visual.resolvedAsset, undefined);
});

test("image-model 429 circuit-breaks queued generation and binds weak local matches", async () => {
  const assetKey = "rateLimitFallbackFixture";
  const secondAssetKey = "rateLimitFallbackFixtureTwo";
  const thirdAssetKey = "rateLimitFallbackFixtureThree";
  const label = "RARE FALLBACK";
  const sceneTitle = "EMERGENCY LOOKUP";
  const narration = "A rare fallback keeps the explanation moving.";
  const query = contextualIconQuery(assetKey, label, `${sceneTitle}. ${narration}`);
  const secondQuery = contextualIconQuery(secondAssetKey, label, `${sceneTitle}. ${narration}`);
  const thirdQuery = contextualIconQuery(thirdAssetKey, label, `${sceneTitle}. ${narration}`);
  const library = iconLibraryEntryById("brain");
  const openMoji = resolveOpenMojiAssetInfo(
    "brain",
    undefined,
    undefined,
    false,
    undefined,
    "local-openmoji",
  );
  assert.ok(library);
  assert.ok(openMoji);

  // Both candidates deliberately sit below the normal 0.66 confidence floor,
  // which is why this request reaches novel generation in the first place.
  setLibraryMatches(query, [
    { id: library.id, label: library.label, svgPath: library.svgPath, score: 0.44 },
  ]);
  setQueryMatches(query, [
    {
      hexcode: openMoji.iconRef.replace("openmoji:", ""),
      label: openMoji.label ?? "brain",
      svgPath: openMoji.svgPath,
      score: 0.61,
    },
  ]);
  setLibraryMatches(secondQuery, [
    { id: library.id, label: library.label, svgPath: library.svgPath, score: 0.44 },
  ]);
  setQueryMatches(secondQuery, [
    {
      hexcode: openMoji.iconRef.replace("openmoji:", ""),
      label: openMoji.label ?? "brain",
      svgPath: openMoji.svgPath,
      score: 0.61,
    },
  ]);
  setLibraryMatches(thirdQuery, [
    { id: library.id, label: library.label, svgPath: library.svgPath, score: 0.44 },
  ]);
  setQueryMatches(thirdQuery, [
    {
      hexcode: openMoji.iconRef.replace("openmoji:", ""),
      label: openMoji.label ?? "brain",
      svgPath: openMoji.svgPath,
      score: 0.61,
    },
  ]);

  const storyboard: Storyboard = {
    title: "Rate-limit fallback",
    durationSeconds: 20,
    scenes: [
      {
        id: "scene_rate_limit",
        title: sceneTitle,
        composition: "flow",
        beats: [
          {
            id: "beat_rate_limit",
            narration,
            visual: { type: "asset", assetKey, label, shape: "square", position: "center" },
          },
        ],
      },
      {
        id: "scene_rate_limit_two",
        title: sceneTitle,
        composition: "flow",
        beats: [
          {
            id: "beat_rate_limit_two",
            narration,
            visual: {
              type: "asset",
              assetKey: secondAssetKey,
              label,
              shape: "square",
              position: "center",
            },
          },
        ],
      },
      {
        id: "scene_rate_limit_three",
        title: sceneTitle,
        composition: "flow",
        beats: [
          {
            id: "beat_rate_limit_three",
            narration,
            visual: {
              type: "asset",
              assetKey: thirdAssetKey,
              label,
              shape: "square",
              position: "center",
            },
          },
        ],
      },
    ],
  };

  let generationCalls = 0;
  let markSecondStarted!: () => void;
  const secondStarted = new Promise<void>((resolve) => {
    markSecondStarted = resolve;
  });
  const previousConcurrency = process.env.NOVEL_ICON_CONCURRENCY;
  process.env.NOVEL_ICON_CONCURRENCY = "2";
  const prepared = await (async () => {
    try {
      return await prepareStoryboardAssets(storyboard, {
        stylePolicy: "house",
        novelIconBudget: 3,
        iconGenerator: async (input) => {
          generationCalls += 1;
          assert.equal(input.failFastOnRateLimit, true);
          if (generationCalls === 1) {
            // Ensure a second call is already in flight when this 429 trips the
            // breaker. It may finish; the third queued call must never start.
            await secondStarted;
          } else if (generationCalls === 2) {
            markSecondStarted();
            await new Promise((resolve) => setTimeout(resolve, 10));
          } else {
            assert.fail("a queued icon request started after the rate-limit circuit opened");
          }
          return {
            ok: false,
            failureKind: "rate-limited",
            reason: "fixture image quota",
            retryAfterMs: 60_000,
            model: "fixture-image-model",
          };
        },
      });
    } finally {
      if (previousConcurrency === undefined) delete process.env.NOVEL_ICON_CONCURRENCY;
      else process.env.NOVEL_ICON_CONCURRENCY = previousConcurrency;
    }
  })();

  assert.equal(prepared.generatedAttempts, 3);
  assert.equal(generationCalls, 2, "the in-flight call may finish, while the third stays queued");
  const binding = prepared.storyboard.scenes[0].beats[0].visual.resolvedAsset;
  assert.equal(binding?.iconRef, openMoji.iconRef);
  assert.equal(binding?.provider, "local-openmoji");
  assert.equal(
    prepared.storyboard.scenes[1].beats[0].visual.resolvedAsset?.iconRef,
    openMoji.iconRef,
  );
  assert.equal(
    prepared.storyboard.scenes[2].beats[0].visual.resolvedAsset?.iconRef,
    openMoji.iconRef,
  );
  assert.equal(prepared.records[0].strategy, "openmoji-semantic");
  assert.notEqual(prepared.records[0].provider, "unresolved");
});
