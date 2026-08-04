export type CaptionTrackLike = {
  kind: string;
  mode: TextTrackMode;
};

function isCaptionTrack(track: CaptionTrackLike): boolean {
  return track.kind === "captions" || track.kind === "subtitles";
}

/** Apply one explicit preference to every caption/subtitle track on the player. */
export function setCaptionTracksEnabled(
  tracks: ArrayLike<CaptionTrackLike>,
  enabled: boolean,
): void {
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (track && isCaptionTrack(track)) {
      track.mode = enabled ? "showing" : "disabled";
    }
  }
}

/** Read native-control changes without treating metadata/description tracks as captions. */
export function captionTracksAreShowing(tracks: ArrayLike<CaptionTrackLike>): boolean {
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (track && isCaptionTrack(track) && track.mode === "showing") return true;
  }
  return false;
}
