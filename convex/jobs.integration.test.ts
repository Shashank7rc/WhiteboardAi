/// <reference types="vite/client" />

import { convexTest } from "convex-test";
import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

afterEach(() => {
  delete process.env.MAX_ACTIVE_JOBS_PER_USER;
  delete process.env.ALLOWED_WORKER_IDS;
  delete process.env.CONVEX_SITE_URL;
  delete process.env.HLS_MIN_START_SECONDS;
  delete process.env.RENDER_WORKER_SECRET;
});

async function createAccount(
  t: ReturnType<typeof convexTest>,
  username: string,
): Promise<{ token: string }> {
  return await t.mutation(api.auth.signUp, {
    username,
    password: "correct-horse-battery-staple",
  });
}

describe("authenticated video lifecycle", () => {
  test("an in-progress job and its internal state are owner-only", async () => {
    const t = convexTest(schema, modules);
    const alice = await createAccount(t, "alice");
    const bob = await createAccount(t, "bob");
    const jobId = await t.mutation(api.jobs.createVideoJob, {
      token: alice.token,
      prompt: "Explain how a solar panel works",
    });

    expect(await t.query(api.jobs.getVideoJob, { jobId })).toBeNull();
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: bob.token })).toBeNull();

    const ownerView = await t.query(api.jobs.getVideoJob, { jobId, token: alice.token });
    expect(ownerView).toMatchObject({
      _id: jobId,
      status: "queued",
      mine: true,
      queuePosition: 1,
    });
    expect(ownerView).not.toHaveProperty("userId");
    expect(ownerView).not.toHaveProperty("workerId");
    expect(ownerView).not.toHaveProperty("attemptId");
    expect(ownerView).not.toHaveProperty("scenePlan");

    await expect(t.mutation(api.jobs.deleteVideoJob, { jobId, token: bob.token })).rejects.toThrow(
      "only delete your own",
    );
  });

  test("the active-generation limit is enforced transactionally", async () => {
    process.env.MAX_ACTIVE_JOBS_PER_USER = "2";
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "capacity-owner");

    await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain the first queue item",
    });
    await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain the second queue item",
    });
    await expect(
      t.mutation(api.jobs.createVideoJob, {
        token: owner.token,
        prompt: "Explain the third queue item",
      }),
    ).rejects.toThrow("2 active generations");
  });

  test("a stale worker attempt cannot mutate a newly claimed job", async () => {
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "lease-owner");
    const jobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain safe distributed job leasing",
    });

    const claim = await t.mutation(internal.jobs.claimQueuedJob, {
      workerId: "worker-a",
    });
    expect(claim).toMatchObject({ jobId, attemptNumber: 1 });
    if (!claim) throw new Error("Expected the queued job to be claimed.");

    await expect(
      t.mutation(internal.jobs.updateVideoJob, {
        jobId,
        workerId: "worker-a",
        attemptId: "stale-attempt",
        progress: 0.4,
      }),
    ).rejects.toThrow("no longer active");

    await t.mutation(internal.jobs.updateVideoJob, {
      jobId,
      workerId: "worker-a",
      attemptId: claim.attemptId,
      status: "generating_audio",
      progress: 0.4,
      message: "Narration ready",
    });
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: owner.token })).toMatchObject({
      status: "generating_audio",
      progress: 0.4,
      message: "Narration ready",
    });
  });

  test("a repeated claim request returns the same attempt after a lost response", async () => {
    process.env.RENDER_WORKER_SECRET = "worker-test-secret-".padEnd(64, "x");
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "idempotent-claim-owner");
    const firstJobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain an idempotent distributed claim",
    });
    const secondJobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain why retries need stable request ids",
    });

    const request = { workerId: "worker-idempotent", claimRequestId: "claim-request-1" };
    const claim = async () => {
      const response = await t.fetch("/worker/jobs", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RENDER_WORKER_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ operation: "claim", ...request }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        jobId: string;
        attemptId: string;
        attemptNumber: number;
      };
    };
    const first = await claim();
    const repeated = await claim();
    expect(first).toMatchObject({ jobId: firstJobId, attemptNumber: 1 });
    expect(repeated).toMatchObject({
      jobId: firstJobId,
      attemptId: first?.attemptId,
      attemptNumber: 1,
    });
    expect(await t.run(async (ctx) => await ctx.db.get(secondJobId))).toMatchObject({
      status: "queued",
    });
  });

  test("stream timing, ownership, cleanup, and lightweight sidebar stay consistent", async () => {
    process.env.CONVEX_SITE_URL = "https://chalk.example";
    // Legacy deployments may still carry the old value. The product-level
    // 48-second safety floor must win even before the environment is updated.
    process.env.HLS_MIN_START_SECONDS = "12";
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "stream-owner");
    const viewer = await createAccount(t, "stream-viewer");
    const jobId = await t.run(async (ctx) => {
      const session = await ctx.db
        .query("sessions")
        .withIndex("by_token", (q) => q.eq("token", owner.token))
        .unique();
      if (!session) throw new Error("Expected owner session.");
      const now = Date.now();
      return await ctx.db.insert("videoJobs", {
        prompt: "Explain progressive educational video streaming",
        userId: session.userId,
        gridBackground: false,
        status: "queued",
        progress: 0,
        message: "Queued",
        createdAt: now,
        updatedAt: now,
      });
    });
    const claim = await t.mutation(internal.jobs.claimQueuedJob, { workerId: "stream-worker" });
    if (!claim) throw new Error("Expected the queued job to be claimed.");
    const attempt = {
      jobId,
      workerId: "stream-worker",
      attemptId: claim.attemptId,
    };

    const segmentFiles: Id<"_storage">[] = [];
    for (let index = 0; index < 7; index += 1) {
      const fileId = await t.run(
        async (ctx) =>
          await ctx.storage.store(new Blob([`segment-${index}`], { type: "video/mp2t" })),
      );
      segmentFiles.push(fileId);
      expect(
        await t.mutation(internal.jobs.appendHlsSegment, {
          ...attempt,
          index,
          fileId,
          duration: 6,
        }),
      ).toEqual({ accepted: true });

      const hidden = await t.run(async (ctx) => await ctx.db.get(jobId));
      expect(hidden?.playableAt).toBeUndefined();
      expect(await t.query(api.jobs.getVideoJob, { jobId, token: owner.token })).toMatchObject({
        hlsUrl: null,
        mine: true,
      });
      if (index === 0) {
        expect(hidden?.status).toBe("planning");
        expect(hidden?.renderStartedAt).toEqual(expect.any(Number));
        expect(hidden?.firstSegmentAt).toEqual(expect.any(Number));
        expect(hidden?.renderStartedAt).toBeLessThanOrEqual(hidden?.firstSegmentAt ?? 0);
      }
    }

    const beforeAdmission = await t.run(async (ctx) => await ctx.db.get(jobId));
    const hlsAccessToken = beforeAdmission?.hlsAccessToken;
    if (!hlsAccessToken) throw new Error("Expected a protected HLS capability.");
    const playlistPath = `/hls/${jobId}/${hlsAccessToken}/index.m3u8`;
    expect(await t.query(internal.jobs.getHls, { jobId, accessToken: hlsAccessToken })).toBeNull();
    expect(await t.fetch(playlistPath)).toMatchObject({ status: 404 });
    expect(await t.fetch(`/hls/${jobId}/${hlsAccessToken}/0.ts`)).toMatchObject({ status: 404 });
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: viewer.token })).toBeNull();

    const eighthSegment = await t.run(
      async (ctx) => await ctx.storage.store(new Blob(["segment-7"], { type: "video/mp2t" })),
    );
    segmentFiles.push(eighthSegment);
    expect(
      await t.mutation(internal.jobs.appendHlsSegment, {
        ...attempt,
        index: 7,
        fileId: eighthSegment,
        duration: 6,
      }),
    ).toEqual({ accepted: true });
    const securedJob = await t.run(async (ctx) => await ctx.db.get(jobId));
    expect(securedJob?.hlsAccessToken).toBe(hlsAccessToken);
    expect(hlsAccessToken).toMatch(/^[a-f0-9]{48}$/);
    const ownerStream = await t.query(api.jobs.getVideoJob, { jobId, token: owner.token });
    expect(ownerStream).toMatchObject({
      hlsUrl: `https://chalk.example/hls/${jobId}/${hlsAccessToken}/index.m3u8`,
      hlsComplete: false,
      firstSegmentAt: expect.any(Number),
      playableAt: expect.any(Number),
    });
    expect(ownerStream).not.toHaveProperty("hlsAccessToken");
    expect(await t.query(internal.jobs.getHls, { jobId, accessToken: "0".repeat(48) })).toBeNull();
    const liveHls = await t.query(internal.jobs.getHls, {
      jobId,
      accessToken: hlsAccessToken,
    });
    expect(liveHls).toMatchObject({ complete: false });
    expect(liveHls?.segments).toHaveLength(8);
    const playlistResponse = await t.fetch(playlistPath);
    expect(playlistResponse.status).toBe(200);
    const playlistText = await playlistResponse.text();
    const playlistSegments = Array.from(
      { length: 8 },
      (_, index) => `/hls/${jobId}/${hlsAccessToken}/${index}.ts`,
    );
    expect(playlistText.match(/^#EXTINF:/gm)).toHaveLength(8);
    playlistSegments.forEach((segmentPath) => expect(playlistText).toContain(segmentPath));
    for (let index = 1; index < playlistSegments.length; index += 1) {
      expect(playlistText.indexOf(playlistSegments[index - 1])).toBeLessThan(
        playlistText.indexOf(playlistSegments[index]),
      );
    }
    expect(playlistText).not.toContain(`/hls/${jobId}/${hlsAccessToken}/8.ts`);
    expect(playlistText).not.toContain("#EXT-X-ENDLIST");
    expect(await t.fetch(`/hls/${jobId}/${"0".repeat(48)}/index.m3u8`)).toMatchObject({
      status: 404,
    });
    expect(await t.fetch(`/hls/${jobId}.m3u8`)).toMatchObject({ status: 404 });
    const segmentResponse = await t.fetch(`/hls/${jobId}/${hlsAccessToken}/0.ts`);
    expect(segmentResponse.status).toBe(200);
    expect(await segmentResponse.text()).toBe("segment-0");
    expect(await t.fetch(`/hls/${jobId}/${"0".repeat(48)}/0.ts`)).toMatchObject({ status: 404 });

    const timingsFile = await t.run(
      async (ctx) =>
        await ctx.storage.store(
          new Blob([JSON.stringify({ stages: [{ name: "render", durationMs: 42 }] })], {
            type: "application/json",
          }),
        ),
    );
    await t.run(async (ctx) => {
      await ctx.db.patch(jobId, { timingsFileId: timingsFile });
    });

    const sidebar = await t.query(api.jobs.listMyVideoJobs, { token: owner.token });
    expect(sidebar).toHaveLength(1);
    expect(sidebar[0]).toEqual({
      _id: jobId,
      prompt: "Explain progressive educational video streaming",
      status: "planning",
      createdAt: expect.any(Number),
    });
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: owner.token })).not.toHaveProperty(
      "timingsFileId",
    );

    await t.run(async (ctx) => {
      await ctx.db.patch(jobId, {
        status: "completed",
        progress: 1,
        durationSeconds: 24,
        transcript: "A deliberately omitted gallery transcript.",
        videoUrl: "https://media.example/explainer.mp4",
      });
    });
    const gallery = await t.query(api.jobs.listGalleryJobs, { token: owner.token });
    expect(gallery).toEqual([
      {
        _id: jobId,
        prompt: "Explain progressive educational video streaming",
        status: "completed",
        videoUrl: "https://media.example/explainer.mp4",
        thumbnailUrl: null,
        durationSeconds: 24,
        mine: true,
      },
    ]);

    await expect(
      t.mutation(api.jobs.deleteVideoJob, { jobId, token: viewer.token }),
    ).rejects.toThrow("only delete your own");
    await t.mutation(api.jobs.deleteVideoJob, { jobId, token: owner.token });
    for (const fileId of segmentFiles) {
      expect(await t.run(async (ctx) => await ctx.db.system.get("_storage", fileId))).toBeNull();
    }
    expect(await t.run(async (ctx) => await ctx.db.system.get("_storage", timingsFile))).toBeNull();
  });

  test("a completed short stream is admitted even below the startup runway", async () => {
    process.env.CONVEX_SITE_URL = "https://chalk.example";
    process.env.HLS_MIN_START_SECONDS = "48";
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "short-stream-owner");
    const jobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain one short fact",
    });
    const claim = await t.mutation(internal.jobs.claimQueuedJob, {
      workerId: "short-stream-worker",
    });
    if (!claim) throw new Error("Expected the short stream job to be claimed.");
    const fileId = await t.run(
      async (ctx) => await ctx.storage.store(new Blob(["short-segment"], { type: "video/mp2t" })),
    );
    const attempt = {
      jobId,
      workerId: "short-stream-worker",
      attemptId: claim.attemptId,
    };
    expect(
      await t.mutation(internal.jobs.appendHlsSegment, {
        ...attempt,
        index: 0,
        fileId,
        duration: 6,
      }),
    ).toEqual({ accepted: true });

    const hidden = await t.run(async (ctx) => await ctx.db.get(jobId));
    if (!hidden?.hlsAccessToken) throw new Error("Expected a protected HLS capability.");
    const playlistPath = `/hls/${jobId}/${hidden.hlsAccessToken}/index.m3u8`;
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: owner.token })).toMatchObject({
      hlsUrl: null,
      hlsComplete: false,
    });
    expect(
      await t.query(internal.jobs.getHls, {
        jobId,
        accessToken: hidden.hlsAccessToken,
      }),
    ).toBeNull();
    expect(await t.fetch(playlistPath)).toMatchObject({ status: 404 });

    await t.mutation(internal.jobs.setHlsComplete, attempt);
    expect(await t.query(api.jobs.getVideoJob, { jobId, token: owner.token })).toMatchObject({
      hlsUrl: `https://chalk.example${playlistPath}`,
      hlsComplete: true,
      playableAt: expect.any(Number),
    });
    expect(
      await t.query(internal.jobs.getHls, {
        jobId,
        accessToken: hidden.hlsAccessToken,
      }),
    ).toMatchObject({ complete: true, segments: [{ fileId, duration: 6 }] });
    const playlist = await t.fetch(playlistPath);
    expect(playlist.status).toBe(200);
    expect(await playlist.text()).toContain("#EXT-X-ENDLIST");
  });

  test("worker HTTP rejections commit upload cleanup before returning 400 or 409", async () => {
    process.env.RENDER_WORKER_SECRET = "worker-test-secret-".padEnd(64, "x");
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "cleanup-owner");
    const jobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain transactional upload cleanup",
    });
    const claim = await t.mutation(internal.jobs.claimQueuedJob, { workerId: "cleanup-worker" });
    if (!claim) throw new Error("Expected the cleanup job to be claimed.");

    const workerFetch = (body: Record<string, unknown>) =>
      t.fetch("/worker/jobs", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.RENDER_WORKER_SECRET}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workerId: "cleanup-worker", ...body }),
      });

    const protocol = await workerFetch({ operation: "protocol" });
    expect(protocol.status).toBe(200);
    await expect(protocol.json()).resolves.toMatchObject({
      protocolVersion: 2,
      features: expect.arrayContaining(["structured_upload_cleanup", "hls_capability"]),
    });

    const staleSegment = await t.run(
      async (ctx) => await ctx.storage.store(new Blob(["stale"], { type: "video/mp2t" })),
    );
    const staleResponse = await workerFetch({
      operation: "append_hls",
      jobId,
      attemptId: "stale-attempt",
      index: 0,
      fileId: staleSegment,
      duration: 6,
    });
    expect(staleResponse.status).toBe(409);
    await expect(staleResponse.json()).resolves.toMatchObject({ error: expect.any(String) });
    expect(
      await t.run(async (ctx) => await ctx.db.system.get("_storage", staleSegment)),
    ).toBeNull();
    expect(await t.run(async (ctx) => await ctx.db.get(jobId))).toMatchObject({
      status: "planning",
      workerId: "cleanup-worker",
      attemptId: claim.attemptId,
    });

    const [videoFileId, timingsFileId] = await t.run(async (ctx) =>
      Promise.all([
        ctx.storage.store(new Blob(["video"], { type: "video/mp4" })),
        ctx.storage.store(new Blob(["not-json"], { type: "text/plain" })),
      ]),
    );
    const invalidCompletion = await workerFetch({
      operation: "complete",
      jobId,
      attemptId: claim.attemptId,
      videoFileId,
      timingsFileId,
      scenePlan: {},
      plannerSource: "test-planner",
      audioSource: "test-audio",
      durationSeconds: 10,
    });
    const invalidCompletionBody = await invalidCompletion.json();
    expect(invalidCompletionBody).toEqual({
      error: "Uploaded final file must be video/mp4.",
    });
    expect(invalidCompletion.status).toBe(400);
    expect(await t.run(async (ctx) => await ctx.db.system.get("_storage", videoFileId))).toBeNull();
    expect(
      await t.run(async (ctx) => await ctx.db.system.get("_storage", timingsFileId)),
    ).toBeNull();

    const [unattached, attached] = await t.run(async (ctx) =>
      Promise.all([
        ctx.storage.store(new Blob(["orphan"], { type: "video/mp2t" })),
        ctx.storage.store(new Blob(["attached"], { type: "video/mp2t" })),
      ]),
    );
    await t.mutation(internal.jobs.failVideoJob, {
      jobId,
      workerId: "cleanup-worker",
      attemptId: claim.attemptId,
      error: "forced failure",
    });
    await t.run(async (ctx) => {
      await ctx.db.patch(jobId, { hlsSegments: [{ fileId: attached, duration: 6 }] });
    });
    expect(
      await t.mutation(internal.jobs.discardWorkerUpload, {
        jobId,
        workerId: "cleanup-worker",
        attemptId: claim.attemptId,
        fileId: unattached,
      }),
    ).toBe(true);
    expect(
      await t.mutation(internal.jobs.discardWorkerUpload, {
        jobId,
        workerId: "cleanup-worker",
        attemptId: claim.attemptId,
        fileId: attached,
      }),
    ).toBe(false);
    expect(await t.run(async (ctx) => await ctx.db.system.get("_storage", unattached))).toBeNull();
    expect(
      await t.run(async (ctx) => await ctx.db.system.get("_storage", attached)),
    ).not.toBeNull();
    await t.mutation(api.jobs.deleteVideoJob, { jobId, token: owner.token });
  });

  test("retry rotates the HLS capability and invalidates the previous token", async () => {
    const t = convexTest(schema, modules);
    const owner = await createAccount(t, "capability-owner");
    const jobId = await t.mutation(api.jobs.createVideoJob, {
      token: owner.token,
      prompt: "Explain rotating streaming capabilities",
    });
    const original = await t.run(async (ctx) => await ctx.db.get(jobId));
    if (!original?.hlsAccessToken) throw new Error("Expected a capability on creation.");
    await t.run(async (ctx) => {
      await ctx.db.patch(jobId, { status: "failed" });
    });

    await t.mutation(api.jobs.retryVideoJob, { jobId, token: owner.token });
    const retried = await t.run(async (ctx) => await ctx.db.get(jobId));
    expect(retried?.hlsAccessToken).toMatch(/^[a-f0-9]{48}$/);
    expect(retried?.hlsAccessToken).not.toBe(original.hlsAccessToken);
    expect(
      await t.query(internal.jobs.getHls, {
        jobId,
        accessToken: original.hlsAccessToken,
      }),
    ).toBeNull();
    expect(
      await t.query(internal.jobs.getHls, {
        jobId,
        accessToken: retried!.hlsAccessToken!,
      }),
    ).toBeNull();
  });
});
