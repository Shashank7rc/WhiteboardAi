import assert from "node:assert/strict";
import { test } from "node:test";
import {
  discoverUniqueFrameHashes,
  defaultHlsPrefixSegmentCount,
  encodeFinalVideoArgs,
  encodeSegmentArgs,
  frameCacheFilePath,
  hlsPrefixSegmentCount,
  hlsPrefixSegmentRange,
  normalizeHlsSegmentSeconds,
  normalizeNarrationArgs,
  OrderedSegmentPipeline,
  prioritizedFrameRanges,
  streamReserveSegmentCount,
} from "../worker/render";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("render scheduling visits the HLS startup window first and every frame exactly once", () => {
  const ranges = prioritizedFrameRanges(120, 48, 72);
  assert.deepEqual(ranges, [
    { start: 48, end: 72 },
    { start: 72, end: 120 },
    { start: 0, end: 48 },
  ]);

  const visits = ranges.flatMap(({ start, end }) =>
    Array.from({ length: end - start }, (_, index) => start + index),
  );
  assert.equal(visits.length, 120);
  assert.equal(new Set(visits).size, 120);
  assert.deepEqual(
    [...visits].sort((a, b) => a - b),
    Array.from({ length: 120 }, (_, i) => i),
  );
});

test("the raster priority reserve is four six-second segments by default", () => {
  const previous = process.env.STREAM_RESERVE_SECONDS;
  try {
    delete process.env.STREAM_RESERVE_SECONDS;
    assert.equal(streamReserveSegmentCount(6), 4);
    assert.equal(streamReserveSegmentCount(6, 24), 4);
    assert.equal(streamReserveSegmentCount(6, 25), 5);
    assert.equal(streamReserveSegmentCount(6, "invalid"), 4);
    assert.equal(streamReserveSegmentCount(6, Symbol("invalid")), 4);
    assert.equal(streamReserveSegmentCount(Number.NaN, 24), 4);
  } finally {
    if (previous === undefined) delete process.env.STREAM_RESERVE_SECONDS;
    else process.env.STREAM_RESERVE_SECONDS = previous;
  }
});

test("the 24-second raster reserve does not change the 12-second prefix default", () => {
  const previousStart = process.env.HLS_MIN_START_SECONDS;
  const previousReserve = process.env.STREAM_RESERVE_SECONDS;
  try {
    delete process.env.HLS_MIN_START_SECONDS;
    process.env.STREAM_RESERVE_SECONDS = "60";
    assert.equal(defaultHlsPrefixSegmentCount(6), 2);
    assert.equal(streamReserveSegmentCount(6), 10);
  } finally {
    if (previousStart === undefined) delete process.env.HLS_MIN_START_SECONDS;
    else process.env.HLS_MIN_START_SECONDS = previousStart;
    if (previousReserve === undefined) delete process.env.STREAM_RESERVE_SECONDS;
    else process.env.STREAM_RESERVE_SECONDS = previousReserve;
  }
});

test("frame dedup remains global across the prioritized window boundary", () => {
  const payloads = ["A", "A", "B", "B", "C", "A"];
  const hashes: string[] = new Array(payloads.length);
  const known = new Set<string>();
  const renderAt = (time: number) => payloads[Math.floor(time)];

  const priority = discoverUniqueFrameHashes(hashes, known, { start: 2, end: 4 }, 1, renderAt);
  const before = discoverUniqueFrameHashes(hashes, known, { start: 0, end: 2 }, 1, renderAt);
  const after = discoverUniqueFrameHashes(hashes, known, { start: 4, end: 6 }, 1, renderAt);

  assert.equal(priority.length, 1);
  assert.equal(before.length, 1);
  assert.equal(after.length, 1);
  assert.equal(known.size, 3);
  assert.equal(hashes[0], hashes[1]);
  assert.equal(hashes[0], hashes[5]);
  assert.equal(hashes[2], hashes[3]);
  assert.notEqual(hashes[0], hashes[2]);
});

test("HLS prefix count excludes an incomplete trailing segment", () => {
  assert.equal(hlsPrefixSegmentCount(143, 72, 2), 1);
  assert.equal(hlsPrefixSegmentCount(144, 72, 2), 2);
  assert.equal(hlsPrefixSegmentCount(216, 72, 2), 2);
});

test("non-finite HLS segment duration env values fall back to six seconds", () => {
  const previous = process.env.HLS_SEGMENT_SECONDS;
  try {
    for (const invalid of ["NaN", "Infinity", "-Infinity", "not-a-number", "0", "-3"]) {
      process.env.HLS_SEGMENT_SECONDS = invalid;
      assert.equal(normalizeHlsSegmentSeconds(), 6, invalid);
    }
    process.env.HLS_SEGMENT_SECONDS = "1";
    assert.equal(normalizeHlsSegmentSeconds(), 2);
    process.env.HLS_SEGMENT_SECONDS = "4.5";
    assert.equal(normalizeHlsSegmentSeconds(), 4.5);
    assert.equal(normalizeHlsSegmentSeconds(Number.NaN), 6);
    assert.equal(normalizeHlsSegmentSeconds(Symbol("invalid")), 6);
  } finally {
    if (previous === undefined) delete process.env.HLS_SEGMENT_SECONDS;
    else process.env.HLS_SEGMENT_SECONDS = previous;
  }
});

test("a longer accepted prefix plans only new absolute segments", () => {
  assert.deepEqual(hlsPrefixSegmentRange(288, 72, 4, 2), {
    startSegment: 2,
    endSegment: 4,
    publishCount: 2,
  });
  assert.deepEqual(hlsPrefixSegmentRange(288, 72, 4, 4), {
    startSegment: 4,
    endSegment: 4,
    publishCount: 0,
  });
  assert.throws(() => hlsPrefixSegmentRange(216, 72, 3, 4), /exceeds the complete prefix boundary/);
});

test("tail segments keep absolute audio and MPEG-TS timestamps", () => {
  const args = encodeSegmentArgs("frames.ffconcat", "narration.wav", "segment-0003.ts", 12, 18, 6);
  assert.equal(args[args.indexOf("-ss") + 1], "18.000");
  assert.equal(args[args.indexOf("-t") + 1], "6.000");
  assert.equal(args[args.indexOf("-output_ts_offset") + 1], "18.000");
});

test("narration gain is applied once, never independently per output segment", () => {
  const normalize = normalizeNarrationArgs("narration.wav", "normalized.wav");
  const segment = encodeSegmentArgs("frames.ffconcat", "normalized.wav", "segment.ts", 12, 0, 6);
  const final = encodeFinalVideoArgs("frames.ffconcat", "normalized.wav", "final.mp4", 12, 30);
  assert.match(normalize[normalize.indexOf("-af") + 1], /^loudnorm=/);
  assert.equal(segment.includes("-af"), false);
  assert.equal(final.includes("-af"), false);
  assert.equal(segment[segment.indexOf("-i", segment.indexOf("-i") + 1) + 1], "normalized.wav");
  assert.equal(final[final.lastIndexOf("-i") + 1], "normalized.wav");
});

test("frame-cache paths are deterministic SVG-hash keys", () => {
  const hash = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
  const first = frameCacheFilePath("job-output", hash);
  const second = frameCacheFilePath("job-output", hash.toLowerCase());
  assert.equal(first, second);
  assert.match(first.replaceAll("\\", "/"), /job-output\/frames\/cache\/abcdef.*\.png$/);
  assert.throws(() => frameCacheFilePath("job-output", "not-a-hash"), /Invalid SVG frame hash/);
});

test("segment encoding overlaps publication while callbacks remain ordered", async () => {
  const releaseFirstUpload = deferred();
  const secondEncoded = deferred();
  const events: string[] = [];
  const pipeline = new OrderedSegmentPipeline<number>({
    segmentCount: 3,
    startSegment: 0,
    isReady: () => true,
    encode: async (index) => {
      events.push(`encode:${index}`);
      if (index === 1) secondEncoded.resolve();
      return index;
    },
    publish: async (_value, index) => {
      events.push(`publish:start:${index}`);
      if (index === 0) await releaseFirstUpload.promise;
      events.push(`publish:end:${index}`);
    },
    complete: () => {
      events.push("complete");
    },
  });

  await secondEncoded.promise;
  assert.ok(events.includes("publish:start:0"));
  assert.ok(events.includes("encode:1"));
  assert.ok(!events.includes("publish:end:0"));

  releaseFirstUpload.resolve();
  const result = await pipeline.wait();
  assert.deepEqual(result, { published: 3, error: null });
  assert.deepEqual(
    events.filter((event) => event.startsWith("publish:end:")),
    ["publish:end:0", "publish:end:1", "publish:end:2"],
  );
  assert.equal(events.at(-1), "complete");
});

test("startSegment preserves absolute indexes and completes after the final publication", async () => {
  const encoded: number[] = [];
  const published: number[] = [];
  let completed = 0;
  const pipeline = new OrderedSegmentPipeline<number>({
    segmentCount: 5,
    startSegment: 3,
    isReady: () => true,
    encode: async (index) => {
      encoded.push(index);
      return index;
    },
    publish: async (_value, index) => {
      published.push(index);
    },
    complete: () => {
      completed += 1;
    },
  });

  const result = await pipeline.wait();
  assert.deepEqual(encoded, [3, 4]);
  assert.deepEqual(published, [3, 4]);
  assert.equal(completed, 1);
  assert.equal(result.published, 2);
  assert.equal(result.error, null);
});

test("a failed append resumes from the last successfully committed absolute segment", async () => {
  const firstPublished: number[] = [];
  const first = new OrderedSegmentPipeline<number>({
    segmentCount: 4,
    startSegment: 0,
    isReady: () => true,
    encode: async (index) => index,
    publish: async (_value, index) => {
      if (index === 2) throw new Error("upload interrupted");
      firstPublished.push(index);
    },
  });
  const interrupted = await first.wait();
  assert.deepEqual(firstPublished, [0, 1]);
  assert.equal(interrupted.published, 2);
  assert.match(String(interrupted.error), /upload interrupted/);

  const resumedPublished: number[] = [];
  const resumed = new OrderedSegmentPipeline<number>({
    segmentCount: 4,
    startSegment: interrupted.published,
    isReady: () => true,
    encode: async (index) => index,
    publish: async (_value, index) => {
      resumedPublished.push(index);
    },
  });
  assert.deepEqual(await resumed.wait(), { published: 2, error: null });
  assert.deepEqual(resumedPublished, [2, 3]);
});

test("a failed stream never announces completion and exposes its health", async () => {
  let completed = 0;
  const pipeline = new OrderedSegmentPipeline<number>({
    segmentCount: 2,
    startSegment: 0,
    isReady: () => true,
    encode: async (index) => index,
    publish: async (_value, index) => {
      if (index === 1) throw new Error("segment upload failed");
    },
    complete: () => {
      completed += 1;
    },
  });

  const result = await pipeline.wait();
  assert.equal(result.published, 1);
  assert.match(String(result.error), /segment upload failed/);
  assert.equal(completed, 0);
});

test("a hung segment publication times out, aborts, and releases startup/final waiters", async () => {
  let aborted = false;
  let completed = 0;
  const pipeline = new OrderedSegmentPipeline<number>({
    segmentCount: 1,
    startSegment: 0,
    publishTimeoutMs: 5,
    isReady: () => true,
    encode: async (index) => index,
    publish: async (_value, _index, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      await new Promise<void>(() => {});
    },
    complete: () => {
      completed += 1;
    },
  });

  const startupWait = pipeline.waitForPublished(1);
  const result = await pipeline.wait();
  await startupWait;
  assert.equal(aborted, true);
  assert.equal(result.published, 0);
  assert.match(String(result.error), /segment 0 publication timed out/i);
  assert.equal(completed, 0);
});

test("unexpected segment coordination failures are captured instead of rejecting wait", async () => {
  const pipeline = new OrderedSegmentPipeline<number>({
    segmentCount: 1,
    startSegment: 0,
    isReady: () => {
      throw new Error("readiness failed");
    },
    encode: async (index) => index,
    publish: async () => {},
  });

  const result = await pipeline.wait();
  assert.equal(result.published, 0);
  assert.match(String(result.error), /readiness failed/);
});
