import assert from "node:assert/strict";
import test from "node:test";
import { selectVideoSource, type VideoSource } from "../components/whiteboard/video-source";

const live: VideoSource = { url: "/hls/one.m3u8", kind: "hls" };

test("live HLS is selected before the completed MP4 exists", () => {
  assert.deepEqual(
    selectVideoSource({
      current: null,
      hlsUrl: live.url,
      hlsFailed: false,
      videoUrl: null,
    }),
    live,
  );
});

test("a completed but unfinished HLS event stream falls back to MP4", () => {
  assert.deepEqual(
    selectVideoSource({
      current: live,
      hlsUrl: live.url,
      hlsComplete: false,
      hlsFailed: false,
      videoUrl: "/video/one.mp4",
    }),
    { url: "/video/one.mp4", kind: "mp4" },
  );
});

test("a fatal live-stream error switches to MP4 even after ENDLIST was recorded", () => {
  assert.deepEqual(
    selectVideoSource({
      current: live,
      hlsUrl: live.url,
      hlsComplete: true,
      hlsFailed: true,
      videoUrl: "/video/one.mp4",
    }),
    { url: "/video/one.mp4", kind: "mp4" },
  );
});

test("a healthy completed HLS stream remains locked without resetting playback", () => {
  assert.equal(
    selectVideoSource({
      current: live,
      hlsUrl: live.url,
      hlsComplete: true,
      hlsFailed: false,
      videoUrl: "/video/one.mp4",
    }),
    live,
  );
});

test("selecting another job cannot retain the previous source", () => {
  assert.deepEqual(
    selectVideoSource({
      current: live,
      hlsUrl: "/hls/two.m3u8",
      hlsComplete: false,
      hlsFailed: false,
      videoUrl: null,
    }),
    { url: "/hls/two.m3u8", kind: "hls" },
  );
});
