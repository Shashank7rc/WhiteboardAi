import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DOWNLOAD_RESPONSE_CACHE_CONTROL,
  downloadFilename,
  downloadProxyUrl,
  MAX_CONVEX_DOWNLOAD_BYTES,
  parseByteRange,
} from "../convex/downloadUtils";
import { completedVideoDownloadUrl, type VideoJob } from "../app/whiteboard-types";
import type { Id } from "../convex/_generated/dataModel";
import { persistedProgress } from "../worker/jobProgress";

test("download filename is readable, safe, bounded, and unique to the job", () => {
  assert.equal(
    downloadFilename("How do stablecoin cross-border payments work?", "jd7abcDEF1234567"),
    "chalk-how-do-stablecoin-cross-border-payments-work-f1234567.mp4",
  );
  assert.equal(
    downloadFilename("  कर्जा / credit?!  ", "job_ABC-987"),
    "chalk-credit-obabc987.mp4",
  );
  assert.match(downloadFilename("!!!", "job_12345678"), /^chalk-explainer-[a-z0-9]+\.mp4$/);
  assert.ok(downloadFilename("a".repeat(200), "job_12345678").length <= 75);
});

test("byte ranges support bounded, open-ended, and suffix requests", () => {
  assert.deepEqual(parseByteRange(null, 1_000), undefined);
  assert.deepEqual(parseByteRange("bytes=100-299", 1_000), { start: 100, end: 299 });
  assert.deepEqual(parseByteRange("bytes=750-", 1_000), { start: 750, end: 999 });
  assert.deepEqual(parseByteRange("bytes=-200", 1_000), { start: 800, end: 999 });
  assert.deepEqual(parseByteRange("bytes=900-1200", 1_000), { start: 900, end: 999 });
});

test("malformed or unsatisfiable byte ranges are rejected", () => {
  for (const value of [
    "",
    "bytes=-",
    "bytes=100-99",
    "bytes=1000-",
    "bytes=0-1,4-5",
    "items=0-10",
  ]) {
    assert.equal(parseByteRange(value, 1_000), null, value);
  }
  assert.equal(parseByteRange("bytes=0-10", 0), null);
});

test("the Convex download ceiling stays below the HTTP action response limit", () => {
  assert.equal(MAX_CONVEX_DOWNLOAD_BYTES, 19 * 1024 * 1024);
  assert.ok(MAX_CONVEX_DOWNLOAD_BYTES < 20 * 1024 * 1024);
});

test("proxy URLs are file-versioned and exposed only for bounded completed videos", () => {
  const base = {
    siteUrl: "https://chalk.convex.site/",
    completed: true,
    jobId: "jd7abcDEF1234567",
    videoFileId: "kg2finalFILE7654321",
    videoSizeBytes: MAX_CONVEX_DOWNLOAD_BYTES,
  };

  assert.equal(
    downloadProxyUrl(base),
    "https://chalk.convex.site/download/jd7abcDEF1234567/kg2finalFILE7654321.mp4",
  );
  assert.equal(downloadProxyUrl({ ...base, completed: false }), null);
  assert.equal(downloadProxyUrl({ ...base, videoFileId: undefined }), null);
  assert.equal(downloadProxyUrl({ ...base, videoSizeBytes: undefined }), null);
  assert.equal(
    downloadProxyUrl({ ...base, videoSizeBytes: MAX_CONVEX_DOWNLOAD_BYTES + 1 }),
    null,
  );
});

test("download responses use a no-store cache policy", () => {
  assert.equal(DOWNLOAD_RESPONSE_CACHE_CONTROL, "no-store");
});

test("the UI exposes downloads only for a completed job with a final URL", () => {
  const base: VideoJob = {
    _id: "job_12345678" as Id<"videoJobs">,
    prompt: "Explain a system",
    status: "rendering",
    progress: 0.98,
  };
  assert.equal(
    completedVideoDownloadUrl({ ...base, downloadUrl: "https://example.test/final.mp4" }),
    null,
  );
  assert.equal(completedVideoDownloadUrl({ ...base, status: "completed" }), null);
  assert.equal(
    completedVideoDownloadUrl({
      ...base,
      status: "completed",
      videoUrl: "https://storage.test/video",
    }),
    "https://storage.test/video",
  );
  assert.equal(
    completedVideoDownloadUrl({
      ...base,
      status: "completed",
      videoUrl: "https://storage.test/video",
      downloadUrl: "https://site.test/download/job.mp4",
    }),
    "https://site.test/download/job.mp4",
  );
  assert.equal(
    completedVideoDownloadUrl({
      ...base,
      status: "completed",
      videoUrl: "https://storage.test/oversized-video",
      downloadUrl: downloadProxyUrl({
        siteUrl: "https://site.test",
        completed: true,
        jobId: base._id,
        videoFileId: "file_oversized",
        videoSizeBytes: MAX_CONVEX_DOWNLOAD_BYTES + 1,
      }),
    }),
    "https://storage.test/oversized-video",
  );
});

test("local encoding completion stays rendering until storage upload completes", () => {
  assert.deepEqual(
    persistedProgress({ stage: "completed", progress: 1, message: "Video completed" }),
    {
      status: "rendering",
      progress: 0.98,
      message: "Uploading final video",
    },
  );
  assert.deepEqual(
    persistedProgress({
      stage: "rendering_final",
      phase: "encoding",
      progress: 0.92,
      message: "Encoding MP4",
    }),
    {
      status: "rendering",
      progress: 0.92,
      message: "Encoding MP4",
    },
  );
});
