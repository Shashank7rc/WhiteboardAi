import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendHlsSegment,
  claimQueuedJob,
  completeVideoJob,
  deleteVideoJob,
  failVideoJob,
  failStaleJobs,
  regenerateVideoJob,
  retryVideoJob,
  updateVideoJob,
} from "../convex/jobs";
import { canManageVideoJob, deleteConfirmationCopy } from "../app/whiteboard-types";

type Row = { _id: string; [key: string]: unknown };
type WorkerCommitResult =
  | { accepted: true }
  | { accepted: false; httpStatus: 400 | 409; error: string };

class FakeMutationContext {
  readonly rows = new Map<string, Row>();
  readonly storageIds = new Set<string>();
  readonly storageContentTypes = new Map<string, string>();
  readonly deletedRows: string[] = [];
  readonly deletedStorage: string[] = [];
  readonly scheduled: Array<{ delay: number; args: unknown }> = [];
  storageFailure: string | null = null;
  private nextInsertedId = 1;

  readonly db: object;

  constructor() {
    // Define the Convex-shaped context as closures so the test remains a small
    // behavior harness rather than a second implementation of the mutations.
    this.db = {
      get: async (id: string) => this.rows.get(id) ?? null,
      insert: async (table: string, value: Record<string, unknown>) => {
        const id = `inserted_${this.nextInsertedId++}`;
        this.rows.set(id, { _id: id, table, ...value });
        return id;
      },
      delete: async (id: string) => {
        this.deletedRows.push(id);
        this.rows.delete(id);
      },
      patch: async (id: string, patch: Record<string, unknown>) => {
        const row = this.rows.get(id);
        if (!row) throw new Error(`Missing row ${id}`);
        this.rows.set(id, { ...row, ...patch });
      },
      query: (table: string) => {
        const predicates: Array<(row: Row) => boolean> = [(row) => row.table === table];
        const values = () =>
          [...this.rows.values()].filter((row) => predicates.every((p) => p(row)));
        const chain = {
          withIndex: (
            _index: string,
            range: (q: {
              eq: (field: string, value: unknown) => unknown;
              lt: (field: string, value: number) => unknown;
            }) => unknown,
          ) => {
            const q = {
              eq: (field: string, value: unknown) => {
                predicates.push((row: Row) => row[field] === value);
                return q;
              },
              lt: (field: string, value: number) => {
                predicates.push((row: Row) => Number(row[field]) < value);
                return q;
              },
            };
            range(q);
            return chain;
          },
          order: () => chain,
          first: async () => values()[0] ?? null,
          take: async (limit: number) => values().slice(0, limit),
          unique: async () => {
            const matches = values();
            if (matches.length > 1) throw new Error("Expected unique row");
            return matches[0] ?? null;
          },
        };
        return chain;
      },
      system: {
        get: async (_table: "_storage", id: string) =>
          this.storageIds.has(id)
            ? { _id: id, size: 123, contentType: this.storageContentTypes.get(id) }
            : null,
      },
    };
  }

  readonly storage = {
    delete: async (id: string) => {
      if (id === this.storageFailure) throw new Error("storage unavailable");
      this.deletedStorage.push(id);
      this.storageIds.delete(id);
      this.storageContentTypes.delete(id);
    },
  };

  readonly scheduler = {
    runAfter: async (delay: number, _reference: unknown, args: unknown) => {
      this.scheduled.push({ delay, args });
      return "scheduled_1";
    },
  };

  addAuth(userId: string, token: string): void {
    this.rows.set(userId, { _id: userId, table: "users", displayName: userId });
    this.rows.set(`session_${userId}`, {
      _id: `session_${userId}`,
      table: "sessions",
      token,
      userId,
    });
  }
}

type RegisteredHandler<Args, Result> = {
  _handler: (ctx: FakeMutationContext, args: Args) => Promise<Result>;
};

function handler<Args, Result>(registered: unknown): RegisteredHandler<Args, Result>["_handler"] {
  return (registered as RegisteredHandler<Args, Result>)._handler;
}

function addJob(ctx: FakeMutationContext, overrides: Record<string, unknown> = {}): string {
  const id = String(overrides._id ?? "job_owner");
  ctx.rows.set(id, {
    _id: id,
    table: "videoJobs",
    prompt: "Explain ownership",
    userId: "user_owner",
    status: "completed",
    progress: 1,
    workerId: "worker-1",
    attemptId: "attempt-1",
    attemptNumber: 1,
    leaseExpiresAt: Number.MAX_SAFE_INTEGER,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
  return id;
}

test("owner deletion removes the chat row, final MP4, and every unique HLS object", async () => {
  const ctx = new FakeMutationContext();
  ctx.addAuth("user_owner", "owner-token");
  const jobId = addJob(ctx, {
    videoFileId: "storage_final",
    captionFileId: "storage_captions",
    thumbnailFileId: "storage_thumbnail",
    timingsFileId: "storage_timings",
    hlsSegments: [
      { fileId: "storage_hls_1", duration: 6 },
      { fileId: "storage_hls_2", duration: 6 },
      { fileId: "storage_hls_1", duration: 6 },
    ],
  });
  for (const id of [
    "storage_final",
    "storage_captions",
    "storage_thumbnail",
    "storage_timings",
    "storage_hls_1",
    "storage_hls_2",
  ]) {
    ctx.storageIds.add(id);
  }

  const result = await handler<{ jobId: string; token: string }, string>(deleteVideoJob)(ctx, {
    jobId,
    token: "owner-token",
  });

  assert.equal(result, jobId);
  assert.equal(ctx.rows.has(jobId), false);
  assert.deepEqual(ctx.deletedStorage.sort(), [
    "storage_captions",
    "storage_final",
    "storage_hls_1",
    "storage_hls_2",
    "storage_thumbnail",
    "storage_timings",
  ]);
});

test("invalid or non-owner tokens cannot delete a job or any of its storage", async () => {
  const ctx = new FakeMutationContext();
  ctx.addAuth("user_owner", "owner-token");
  ctx.addAuth("user_other", "other-token");
  const jobId = addJob(ctx, { videoFileId: "storage_final" });
  ctx.storageIds.add("storage_final");
  const remove = handler<{ jobId: string; token: string }, string>(deleteVideoJob);

  await assert.rejects(remove(ctx, { jobId, token: "other-token" }), /only delete your own/i);
  await assert.rejects(remove(ctx, { jobId, token: "invalid-token" }), /not signed in/i);
  assert.equal(ctx.rows.has(jobId), true);
  assert.deepEqual(ctx.deletedStorage, []);
});

test("management controls fail closed unless ownership is explicitly true", () => {
  assert.equal(canManageVideoJob({ mine: true }), true);
  assert.equal(canManageVideoJob({ mine: false }), false);
  assert.equal(canManageVideoJob({ mine: undefined }), false);
});

test("custom delete confirmation uses contextual destructive copy", () => {
  assert.deepEqual(deleteConfirmationCopy({ status: "completed" }), {
    title: "Delete chat and video?",
    description:
      "This permanently deletes the chat, rendered MP4, and streaming video files. This action cannot be undone.",
    actionLabel: "Delete chat & video",
    subjectLabel: "Video",
  });
  assert.match(
    deleteConfirmationCopy({ status: "rendering" }).description,
    /stops this generation/i,
  );
  assert.equal(deleteConfirmationCopy({ status: "failed" }).actionLabel, "Delete chat");
});

test("regeneration is owner-only and copies its source settings server-side", async () => {
  const ctx = new FakeMutationContext();
  ctx.addAuth("user_owner", "owner-token");
  ctx.addAuth("user_other", "other-token");
  const sourceId = addJob(ctx, {
    prompt: "Explain secure regeneration",
    gridBackground: true,
    status: "completed",
  });
  const regenerate = handler<{ jobId: string; token: string }, string>(regenerateVideoJob);

  await assert.rejects(
    regenerate(ctx, { jobId: sourceId, token: "other-token" }),
    /only regenerate your own/i,
  );
  const newId = await regenerate(ctx, { jobId: sourceId, token: "owner-token" });
  const created = ctx.rows.get(newId);

  assert.equal(created?.prompt, "Explain secure regeneration");
  assert.equal(created?.gridBackground, true);
  assert.equal(created?.userId, "user_owner");
  assert.equal(created?.status, "queued");
  assert.deepEqual(ctx.scheduled, [{ delay: 0, args: { jobId: newId } }]);

  ctx.rows.set(sourceId, { ...ctx.rows.get(sourceId)!, status: "rendering" });
  await assert.rejects(
    regenerate(ctx, { jobId: sourceId, token: "owner-token" }),
    /only completed or failed/i,
  );
});

test("a storage failure aborts owner deletion before the job row is removed", async () => {
  const ctx = new FakeMutationContext();
  ctx.addAuth("user_owner", "owner-token");
  const jobId = addJob(ctx, { videoFileId: "storage_final" });
  ctx.storageIds.add("storage_final");
  ctx.storageFailure = "storage_final";

  await assert.rejects(
    handler<{ jobId: string; token: string }, string>(deleteVideoJob)(ctx, {
      jobId,
      token: "owner-token",
    }),
    /storage unavailable/i,
  );
  assert.equal(ctx.rows.has(jobId), true);
  assert.deepEqual(ctx.deletedRows, []);
});

test("failed-job resume cleans old MP4 and HLS, while active jobs cannot be requeued", async () => {
  const ctx = new FakeMutationContext();
  ctx.addAuth("user_owner", "owner-token");
  const jobId = addJob(ctx, {
    status: "failed",
    videoFileId: "storage_final",
    captionFileId: "storage_captions",
    thumbnailFileId: "storage_thumbnail",
    timingsFileId: "storage_timings",
    transcript: "Old transcript",
    hlsSegments: [{ fileId: "storage_hls", duration: 6 }],
  });
  for (const id of [
    "storage_final",
    "storage_captions",
    "storage_thumbnail",
    "storage_timings",
    "storage_hls",
  ]) {
    ctx.storageIds.add(id);
  }
  const resume = handler<{ jobId: string; token?: string }, string>(retryVideoJob);

  await resume(ctx, { jobId, token: "owner-token" });
  assert.deepEqual(ctx.deletedStorage.sort(), [
    "storage_captions",
    "storage_final",
    "storage_hls",
    "storage_thumbnail",
    "storage_timings",
  ]);
  assert.equal(ctx.rows.get(jobId)?.status, "queued");
  assert.equal(ctx.rows.get(jobId)?.videoFileId, undefined);
  assert.equal(ctx.rows.get(jobId)?.captionFileId, undefined);
  assert.equal(ctx.rows.get(jobId)?.thumbnailFileId, undefined);
  assert.equal(ctx.rows.get(jobId)?.timingsFileId, undefined);
  assert.equal(ctx.rows.get(jobId)?.transcript, undefined);
  assert.equal(ctx.scheduled.length, 1);

  ctx.rows.set(jobId, { ...ctx.rows.get(jobId)!, status: "rendering" });
  await assert.rejects(resume(ctx, { jobId, token: "owner-token" }), /only failed videos/i);
});

test("uploads finishing after owner deletion are immediately released", async () => {
  const ctx = new FakeMutationContext();
  ctx.storageIds.add("late_segment");
  ctx.storageIds.add("late_video");
  ctx.storageIds.add("late_timings");

  const segmentResult = await handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      index: number;
      fileId: string;
      duration: number;
    },
    WorkerCommitResult
  >(appendHlsSegment)(ctx, {
    jobId: "deleted_job",
    workerId: "worker-1",
    attemptId: "attempt-1",
    index: 0,
    fileId: "late_segment",
    duration: 6,
  });
  const completionResult = await handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      videoFileId: string;
      timingsFileId?: string;
      scenePlan: unknown;
      plannerSource: string;
      audioSource: string;
      durationSeconds: number;
    },
    WorkerCommitResult
  >(completeVideoJob)(ctx, {
    jobId: "deleted_job",
    workerId: "worker-1",
    attemptId: "attempt-1",
    videoFileId: "late_video",
    timingsFileId: "late_timings",
    scenePlan: {},
    plannerSource: "planner",
    audioSource: "tts",
    durationSeconds: 10,
  });

  assert.deepEqual(segmentResult, { accepted: false, httpStatus: 409, error: "Job not found." });
  assert.deepEqual(completionResult, {
    accepted: false,
    httpStatus: 409,
    error: "Job not found.",
  });
  assert.deepEqual(ctx.deletedStorage.sort(), ["late_segment", "late_timings", "late_video"]);
  assert.equal(ctx.storageIds.size, 0);
});

test("completion atomically attaches the JSON timings artifact", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, { status: "rendering" });
  ctx.storageIds.add("final_video");
  ctx.storageIds.add("final_timings");
  ctx.storageContentTypes.set("final_video", "video/mp4");
  ctx.storageContentTypes.set("final_timings", "application/json; charset=utf-8");

  const result = await handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      videoFileId: string;
      timingsFileId?: string;
      scenePlan: unknown;
      plannerSource: string;
      audioSource: string;
      durationSeconds: number;
    },
    WorkerCommitResult
  >(completeVideoJob)(ctx, {
    jobId,
    workerId: "worker-1",
    attemptId: "attempt-1",
    videoFileId: "final_video",
    timingsFileId: "final_timings",
    scenePlan: {},
    plannerSource: "planner",
    audioSource: "tts",
    durationSeconds: 10,
  });

  assert.deepEqual(result, { accepted: true });
  assert.equal(ctx.rows.get(jobId)?.status, "completed");
  assert.equal(ctx.rows.get(jobId)?.timingsFileId, "final_timings");
  assert.equal(typeof ctx.rows.get(jobId)?.completedAt, "number");
  assert.deepEqual(ctx.deletedStorage, []);
});

test("completion rejects non-JSON timings and releases every unattached final artifact", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, { status: "rendering" });
  ctx.storageIds.add("invalid_video");
  ctx.storageIds.add("invalid_timings");
  ctx.storageContentTypes.set("invalid_video", "video/mp4");
  ctx.storageContentTypes.set("invalid_timings", "text/plain");

  const result = await handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      videoFileId: string;
      timingsFileId?: string;
      scenePlan: unknown;
      plannerSource: string;
      audioSource: string;
      durationSeconds: number;
    },
    WorkerCommitResult
  >(completeVideoJob)(ctx, {
    jobId,
    workerId: "worker-1",
    attemptId: "attempt-1",
    videoFileId: "invalid_video",
    timingsFileId: "invalid_timings",
    scenePlan: {},
    plannerSource: "planner",
    audioSource: "tts",
    durationSeconds: 10,
  });

  assert.deepEqual(result, {
    accepted: false,
    httpStatus: 400,
    error: "Uploaded timings must be application/json.",
  });
  assert.deepEqual(ctx.deletedStorage.sort(), ["invalid_timings", "invalid_video"]);
  assert.equal(ctx.rows.get(jobId)?.status, "rendering");
});

test("segment callback replays preserve referenced files and release unattached uploads", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, {
    status: "rendering",
    hlsSegments: [{ fileId: "attached_segment", duration: 6 }],
  });
  for (const id of ["attached_segment", "duplicate_segment", "out_of_order_segment"]) {
    ctx.storageIds.add(id);
  }
  const append = handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      index: number;
      fileId: string;
      duration: number;
    },
    WorkerCommitResult
  >(appendHlsSegment);

  const attempt = { workerId: "worker-1", attemptId: "attempt-1" };
  await append(ctx, { jobId, ...attempt, index: 0, fileId: "attached_segment", duration: 6 });
  assert.equal(ctx.storageIds.has("attached_segment"), true);

  await append(ctx, { jobId, ...attempt, index: 0, fileId: "duplicate_segment", duration: 6 });
  assert.equal(ctx.storageIds.has("duplicate_segment"), false);

  assert.deepEqual(
    await append(ctx, {
      jobId,
      ...attempt,
      index: 2,
      fileId: "out_of_order_segment",
      duration: 6,
    }),
    {
      accepted: false,
      httpStatus: 409,
      error: "Segment out of order: got 2, expected 1",
    },
  );
  assert.equal(ctx.storageIds.has("out_of_order_segment"), false);
});

test("claiming mints a new attempt and lease while preserving an audit counter", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, {
    status: "queued",
    workerId: "old-worker",
    attemptId: "old-attempt",
    attemptNumber: 3,
    leaseExpiresAt: undefined,
  });

  const claim = handler<
    { workerId: string },
    null | {
      jobId: string;
      attemptId: string;
      attemptNumber: number;
      leaseExpiresAt: number;
    }
  >(claimQueuedJob);
  const result = await claim(ctx, { workerId: "worker-2" });

  assert.equal(result?.jobId, jobId);
  assert.equal(result?.attemptNumber, 4);
  assert.notEqual(result?.attemptId, "old-attempt");
  assert.ok((result?.leaseExpiresAt ?? 0) > Date.now());
  assert.equal(ctx.rows.get(jobId)?.workerId, "worker-2");
  assert.equal(ctx.rows.get(jobId)?.status, "planning");
});

test("only the current worker attempt can report progress or failure", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, { status: "planning", progress: 0.05 });
  const progress = handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      status?: "planning" | "generating_audio" | "laying_out" | "rendering";
      progress?: number;
      message?: string;
    },
    void
  >(updateVideoJob);

  await assert.rejects(
    progress(ctx, {
      jobId,
      workerId: "worker-1",
      attemptId: "stale-attempt",
      status: "rendering",
      progress: 0.8,
    }),
    /no longer active/i,
  );
  await progress(ctx, {
    jobId,
    workerId: "worker-1",
    attemptId: "attempt-1",
    status: "rendering",
    progress: 0.8,
    message: "Rendering",
  });
  assert.equal(ctx.rows.get(jobId)?.status, "rendering");

  const fail = handler<
    { jobId: string; workerId: string; attemptId: string; error: string },
    { accepted: boolean; jobExists: boolean }
  >(failVideoJob);
  assert.deepEqual(
    await fail(ctx, {
      jobId,
      workerId: "old-worker",
      attemptId: "old-attempt",
      error: "late failure",
    }),
    { accepted: false, jobExists: true },
  );
  assert.equal(ctx.rows.get(jobId)?.status, "rendering");
  assert.deepEqual(
    await fail(ctx, {
      jobId,
      workerId: "worker-1",
      attemptId: "attempt-1",
      error: "renderer failed",
    }),
    { accepted: true, jobExists: true },
  );
  assert.equal(ctx.rows.get(jobId)?.status, "failed");
});

test("a stale completion cannot publish and its unattached upload is released", async () => {
  const ctx = new FakeMutationContext();
  const jobId = addJob(ctx, { status: "rendering" });
  ctx.storageIds.add("stale_video");
  ctx.storageIds.add("stale_timings");

  const result = await handler<
    {
      jobId: string;
      workerId: string;
      attemptId: string;
      videoFileId: string;
      timingsFileId?: string;
      scenePlan: unknown;
      plannerSource: string;
      audioSource: string;
      durationSeconds: number;
    },
    WorkerCommitResult
  >(completeVideoJob)(ctx, {
    jobId,
    workerId: "worker-1",
    attemptId: "stale-attempt",
    videoFileId: "stale_video",
    timingsFileId: "stale_timings",
    scenePlan: {},
    plannerSource: "planner",
    audioSource: "tts",
    durationSeconds: 10,
  });

  assert.deepEqual(result, {
    accepted: false,
    httpStatus: 409,
    error: "Worker attempt is no longer active.",
  });
  assert.equal(ctx.storageIds.has("stale_video"), false);
  assert.equal(ctx.storageIds.has("stale_timings"), false);
  assert.equal(ctx.rows.get(jobId)?.status, "rendering");
});

test("the stale-job watchdog processes a bounded batch and schedules continuation", async () => {
  const ctx = new FakeMutationContext();
  for (let index = 0; index < 30; index += 1) {
    addJob(ctx, {
      _id: `stale_${index}`,
      status: "planning",
      updatedAt: 1,
      leaseExpiresAt: 2,
    });
  }

  const result = await handler<
    Record<string, never>,
    { failed: number; continuationScheduled: boolean }
  >(failStaleJobs)(ctx, {});

  assert.deepEqual(result, { failed: 25, continuationScheduled: true });
  assert.equal(
    [...ctx.rows.values()].filter((row) => row.table === "videoJobs" && row.status === "failed")
      .length,
    25,
  );
  assert.deepEqual(ctx.scheduled, [{ delay: 0, args: {} }]);
});
