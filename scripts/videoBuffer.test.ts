import assert from "node:assert/strict";
import test from "node:test";
import {
  contiguousBufferedSeconds,
  hlsAutoplayHasEnoughBuffer,
  type BufferedTimeRanges,
} from "../components/whiteboard/video-buffer";

function ranges(entries: Array<[number, number]>): BufferedTimeRanges {
  return {
    length: entries.length,
    start: (index) => entries[index][0],
    end: (index) => entries[index][1],
  };
}

test("contiguous buffer starts at the playhead and stops at a real gap", () => {
  assert.equal(contiguousBufferedSeconds(ranges([[0, 30], [36, 60]]), 6), 24);
  assert.equal(contiguousBufferedSeconds(ranges([[3, 30]]), 0), 0);
});

test("touching media ranges form one continuous runway", () => {
  assert.equal(contiguousBufferedSeconds(ranges([[0, 12], [12.02, 30]]), 0), 30);
});

test("live HLS autoplay waits for twenty-four local seconds", () => {
  assert.equal(
    hlsAutoplayHasEnoughBuffer({
      ranges: ranges([[0, 23.9]]),
      currentTime: 0,
      duration: Number.POSITIVE_INFINITY,
      complete: false,
    }),
    false,
  );
  assert.equal(
    hlsAutoplayHasEnoughBuffer({
      ranges: ranges([[0, 24]]),
      currentTime: 0,
      duration: Number.POSITIVE_INFINITY,
      complete: false,
    }),
    true,
  );
});

test("a completed short HLS video starts once all remaining media is local", () => {
  assert.equal(
    hlsAutoplayHasEnoughBuffer({
      ranges: ranges([[0, 17.98]]),
      currentTime: 0,
      duration: 18,
      complete: true,
    }),
    true,
  );
  assert.equal(
    hlsAutoplayHasEnoughBuffer({
      ranges: ranges([]),
      currentTime: 0,
      duration: 18,
      complete: true,
    }),
    false,
  );
  assert.equal(
    hlsAutoplayHasEnoughBuffer({
      ranges: ranges([[0, 18]]),
      currentTime: 0,
      duration: 18,
      complete: false,
    }),
    false,
  );
});
