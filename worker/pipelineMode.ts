export type ScenePipelineMode = "parallel" | "rolling";

/**
 * Parallel is the production default: finish one global blueprint, fan every
 * scene through the shared design/QA waves, resolve assets once, then let the
 * final renderer publish ordered HLS segments before it encodes the MP4.
 * `rolling` keeps the older cumulative-prefix path as an operational fallback.
 */
export function parseScenePipelineMode(value: string | undefined): ScenePipelineMode {
  return value?.trim().toLowerCase() === "rolling" ? "rolling" : "parallel";
}

export function useRollingPrefixPipeline(
  progressiveAvailable: boolean,
  mode: ScenePipelineMode,
): boolean {
  return progressiveAvailable && mode === "rolling";
}
