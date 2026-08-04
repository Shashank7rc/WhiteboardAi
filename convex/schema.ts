import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  // Lightweight accounts. Passwords are PBKDF2-hashed (see convex/auth.ts); the
  // plaintext is never stored. `username` is the lookup key; `displayName` is
  // what other users see on shared gallery videos.
  users: defineTable({
    username: v.string(), // lowercased, unique
    displayName: v.string(),
    passwordHash: v.string(),
    passwordSalt: v.string(),
    createdAt: v.number(),
  }).index("by_username", ["username"]),

  // Opaque bearer tokens minted at sign-in and validated server-side on every
  // authenticated call. Stored in the browser's localStorage.
  sessions: defineTable({
    token: v.string(),
    userId: v.id("users"),
    createdAt: v.number(),
    // New sessions are removed by a scheduled mutation at this timestamp.
    // Optional keeps existing deployments migration-safe during rollout.
    expiresAt: v.optional(v.number()),
  }).index("by_token", ["token"]),

  videoJobs: defineTable({
    prompt: v.string(),
    // Owner. Optional so pre-auth rows and worker flows stay valid; set on
    // creation for every job made through the signed-in UI.
    userId: v.optional(v.id("users")),
    gridBackground: v.optional(v.boolean()),
    status: v.union(
      v.literal("queued"),
      v.literal("planning"),
      v.literal("generating_audio"),
      v.literal("laying_out"),
      v.literal("rendering"),
      v.literal("completed"),
      v.literal("failed"),
    ),
    progress: v.number(),
    message: v.optional(v.string()),
    error: v.optional(v.string()),
    scenePlan: v.optional(v.any()),
    plannerSource: v.optional(v.string()),
    audioSource: v.optional(v.string()),
    durationSeconds: v.optional(v.number()),
    videoFileId: v.optional(v.id("_storage")),
    thumbnailFileId: v.optional(v.id("_storage")),
    // Optional accessibility artifacts. The renderer may attach these at final
    // completion once beat-timed WebVTT generation is enabled.
    captionFileId: v.optional(v.id("_storage")),
    // Detailed stage-level generation telemetry. Kept in storage instead of
    // the job document so diagnostics remain available after worker cleanup
    // without increasing every reactive job payload.
    timingsFileId: v.optional(v.id("_storage")),
    transcript: v.optional(v.string()),
    // Stored with the final file so read queries can decide whether the Convex
    // HTTP proxy is safe to expose without loading storage metadata each time.
    videoSizeBytes: v.optional(v.number()),
    videoUrl: v.optional(v.string()),
    // Live HLS: immutable MPEG-TS segments appended during the render (bounded:
    // ~35 for a 210s video at 6s/segment). The playlist is generated on the fly
    // by the /hls HTTP action from this list.
    hlsSegments: v.optional(v.array(v.object({ fileId: v.id("_storage"), duration: v.number() }))),
    hlsComplete: v.optional(v.boolean()),
    // High-entropy capability embedded in owner-authorized HLS URLs. The HTTP
    // action verifies it before returning an in-progress playlist or segment;
    // keeping it optional preserves existing rows, which simply have no live
    // stream until they are claimed or retried by the upgraded backend.
    hlsAccessToken: v.optional(v.string()),
    // Compact lifecycle telemetry. Optional fields keep existing deployments
    // migration-safe while allowing us to measure time-to-render and
    // time-to-first-playable-segment without a separate analytics write path.
    renderStartedAt: v.optional(v.number()),
    firstSegmentAt: v.optional(v.number()),
    playableAt: v.optional(v.number()),
    completedAt: v.optional(v.number()),
    workerId: v.optional(v.string()),
    // Idempotency key supplied by the worker for a claim request. A retry after
    // a lost HTTP response resolves to the already-created attempt instead of
    // consuming another queued row.
    claimRequestId: v.optional(v.string()),
    // Every claim mints a new opaque attempt id. Worker callbacks must present
    // both the worker and attempt ids, so a timed-out worker cannot overwrite a
    // resumed job. The lease is renewed by every accepted callback.
    attemptId: v.optional(v.string()),
    attemptNumber: v.optional(v.number()),
    leaseExpiresAt: v.optional(v.number()),
    // Set by retryVideoJob: the worker may reuse this job's saved artifacts
    // (storyboard.json, narration.mp3) instead of re-running the full pipeline.
    resume: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index("by_status", ["status"])
    .index("by_claim_request_id", ["claimRequestId"])
    .index("by_status_and_updatedAt", ["status", "updatedAt"])
    .index("by_created", ["createdAt"])
    .index("by_user", ["userId"])
    .index("by_user_and_status", ["userId", "status"]),
});
