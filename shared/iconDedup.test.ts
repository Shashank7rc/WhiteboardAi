import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DEDUP_THRESHOLD, candidateFromEntry, planIconDedup, type DedupCandidate } from "./iconDedup";
import { openMojiFallbackEnabled, OPENMOJI_RETIREMENT_COVERAGE } from "./openMojiRetirement";
import type { StylePackId } from "./stylePacks";
import { numericArg } from "./numericArg";

/** A unit vector at `angle` radians — similarity is then exactly cos(difference). */
function vectorAt(angle: number): number[] {
  return [Math.cos(angle), Math.sin(angle)];
}

function candidate(
  id: string,
  angle: number,
  overrides: Partial<DedupCandidate> = {},
): DedupCandidate {
  return {
    id,
    concept: id,
    label: id,
    synonyms: [],
    pack: "doodle" as StylePackId,
    quality: 0.5,
    vector: vectorAt(angle),
    ...overrides,
  };
}

test("near-identical icons collapse to one, distinct ones are left alone", () => {
  const clusters = planIconDedup(
    [
      candidate("trash-can", 0),
      candidate("waste-basket", 0.05), // cos 0.05 ≈ 0.9988
      candidate("rocket", 1.2), // far away
    ],
    DEFAULT_DEDUP_THRESHOLD,
  );

  assert.equal(clusters.length, 1, "only the duplicate pair forms a cluster");
  assert.equal(clusters[0].drop.length, 1);
  assert.ok(
    [clusters[0].keep, clusters[0].drop[0].id].sort().join(",") === "trash-can,waste-basket",
    "the cluster is the two bin icons",
  );
});

test("similarity is transitive: a chain of near-duplicates becomes ONE icon", () => {
  // A~B and B~C but A and C are further apart. The goal is one icon per visual
  // concept, so all three must land in the same cluster rather than two pairs.
  const clusters = planIconDedup(
    [candidate("a", 0), candidate("b", 0.3), candidate("c", 0.6)],
    0.94,
  );
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].drop.length, 2, "all three collapse together");
});

test("the same concept in two packs is never merged", () => {
  // Identical vectors, different packs — drawing one concept in both the doodle
  // and the systems style is the entire point of packs.
  const clusters = planIconDedup(
    [
      candidate("gear", 0, { pack: "doodle" }),
      candidate("systems-gear", 0, { pack: "systems" }),
    ],
    DEFAULT_DEDUP_THRESHOLD,
  );
  assert.deepEqual(clusters, []);
});

test("the better icon survives, and inherits every name it must answer to", () => {
  const clusters = planIconDedup(
    [
      candidate("weak", 0, { quality: 0.2, synonyms: ["bin"], concept: "weak", label: "Weak Bin" }),
      candidate("strong", 0.02, { quality: 0.9, synonyms: ["rubbish"], concept: "strong", label: "Strong Bin" }),
    ],
    DEFAULT_DEDUP_THRESHOLD,
  );

  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].keep, "strong", "higher QA wins");
  // Nothing that used to resolve may become unfindable after a merge.
  for (const term of ["bin", "weak", "Weak Bin", "rubbish"]) {
    assert.ok(clusters[0].mergedSynonyms.includes(term), `survivor lost the term "${term}"`);
  }
  assert.ok(!clusters[0].mergedSynonyms.includes("strong"), "its own concept is not repeated as a synonym");
});

test("the merge plan is deterministic regardless of input order", () => {
  const forward = planIconDedup([candidate("a", 0), candidate("b", 0.02)], DEFAULT_DEDUP_THRESHOLD);
  const reverse = planIconDedup([candidate("b", 0.02), candidate("a", 0)], DEFAULT_DEDUP_THRESHOLD);
  assert.equal(forward[0].keep, reverse[0].keep, "re-running must not propose the opposite merge");
});

test("QA quality ranks a rejected icon below any accepted one", () => {
  const accepted = candidateFromEntry(
    {
      id: "good", concept: "good", label: "good", synonyms: [], svgPath: "a.svg", createdAt: "",
      qa: { depicts: true, styleOk: true, inkFrac: 0.2, coverage: 0.5 },
    },
    [1, 0],
  );
  const rejected = candidateFromEntry(
    {
      id: "bad", concept: "bad", label: "bad", synonyms: [], svgPath: "b.svg", createdAt: "",
      qa: { depicts: false, styleOk: true, inkFrac: 0.2, coverage: 0.95 },
    },
    [1, 0],
  );
  assert.ok(accepted.quality > rejected.quality, "a failed judgement never outranks a passing one");
});

test("the OpenMoji fallback is on by default and switchable off", () => {
  const original = process.env.ICON_OPENMOJI_FALLBACK;
  try {
    delete process.env.ICON_OPENMOJI_FALLBACK;
    assert.equal(openMojiFallbackEnabled(), true, "retiring the fallback must be a deliberate act");
    for (const off of ["off", "false", "0", "OFF"]) {
      process.env.ICON_OPENMOJI_FALLBACK = off;
      assert.equal(openMojiFallbackEnabled(), false, `"${off}" should disable the tier`);
    }
    process.env.ICON_OPENMOJI_FALLBACK = "on";
    assert.equal(openMojiFallbackEnabled(), true);
  } finally {
    if (original === undefined) delete process.env.ICON_OPENMOJI_FALLBACK;
    else process.env.ICON_OPENMOJI_FALLBACK = original;
  }
  assert.ok(OPENMOJI_RETIREMENT_COVERAGE > 0.5 && OPENMOJI_RETIREMENT_COVERAGE <= 1);
});

test("a numeric flag of zero means zero, never 'unlimited'", () => {
  // `Number(raw) || fallback` turned `--limit 0` into Infinity, so a flag asking
  // for no generations started an unbounded paid run. Zero must survive.
  assert.equal(numericArg("0", Infinity), 0);
  assert.equal(numericArg("0", 12), 0);
  assert.equal(numericArg("25", Infinity), 25);
  assert.equal(numericArg(undefined, Infinity), Infinity);
  assert.equal(numericArg("not-a-number", 7), 7, "garbage falls back rather than becoming NaN");
  assert.equal(numericArg("-5", 7), 7, "a negative cap is meaningless here");
});
