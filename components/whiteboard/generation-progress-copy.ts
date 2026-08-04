import type { JobStatus } from "../../app/whiteboard-types";

type ProgressCopyInput = {
  status: JobStatus;
  progress: number;
  queuePosition?: number | null;
};

/**
 * Friendly public copy for generation progress.
 *
 * Worker messages intentionally stay out of this function: they contain frame
 * counts, resolver details, and other diagnostics useful in logs but noisy in
 * the product. Progress thresholds keep the copy changing as the video moves
 * forward even when one public status spans several internal stages.
 */
export function generationProgressCopy({
  status,
  progress,
  queuePosition,
}: ProgressCopyInput): string {
  const value = Number.isFinite(progress) ? Math.min(1, Math.max(0, progress)) : 0;

  if (status === "queued") {
    return queuePosition && queuePosition > 0
      ? `The chalkboard is busy — you're #${Math.round(queuePosition)} in the doodle queue.`
      : "Finding a clean corner of the chalkboard…";
  }

  if (status === "planning") {
    if (value < 0.1) return "Sharpening the digital chalk. Please don't ask how.";
    if (value < 0.14) return "Turning your question into a lesson with a plot twist.";
    return "Storyboarding the big ideas before they wander off.";
  }

  if (status === "generating_audio") {
    if (value < 0.18) return "Rounding up the doodles and their suspiciously tiny props.";
    if (value < 0.24) return "Matching every big idea with a tiny drawing.";
    return "Convincing the icons to stop standing on the words.";
  }

  if (status === "laying_out") {
    return "Teaching arrows where to point and labels to mind their elbows.";
  }

  if (status === "rendering") {
    if (value < 0.45) return "Bringing the first chalk strokes to life.";
    if (value < 0.7) return "Animating the doodles. They're taking direction surprisingly well.";
    if (value < 0.9) return "Sweeping up the suspiciously cinematic chalk dust.";
    return "Packing the lesson before the doodles change their minds.";
  }

  return status === "completed"
    ? "The chalkboard has spoken. Your video is ready."
    : "The chalk snapped. The useful error is just below.";
}
