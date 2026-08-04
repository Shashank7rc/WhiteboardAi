export const HLS_AUTOPLAY_BUFFER_SECONDS = 24;

export type BufferedTimeRanges = {
  length: number;
  start(index: number): number;
  end(index: number): number;
};

const RANGE_JOIN_TOLERANCE_SECONDS = 0.05;

/**
 * Return only the buffered media that can play continuously from `currentTime`.
 * A later disjoint range is deliberately ignored: its bytes cannot prevent the
 * player from stalling at the gap before it.
 */
export function contiguousBufferedSeconds(
  ranges: BufferedTimeRanges,
  currentTime: number,
): number {
  const playbackTime = Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  let bufferedEnd = playbackTime;
  let foundCurrentRange = false;

  for (let index = 0; index < ranges.length; index += 1) {
    const start = ranges.start(index);
    const end = ranges.end(index);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;

    if (!foundCurrentRange) {
      if (end < playbackTime - RANGE_JOIN_TOLERANCE_SECONDS) continue;
      if (start > playbackTime + RANGE_JOIN_TOLERANCE_SECONDS) return 0;
      foundCurrentRange = true;
      bufferedEnd = Math.max(bufferedEnd, end);
      continue;
    }

    if (start > bufferedEnd + RANGE_JOIN_TOLERANCE_SECONDS) break;
    bufferedEnd = Math.max(bufferedEnd, end);
  }

  return foundCurrentRange ? Math.max(0, bufferedEnd - playbackTime) : 0;
}

export function hlsAutoplayHasEnoughBuffer(input: {
  ranges: BufferedTimeRanges;
  currentTime: number;
  duration: number;
  complete: boolean;
  minimumSeconds?: number;
}): boolean {
  const minimumSeconds = Math.max(0, input.minimumSeconds ?? HLS_AUTOPLAY_BUFFER_SECONDS);
  const bufferedSeconds = contiguousBufferedSeconds(input.ranges, input.currentTime);
  if (bufferedSeconds + Number.EPSILON >= minimumSeconds) return true;

  // A completed short explainer can never accumulate the normal live runway.
  // Admit it once all media remaining from the playhead is locally ready.
  if (!input.complete || !Number.isFinite(input.duration) || input.duration <= 0) return false;
  const remainingSeconds = Math.max(0, input.duration - Math.max(0, input.currentTime));
  return (
    remainingSeconds <= minimumSeconds + RANGE_JOIN_TOLERANCE_SECONDS &&
    bufferedSeconds + RANGE_JOIN_TOLERANCE_SECONDS >= remainingSeconds
  );
}
