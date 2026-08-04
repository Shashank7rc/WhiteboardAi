import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import sharp from "sharp";
import type { CompiledVideo } from "../shared/layout";
import { renderFrameSvg } from "../shared/svgFrame";
import { assertMediaDurationsAligned, probeMediaDurations, runCommand } from "./ffmpeg";

const NARRATION_FILTER = "loudnorm=I=-20:TP=-3:LRA=5";
const NORMALIZED_AUDIO_VERSION = 1;
const FRAME_CACHE_DIRECTORY = path.join("frames", "cache");
// PNG concat packets use a 25fps time base and round declared timestamps to
// 40ms. Keep the sentinel farther inside the audio endpoint than that rounding
// quantum so -shortest cannot discard it and erase the final held-frame run.
const CONCAT_SENTINEL_MARGIN_SECONDS = 0.06;

function concatRunDuration(frameCount: number, fps: number, finalRun: boolean): number {
  const duration = frameCount / fps;
  return finalRun ? Math.max(0.001, duration - CONCAT_SENTINEL_MARGIN_SECONDS) : duration;
}

export type RenderProgress = {
  stage: "frames" | "encoding";
  progress: number;
  message: string;
};

export type HlsOptions = {
  /** Target segment length in seconds (HLS sweet spot is 2–6s). */
  segmentSeconds?: number;
  /**
   * First absolute segment index to encode. Earlier segments may already have
   * been published by renderHlsPrefix. Frames are still rendered for the MP4.
   */
  startSegment?: number;
  /** Called once per encoded MPEG-TS segment, strictly in order (0, 1, 2, …). */
  onSegment: (
    segmentPath: string,
    index: number,
    durationSeconds: number,
    signal: AbortSignal,
  ) => void | Promise<void>;
  /** Called after the LAST segment's onSegment resolves (playlist can end). */
  onComplete?: (signal: AbortSignal) => void | Promise<void>;
};

export type HlsPrefixOptions = Pick<HlsOptions, "segmentSeconds" | "onSegment" | "startSegment"> & {
  /** Absolute complete-prefix boundary. Defaults to the 12s startup window. */
  maxSegments?: number;
};

type UniqueFrame = { file: string; time: number; hash: string };
type RasterTask = { frame: UniqueFrame; svg: string };

export type FrameRange = { start: number; end: number };

export type DiscoveredFrameHash = { hash: string; time: number; svg: string };

// Visit the segment(s) needed for playback first, then cover every remaining
// frame exactly once. Keeping this as a small pure helper makes the scheduling
// invariant easy to test without invoking sharp, ffmpeg, or the worker.
export function prioritizedFrameRanges(
  frameCount: number,
  priorityStart: number,
  priorityEnd: number,
): FrameRange[] {
  const start = Math.max(0, Math.min(frameCount, Math.floor(priorityStart)));
  const end = Math.max(start, Math.min(frameCount, Math.floor(priorityEnd)));
  if (start === end) return frameCount > 0 ? [{ start: 0, end: frameCount }] : [];
  return [
    { start, end },
    { start: end, end: frameCount },
    { start: 0, end: start },
  ].filter((range) => range.start < range.end);
}

export function discoverUniqueFrameHashes(
  frameHashes: string[],
  knownHashes: Set<string>,
  range: FrameRange,
  fps: number,
  renderAt: (time: number) => string,
): DiscoveredFrameHash[] {
  const discovered: DiscoveredFrameHash[] = [];
  for (let frame = range.start; frame < range.end; frame += 1) {
    const time = frame / fps;
    const svg = renderAt(time);
    const hash = createHash("sha1").update(svg).digest("hex");
    frameHashes[frame] = hash;
    if (!knownHashes.has(hash)) {
      knownHashes.add(hash);
      discovered.push({ hash, time, svg });
    }
  }
  return discovered;
}

type OrderedSegmentPipelineOptions<T> = {
  segmentCount: number;
  startSegment: number;
  isReady: (index: number) => boolean;
  encode: (index: number) => Promise<T>;
  publish: (value: T, index: number, signal: AbortSignal) => Promise<void>;
  complete?: (signal: AbortSignal) => void | Promise<void>;
  publishTimeoutMs?: number;
};

async function withAbortableTimeout<T>(
  label: string,
  timeoutMs: number | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return await operation(controller.signal);
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`${label} timed out after ${Math.round(timeoutMs)}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Encodes segments sequentially but publishes them on a separate ordered
 * promise chain. This lets upload N overlap encode N+1 while keeping callbacks
 * strictly ordered. Exported so the concurrency contract can be unit tested
 * without running ffmpeg.
 */
export class OrderedSegmentPipeline<T> {
  private readonly options: OrderedSegmentPipelineOptions<T>;
  private readonly task: Promise<void>;
  private publicationTail: Promise<void> = Promise.resolve();
  private wakePending = false;
  private wakeResolver: (() => void) | null = null;
  private stopped = false;
  private failure: unknown = null;
  private completed = false;
  private published = 0;
  private publishWaiters: Array<{ target: number; resolve: () => void }> = [];

  constructor(options: OrderedSegmentPipelineOptions<T>) {
    this.options = options;
    // Always attach the rejection handler at construction time. The renderer
    // may spend minutes rasterising before it calls wait(), and Node must not
    // treat an unexpected readiness/coordination error as unhandled meanwhile.
    this.task = this.run().catch((error) => this.fail(error));
  }

  signal(): void {
    if (this.wakeResolver) {
      const resolve = this.wakeResolver;
      this.wakeResolver = null;
      resolve();
    } else {
      this.wakePending = true;
    }
  }

  cancel(error?: unknown): void {
    if (error !== undefined && this.failure === null) this.failure = error;
    this.stopped = true;
    this.signal();
    this.flushPublishWaiters();
  }

  async wait(): Promise<{ published: number; error: unknown | null }> {
    await this.task;
    return { published: this.published, error: this.failure };
  }

  async waitForPublished(target: number): Promise<void> {
    const normalized = Math.max(0, Math.floor(target));
    if (this.published >= normalized || this.stopped) return;
    await new Promise<void>((resolve) => {
      this.publishWaiters.push({ target: normalized, resolve });
    });
  }

  private async waitForSignal(): Promise<void> {
    if (this.wakePending) {
      this.wakePending = false;
      return;
    }
    await new Promise<void>((resolve) => {
      this.wakeResolver = resolve;
    });
  }

  private fail(error: unknown): void {
    if (this.failure === null) this.failure = error;
    this.stopped = true;
    this.signal();
    this.flushPublishWaiters();
  }

  private flushPublishWaiters(): void {
    const pending = this.publishWaiters;
    this.publishWaiters = [];
    for (const waiter of pending) {
      if (this.stopped || this.published >= waiter.target) waiter.resolve();
      else this.publishWaiters.push(waiter);
    }
  }

  private queueCompletion(): void {
    if (this.completed || !this.options.complete) return;
    this.completed = true;
    this.publicationTail = this.publicationTail
      .then(async () => {
        if (!this.stopped && this.options.complete) {
          await withAbortableTimeout(
            "HLS completion publication",
            this.options.publishTimeoutMs,
            async (signal) => await this.options.complete?.(signal),
          );
        }
      })
      .catch((error) => this.fail(error));
  }

  private async run(): Promise<void> {
    const count = Math.max(0, Math.floor(this.options.segmentCount));
    let next = Math.max(0, Math.min(count, Math.floor(this.options.startSegment)));
    if (next === count) this.queueCompletion();

    while (!this.stopped && next < count) {
      if (!this.options.isReady(next)) {
        await this.waitForSignal();
        continue;
      }

      const index = next;
      next += 1;
      let value: T;
      try {
        value = await this.options.encode(index);
      } catch (error) {
        this.fail(error);
        break;
      }
      if (this.stopped) break;

      this.publicationTail = this.publicationTail.then(async () => {
        if (this.stopped) return;
        try {
          await withAbortableTimeout(
            `HLS segment ${index} publication`,
            this.options.publishTimeoutMs,
            async (signal) => await this.options.publish(value, index, signal),
          );
          this.published += 1;
          this.flushPublishWaiters();
          if (index === count - 1) this.queueCompletion();
        } catch (error) {
          this.fail(error);
        }
      });
    }

    await this.publicationTail;
    // queueCompletion appends from inside the final publication callback.
    // Re-read the tail so wait() does not resolve before onComplete does.
    await this.publicationTail;
    this.stopped = true;
    this.flushPublishWaiters();
  }
}

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A small bounded channel lets SVG hashing produce work while libvips consumes
// it without retaining a whole video's UniqueFrame objects or launching more
// sharp operations than the VM can carry.
class BoundedAsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly takers: Array<{
    resolve: (value: T | null) => void;
    reject: (error: unknown) => void;
  }> = [];
  private readonly spaceWaiters: Array<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failed = false;
  private failure: unknown = null;

  constructor(private readonly capacity: number) {}

  async push(item: T): Promise<void> {
    for (;;) {
      if (this.failed) throw this.failure;
      if (this.closed) throw new Error("Cannot push to a closed raster queue");
      const taker = this.takers.shift();
      if (taker) {
        taker.resolve(item);
        return;
      }
      if (this.items.length < this.capacity) {
        this.items.push(item);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        this.spaceWaiters.push({ resolve, reject });
      });
    }
  }

  async take(): Promise<T | null> {
    if (this.failed) throw this.failure;
    const item = this.items.shift();
    if (item !== undefined) {
      this.spaceWaiters.shift()?.resolve();
      return item;
    }
    if (this.closed) return null;
    return new Promise<T | null>((resolve, reject) => {
      this.takers.push({ resolve, reject });
    });
  }

  close(): void {
    if (this.closed || this.failed) return;
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker.resolve(null);
    const error = new Error("Raster queue closed while a producer was waiting");
    for (const waiter of this.spaceWaiters.splice(0)) waiter.reject(error);
  }

  abort(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.failure = error;
    this.items.length = 0;
    for (const taker of this.takers.splice(0)) taker.reject(error);
    for (const waiter of this.spaceWaiters.splice(0)) waiter.reject(error);
  }
}

function positiveEnvNumber(name: string, minimum: number): number | null {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= minimum ? value : null;
}

// availableParallelism() reports the HOST's core count, which is the wrong
// number inside a container holding a fractional CPU/memory quota — eight
// concurrent libvips renders on a 1-vCPU box thrash instead of parallelising,
// and eight 1080p surfaces at once is what tips a small box into an OOM kill.
// RENDER_CONCURRENCY pins it to whatever the box can actually carry.
function renderConcurrency(): number {
  const configured = positiveEnvNumber("RENDER_CONCURRENCY", 1);
  return configured !== null
    ? Math.floor(configured)
    : Math.max(2, Math.min(availableParallelism() - 1, 8));
}

// How often the render reports progress. The Convex watchdog fails any job that
// goes quiet for longer than JOB_STALE_MS, so this must stay comfortably below
// it (see convex/jobs.ts:failStaleJobs).
function renderHeartbeatMs(): number {
  return positiveEnvNumber("RENDER_HEARTBEAT_MS", 1000) ?? 15000;
}

function hlsPublicationTimeoutMs(): number {
  return positiveEnvNumber("HLS_PUBLICATION_TIMEOUT_MS", 1000) ?? 30000;
}

// Keep the job's heartbeat beating across a long single-shot child process. The
// final encode is one uninterrupted ffmpeg call that reports nothing until it
// exits, which on a slow box is long enough for the watchdog to fail a render
// that is still perfectly healthy.
async function withProgressHeartbeat<T>(
  intervalMs: number,
  tick: () => void | Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  const timer = setInterval(() => {
    // A failed progress ping must never take the render down with it.
    void Promise.resolve(tick()).catch(() => {});
  }, intervalMs);
  try {
    return await run();
  } finally {
    clearInterval(timer);
  }
}

// ffconcat entries want POSIX-style separators and quoted paths.
function concatPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

async function writeContactSheet(
  compiled: CompiledVideo,
  frameFileAt: (frame: number) => string,
  outputDir: string,
  frameCount: number,
): Promise<string> {
  const intervalSeconds = 4;
  const samples: { frame: number; time: number }[] = [];
  for (let time = 0; time < compiled.duration; time += intervalSeconds) {
    samples.push({
      frame: Math.min(frameCount - 1, Math.round(time * compiled.fps)),
      time,
    });
  }
  if (!samples.length) {
    samples.push({ frame: 0, time: 0 });
  }

  const thumbWidth = 320;
  const thumbHeight = 180;
  const labelHeight = 28;
  const cols = 4;
  const rows = Math.ceil(samples.length / cols);
  const width = cols * thumbWidth;
  const height = rows * (thumbHeight + labelHeight);
  const composites: Parameters<ReturnType<typeof sharp>["composite"]>[0] = [];

  for (const [index, sample] of samples.entries()) {
    const left = (index % cols) * thumbWidth;
    const top = Math.floor(index / cols) * (thumbHeight + labelHeight);
    const filePath = frameFileAt(sample.frame);
    const frame = await sharp(filePath)
      .resize(thumbWidth, thumbHeight, { fit: "cover" })
      .png()
      .toBuffer();
    const label = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${thumbWidth}" height="${labelHeight}">
        <rect width="100%" height="100%" fill="#fbfbfa"/>
        <text x="10" y="20" font-family="Arial, sans-serif" font-size="16" font-weight="700" fill="#333">${esc(sample.time.toFixed(1))}s</text>
      </svg>`,
    );
    composites.push({ input: frame, left, top });
    composites.push({ input: label, left, top: top + thumbHeight });
  }

  const outputPath = path.join(outputDir, "contact-sheet.jpg");
  await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: "#fbfbfa",
    },
  })
    .composite(composites)
    .jpeg({ quality: 88 })
    .toFile(outputPath);

  return outputPath;
}

// Write an ffconcat covering frames [startFrame, endFrame) — the same
// run-collapsing dedup trick the final encode uses, scoped to one segment.
function segmentConcatLines(
  frameHashes: string[],
  fileForHash: (hash: string) => string,
  startFrame: number,
  endFrame: number,
  fps: number,
): string {
  const lines = ["ffconcat version 1.0"];
  let runStart = startFrame;
  for (let frame = startFrame + 1; frame <= endFrame; frame += 1) {
    if (frame === endFrame || frameHashes[frame] !== frameHashes[runStart]) {
      const duration = concatRunDuration(frame - runStart, fps, frame === endFrame);
      lines.push(
        `file '${concatPath(fileForHash(frameHashes[runStart]))}'`,
        `duration ${duration.toFixed(6)}`,
      );
      runStart = frame;
    }
  }
  // Concat-demuxer quirk: the final entry's duration is only honoured when the
  // file is listed once more after it.
  lines.push(`file '${concatPath(fileForHash(frameHashes[endFrame - 1]))}'`);
  return `${lines.join("\n")}\n`;
}

// One independent MPEG-TS segment: the segment's frames plus the matching audio
// slice. Every segment starts with its own IDR frame (each encode is fresh) and
// carries a PTS offset to its absolute position, so segments concatenate into
// one continuous stream — a textbook live-HLS EVENT feed.
export function encodeSegmentArgs(
  concatFile: string,
  audioPath: string,
  output: string,
  fps: number,
  startSec: number,
  durSec: number,
): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFile,
    "-ss",
    startSec.toFixed(3),
    "-t",
    durSec.toFixed(3),
    "-i",
    audioPath,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-r",
    String(fps),
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-muxdelay",
    "0",
    "-output_ts_offset",
    startSec.toFixed(3),
    "-f",
    "mpegts",
    output,
  ];
}

export function normalizeNarrationArgs(input: string, output: string): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    input,
    "-map",
    "0:a:0",
    "-vn",
    "-af",
    NARRATION_FILTER,
    "-c:a",
    "pcm_s16le",
    "-ar",
    "48000",
    output,
  ];
}

export function encodeFinalVideoArgs(
  concatFile: string,
  normalizedAudioPath: string,
  outputPath: string,
  fps: number,
  durationSeconds: number,
): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatFile,
    "-i",
    normalizedAudioPath,
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "20",
    "-r",
    String(fps),
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-t",
    durationSeconds.toFixed(3),
    "-shortest",
    outputPath,
  ];
}

type NormalizedAudioStamp = {
  version: number;
  sourcePath: string;
  sourceSize: number;
  sourceMtimeMs: number;
  filter: string;
};

async function ensureNormalizedNarration(audioPath: string, outputDir: string): Promise<string> {
  const outputPath = path.join(outputDir, "normalized-narration.wav");
  const stampPath = path.join(outputDir, "normalized-narration.json");
  const source = await stat(audioPath);
  const expected: NormalizedAudioStamp = {
    version: NORMALIZED_AUDIO_VERSION,
    sourcePath: path.resolve(audioPath),
    sourceSize: source.size,
    sourceMtimeMs: source.mtimeMs,
    filter: NARRATION_FILTER,
  };

  try {
    const [rawStamp, normalized] = await Promise.all([
      readFile(stampPath, "utf8"),
      stat(outputPath),
    ]);
    const saved = JSON.parse(rawStamp) as NormalizedAudioStamp;
    if (
      normalized.size > 44 &&
      saved.version === expected.version &&
      saved.sourcePath === expected.sourcePath &&
      saved.sourceSize === expected.sourceSize &&
      saved.sourceMtimeMs === expected.sourceMtimeMs &&
      saved.filter === expected.filter
    ) {
      return outputPath;
    }
  } catch {
    // Missing, partial, or stale cache: rebuild it below.
  }

  const temporaryPath = path.join(
    outputDir,
    `normalized-narration.${process.pid}.${Date.now()}.tmp.wav`,
  );
  try {
    await runCommand("ffmpeg", normalizeNarrationArgs(audioPath, temporaryPath));
    await rm(outputPath, { force: true });
    await rename(temporaryPath, outputPath);
    await writeFile(stampPath, `${JSON.stringify(expected)}\n`, "utf8");
    return outputPath;
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => {});
  }
}

export function frameCacheFilePath(outputDir: string, svgHash: string): string {
  if (!/^[a-f0-9]{40}$/i.test(svgHash)) throw new Error(`Invalid SVG frame hash: ${svgHash}`);
  return path.join(outputDir, FRAME_CACHE_DIRECTORY, `${svgHash.toLowerCase()}.png`);
}

async function cachedFrameIsUsable(
  filePath: string,
  width: number,
  height: number,
): Promise<boolean> {
  try {
    const metadata = await sharp(filePath).metadata();
    return metadata.format === "png" && metadata.width === width && metadata.height === height;
  } catch {
    return false;
  }
}

type RasterOptions = {
  frameCount: number;
  renderStartFrame?: number;
  framesDirectoryName: string;
  hlsDirectoryName: string;
  hls?: HlsOptions;
  hlsSegmentCount?: number;
  hlsCompletes?: boolean;
};

type RasterResult = {
  frameCount: number;
  frameHashes: string[];
  uniqueByHash: Map<string, UniqueFrame>;
  hlsPipeline: OrderedSegmentPipeline<{ path: string; durationSeconds: number }> | null;
  normalizedAudioPath: string;
};

export function normalizeHlsSegmentSeconds(
  value: unknown = process.env.HLS_SEGMENT_SECONDS,
): number {
  let parsed: number;
  try {
    parsed = Number(value ?? 6);
  } catch {
    return 6;
  }
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(2, parsed) : 6;
}

function segmentSeconds(options?: Pick<HlsOptions, "segmentSeconds">): number {
  return normalizeHlsSegmentSeconds(options?.segmentSeconds);
}

export function defaultHlsPrefixSegmentCount(
  segSeconds: number,
  configuredSeconds: unknown = process.env.HLS_MIN_START_SECONDS,
): number {
  let parsed: number;
  try {
    parsed = Number(configuredSeconds ?? 12);
  } catch {
    parsed = 12;
  }
  const startupSeconds = Number.isFinite(parsed) && parsed > 0 ? parsed : 12;
  const segmentDuration = Number.isFinite(segSeconds) && segSeconds > 0 ? segSeconds : 6;
  return Math.max(1, Math.ceil(startupSeconds / segmentDuration));
}

/**
 * Number of upcoming segments whose frames should be rasterised before the
 * rest of the render. This is deliberately independent from the HLS admission
 * threshold: growing the playback reserve must not silently change how many
 * segments renderHlsPrefix publishes when maxSegments is omitted.
 */
export function streamReserveSegmentCount(
  segSeconds: number,
  configuredSeconds: unknown = process.env.STREAM_RESERVE_SECONDS,
): number {
  let parsed: number;
  try {
    parsed = Number(configuredSeconds ?? 24);
  } catch {
    parsed = 24;
  }
  const reserveSeconds = Number.isFinite(parsed) && parsed > 0 ? parsed : 24;
  const segmentDuration = Number.isFinite(segSeconds) && segSeconds > 0 ? segSeconds : 6;
  return Math.max(1, Math.ceil(reserveSeconds / segmentDuration));
}

export function hlsPrefixSegmentCount(
  frameCount: number,
  segmentFrameCount: number,
  requestedSegments: number,
): number {
  const completeSegments = Math.floor(
    Math.max(0, Math.floor(frameCount)) / Math.max(1, Math.floor(segmentFrameCount)),
  );
  return Math.min(completeSegments, Math.max(0, Math.floor(requestedSegments)));
}

export type HlsPrefixSegmentRange = {
  startSegment: number;
  endSegment: number;
  publishCount: number;
};

export function hlsPrefixSegmentRange(
  frameCount: number,
  segmentFrameCount: number,
  requestedSegments: number,
  startSegment = 0,
): HlsPrefixSegmentRange {
  const endSegment = hlsPrefixSegmentCount(frameCount, segmentFrameCount, requestedSegments);
  const parsedStart = Number(startSegment);
  const start = Number.isFinite(parsedStart) && parsedStart >= 0 ? Math.floor(parsedStart) : 0;
  if (start > endSegment) {
    throw new Error(
      `HLS prefix startSegment ${start} exceeds the complete prefix boundary ${endSegment}`,
    );
  }
  return { startSegment: start, endSegment, publishCount: endSegment - start };
}

function immediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function rasterizeProgressively(
  compiled: CompiledVideo,
  audioPath: string,
  outputDir: string,
  onProgress: ((progress: RenderProgress) => void | Promise<void>) | undefined,
  options: RasterOptions,
): Promise<RasterResult> {
  const framesDir = path.join(outputDir, options.framesDirectoryName);
  const frameCacheDir = path.join(outputDir, FRAME_CACHE_DIRECTORY);
  await rm(framesDir, { recursive: true, force: true });
  await Promise.all([
    mkdir(framesDir, { recursive: true }),
    mkdir(frameCacheDir, { recursive: true }),
  ]);
  const cachedFrameNames = new Set(await readdir(frameCacheDir));
  const normalizedAudioPromise = ensureNormalizedNarration(audioPath, outputDir);
  // HLS encoding usually observes this promise first. Attach a handler now as
  // well so a fast normalization failure cannot become unhandled while frame
  // workers are still draining.
  void normalizedAudioPromise.catch(() => {});

  const frameCount = Math.max(1, Math.floor(options.frameCount));
  const configuredRenderStart = Number(options.renderStartFrame ?? 0);
  const renderStartFrame =
    Number.isFinite(configuredRenderStart) && configuredRenderStart >= 0
      ? Math.min(frameCount, Math.floor(configuredRenderStart))
      : 0;
  const scheduledFrameCount = frameCount - renderStartFrame;
  if (scheduledFrameCount === 0) {
    throw new Error("Progressive rasterization requires at least one scheduled frame");
  }
  const frameHashes: string[] = new Array(frameCount);
  const uniqueByHash = new Map<string, UniqueFrame>();
  const knownHashes = new Set<string>();
  const doneByHash = new Set<string>();
  const segSeconds = segmentSeconds(options.hls);
  const segFrames = Math.max(1, Math.round(segSeconds * compiled.fps));
  const segCount = options.hls
    ? Math.max(0, Math.floor(options.hlsSegmentCount ?? Math.ceil(frameCount / segFrames)))
    : 0;
  const configuredStartSegment = Number(options.hls?.startSegment ?? 0);
  const startSegment = options.hls
    ? Number.isFinite(configuredStartSegment) && configuredStartSegment >= 0
      ? Math.min(segCount, Math.floor(configuredStartSegment))
      : 0
    : 0;
  const prioritySegments = Math.min(
    Math.max(0, segCount - startSegment),
    streamReserveSegmentCount(segSeconds),
  );
  const priorityStart = options.hls ? Math.min(frameCount, startSegment * segFrames) : 0;
  const priorityEnd = options.hls
    ? Math.min(frameCount, (startSegment + prioritySegments) * segFrames)
    : frameCount;
  const ranges = prioritizedFrameRanges(
    frameCount - renderStartFrame,
    Math.max(0, priorityStart - renderStartFrame),
    Math.max(0, priorityEnd - renderStartFrame),
  ).map((range) => ({
    start: range.start + renderStartFrame,
    end: range.end + renderStartFrame,
  }));
  const hlsDir = path.join(outputDir, options.hlsDirectoryName);
  if (options.hls) {
    await rm(hlsDir, { recursive: true, force: true });
    await mkdir(hlsDir, { recursive: true });
  }

  const fileForHash = (hash: string): string => {
    const frame = uniqueByHash.get(hash);
    if (!frame) throw new Error(`Missing raster source for frame hash ${hash}`);
    return frame.file;
  };

  const segmentIsReady = (index: number): boolean => {
    const startFrame = index * segFrames;
    const endFrame = Math.min(frameCount, startFrame + segFrames);
    if (startFrame >= endFrame) return false;
    for (let frame = startFrame; frame < endFrame; frame += 1) {
      const hash = frameHashes[frame];
      if (!hash || !doneByHash.has(hash)) return false;
    }
    return true;
  };

  const hlsPipeline = options.hls
    ? new OrderedSegmentPipeline<{ path: string; durationSeconds: number }>({
        segmentCount: segCount,
        startSegment,
        publishTimeoutMs: hlsPublicationTimeoutMs(),
        isReady: segmentIsReady,
        encode: async (index) => {
          const normalizedAudioPath = await normalizedAudioPromise;
          const startFrame = index * segFrames;
          const endFrame = Math.min(frameCount, startFrame + segFrames);
          const startSec = startFrame / compiled.fps;
          const durationSeconds = (endFrame - startFrame) / compiled.fps;
          const stem = `seg_${String(index).padStart(5, "0")}`;
          const concatFile = path.join(hlsDir, `${stem}.ffconcat`);
          const segmentPath = path.join(hlsDir, `${stem}.ts`);
          await writeFile(
            concatFile,
            segmentConcatLines(frameHashes, fileForHash, startFrame, endFrame, compiled.fps),
            "utf8",
          );
          await runCommand(
            "ffmpeg",
            encodeSegmentArgs(
              concatFile,
              normalizedAudioPath,
              segmentPath,
              compiled.fps,
              startSec,
              durationSeconds,
            ),
          );
          return { path: segmentPath, durationSeconds };
        },
        publish: async (segment, index, signal) => {
          await options.hls!.onSegment(segment.path, index, segment.durationSeconds, signal);
        },
        complete: options.hlsCompletes === false ? undefined : options.hls.onComplete,
      })
    : null;

  const indexRange = (range: FrameRange): RasterTask[] => {
    const discovered = discoverUniqueFrameHashes(
      frameHashes,
      knownHashes,
      range,
      compiled.fps,
      (time) => renderFrameSvg(compiled, time),
    ).map(({ hash, time, svg }) => {
      const unique = {
        file: frameCacheFilePath(outputDir, hash),
        time,
        hash,
      };
      uniqueByHash.set(hash, unique);
      return { frame: unique, svg };
    });
    // A newly indexed range can consist entirely of hashes rasterised for the
    // priority window, making another segment ready without a sharp callback.
    hlsPipeline?.signal();
    return discovered;
  };

  const concurrency = renderConcurrency();
  sharp.concurrency(concurrency > 1 ? 1 : 0);
  const heartbeatMs = renderHeartbeatMs();
  let rendered = 0;
  let reused = 0;
  let lastReportAt = Date.now();

  const reportFrameProgress = async (force = false): Promise<void> => {
    const now = Date.now();
    if (!force && now - lastReportAt < heartbeatMs) return;
    lastReportAt = now;
    const completed = rendered + reused;
    // scheduledFrameCount is a stable upper bound on unique work, so progress
    // never moves backwards while the producer is still discovering hashes.
    const progress = force ? 1 : Math.min(0.99, completed / scheduledFrameCount);
    await onProgress?.({
      stage: "frames",
      progress,
      message: `Prepared ${completed} of ${uniqueByHash.size} discovered unique frames (${reused} reused; ${scheduledFrameCount} scheduled)`,
    });
  };

  const rasterize = async ({ frame, svg }: RasterTask): Promise<void> => {
    // PNG remains lossless at every compression level. A low compression level
    // trades a little cache/disk space for substantially less CPU on the render
    // VM, which shortens the critical path to each live HLS segment.
    await sharp(Buffer.from(svg))
      .png({ compressionLevel: 1, adaptiveFiltering: false })
      .toFile(frame.file);
    rendered += 1;
    doneByHash.add(frame.hash);
    hlsPipeline?.signal();
    await reportFrameProgress();
  };

  // Hashing is the producer and a fixed set of libvips workers are the
  // consumers. The channel bounds memory and, unlike the former two-phase
  // array, lets every newly indexed tail chunk rasterise immediately. ranges is
  // ordered startup window -> unpublished tail -> already-published prefix.
  const rasterQueue = new BoundedAsyncQueue<RasterTask>(Math.max(4, concurrency * 2));
  const rasterWorkers = Array.from({ length: concurrency }, async () => {
    try {
      for (;;) {
        const frame = await rasterQueue.take();
        if (!frame) return;
        await rasterize(frame);
      }
    } catch (error) {
      rasterQueue.abort(error);
      throw error;
    }
  });
  // Attach rejection handlers immediately: the producer may still be hashing
  // and blocked on queue capacity when a libvips worker fails.
  const rasterWorkersDone = Promise.allSettled(rasterWorkers);

  let producerFailure: unknown = null;
  try {
    const hashChunkFrames = Math.max(compiled.fps, Math.round(compiled.fps * 2));
    for (const range of ranges) {
      for (let start = range.start; start < range.end; start += hashChunkFrames) {
        const discovered = indexRange({
          start,
          end: Math.min(range.end, start + hashChunkFrames),
        });
        for (const task of discovered) {
          const cacheName = path.basename(task.frame.file);
          if (
            cachedFrameNames.has(cacheName) &&
            (await cachedFrameIsUsable(task.frame.file, compiled.width, compiled.height))
          ) {
            reused += 1;
            doneByHash.add(task.frame.hash);
            hlsPipeline?.signal();
            await reportFrameProgress();
          } else {
            await rasterQueue.push(task);
          }
        }
        // Long static stretches may discover no new unique work. Still give
        // the job watchdog a timed heartbeat while SVG hashing advances.
        await reportFrameProgress();
        await immediate();
      }
    }
    rasterQueue.close();
  } catch (error) {
    producerFailure = error;
    rasterQueue.abort(error);
  }

  const workerResults = await rasterWorkersDone;
  const workerFailure = workerResults.find((result) => result.status === "rejected");
  const frameFailure =
    producerFailure ?? (workerFailure?.status === "rejected" ? workerFailure.reason : null);
  if (frameFailure) {
    hlsPipeline?.cancel(frameFailure);
    await hlsPipeline?.wait();
    await normalizedAudioPromise.catch(() => {});
    throw frameFailure;
  }

  let normalizedAudioPath: string;
  try {
    normalizedAudioPath = await withProgressHeartbeat(
      heartbeatMs,
      () => reportFrameProgress(),
      () => normalizedAudioPromise,
    );
  } catch (error) {
    hlsPipeline?.cancel(error);
    await hlsPipeline?.wait();
    throw error;
  }

  await reportFrameProgress(true);

  return {
    frameCount,
    frameHashes,
    uniqueByHash,
    hlsPipeline,
    normalizedAudioPath,
  };
}

function finalConcatLines(result: RasterResult, fps: number): string {
  const lines = ["ffconcat version 1.0"];
  let runStart = 0;
  for (let frame = 1; frame <= result.frameCount; frame += 1) {
    if (frame === result.frameCount || result.frameHashes[frame] !== result.frameHashes[runStart]) {
      const file = result.uniqueByHash.get(result.frameHashes[runStart])!.file;
      const duration = concatRunDuration(frame - runStart, fps, frame === result.frameCount);
      lines.push(`file '${concatPath(file)}'`, `duration ${duration.toFixed(6)}`);
      runStart = frame;
    }
  }
  lines.push(
    `file '${concatPath(result.uniqueByHash.get(result.frameHashes[result.frameCount - 1])!.file)}'`,
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Render and append a startup prefix without creating a partial segment,
 * contact sheet, final MP4, or ENDLIST. startSegment is the previously committed
 * absolute boundary; maxSegments is the newly accepted absolute boundary. The
 * returned number is the total committed boundary and can be supplied to a
 * later call (or renderVideo) as startSegment.
 */
export async function renderHlsPrefix(
  compiled: CompiledVideo,
  audioPath: string,
  outputDir: string,
  options: HlsPrefixOptions,
  onProgress?: (progress: RenderProgress) => void | Promise<void>,
): Promise<number> {
  const segSeconds = segmentSeconds(options);
  const segFrames = Math.max(1, Math.round(segSeconds * compiled.fps));
  const allFrameCount = Math.max(1, Math.floor(compiled.duration * compiled.fps));
  const configuredRequested = Number(options.maxSegments ?? defaultHlsPrefixSegmentCount(segSeconds));
  const requested =
    Number.isFinite(configuredRequested) && configuredRequested > 0
      ? Math.floor(configuredRequested)
      : defaultHlsPrefixSegmentCount(segSeconds);
  const range = hlsPrefixSegmentRange(allFrameCount, segFrames, requested, options.startSegment);
  if (range.publishCount === 0) return range.endSegment;

  const result = await rasterizeProgressively(compiled, audioPath, outputDir, onProgress, {
    frameCount: range.endSegment * segFrames,
    renderStartFrame: range.startSegment * segFrames,
    framesDirectoryName: path.join("frames", "prefix-work"),
    hlsDirectoryName: "prefix-hls",
    hls: {
      segmentSeconds: segSeconds,
      startSegment: range.startSegment,
      onSegment: options.onSegment,
    },
    hlsSegmentCount: range.endSegment,
    hlsCompletes: false,
  });
  const stream = await result.hlsPipeline!.wait();
  if (stream.error) throw stream.error;
  if (stream.published !== range.publishCount) {
    throw new Error(
      `HLS prefix published ${stream.published} of ${range.publishCount} new segments ` +
        `(absolute range ${range.startSegment}..${range.endSegment})`,
    );
  }
  return range.endSegment;
}

export async function renderVideo(
  compiled: CompiledVideo,
  audioPath: string,
  outputDir: string,
  onProgress?: (progress: RenderProgress) => void | Promise<void>,
  hls?: HlsOptions,
): Promise<string> {
  // Keep the concat sentinel inside the narration timeline. With ceil(), the
  // repeated final packet can land just after the audio endpoint; -shortest then
  // drops it and ffmpeg loses the entire duration of the last held frame.
  const frameCount = Math.max(1, Math.floor(compiled.duration * compiled.fps));
  const result = await rasterizeProgressively(compiled, audioPath, outputDir, onProgress, {
    frameCount,
    framesDirectoryName: path.join("frames", "final-work"),
    hlsDirectoryName: "hls",
    hls,
    hlsCompletes: true,
  });

  const concatFile = path.join(outputDir, "frames.ffconcat");
  await writeFile(concatFile, finalConcatLines(result, compiled.fps), "utf8");
  const frameFileAt = (frame: number): string =>
    result.uniqueByHash.get(
      result.frameHashes[Math.max(0, Math.min(result.frameCount - 1, frame))],
    )!.file;

  // Live playback owns the encoder until every remaining HLS segment is
  // published. Deferring the optional contact sheet and downloadable MP4 keeps
  // those CPU-heavy tasks from contending with the stream on constrained VMs.
  const stream = (await result.hlsPipeline?.wait()) ?? { published: 0, error: null };
  if (stream.error) {
    // A stream failure remains non-fatal for the canonical MP4, matching the
    // previous renderer contract.
    console.warn(`HLS stream stopped; final MP4 remains available: ${String(stream.error)}`);
  }

  await onProgress?.({
    stage: "encoding",
    progress: 0.92,
    message: "Encoding MP4",
  });

  const heartbeatMs = renderHeartbeatMs();
  const outputPath = path.join(outputDir, "final.mp4");
  const mp4Promise = withProgressHeartbeat(
    heartbeatMs,
    () => onProgress?.({ stage: "encoding", progress: 0.92, message: "Encoding MP4" }),
    () =>
      runCommand(
        "ffmpeg",
        encodeFinalVideoArgs(
          concatFile,
          result.normalizedAudioPath,
          outputPath,
          compiled.fps,
          compiled.duration,
        ),
      ),
  );
  const contactSheetPromise = writeContactSheet(
    compiled,
    frameFileAt,
    outputDir,
    result.frameCount,
  );

  await Promise.all([mp4Promise, contactSheetPromise]);
  assertMediaDurationsAligned(
    await probeMediaDurations(outputPath),
    compiled.fps,
    compiled.duration,
  );

  await onProgress?.({
    stage: "encoding",
    progress: 1,
    message: "MP4 ready",
  });

  return outputPath;
}
