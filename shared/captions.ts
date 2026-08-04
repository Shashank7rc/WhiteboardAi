import type { CompiledVideo } from "./layout";

function timestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const milliseconds = Math.round(safe * 1_000);
  const hours = Math.floor(milliseconds / 3_600_000);
  const minutes = Math.floor((milliseconds % 3_600_000) / 60_000);
  const wholeSeconds = Math.floor((milliseconds % 60_000) / 1_000);
  const remainder = milliseconds % 1_000;
  return (
    [hours, minutes, wholeSeconds].map((value) => String(value).padStart(2, "0")).join(":") +
    `.${String(remainder).padStart(3, "0")}`
  );
}

function cueText(value: string): string {
  return value.replace(/\s+/g, " ").replace(/-->/g, "→").trim();
}

/**
 * Generate deterministic WebVTT from the same TTS-aligned beat boundaries the
 * renderer uses. Captions therefore stay synchronized without a second speech
 * recognition pass or another model call.
 */
export function compiledVideoToWebVtt(video: CompiledVideo): string {
  const cues = video.beats
    .map((beat, index) => {
      const text = cueText(beat.narration);
      if (!text) return null;
      const start = Math.max(0, beat.start);
      const end = Math.max(start + 0.5, Math.min(video.duration, beat.end));
      return `${index + 1}\n${timestamp(start)} --> ${timestamp(end)}\n${text}`;
    })
    .filter((cue): cue is string => cue !== null);
  return `WEBVTT\n\n${cues.join("\n\n")}\n`;
}

/** A readable scene-by-scene transcript for users who cannot play the video. */
export function compiledVideoTranscript(video: CompiledVideo): string {
  return video.scenes
    .map((scene) => {
      const narration = scene.beats
        .map((beat) => cueText(beat.narration))
        .filter(Boolean)
        .join(" ");
      return `${scene.title}\n${narration}`;
    })
    .join("\n\n")
    .trim();
}
