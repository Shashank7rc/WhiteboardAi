import "./env";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publicFailureMessage } from "../shared/publicFailure";
import { runVideoPipeline } from "./pipeline";
import { persistedProgress } from "./jobProgress";
import {
  AttemptReporter,
  isTransientWorkerError,
  requireCompatibleWorkerProtocol,
  WorkerApiError,
  withTransientRetryForever,
} from "./workerReliability";
import { cleanFailedRenderScratch } from "./workerScratch";

type ClaimedJob = {
  jobId: string;
  prompt: string;
  gridBackground?: boolean;
  resume?: boolean;
  attemptId: string;
  attemptNumber: number;
  leaseExpiresAt: number;
};

type FailureAcknowledgement = { accepted: boolean; jobExists: boolean };

type WorkerAttempt = Pick<ClaimedJob, "jobId" | "attemptId">;
type ProgressUpdate = ReturnType<typeof persistedProgress>;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const convexUrl = process.env.CONVEX_URL || process.env.VITE_CONVEX_URL;

if (!convexUrl) {
  throw new Error("CONVEX_URL is required to run the worker");
}

function deriveConvexSiteUrl(cloudUrl: string): string {
  const explicit = process.env.CONVEX_SITE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const url = new URL(cloudUrl);
  if (url.hostname.endsWith(".convex.cloud")) {
    url.hostname = url.hostname.replace(/\.convex\.cloud$/, ".convex.site");
    return url.toString().replace(/\/$/, "");
  }
  if ((url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.port) {
    url.port = String(Number(url.port) + 1);
    return url.toString().replace(/\/$/, "");
  }
  throw new Error("CONVEX_SITE_URL is required when it cannot be derived from CONVEX_URL");
}

const convexSiteUrl = deriveConvexSiteUrl(convexUrl);
const workerSecret = process.env.RENDER_WORKER_SECRET?.trim();
if (!workerSecret || workerSecret.length < 32) {
  throw new Error("RENDER_WORKER_SECRET must be set to a random value of at least 32 characters");
}

// A restart keeps the same identity when WORKER_ID is set, so the deployment's
// ALLOWED_WORKER_IDS allowlist survives one (a pid does not). Falls back to the
// pid, which is fine when nothing is gating the queue.
const workerId = process.env.WORKER_ID?.trim() || `worker-${process.pid}`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function positiveEnvMilliseconds(name: string, fallback: number, minimum: number): number {
  const configured = Number(process.env[name]);
  return Number.isFinite(configured) && configured > 0
    ? Math.max(minimum, Math.floor(configured))
    : fallback;
}

async function workerCall<Result>(
  operation: string,
  payload: Record<string, unknown> = {},
  signal?: AbortSignal,
): Promise<Result> {
  const response = await fetch(`${convexSiteUrl}/worker/jobs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${workerSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ operation, workerId, ...payload }),
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }
  if (!response.ok) {
    const detail =
      typeof parsed === "object" && parsed !== null && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : text.slice(0, 500);
    throw new WorkerApiError(
      response.status,
      `Worker API ${response.status}: ${detail || response.statusText}`,
    );
  }
  return parsed as Result;
}

async function uploadFile(
  job: WorkerAttempt,
  filePath: string,
  contentType: string,
  signal?: AbortSignal,
): Promise<string> {
  // No silent fallback to a local file:// path — a browser can't play that, so a
  // "completed" job with a local path is really a broken video. Throw so the job
  // is marked failed and the user can Resume/Regenerate.
  const uploadUrl = await workerCall<string>("upload_url", job, signal);
  const data = await readFile(filePath);
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: data,
    signal,
  });
  if (!response.ok) {
    throw new WorkerApiError(
      response.status,
      `Convex storage upload failed with ${response.status}: ${await response.text()}`,
    );
  }
  const payload = (await response.json()) as { storageId?: string };
  if (!payload.storageId) {
    throw new Error("Convex storage upload did not return a storageId");
  }
  return payload.storageId;
}

const uploadVideo = (job: WorkerAttempt, filePath: string) =>
  uploadFile(job, filePath, "video/mp4");

async function uploadFinalArtifacts(
  job: WorkerAttempt,
  paths: { video: string; captions: string; thumbnail: string; timings: string },
  unattachedUploads: Set<string>,
): Promise<{
  videoFileId: string;
  captionFileId: string;
  thumbnailFileId: string;
  timingsFileId: string;
}> {
  // Wait for every upload to settle before throwing. If one fails after two
  // siblings succeeded, the caller can reliably discard every unattached file
  // instead of leaking whichever promise completed after Promise.all rejected.
  const results = await Promise.allSettled([
    uploadVideo(job, paths.video),
    uploadFile(job, paths.captions, "text/vtt; charset=utf-8"),
    uploadFile(job, paths.thumbnail, "image/jpeg"),
    uploadFile(job, paths.timings, "application/json; charset=utf-8"),
  ]);
  for (const result of results) {
    if (result.status === "fulfilled") unattachedUploads.add(result.value);
  }
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
  const fulfilled = results as [
    PromiseFulfilledResult<string>,
    PromiseFulfilledResult<string>,
    PromiseFulfilledResult<string>,
    PromiseFulfilledResult<string>,
  ];
  return {
    videoFileId: fulfilled[0].value,
    captionFileId: fulfilled[1].value,
    thumbnailFileId: fulfilled[2].value,
    timingsFileId: fulfilled[3].value,
  };
}

async function discardUpload(job: WorkerAttempt, fileId: string): Promise<void> {
  await workerCall<boolean>("discard_upload", { ...job, fileId });
}

// Upload one live-HLS segment and append it to the job's playlist. One retry on
// a transient failure; a hard failure propagates so the renderer marks the
// stream dead (the final MP4 is unaffected).
async function uploadHlsSegment(
  job: WorkerAttempt,
  segmentPath: string,
  index: number,
  duration: number,
  signal?: AbortSignal,
): Promise<void> {
  for (let retryAttempt = 1; ; retryAttempt += 1) {
    let fileId: string | null = null;
    try {
      fileId = await uploadFile(job, segmentPath, "video/mp2t", signal);
      await workerCall<null>("append_hls", { ...job, index, fileId, duration }, signal);
      return;
    } catch (error) {
      if (fileId) await discardUpload(job, fileId).catch(() => {});
      if (signal?.aborted) throw error;
      if (!isTransientWorkerError(error) || retryAttempt >= 2) throw error;
      await sleep(1500);
    }
  }
}

async function processOneJob(): Promise<boolean> {
  // Keep one request id across every transient retry. If Convex commits the
  // claim but its response is lost, the retry receives that exact attempt
  // instead of silently claiming a second queued job.
  const claimRequestId = randomUUID();
  const job = await withTransientRetryForever(
    () => workerCall<ClaimedJob | null>("claim", { claimRequestId }),
    {
      baseDelayMs: 1_000,
      maximumDelayMs: 15_000,
      onRetry: (_error, attempt, delayMs) =>
        console.warn(
          `Convex claim unavailable (attempt ${attempt}); retrying the same request in ${Math.round(delayMs / 1000)}s.`,
        ),
    },
  );
  if (!job) return false;

  const attempt: WorkerAttempt = { jobId: job.jobId, attemptId: job.attemptId };
  const reporter = new AttemptReporter<ProgressUpdate>({
    label: attempt.jobId,
    writeProgress: async (update) => {
      await workerCall<null>("progress", { ...attempt, ...update });
    },
    writeHeartbeat: async () => {
      await workerCall<null>("heartbeat", attempt);
    },
    progressIntervalMs: positiveEnvMilliseconds("WORKER_PROGRESS_WRITE_INTERVAL_MS", 1_000, 1_000),
    heartbeatIntervalMs: positiveEnvMilliseconds("WORKER_HEARTBEAT_MS", 15_000, 5_000),
    warn: (message) => console.warn(message),
  });
  const unattachedUploads = new Set<string>();
  const outputDir = path.join(root, "outputs", String(job.jobId));
  try {
    const result = await runVideoPipeline({
      prompt: job.prompt,
      outputDir,
      background: job.gridBackground ? "grid" : "plain",
      resume: Boolean(job.resume),
      async onProgress(progress) {
        await reporter.report(persistedProgress(progress));
      },
      // Live HLS: stream each encoded segment up as the render progresses, so
      // the frontend can start playback within seconds of rendering starting.
      async onSegment(segmentPath, index, durationSeconds, signal) {
        await uploadHlsSegment(attempt, segmentPath, index, durationSeconds, signal);
      },
      async onSegmentsComplete(signal) {
        await workerCall<null>("hls_complete", attempt, signal);
      },
    });

    await reporter.flush();
    const { videoFileId, captionFileId, thumbnailFileId, timingsFileId } =
      await uploadFinalArtifacts(
        attempt,
        {
          video: result.outputPath,
          captions: result.captionsPath,
          thumbnail: result.artifactPaths.contactSheet,
          timings: result.artifactPaths.timings,
        },
        unattachedUploads,
      );
    // Flush again immediately before the terminal mutation in case a future
    // pipeline adds progress while final artifacts are uploading.
    await reporter.flush();
    await workerCall<null>("complete", {
      ...attempt,
      videoFileId,
      captionFileId,
      thumbnailFileId,
      timingsFileId,
      transcript: result.transcript,
      scenePlan: result.storyboard,
      plannerSource: result.plannerSource,
      audioSource: result.audioSource,
      durationSeconds: result.durationSeconds,
    });
    reporter.stop();
    unattachedUploads.clear();
    console.log(`Completed ${job.jobId} attempt ${job.attemptNumber}: ${result.outputPath}`);
    // Hosted workers have small ephemeral disks and a job leaves 100MB+ of
    // frames behind — everything the app needs is in Convex now, so clean up.
    // KEEP_OUTPUTS=1 preserves everything for local debugging.
    if (process.env.KEEP_OUTPUTS !== "1") {
      await rm(outputDir, { recursive: true, force: true }).catch(() => {});
    }
  } catch (error) {
    await reporter.flush().catch(() => {});
    const message = publicFailureMessage(error);
    for (const fileId of unattachedUploads) {
      await discardUpload(attempt, fileId).catch(() => {});
    }
    let acknowledgement: FailureAcknowledgement = { accepted: false, jobExists: true };
    try {
      acknowledgement = await workerCall<FailureAcknowledgement>("fail", {
        ...attempt,
        error: message,
      });
    } catch (reportError) {
      console.warn(`Could not report failure for ${job.jobId}`, reportError);
    }
    console.error(`Failed ${job.jobId}`, error);
    // Failed jobs keep resumable checkpoints. A deleted job has no resume path,
    // so remove its entire local output directory as part of cancellation.
    if (process.env.KEEP_OUTPUTS !== "1") {
      if (acknowledgement.jobExists) {
        await cleanFailedRenderScratch(outputDir).catch((cleanupError) => {
          console.warn(`Could not clean renderer scratch for ${job.jobId}`, cleanupError);
        });
      } else {
        await rm(outputDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } finally {
    reporter.stop();
  }
  return true;
}

const REQUIRED_WORKER_PROTOCOL_VERSION = 2;
const REQUIRED_WORKER_FEATURES = [
  "heartbeat",
  "timings_file",
  "structured_upload_cleanup",
  "hls_capability",
  "idempotent_claim",
] as const;

async function verifyWorkerProtocol(): Promise<number> {
  let protocol: { protocolVersion?: unknown; features?: unknown };
  try {
    protocol = await withTransientRetryForever(
      () => workerCall<{ protocolVersion?: unknown; features?: unknown }>("protocol"),
      {
        baseDelayMs: 1_000,
        maximumDelayMs: 15_000,
        onRetry: (_error, attempt, delayMs) =>
          console.warn(
            `Convex is unavailable during protocol verification (attempt ${attempt}); retrying in ${Math.round(delayMs / 1000)}s.`,
          ),
      },
    );
  } catch (error) {
    if (error instanceof WorkerApiError && (error.status === 400 || error.status === 404)) {
      throw new Error(
        "Worker/backend protocol mismatch. Deploy the current Convex functions before restarting this worker.",
        { cause: error },
      );
    }
    throw error;
  }

  return requireCompatibleWorkerProtocol(
    protocol,
    REQUIRED_WORKER_PROTOCOL_VERSION,
    REQUIRED_WORKER_FEATURES,
  ).protocolVersion;
}

const workerProtocolVersion = await verifyWorkerProtocol();
console.log(
  `Render worker ${workerId} connected to ${convexSiteUrl} (protocol v${workerProtocolVersion})`,
);
let backoffMs = 2000;
for (;;) {
  try {
    const worked = await processOneJob();
    backoffMs = worked ? 1000 : 2500;
    if (!worked) {
      await sleep(backoffMs);
    }
  } catch (error) {
    if (!isTransientWorkerError(error)) {
      console.error("Worker polling failed", error);
    } else {
      console.warn(`Convex is not ready yet; retrying in ${Math.round(backoffMs / 1000)}s.`);
    }
    await sleep(backoffMs);
    backoffMs = Math.min(backoffMs * 1.6, 15000);
  }
}
