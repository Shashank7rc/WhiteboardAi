const DEFAULT_FAILURE_MESSAGE =
  "We couldn't complete this video. Resume to retry from the last saved checkpoint.";

function diagnosticText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return typeof error === "string" ? error : "";
}

/**
 * Convert private worker diagnostics into stable, actionable copy for the
 * owner. Full stacks remain in the VM journal; model names, filesystem paths,
 * thresholds, credentials, and internal benchmark language never enter Convex
 * or the browser.
 */
export function publicFailureMessage(error: unknown): string {
  const diagnostic = diagnosticText(error).toLowerCase();
  if (!diagnostic) return DEFAULT_FAILURE_MESSAGE;

  if (
    diagnostic.includes("429") ||
    diagnostic.includes("quota") ||
    diagnostic.includes("resource exhausted") ||
    diagnostic.includes("too many requests") ||
    diagnostic.includes("temporarily busy")
  ) {
    return "The generation service is temporarily busy. Resume in a moment to continue from the last saved checkpoint.";
  }

  if (
    diagnostic.includes("text-to-speech") ||
    diagnostic.includes("tts") ||
    diagnostic.includes("narration") ||
    diagnostic.includes("audio")
  ) {
    return "Narration could not be completed. Resume to retry from the last saved checkpoint.";
  }

  if (
    diagnostic.includes("frame quality") ||
    diagnostic.includes("empty settled") ||
    diagnostic.includes("layout validation") ||
    diagnostic.includes("rich_scene") ||
    diagnostic.includes("could not be rendered")
  ) {
    return "A scene could not be rendered safely after automatic repair. Resume to retry from the last saved checkpoint.";
  }

  if (
    diagnostic.includes("ffmpeg") ||
    diagnostic.includes("encoding") ||
    diagnostic.includes("could not be encoded") ||
    diagnostic.includes("media duration") ||
    diagnostic.includes("invalid mp4")
  ) {
    return "The final video could not be encoded safely. Resume to retry from the last saved checkpoint.";
  }

  return DEFAULT_FAILURE_MESSAGE;
}
