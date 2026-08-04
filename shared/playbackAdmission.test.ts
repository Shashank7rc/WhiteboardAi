import assert from "node:assert/strict";
import { test } from "node:test";
import { admissionPolicy, playbackAdmission } from "./playbackAdmission";

/**
 * These cases are the real measured run, not invented numbers.
 *
 * A 144s video generated in 1234s published segments in four bursts — at +426s,
 * +897s, +1067s and +1205s — and the old fixed "12 seconds buffered" rule let
 * playback start at +428s. It froze 12 seconds later and stayed frozen for 456s.
 */
const RUN = { durationSeconds: 144, totalSeconds: 1234, scenesTotal: 7 };

test("the old 12-second rule would start playback into a 456-second stall", () => {
  // The exact moment the real run declared itself playable.
  const atOpening = { bufferedSeconds: 12, elapsedSeconds: 428, scenesReady: 1, scenesTotal: RUN.scenesTotal };

  const guaranteed = playbackAdmission(atOpening);
  assert.equal(guaranteed.safe, false, "the honest answer is 'not yet'");
  assert.ok(
    guaranteed.remainingSeconds > RUN.durationSeconds,
    `projected ${Math.round(guaranteed.remainingSeconds)}s of work left against a ${RUN.durationSeconds}s video`,
  );

  // And the old behaviour, kept only as an explicit opt-in.
  assert.equal(playbackAdmission(atOpening, "eager").safe, true);
});

test("playback is admitted once the work left fits inside the buffer", () => {
  // Late in the same run: 6 of 7 scenes done at +1067s, 108s of video buffered.
  // One scene remains, and the observed rate says it costs ~178s * 1.15 = ~205s,
  // which does NOT fit inside 108s of playback. Still not safe.
  const sixOfSeven = playbackAdmission({
    bufferedSeconds: 108,
    elapsedSeconds: 1067,
    scenesReady: 6,
    scenesTotal: 7,
  });
  assert.equal(sixOfSeven.safe, false, sixOfSeven.reason);

  // With a buffer big enough to outlast the remaining work, it is safe.
  const deepBuffer = playbackAdmission({
    bufferedSeconds: 240,
    elapsedSeconds: 1067,
    scenesReady: 6,
    scenesTotal: 7,
  });
  assert.equal(deepBuffer.safe, true, deepBuffer.reason);
});

test("a pipeline faster than realtime is admitted immediately", () => {
  // This is the threshold that actually matters, and it is not a matter of
  // buffer size: a window must be PRODUCED faster than it PLAYS. Here 144s of
  // video is generated in ~100s — 14s of wall time per window against 20s of
  // video — so the buffer grows as playback runs and nothing can starve.
  const fast = playbackAdmission({
    bufferedSeconds: 41,
    elapsedSeconds: 29,
    scenesReady: 2,
    scenesTotal: 7,
  });
  assert.equal(fast.safe, true, fast.reason);
  assert.equal(fast.holdSeconds, 0);
});

test("generation merely CLOSE to realtime still stalls, and is refused", () => {
  // 40s of video per 57s of wall time is 1.4x slower than realtime. The buffer
  // shrinks every window, so an early start cannot survive to the end — the gap
  // compounds, reaching 44s by the last window. Being nearly fast enough is not
  // fast enough, which is precisely the trap the old fixed rule fell into.
  const nearly = playbackAdmission({
    bufferedSeconds: 40,
    elapsedSeconds: 57,
    scenesReady: 2,
    scenesTotal: 7,
  });
  assert.equal(nearly.safe, false, nearly.reason);
  assert.ok(nearly.holdSeconds > 40, `expected a large hold, got ${Math.round(nearly.holdSeconds)}s`);
});

test("everything generated is always safe, whatever the buffer", () => {
  const done = playbackAdmission({
    bufferedSeconds: 6,
    elapsedSeconds: 1234,
    scenesReady: 7,
    scenesTotal: 7,
  });
  assert.equal(done.safe, true);
  assert.equal(done.remainingSeconds, 0);
});

test("with no completed window there is no rate, so playback is refused", () => {
  // Extrapolating from zero data would be guessing, and a wrong guess here is
  // exactly the stall this module exists to prevent.
  const blind = playbackAdmission({
    bufferedSeconds: 12,
    elapsedSeconds: 300,
    scenesReady: 0,
    scenesTotal: 7,
  });
  assert.equal(blind.safe, false);
  assert.equal(blind.remainingSeconds, Number.POSITIVE_INFINITY);
});

test("the hold shrinks monotonically as generation progresses", () => {
  // A viewer waiting on the gate must see it approach, never recede, or the
  // countdown shown in the UI would jump backwards.
  let previous = Number.POSITIVE_INFINITY;
  for (const scenesReady of [1, 2, 3, 4, 5, 6, 7]) {
    const admission = playbackAdmission({
      bufferedSeconds: scenesReady * 20,
      elapsedSeconds: scenesReady * 170,
      scenesReady,
      scenesTotal: 7,
    });
    assert.ok(
      admission.holdSeconds <= previous,
      `hold grew from ${previous} to ${admission.holdSeconds} at scene ${scenesReady}`,
    );
    previous = admission.holdSeconds;
  }
  assert.equal(previous, 0, "and reaches zero when generation completes");
});

test("the default policy never stalls", () => {
  assert.equal(admissionPolicy(undefined), "guaranteed");
  assert.equal(admissionPolicy("EAGER"), "eager");
  assert.equal(admissionPolicy("anything else"), "guaranteed");
});

test("the rate is marginal, so one-time startup is not charged to every scene", () => {
  // Real numbers from a run: the opening window landed at +436s carrying 65s of
  // script drafting plus narration and icon-embedding warm-up, then the next
  // window landed at +639s. Averaging says 436s per scene and holds playback for
  // 2940s; differencing says ~100s per scene, which is the truth.
  const averaged = playbackAdmission({
    bufferedSeconds: 12,
    elapsedSeconds: 436,
    scenesReady: 1,
    scenesTotal: 7,
  });
  assert.ok(averaged.holdSeconds > 2000, "the first window has no rate to difference against");

  const marginal = playbackAdmission({
    bufferedSeconds: 36,
    elapsedSeconds: 639,
    scenesReady: 3,
    scenesTotal: 7,
    previousElapsedSeconds: 436,
    previousScenesReady: 1,
  });
  // 203s for 2 scenes = ~101s each, x1.15 = ~117s per window.
  assert.ok(
    marginal.remainingSeconds < 600,
    `marginal estimate should be a few hundred seconds, got ${Math.round(marginal.remainingSeconds)}s`,
  );
  assert.ok(
    marginal.remainingSeconds < averaged.remainingSeconds / 3,
    "and dramatically lower than the averaged estimate",
  );
});
