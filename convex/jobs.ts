import { v } from "convex/values";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
} from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserId, userForToken } from "./auth";
import { downloadProxyUrl } from "./downloadUtils";

const statusValidator = v.union(
  v.literal("queued"),
  v.literal("planning"),
  v.literal("generating_audio"),
  v.literal("laying_out"),
  v.literal("rendering"),
  v.literal("completed"),
  v.literal("failed"),
);

const PROCESSING_STATUSES = ["planning", "generating_audio", "laying_out", "rendering"] as const;
const ACTIVE_STATUSES = ["queued", ...PROCESSING_STATUSES] as const;
const PROCESSING_RANK: Record<(typeof PROCESSING_STATUSES)[number], number> = {
  planning: 0,
  generating_audio: 1,
  laying_out: 2,
  rendering: 3,
};
const DEFAULT_LEASE_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_JOBS = 2;

function configuredPositiveNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function leaseMs(): number {
  return configuredPositiveNumber(
    "JOB_LEASE_MS",
    configuredPositiveNumber("JOB_STALE_MS", DEFAULT_LEASE_MS),
  );
}

function maxActiveJobsPerUser(): number {
  return Math.max(
    1,
    Math.min(
      10,
      Math.floor(configuredPositiveNumber("MAX_ACTIVE_JOBS_PER_USER", DEFAULT_MAX_ACTIVE_JOBS)),
    ),
  );
}

function newOpaqueToken(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function newAttemptId(): string {
  return newOpaqueToken();
}

function boundedText(value: string, maximum: number): string {
  return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function validatedPrompt(value: string): string {
  const prompt = value.trim();
  if (prompt.length < 8 || prompt.length > 500) {
    throw new Error("Prompt must be between 8 and 500 characters.");
  }
  return prompt;
}

async function assertActiveJobCapacity(ctx: MutationCtx, userId: Id<"users">): Promise<void> {
  const maximum = maxActiveJobsPerUser();
  let active = 0;
  for (const status of ACTIVE_STATUSES) {
    const remaining = maximum - active;
    if (remaining <= 0) break;
    const jobs = await ctx.db
      .query("videoJobs")
      .withIndex("by_user_and_status", (q) => q.eq("userId", userId).eq("status", status))
      .take(remaining);
    active += jobs.length;
  }
  if (active >= maximum) {
    throw new Error(
      `You already have ${maximum} active generation${maximum === 1 ? "" : "s"}. Wait for one to finish before starting another.`,
    );
  }
}

function publicOwnerName(displayName: string | undefined): string | null {
  const trimmed = displayName?.trim();
  if (!trimmed) return null;
  // Accounts may use an email as their sign-in name. Never publish that email
  // in the shared gallery; signed-in owners are already labelled as "you".
  return trimmed.includes("@") ? "Chalk creator" : trimmed;
}

function publicJobDto(
  job: Doc<"videoJobs">,
  options: {
    videoUrl: string | null;
    captionUrl: string | null;
    thumbnailUrl: string | null;
    ownerName: string | null;
    mine: boolean;
    queuePosition?: number | null;
    queuePositionCapped?: boolean;
  },
) {
  return {
    _id: job._id,
    prompt: job.prompt,
    status: job.status,
    progress: job.progress,
    ...(job.message !== undefined ? { message: job.message } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
    videoUrl: options.videoUrl,
    thumbnailUrl: job.status === "completed" ? options.thumbnailUrl : null,
    captionUrl: job.status === "completed" ? options.captionUrl : null,
    ...(job.status === "completed" && job.transcript !== undefined
      ? { transcript: job.transcript }
      : {}),
    ...(job.videoSizeBytes !== undefined ? { videoSizeBytes: job.videoSizeBytes } : {}),
    downloadUrl: downloadUrlFor(job),
    hlsUrl: hlsUrlFor(job),
    hlsComplete: job.hlsComplete === true,
    ...(job.durationSeconds !== undefined ? { durationSeconds: job.durationSeconds } : {}),
    ...(job.plannerSource !== undefined ? { plannerSource: job.plannerSource } : {}),
    ...(job.audioSource !== undefined ? { audioSource: job.audioSource } : {}),
    ...(job.renderStartedAt !== undefined ? { renderStartedAt: job.renderStartedAt } : {}),
    ...(job.firstSegmentAt !== undefined ? { firstSegmentAt: job.firstSegmentAt } : {}),
    ...(job.playableAt !== undefined ? { playableAt: job.playableAt } : {}),
    ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
    createdAt: job.createdAt,
    ownerName: options.ownerName,
    mine: options.mine,
    ...(options.queuePosition !== undefined ? { queuePosition: options.queuePosition } : {}),
    ...(options.queuePositionCapped !== undefined
      ? { queuePositionCapped: options.queuePositionCapped }
      : {}),
  };
}

function sidebarJobDto(job: Doc<"videoJobs">) {
  return {
    _id: job._id,
    prompt: job.prompt,
    status: job.status,
    createdAt: job.createdAt,
  };
}

function galleryJobDto(
  job: Doc<"videoJobs">,
  options: { videoUrl: string | null; thumbnailUrl: string | null; mine: boolean },
) {
  return {
    _id: job._id,
    prompt: job.prompt,
    status: job.status,
    videoUrl: options.videoUrl,
    thumbnailUrl: options.thumbnailUrl,
    ...(job.durationSeconds !== undefined ? { durationSeconds: job.durationSeconds } : {}),
    mine: options.mine,
  };
}

function assertActiveWorkerAttempt(
  job: Doc<"videoJobs">,
  workerId: string,
  attemptId: string,
  now: number,
): void {
  if (!(PROCESSING_STATUSES as readonly string[]).includes(job.status)) {
    throw new Error("Job is not owned by an active worker attempt.");
  }
  if (job.workerId !== workerId || job.attemptId !== attemptId) {
    throw new Error("Worker attempt is no longer active.");
  }
  const expiresAt = job.leaseExpiresAt ?? job.updatedAt + leaseMs();
  if (expiresAt < now) {
    throw new Error("Worker lease has expired.");
  }
}

function renewedLease(now: number): { updatedAt: number; leaseExpiresAt: number } {
  return { updatedAt: now, leaseExpiresAt: now + leaseMs() };
}

export const createVideoJob = mutation({
  args: {
    prompt: v.string(),
    gridBackground: v.optional(v.boolean()),
    token: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx, args.token);
    await assertActiveJobCapacity(ctx, userId);
    const now = Date.now();
    const jobId = await ctx.db.insert("videoJobs", {
      prompt: validatedPrompt(args.prompt),
      userId,
      gridBackground: args.gridBackground ?? false,
      status: "queued",
      progress: 0,
      message: "Queued",
      hlsAccessToken: newOpaqueToken(),
      createdAt: now,
      updatedAt: now,
    });

    await ctx.scheduler.runAfter(0, internal.pipeline.kickoffWorker, { jobId });
    return jobId;
  },
});

// A live HLS stream is exposed once enough runway is buffered that playback
// won't immediately stall (or the stream is finished — then it's a normal VOD).
const MINIMUM_LIVE_RUNWAY_SECONDS = 48;

function hlsMinStartSeconds(): number {
  // Clamp legacy deployments that still have the old value of 12 configured;
  // otherwise deploying this code alone would silently preserve the stall-prone
  // behavior until somebody also noticed and changed the Convex environment.
  return Math.max(
    MINIMUM_LIVE_RUNWAY_SECONDS,
    configuredPositiveNumber("HLS_MIN_START_SECONDS", MINIMUM_LIVE_RUNWAY_SECONDS),
  );
}

function hlsIsAdmitted(job: Doc<"videoJobs">): boolean {
  return (
    (job.hlsSegments?.length ?? 0) > 0 &&
    (job.playableAt !== undefined || job.hlsComplete === true)
  );
}

function hlsUrlFor(job: Doc<"videoJobs">): string | null {
  const siteUrl = process.env.CONVEX_SITE_URL;
  return siteUrl && hlsIsAdmitted(job) && job.hlsAccessToken
    ? `${siteUrl}/hls/${job._id}/${job.hlsAccessToken}/index.m3u8`
    : null;
}

function downloadUrlFor(job: Doc<"videoJobs">): string | null {
  return downloadProxyUrl({
    siteUrl: process.env.CONVEX_SITE_URL,
    completed: job.status === "completed",
    jobId: job._id,
    videoFileId: job.videoFileId,
    videoSizeBytes: job.videoSizeBytes,
  });
}

export const getVideoJob = query({
  args: { jobId: v.id("videoJobs"), token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job) return null;
    const viewer = await userForToken(ctx, args.token);
    const mine = Boolean(viewer && job.userId && job.userId === viewer._id);
    // Completed gallery entries are public. In-progress prompts, failures, and
    // worker state are visible only to the owner.
    if (job.status !== "completed" && !mine) return null;
    const [storageUrl, captionUrl, thumbnailUrl] = await Promise.all([
      job.videoFileId ? ctx.storage.getUrl(job.videoFileId) : Promise.resolve(null),
      job.captionFileId ? ctx.storage.getUrl(job.captionFileId) : Promise.resolve(null),
      job.thumbnailFileId ? ctx.storage.getUrl(job.thumbnailFileId) : Promise.resolve(null),
    ]);
    const owner = job.userId ? await ctx.db.get(job.userId) : null;
    let queuePosition: number | null | undefined;
    let queuePositionCapped: boolean | undefined;
    if (job.status === "queued" && mine) {
      const queued = await ctx.db
        .query("videoJobs")
        .withIndex("by_status", (q) => q.eq("status", "queued"))
        .order("asc")
        .take(100);
      const index = queued.findIndex((queuedJob) => queuedJob._id === job._id);
      queuePosition = index >= 0 ? index + 1 : null;
      queuePositionCapped = index < 0;
    }
    return publicJobDto(job, {
      videoUrl: storageUrl ?? job.videoUrl ?? null,
      captionUrl,
      thumbnailUrl,
      ownerName: publicOwnerName(owner?.displayName),
      mine,
      queuePosition,
      queuePositionCapped,
    });
  },
});

// The signed-in user's own chats — powers the sidebar history (all statuses).
export const listMyVideoJobs = query({
  args: { token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const viewer = await userForToken(ctx, args.token);
    if (!viewer) return [];
    const jobs = await ctx.db
      .query("videoJobs")
      .withIndex("by_user", (q) => q.eq("userId", viewer._id))
      .order("desc")
      .take(40);
    // Do not reuse the selected-video DTO here. A completed transcript can be
    // 40KB, and this live sidebar subscription needs only four scalar fields.
    return jobs.map(sidebarJobDto);
  },
});

// Everyone's finished videos — the public gallery. `mine` flags the viewer's own.
export const listGalleryJobs = query({
  args: { token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const viewer = await userForToken(ctx, args.token);
    const jobs = await ctx.db
      .query("videoJobs")
      .withIndex("by_status", (q) => q.eq("status", "completed"))
      .order("desc")
      .take(60);
    return Promise.all(
      jobs.map(async (job) =>
        galleryJobDto(job, {
          videoUrl: job.videoFileId
            ? await ctx.storage.getUrl(job.videoFileId)
            : (job.videoUrl ?? null),
          thumbnailUrl: job.thumbnailFileId ? await ctx.storage.getUrl(job.thumbnailFileId) : null,
          mine: Boolean(viewer && job.userId && job.userId === viewer._id),
        }),
      ),
    );
  },
});

// The sidebar badge needs only a bounded count, not sixty videos plus signed
// storage URLs. Its index range changes only when a job enters/leaves the
// completed set, so in-progress updates do not churn this subscription.
export const countGalleryJobs = query({
  args: {},
  handler: async (ctx) => {
    const jobs = await ctx.db
      .query("videoJobs")
      .withIndex("by_status", (q) => q.eq("status", "completed"))
      .take(60);
    return jobs.length;
  },
});

// Worker allowlist. With ALLOWED_WORKER_IDS set on the deployment, only the
// listed ids may claim jobs — every other poller is handed null and idles
// harmlessly. That is how several workers pointed at one deployment (a laptop
// plus a hosted box) stop racing for the same queue, without redeploying or
// shutting anything down. Unset — the default — leaves the queue open to any
// worker, which is what a single-worker deployment wants.
// Set it with: npx convex env set ALLOWED_WORKER_IDS <id>[,<id>…]
function workerMayClaim(workerId: string): boolean {
  const allowlist = (process.env.ALLOWED_WORKER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return allowlist.length === 0 || allowlist.includes(workerId);
}

export const claimQueuedJob = internalMutation({
  args: { workerId: v.string(), claimRequestId: v.optional(v.string()) },
  handler: async (ctx, args) => {
    if (!args.workerId.trim() || args.workerId.length > 100) {
      throw new Error("Invalid worker id.");
    }
    if (
      args.claimRequestId !== undefined &&
      (!args.claimRequestId.trim() || args.claimRequestId.length > 100)
    ) {
      throw new Error("Invalid claim request id.");
    }
    if (!workerMayClaim(args.workerId)) return null;
    if (args.claimRequestId) {
      const existing = await ctx.db
        .query("videoJobs")
        .withIndex("by_claim_request_id", (q) => q.eq("claimRequestId", args.claimRequestId))
        .first();
      if (existing) {
        const active =
          existing.status === "planning" ||
          existing.status === "generating_audio" ||
          existing.status === "laying_out" ||
          existing.status === "rendering";
        if (
          !active ||
          existing.workerId !== args.workerId ||
          !existing.attemptId ||
          !existing.attemptNumber
        ) {
          return null;
        }
        const now = Date.now();
        await ctx.db.patch(existing._id, renewedLease(now));
        return {
          jobId: existing._id,
          prompt: existing.prompt,
          gridBackground: existing.gridBackground ?? false,
          resume: existing.resume ?? false,
          attemptId: existing.attemptId,
          attemptNumber: existing.attemptNumber,
          leaseExpiresAt: now + leaseMs(),
        };
      }
    }
    const job = await ctx.db
      .query("videoJobs")
      .withIndex("by_status", (q) => q.eq("status", "queued"))
      .order("asc")
      .first();
    if (!job) return null;
    const now = Date.now();
    const attemptId = newAttemptId();
    const attemptNumber = (job.attemptNumber ?? 0) + 1;
    await ctx.db.patch(job._id, {
      status: "planning",
      progress: 0.05,
      message: "Worker claimed job",
      workerId: args.workerId,
      claimRequestId: args.claimRequestId,
      attemptId,
      attemptNumber,
      ...(job.hlsAccessToken ? {} : { hlsAccessToken: newOpaqueToken() }),
      ...renewedLease(now),
    });
    return {
      jobId: job._id,
      prompt: job.prompt,
      gridBackground: job.gridBackground ?? false,
      resume: job.resume ?? false,
      attemptId,
      attemptNumber,
      leaseExpiresAt: now + leaseMs(),
    };
  },
});

// Resume: re-queue an existing job (typically a failed one) with the same
// prompt. Clears the stale error and any previous video so the job presents
// cleanly. Marks the job resumable: the worker reuses the job's saved
// checkpoints (storyboard.json, narration.mp3) when they exist, so a job that
// failed during rendering skips scripting/design/TTS entirely on retry.
async function deleteStorageFiles(
  ctx: MutationCtx,
  fileIds: Iterable<Id<"_storage">>,
): Promise<void> {
  // A final MP4 and an HLS segment should never share an id, but deduplicating
  // makes cleanup idempotent if a malformed legacy row contains repeats.
  for (const fileId of new Set(fileIds)) {
    // Consult the system table so a previously removed legacy object is a
    // harmless no-op, while a real storage failure still aborts the mutation
    // instead of deleting the DB row and leaking its file.
    if (await ctx.db.system.get("_storage", fileId)) {
      await ctx.storage.delete(fileId);
    }
  }
}

function storageFilesForJob(job: Doc<"videoJobs">): Id<"_storage">[] {
  return [
    ...(job.videoFileId ? [job.videoFileId] : []),
    ...(job.thumbnailFileId ? [job.thumbnailFileId] : []),
    ...(job.captionFileId ? [job.captionFileId] : []),
    ...(job.timingsFileId ? [job.timingsFileId] : []),
    ...(job.hlsSegments ?? []).map((segment) => segment.fileId),
  ];
}

async function deleteJobStorage(ctx: MutationCtx, job: Doc<"videoJobs">): Promise<void> {
  await deleteStorageFiles(ctx, storageFilesForJob(job));
}

type WorkerCommitResult =
  | { accepted: true }
  | { accepted: false; httpStatus: 400 | 409; error: string };

function acceptedWorkerCommit(): WorkerCommitResult {
  return { accepted: true };
}

function rejectedWorkerCommit(error: unknown, httpStatus: 400 | 409): WorkerCommitResult {
  return {
    accepted: false,
    httpStatus,
    error: error instanceof Error ? error.message : String(error),
  };
}

type FinalArtifactIds = {
  videoFileId: Id<"_storage">;
  thumbnailFileId?: Id<"_storage">;
  captionFileId?: Id<"_storage">;
  timingsFileId?: Id<"_storage">;
};

function finalArtifactFiles(args: FinalArtifactIds): Id<"_storage">[] {
  return [
    args.videoFileId,
    ...(args.thumbnailFileId ? [args.thumbnailFileId] : []),
    ...(args.captionFileId ? [args.captionFileId] : []),
    ...(args.timingsFileId ? [args.timingsFileId] : []),
  ];
}

function unattachedFinalArtifactFiles(
  job: Doc<"videoJobs">,
  args: FinalArtifactIds,
): Id<"_storage">[] {
  return finalArtifactFiles(args).filter((fileId) => !storageFilesForJob(job).includes(fileId));
}

// A video job is also the durable chat/history row shown in the sidebar. One
// owner-only mutation therefore removes it from both history and the gallery,
// and releases every Convex storage object referenced by the row.
export const deleteVideoJob = mutation({
  args: { jobId: v.id("videoJobs"), token: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx, args.token);
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Video not found.");
    if (job.userId !== userId) throw new Error("You can only delete your own videos.");

    await deleteJobStorage(ctx, job);
    await ctx.db.delete(job._id);
    return job._id;
  },
});

// Regeneration is a distinct owner action, not a client-side copy/paste of a
// public prompt. Reading the source job and creating its replacement in the
// same mutation prevents a crafted client from regenerating somebody else's
// video or changing its rendering options along the way.
export const regenerateVideoJob = mutation({
  args: { jobId: v.id("videoJobs"), token: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx, args.token);
    const source = await ctx.db.get(args.jobId);
    if (!source) throw new Error("Video not found.");
    if (source.userId !== userId) {
      throw new Error("You can only regenerate your own videos.");
    }
    if (source.status !== "completed" && source.status !== "failed") {
      throw new Error("Only completed or failed videos can be regenerated.");
    }
    await assertActiveJobCapacity(ctx, userId);

    const now = Date.now();
    const jobId = await ctx.db.insert("videoJobs", {
      prompt: source.prompt,
      userId,
      gridBackground: source.gridBackground ?? false,
      status: "queued",
      progress: 0,
      message: "Queued",
      hlsAccessToken: newOpaqueToken(),
      createdAt: now,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.pipeline.kickoffWorker, { jobId });
    return jobId;
  },
});

export const retryVideoJob = mutation({
  args: { jobId: v.id("videoJobs"), token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx, args.token);
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Job not found");
    if (job.userId !== userId) throw new Error("You can only resume your own videos.");
    if (job.status !== "failed") throw new Error("Only failed videos can be resumed.");
    await assertActiveJobCapacity(ctx, userId);
    // The retried render streams fresh segments — release the old ones.
    await deleteJobStorage(ctx, job);
    const now = Date.now();
    await ctx.db.patch(args.jobId, {
      status: "queued",
      progress: 0,
      message: "Re-queued",
      error: undefined,
      videoFileId: undefined,
      thumbnailFileId: undefined,
      captionFileId: undefined,
      timingsFileId: undefined,
      transcript: undefined,
      videoSizeBytes: undefined,
      videoUrl: undefined,
      hlsSegments: undefined,
      hlsComplete: undefined,
      hlsAccessToken: newOpaqueToken(),
      renderStartedAt: undefined,
      firstSegmentAt: undefined,
      playableAt: undefined,
      completedAt: undefined,
      workerId: undefined,
      claimRequestId: undefined,
      attemptId: undefined,
      leaseExpiresAt: undefined,
      resume: true,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.pipeline.kickoffWorker, { jobId: args.jobId });
    return args.jobId;
  },
});

// ── Live HLS ──────────────────────────────────────────────────────────────────
// The worker uploads each ~6s MPEG-TS segment ONCE (immutable) and appends it
// here; the /hls HTTP action rebuilds the playlist from this list per poll —
// a textbook EVENT-type HLS stream over immutable storage.

export const appendHlsSegment = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    workerId: v.string(),
    attemptId: v.string(),
    index: v.number(),
    fileId: v.id("_storage"),
    duration: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    // A user may delete a job while its worker is uploading a segment. The
    // uploaded object is not referenced anywhere yet, so release it here.
    if (!job) {
      await deleteStorageFiles(ctx, [args.fileId]);
      return rejectedWorkerCommit("Job not found.", 409);
    }
    const segments = job.hlsSegments ?? [];
    const now = Date.now();
    try {
      assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    } catch (error) {
      // Never remove a segment already attached by the active attempt.
      if (!segments.some((segment) => segment.fileId === args.fileId)) {
        await deleteStorageFiles(ctx, [args.fileId]);
      }
      return rejectedWorkerCommit(error, 409);
    }
    if (!Number.isInteger(args.index) || args.index < 0) {
      await deleteStorageFiles(ctx, [args.fileId]);
      return rejectedWorkerCommit("Segment index must be a non-negative integer.", 400);
    }
    if (!Number.isFinite(args.duration) || args.duration <= 0 || args.duration > 60) {
      await deleteStorageFiles(ctx, [args.fileId]);
      return rejectedWorkerCommit("Segment duration is invalid.", 400);
    }
    // Idempotency: a retried upload of an already-appended segment is dropped
    // (and its duplicate file released). Out-of-order appends can't happen —
    // the worker encodes and uploads segments strictly sequentially.
    if (args.index < segments.length) {
      // Preserve the already-referenced file when an identical callback is
      // replayed; only a newly uploaded duplicate is safe to release.
      if (segments[args.index]?.fileId !== args.fileId) {
        await deleteStorageFiles(ctx, [args.fileId]);
      }
      return acceptedWorkerCommit();
    }
    if (args.index !== segments.length) {
      await deleteStorageFiles(ctx, [args.fileId]);
      return rejectedWorkerCommit(
        `Segment out of order: got ${args.index}, expected ${segments.length}`,
        409,
      );
    }
    const nextSegments = [...segments, { fileId: args.fileId, duration: args.duration }];
    const bufferedSeconds = nextSegments.reduce((sum, segment) => sum + segment.duration, 0);
    await ctx.db.patch(args.jobId, {
      hlsSegments: nextSegments,
      ...(job.renderStartedAt === undefined ? { renderStartedAt: now } : {}),
      ...(job.firstSegmentAt === undefined ? { firstSegmentAt: now } : {}),
      ...(job.playableAt === undefined && bufferedSeconds >= hlsMinStartSeconds()
        ? { playableAt: now }
        : {}),
      ...renewedLease(now),
    });
    return acceptedWorkerCommit();
  },
});

export const setHlsComplete = internalMutation({
  args: { jobId: v.id("videoJobs"), workerId: v.string(), attemptId: v.string() },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Job not found.");
    const now = Date.now();
    assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    await ctx.db.patch(args.jobId, {
      hlsComplete: true,
      ...(job.playableAt === undefined && (job.hlsSegments?.length ?? 0) > 0
        ? { playableAt: now }
        : {}),
      ...renewedLease(now),
    });
  },
});

// Read model for the /hls HTTP action (playlist + segment lookup).
export const getHls = internalQuery({
  args: { jobId: v.string(), accessToken: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("videoJobs", args.jobId);
    if (!id) return null;
    const job = await ctx.db.get(id);
    if (
      !job ||
      !hlsIsAdmitted(job) ||
      !job.hlsAccessToken ||
      job.hlsAccessToken !== args.accessToken
    ) {
      return null;
    }
    return { segments: job.hlsSegments ?? [], complete: job.hlsComplete === true };
  },
});

// Read model for the completed-MP4 download endpoint. Incomplete and failed
// jobs intentionally look absent, so a guessed URL cannot download a partial
// upload or an HLS work-in-progress.
export const getDownload = internalQuery({
  args: { jobId: v.string(), videoFileId: v.string() },
  handler: async (ctx, args) => {
    const id = ctx.db.normalizeId("videoJobs", args.jobId);
    if (!id) return null;
    const job = await ctx.db.get(id);
    if (
      !job ||
      job.status !== "completed" ||
      !job.videoFileId ||
      job.videoFileId !== args.videoFileId
    ) {
      return null;
    }
    const metadata = await ctx.db.system.get("_storage", job.videoFileId);
    if (!metadata || metadata.contentType?.split(";", 1)[0].toLowerCase() !== "video/mp4") {
      return null;
    }
    return {
      fileId: job.videoFileId,
      prompt: job.prompt,
      size: metadata.size,
    };
  },
});

export const updateVideoJob = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    workerId: v.string(),
    attemptId: v.string(),
    status: v.optional(statusValidator),
    progress: v.optional(v.number()),
    message: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Job not found.");
    const now = Date.now();
    assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    if (
      args.status !== undefined &&
      !(PROCESSING_STATUSES as readonly string[]).includes(args.status)
    ) {
      throw new Error("A progress callback cannot make a job terminal.");
    }
    if (
      args.status !== undefined &&
      PROCESSING_RANK[args.status as (typeof PROCESSING_STATUSES)[number]] <
        PROCESSING_RANK[job.status as (typeof PROCESSING_STATUSES)[number]]
    ) {
      throw new Error("Job status cannot move backwards.");
    }
    if (
      args.progress !== undefined &&
      (!Number.isFinite(args.progress) || args.progress < 0 || args.progress > 0.99)
    ) {
      throw new Error("Progress must be between 0 and 0.99 until completion.");
    }
    await ctx.db.patch(args.jobId, {
      ...(args.status !== undefined ? { status: args.status } : {}),
      ...(args.progress !== undefined ? { progress: args.progress } : {}),
      ...(args.message !== undefined ? { message: boundedText(args.message, 500) } : {}),
      ...(args.status === "rendering" && job.renderStartedAt === undefined
        ? { renderStartedAt: now }
        : {}),
      ...renewedLease(now),
    });
  },
});

// Lease renewal is deliberately independent from user-visible progress. Long
// model and ffmpeg calls can stay healthy without fabricating progress updates,
// while progress writes can be coalesced aggressively by the worker.
export const heartbeatVideoJob = internalMutation({
  args: { jobId: v.id("videoJobs"), workerId: v.string(), attemptId: v.string() },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Job not found.");
    const now = Date.now();
    assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    await ctx.db.patch(args.jobId, renewedLease(now));
  },
});

export const generateUploadUrl = internalMutation({
  args: { jobId: v.id("videoJobs"), workerId: v.string(), attemptId: v.string() },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    if (!job) throw new Error("Job not found.");
    const now = Date.now();
    assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    // Upload URL creation used to patch the lease. Final artifacts now upload
    // concurrently, so those redundant writes only contended with one another;
    // the worker's dedicated heartbeat keeps the lease alive instead.
    return await ctx.storage.generateUploadUrl();
  },
});

// Best-effort cleanup for a storage object uploaded by an attempt that fails
// before the atomic completion mutation can attach it to the job.
export const discardWorkerUpload = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    workerId: v.string(),
    attemptId: v.string(),
    fileId: v.id("_storage"),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    // A completion response can race with retry, watchdog failure, or owner
    // deletion. Cleanup must remain available to that now-stale attempt, while
    // attached files are always preserved. The worker HTTP gateway has already
    // authenticated the caller with the deployment secret.
    if (job && storageFilesForJob(job).includes(args.fileId)) return false;
    await deleteStorageFiles(ctx, [args.fileId]);
    return true;
  },
});

export const completeVideoJob = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    workerId: v.string(),
    attemptId: v.string(),
    videoFileId: v.id("_storage"),
    thumbnailFileId: v.optional(v.id("_storage")),
    captionFileId: v.optional(v.id("_storage")),
    timingsFileId: v.optional(v.id("_storage")),
    transcript: v.optional(v.string()),
    videoUrl: v.optional(v.string()),
    scenePlan: v.any(),
    plannerSource: v.string(),
    audioSource: v.string(),
    durationSeconds: v.number(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    // The final upload can finish concurrently with owner deletion. Never leave
    // that now-unreferenced MP4 behind in Convex storage.
    if (!job) {
      await deleteStorageFiles(ctx, finalArtifactFiles(args));
      return rejectedWorkerCommit("Job not found.", 409);
    }
    const now = Date.now();
    try {
      assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    } catch (error) {
      await deleteStorageFiles(ctx, unattachedFinalArtifactFiles(job, args));
      return rejectedWorkerCommit(error, 409);
    }
    if (
      !Number.isFinite(args.durationSeconds) ||
      args.durationSeconds <= 0 ||
      args.durationSeconds > 60 * 60
    ) {
      await deleteStorageFiles(ctx, finalArtifactFiles(args));
      return rejectedWorkerCommit("Video duration is invalid.", 400);
    }
    const metadata = await ctx.db.system.get("_storage", args.videoFileId);
    if (!metadata) {
      await deleteStorageFiles(ctx, finalArtifactFiles(args));
      return rejectedWorkerCommit("Uploaded video file not found.", 400);
    }
    if (metadata.contentType?.split(";", 1)[0].toLowerCase() !== "video/mp4") {
      await deleteStorageFiles(ctx, finalArtifactFiles(args));
      return rejectedWorkerCommit("Uploaded final file must be video/mp4.", 400);
    }
    if (args.thumbnailFileId) {
      const thumbnailMetadata = await ctx.db.system.get("_storage", args.thumbnailFileId);
      if (
        !thumbnailMetadata ||
        thumbnailMetadata.contentType?.split(";", 1)[0].toLowerCase() !== "image/jpeg"
      ) {
        await deleteStorageFiles(ctx, finalArtifactFiles(args));
        return rejectedWorkerCommit("Uploaded thumbnail must be image/jpeg.", 400);
      }
    }
    if (args.captionFileId) {
      const captionMetadata = await ctx.db.system.get("_storage", args.captionFileId);
      if (
        !captionMetadata ||
        captionMetadata.contentType?.split(";", 1)[0].toLowerCase() !== "text/vtt"
      ) {
        await deleteStorageFiles(ctx, finalArtifactFiles(args));
        return rejectedWorkerCommit("Uploaded captions must be text/vtt.", 400);
      }
    }
    if (args.timingsFileId) {
      const timingsMetadata = await ctx.db.system.get("_storage", args.timingsFileId);
      if (
        !timingsMetadata ||
        timingsMetadata.contentType?.split(";", 1)[0].toLowerCase() !== "application/json"
      ) {
        await deleteStorageFiles(ctx, finalArtifactFiles(args));
        return rejectedWorkerCommit("Uploaded timings must be application/json.", 400);
      }
    }
    // Completion is normally called once. If a worker retries the callback,
    // release the superseded final file rather than orphaning it.
    if (job.videoFileId && job.videoFileId !== args.videoFileId) {
      await deleteStorageFiles(ctx, [job.videoFileId]);
    }
    if (job.captionFileId && job.captionFileId !== args.captionFileId) {
      await deleteStorageFiles(ctx, [job.captionFileId]);
    }
    if (job.thumbnailFileId && job.thumbnailFileId !== args.thumbnailFileId) {
      await deleteStorageFiles(ctx, [job.thumbnailFileId]);
    }
    if (job.timingsFileId && job.timingsFileId !== args.timingsFileId) {
      await deleteStorageFiles(ctx, [job.timingsFileId]);
    }
    await ctx.db.patch(args.jobId, {
      status: "completed",
      progress: 1,
      message: "Video ready",
      videoFileId: args.videoFileId,
      thumbnailFileId: args.thumbnailFileId,
      captionFileId: args.captionFileId,
      timingsFileId: args.timingsFileId,
      transcript:
        args.transcript !== undefined ? boundedText(args.transcript.trim(), 40_000) : undefined,
      videoSizeBytes: metadata.size,
      videoUrl: args.videoUrl,
      scenePlan: args.scenePlan,
      plannerSource: args.plannerSource,
      audioSource: args.audioSource,
      durationSeconds: args.durationSeconds,
      completedAt: now,
      leaseExpiresAt: undefined,
      updatedAt: now,
    });
    return acceptedWorkerCommit();
  },
});

export const failVideoJob = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    workerId: v.string(),
    attemptId: v.string(),
    error: v.string(),
  },
  handler: async (ctx, args) => {
    const job = await ctx.db.get(args.jobId);
    // Owner deletion can be the reason a worker's next progress call failed.
    // Treat the worker's best-effort failure report as acknowledged so it can
    // finish its local cleanup instead of masking the original cancellation.
    if (!job) return { accepted: false, jobExists: false };
    const now = Date.now();
    try {
      assertActiveWorkerAttempt(job, args.workerId, args.attemptId, now);
    } catch {
      return { accepted: false, jobExists: true };
    }
    await ctx.db.patch(job._id, {
      status: "failed",
      progress: 1,
      message: "Failed",
      error: boundedText(args.error, 8_000),
      leaseExpiresAt: undefined,
      updatedAt: now,
    });
    return { accepted: true, jobExists: true };
  },
});

// Watchdog: fail any job that's been in a processing state without a lease
// renewal for too long. `updatedAt` is bumped by coalesced progress, HLS
// appends, and the worker's dedicated heartbeat, so a stale row means the
// worker hung or died. Runs from a 1-minute cron (see convex/crons.ts).
//
// This window must stay well clear of the worker's slowest quiet stretch, or it
// fails healthy renders: at 5 minutes a modest box rasterising 1080p frames, or
// running the final ffmpeg encode, could go quiet long enough to be killed
// mid-render. The worker heartbeats every WORKER_HEARTBEAT_MS (15s by default),
// so 15 minutes of silence really does mean the worker is gone.
function watchdogBatchSize(): number {
  return Math.max(
    1,
    Math.min(100, Math.floor(configuredPositiveNumber("JOB_WATCHDOG_BATCH_SIZE", 25))),
  );
}

export const failStaleJobs = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const cutoff = now - leaseMs();
    let remaining = watchdogBatchSize();
    let failed = 0;
    for (const status of PROCESSING_STATUSES) {
      if (remaining === 0) break;
      const jobs = await ctx.db
        .query("videoJobs")
        .withIndex("by_status_and_updatedAt", (q) => q.eq("status", status).lt("updatedAt", cutoff))
        .order("asc")
        .take(remaining);
      for (const job of jobs) {
        await ctx.db.patch(job._id, {
          status: "failed",
          progress: 1,
          message: "Failed (timed out)",
          error:
            "Generation timed out — the worker stopped reporting progress (a model/render call hung or the worker stopped). Use Resume or Regenerate.",
          leaseExpiresAt: undefined,
          updatedAt: now,
        });
        failed += 1;
      }
      remaining -= jobs.length;
    }
    // Keep each transaction bounded. If the batch filled, continue immediately
    // in a fresh transaction; an exact final batch only schedules one harmless
    // empty pass.
    const continuationScheduled = remaining === 0;
    if (continuationScheduled) {
      await ctx.scheduler.runAfter(0, internal.jobs.failStaleJobs, {});
    }
    return { failed, continuationScheduled };
  },
});

export const internalPatchJob = internalMutation({
  args: {
    jobId: v.id("videoJobs"),
    onlyIfStatus: v.optional(statusValidator),
    status: v.optional(statusValidator),
    progress: v.optional(v.number()),
    message: v.optional(v.string()),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { jobId, onlyIfStatus, ...patch } = args;
    if (onlyIfStatus !== undefined) {
      const job = await ctx.db.get(jobId);
      if (!job || job.status !== onlyIfStatus) return false;
    }
    await ctx.db.patch(jobId, { ...patch, updatedAt: Date.now() });
    return true;
  },
});
