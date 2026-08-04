import type { PipelineProgress } from "./pipeline";

export type PersistedJobStatus =
  | "planning"
  | "generating_audio"
  | "laying_out"
  | "rendering";

/**
 * Translate local pipeline progress into the public job lifecycle.
 *
 * A locally encoded MP4 is still `rendering` from the user's perspective until
 * the worker uploads it and completeVideoJob atomically publishes the storage
 * id. This prevents a completed status with no playable/downloadable file.
 */
export function persistedProgress(progress: PipelineProgress): {
  status: PersistedJobStatus;
  progress: number;
  message: string;
} {
  const status: PersistedJobStatus =
    progress.stage === "directing"
      ? "planning"
      : progress.stage === "generating_assets"
        ? "generating_audio"
        : progress.stage === "assembling"
          ? "laying_out"
          : "rendering";
  return {
    status,
    progress: Math.min(0.98, Math.max(0, progress.progress)),
    message: progress.stage === "completed" ? "Uploading final video" : progress.message,
  };
}
