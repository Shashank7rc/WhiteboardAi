import assert from "node:assert/strict";
import { test } from "node:test";
import { spokenFraction, spokenWeight } from "./speechTiming";

test("a number costs far more speech time than its character share", () => {
  // "35%" is three characters and five spoken syllables ("thirty five percent").
  // Under the old character model, everything after a figure was placed too early
  // relative to the words around it — and this system puts figures on screen
  // constantly.
  const digits = spokenWeight("35%");
  const sameLengthWord = spokenWeight("the");
  assert.ok(digits > sameLengthWord * 2, `"35%" weighed ${digits} vs "the" at ${sameLengthWord}`);

  // A longer digit run costs proportionally more, as reading it aloud does.
  assert.ok(spokenWeight("10,000") > spokenWeight("850"));
});

test("punctuation costs time even though it is not spoken", () => {
  const withPause = spokenWeight("we waited, then it failed");
  const without = spokenWeight("we waited then it failed");
  assert.ok(withPause > without, "a comma is a real pause in the audio");
  assert.ok(spokenWeight("done.") > spokenWeight("done"), "a full stop is a longer pause than none");
});

test("syllables, not letters, drive the weight", () => {
  // Same letter count, very different mouthfuls.
  assert.ok(
    spokenWeight("area") > spokenWeight("thin"),
    "'area' is three syllables in four letters; 'thin' is one",
  );
  // A trailing silent e is not its own syllable...
  assert.equal(spokenWeight("time"), 1, "'time' is one syllable, not two");
  assert.equal(spokenWeight("scale"), 1);
  // ...unless it follows a consonant + l, where it IS the syllable.
  assert.equal(spokenWeight("people"), 2, "'peo-ple'");
  assert.equal(spokenWeight("table"), 2, "'ta-ble'");
  assert.equal(spokenWeight("little"), 2, "'lit-tle'");
});

test("the fraction runs monotonically from 0 to 1 across a sentence", () => {
  const narration = "Payment history is 35 percent of your score, the single biggest factor.";
  assert.equal(spokenFraction(narration, 0), 0);
  assert.equal(spokenFraction(narration, narration.length), 1);

  let previous = -1;
  for (let index = 0; index <= narration.length; index += 5) {
    const fraction = spokenFraction(narration, index);
    assert.ok(fraction >= previous, `fraction went backwards at index ${index}`);
    assert.ok(fraction >= 0 && fraction <= 1, `fraction ${fraction} out of range`);
    previous = fraction;
  }
});

test("degenerate input never produces NaN", () => {
  // A reveal time of NaN would put an element at an undefined moment, which the
  // renderer would silently treat as never.
  for (const text of ["", "   ", "!!!", "—", "42"]) {
    const fraction = spokenFraction(text, 3);
    assert.ok(Number.isFinite(fraction), `"${text}" produced ${fraction}`);
    assert.ok(fraction >= 0 && fraction <= 1);
  }
  assert.equal(spokenFraction("anything", -5), 0, "a negative index clamps to the start");
  assert.equal(spokenFraction("short", 9999), 1, "an index past the end clamps to the end");
});

test("weight is additive across a split, so a prefix can be compared to the whole", () => {
  // spokenFraction relies on this: weight(prefix) / weight(whole).
  const narration = "The client sends a request, the service times out waiting.";
  const cut = narration.indexOf("the service");
  const combined = spokenWeight(narration.slice(0, cut)) + spokenWeight(narration.slice(cut));
  assert.ok(
    Math.abs(combined - spokenWeight(narration)) < 0.001,
    `split weights ${combined} do not sum to the whole ${spokenWeight(narration)}`,
  );
});
