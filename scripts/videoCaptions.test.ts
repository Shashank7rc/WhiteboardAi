import assert from "node:assert/strict";
import { test } from "node:test";
import {
  captionTracksAreShowing,
  setCaptionTracksEnabled,
  type CaptionTrackLike,
} from "../components/whiteboard/video-captions";

test("caption preference controls caption and subtitle tracks only", () => {
  const tracks: CaptionTrackLike[] = [
    { kind: "captions", mode: "disabled" },
    { kind: "subtitles", mode: "disabled" },
    { kind: "descriptions", mode: "hidden" },
  ];

  setCaptionTracksEnabled(tracks, true);
  assert.deepEqual(
    tracks.map((track) => track.mode),
    ["showing", "showing", "hidden"],
  );
  assert.equal(captionTracksAreShowing(tracks), true);

  setCaptionTracksEnabled(tracks, false);
  assert.deepEqual(
    tracks.map((track) => track.mode),
    ["disabled", "disabled", "hidden"],
  );
  assert.equal(captionTracksAreShowing(tracks), false);
});
