import { httpRouter } from "convex/server";
import { httpAction } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  DOWNLOAD_RESPONSE_CACHE_CONTROL,
  downloadFilename,
  MAX_CONVEX_DOWNLOAD_BYTES,
  parseByteRange,
} from "./downloadUtils";

// Live HLS endpoint.
//
//   GET /hls/<jobId>/<capability>/index.m3u8 → EVENT playlist, regenerated
//                               from the DB on every poll
//   GET /hls/<jobId>/<capability>/<n>.ts     → the nth MPEG-TS segment,
//                               streamed from storage and cached aggressively
//
// Segments are immutable storage files uploaded exactly once by the worker —
// only the tiny playlist is dynamic. hls.js polls the playlist while the type
// is EVENT, so the player's timeline grows live as the worker renders.

const http = httpRouter();
const WORKER_PROTOCOL_VERSION = 2;
const WORKER_PROTOCOL_FEATURES = [
  "heartbeat",
  "timings_file",
  "structured_upload_cleanup",
  "hls_capability",
  "idempotent_claim",
] as const;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Range",
};

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: { ...CORS, "Cache-Control": DOWNLOAD_RESPONSE_CACHE_CONTROL },
  });
}

type JsonObject = Record<string, unknown>;
type WorkerProgressStatus = "planning" | "generating_audio" | "laying_out" | "rendering";

class BadWorkerRequest extends Error {}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

type WorkerCommitResult = {
  accepted: boolean;
  httpStatus?: number;
  error?: string;
};

function workerCommitResponse(result: WorkerCommitResult): Response {
  if (result.accepted) return jsonResponse(null);
  return jsonResponse(
    { error: result.error ?? "Worker operation rejected." },
    result.httpStatus ?? 409,
  );
}

function workerSecret(): string | null {
  const secret = process.env.RENDER_WORKER_SECRET?.trim();
  return secret && secret.length >= 32 ? secret : null;
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function workerAuthorized(request: Request, expected: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const supplied = header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  return supplied.length > 0 && constantTimeEqual(supplied, expected);
}

function asObject(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BadWorkerRequest("Request body must be a JSON object.");
  }
  return value as JsonObject;
}

function requiredString(body: JsonObject, key: string, maximum = 10_000): string {
  const value = body[key];
  if (typeof value !== "string" || value.length === 0 || value.length > maximum) {
    throw new BadWorkerRequest(`${key} must be a non-empty string.`);
  }
  return value;
}

function optionalString(body: JsonObject, key: string, maximum = 100_000): string | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maximum) {
    throw new BadWorkerRequest(`${key} must be a string.`);
  }
  return value;
}

function requiredNumber(body: JsonObject, key: string): number {
  const value = body[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BadWorkerRequest(`${key} must be a finite number.`);
  }
  return value;
}

function optionalNumber(body: JsonObject, key: string): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new BadWorkerRequest(`${key} must be a finite number.`);
  }
  return value;
}

function optionalProgressStatus(body: JsonObject): WorkerProgressStatus | undefined {
  const value = body.status;
  if (value === undefined) return undefined;
  if (
    value !== "planning" &&
    value !== "generating_audio" &&
    value !== "laying_out" &&
    value !== "rendering"
  ) {
    throw new BadWorkerRequest("status is not a processing state.");
  }
  return value;
}

http.route({
  path: "/health",
  method: "GET",
  handler: httpAction(async () =>
    jsonResponse({
      status: "ok",
      service: "chalk-convex",
      workerProtocolVersion: WORKER_PROTOCOL_VERSION,
    }),
  ),
});

// Server-to-server worker gateway. Worker lifecycle mutations are internal, so
// the only Internet-facing surface is this authenticated HTTP action. The
// deployment secret stays in an Authorization header instead of function args.
http.route({
  path: "/worker/jobs",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    const expectedSecret = workerSecret();
    if (!expectedSecret) {
      return jsonResponse({ error: "Worker authentication is not configured." }, 503);
    }
    if (!workerAuthorized(request, expectedSecret)) {
      return jsonResponse({ error: "Unauthorized." }, 401);
    }

    let body: JsonObject;
    try {
      body = asObject(await request.json());
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid JSON body.";
      return jsonResponse({ error: message }, 400);
    }

    try {
      const operation = requiredString(body, "operation", 40);
      const workerId = requiredString(body, "workerId", 100);
      if (operation === "protocol") {
        return jsonResponse({
          protocolVersion: WORKER_PROTOCOL_VERSION,
          features: WORKER_PROTOCOL_FEATURES,
        });
      }
      if (operation === "claim") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.claimQueuedJob, {
            workerId,
            claimRequestId: requiredString(body, "claimRequestId", 100),
          }),
        );
      }

      const jobId = requiredString(body, "jobId", 100) as Id<"videoJobs">;
      const attemptId = requiredString(body, "attemptId", 100);
      if (operation === "progress") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.updateVideoJob, {
            jobId,
            workerId,
            attemptId,
            status: optionalProgressStatus(body),
            progress: optionalNumber(body, "progress"),
            message: optionalString(body, "message", 500),
          }),
        );
      }
      if (operation === "heartbeat") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.heartbeatVideoJob, {
            jobId,
            workerId,
            attemptId,
          }),
        );
      }
      if (operation === "upload_url") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.generateUploadUrl, { jobId, workerId, attemptId }),
        );
      }
      if (operation === "append_hls") {
        const result: WorkerCommitResult = await ctx.runMutation(internal.jobs.appendHlsSegment, {
          jobId,
          workerId,
          attemptId,
          index: requiredNumber(body, "index"),
          fileId: requiredString(body, "fileId", 100) as Id<"_storage">,
          duration: requiredNumber(body, "duration"),
        });
        return workerCommitResponse(result);
      }
      if (operation === "hls_complete") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.setHlsComplete, { jobId, workerId, attemptId }),
        );
      }
      if (operation === "discard_upload") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.discardWorkerUpload, {
            jobId,
            workerId,
            attemptId,
            fileId: requiredString(body, "fileId", 100) as Id<"_storage">,
          }),
        );
      }
      if (operation === "complete") {
        if (!("scenePlan" in body)) {
          throw new BadWorkerRequest("scenePlan is required.");
        }
        const captionFileId = optionalString(body, "captionFileId", 100);
        const thumbnailFileId = optionalString(body, "thumbnailFileId", 100);
        const timingsFileId = optionalString(body, "timingsFileId", 100);
        const result: WorkerCommitResult = await ctx.runMutation(internal.jobs.completeVideoJob, {
          jobId,
          workerId,
          attemptId,
          videoFileId: requiredString(body, "videoFileId", 100) as Id<"_storage">,
          ...(thumbnailFileId ? { thumbnailFileId: thumbnailFileId as Id<"_storage"> } : {}),
          ...(captionFileId ? { captionFileId: captionFileId as Id<"_storage"> } : {}),
          ...(timingsFileId ? { timingsFileId: timingsFileId as Id<"_storage"> } : {}),
          transcript: optionalString(body, "transcript", 100_000),
          videoUrl: optionalString(body, "videoUrl", 2_000),
          scenePlan: body.scenePlan,
          plannerSource: requiredString(body, "plannerSource", 200),
          audioSource: requiredString(body, "audioSource", 200),
          durationSeconds: requiredNumber(body, "durationSeconds"),
        });
        return workerCommitResponse(result);
      }
      if (operation === "fail") {
        return jsonResponse(
          await ctx.runMutation(internal.jobs.failVideoJob, {
            jobId,
            workerId,
            attemptId,
            error: requiredString(body, "error", 20_000),
          }),
        );
      }
      throw new BadWorkerRequest("Unknown worker operation.");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Worker operation rejected.";
      return jsonResponse(
        { error: message.slice(0, 500) },
        error instanceof BadWorkerRequest ? 400 : 409,
      );
    }
  }),
});

http.route({
  pathPrefix: "/hls/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const path = new URL(request.url).pathname;

    const playlist = path.match(/^\/hls\/([^/]+)\/([a-f0-9]{48})\/index\.m3u8$/);
    if (playlist) {
      const hls = await ctx.runQuery(internal.jobs.getHls, {
        jobId: playlist[1],
        accessToken: playlist[2],
      });
      if (!hls || hls.segments.length === 0) return notFound();
      const target = Math.ceil(Math.max(...hls.segments.map((s) => s.duration), 1));
      const lines = [
        "#EXTM3U",
        "#EXT-X-VERSION:3",
        `#EXT-X-TARGETDURATION:${target}`,
        "#EXT-X-MEDIA-SEQUENCE:0",
        "#EXT-X-PLAYLIST-TYPE:EVENT",
        ...hls.segments.flatMap((s, i) => [
          `#EXTINF:${s.duration.toFixed(3)},`,
          `/hls/${playlist[1]}/${playlist[2]}/${i}.ts`,
        ]),
        ...(hls.complete ? ["#EXT-X-ENDLIST"] : []),
        "",
      ];
      return new Response(lines.join("\n"), {
        headers: {
          ...CORS,
          "Content-Type": "application/vnd.apple.mpegurl",
          // The playlist changes as segments land — never cache it.
          "Cache-Control": "no-store",
        },
      });
    }

    const segment = path.match(/^\/hls\/([^/]+)\/([a-f0-9]{48})\/(\d+)\.ts$/);
    if (segment) {
      const hls = await ctx.runQuery(internal.jobs.getHls, {
        jobId: segment[1],
        accessToken: segment[2],
      });
      const seg = hls?.segments[Number(segment[3])];
      if (!seg) return notFound();
      const blob = await ctx.storage.get(seg.fileId);
      if (!blob) return notFound();
      return new Response(blob, {
        headers: {
          ...CORS,
          "Content-Type": "video/mp2t",
          // Segments are immutable — let the browser cache them outright.
          "Cache-Control": "public, max-age=86400, immutable",
        },
      });
    }

    return notFound();
  }),
});

http.route({
  pathPrefix: "/download/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const path = new URL(request.url).pathname;
    const match = path.match(/^\/download\/([^/]+)\/([^/]+)\.mp4$/);
    if (!match) return notFound();

    const download = await ctx.runQuery(internal.jobs.getDownload, {
      jobId: match[1],
      videoFileId: match[2],
    });
    if (!download) return notFound();
    if (download.size > MAX_CONVEX_DOWNLOAD_BYTES) {
      return new Response(
        "This video exceeds the current download proxy limit. Move completed videos to object storage before enabling larger exports.",
        {
          status: 413,
          headers: {
            ...CORS,
            "Cache-Control": DOWNLOAD_RESPONSE_CACHE_CONTROL,
            "Content-Type": "text/plain; charset=utf-8",
          },
        },
      );
    }
    const blob = await ctx.storage.get(download.fileId);
    if (!blob) return notFound();

    const filename = downloadFilename(download.prompt, match[1]);
    const range = parseByteRange(request.headers.get("range"), blob.size);
    const commonHeaders = {
      ...CORS,
      "Accept-Ranges": "bytes",
      "Cache-Control": DOWNLOAD_RESPONSE_CACHE_CONTROL,
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Content-Type": "video/mp4",
      "X-Content-Type-Options": "nosniff",
    };

    if (range === null) {
      return new Response("range not satisfiable", {
        status: 416,
        headers: {
          ...commonHeaders,
          "Content-Range": `bytes */${blob.size}`,
        },
      });
    }

    if (range) {
      const body = blob.slice(range.start, range.end + 1, "video/mp4");
      return new Response(body, {
        status: 206,
        headers: {
          ...commonHeaders,
          "Content-Length": String(body.size),
          "Content-Range": `bytes ${range.start}-${range.end}/${blob.size}`,
        },
      });
    }

    return new Response(blob, {
      headers: {
        ...commonHeaders,
        "Content-Length": String(blob.size),
      },
    });
  }),
});

export default http;
