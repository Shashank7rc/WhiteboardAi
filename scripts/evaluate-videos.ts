import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  analyzeRasterFrame,
  buildSceneRanges,
  isMeaningfulVisualContent,
  progressiveSampleTimes,
  summarizeFrameMetrics,
  type RasterFrameMetrics,
  type SceneRange,
} from "../shared/qualityMetrics";

type Provider = "chalk" | "reference";

type BenchmarkVideo = {
  id: string;
  provider: Provider;
  topic: string;
  label: string;
  path: string;
  benchmarkRole?: "target" | "candidate" | "quarantine";
  sceneThreshold?: number;
  sceneCutsSeconds?: number[];
};

type BenchmarkPair = {
  id: string;
  chalk: string;
  reference: string;
};

type BenchmarkConfig = {
  version: number;
  analysis: {
    width: number;
    fps: number;
    minimumSceneSeconds: number;
    sceneFractions: number[];
    discoverUnlisted?: boolean;
  };
  videos: BenchmarkVideo[];
  pairs?: BenchmarkPair[];
};

type VideoMetadata = {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
};

type TimedMetrics = {
  time: number;
  metrics: RasterFrameMetrics;
};

type ProgressiveSample = {
  sceneIndex: number;
  fraction: number;
  time: number;
  metrics: RasterFrameMetrics;
  rgb: Buffer;
};

type VideoSummary = ReturnType<typeof summarizeFrameMetrics> & {
  sceneCount: number;
  meanBlankStartSeconds: number;
  p90BlankStartSeconds: number;
  meanSettledContentAreaRatio: number;
  meanProgressiveComponentCount: number;
  meanProgressiveComponentAreaCv: number;
};

type VideoReport = {
  id: string;
  provider: Provider;
  topic: string;
  label: string;
  benchmarkRole: "target" | "candidate" | "quarantine";
  sourcePath: string;
  metadata: VideoMetadata;
  sceneDetection: {
    method: "manual" | "ffmpeg-scene-score";
    threshold?: number;
    cutsSeconds: number[];
  };
  summary: VideoSummary;
  scenes: Array<SceneRange & {
    blankStartSeconds: number;
    samples: Array<Omit<ProgressiveSample, "rgb">>;
  }>;
  artifacts: {
    contactSheet: string;
  };
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

function sourceKey(filePath: string): string {
  return path.resolve(filePath).replaceAll("\\", "/").toLowerCase();
}

function sourceId(provider: Provider, filename: string): string {
  const stem = path.parse(filename).name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${provider}-source-${stem}`;
}

/** Keep the benchmark honest when new comparison videos are dropped in. */
async function withDiscoveredVideos(config: BenchmarkConfig): Promise<BenchmarkConfig> {
  if (config.analysis.discoverUnlisted === false) return config;
  const knownPaths = new Set(config.videos.map((video) => sourceKey(path.resolve(root, video.path))));
  const knownIds = new Set(config.videos.map((video) => video.id));
  const discovered: BenchmarkVideo[] = [];

  const sources = [
    { provider: "chalk", directory: "chalk" },
    // Keep the existing local directory name for backwards compatibility; all
    // reports and configuration expose this as a neutral reference cohort.
    { provider: "reference", directory: "lamina" },
  ] as const;
  for (const { provider, directory: sourceDirectory } of sources) {
    const directory = path.join(root, "videos", sourceDirectory);
    if (!existsSync(directory)) continue;
    const filenames = (await readdir(directory))
      .filter((filename) => filename.toLowerCase().endsWith(".mp4"))
      .sort((a, b) => a.localeCompare(b));
    for (const filename of filenames) {
      const absolute = path.join(directory, filename);
      if (knownPaths.has(sourceKey(absolute))) continue;
      let id = sourceId(provider, filename);
      let suffix = 2;
      while (knownIds.has(id)) id = `${sourceId(provider, filename)}-${suffix++}`;
      knownIds.add(id);
      discovered.push({
        id,
        provider,
        topic: "unclassified",
        label: `${provider === "chalk" ? "Chalk" : "Reference"} — source ${path.parse(filename).name}`,
        path: path.relative(root, absolute).replaceAll("\\", "/"),
        // Some reference exports clear the board with a sparse white frame. Their
        // reset scores cluster around 0.10, so the older 0.12 preset merges
        // several real scenes into one. Icon draw-ins stay far below 0.08.
        sceneThreshold: provider === "chalk" ? 0.05 : 0.08,
      });
    }
  }
  return { ...config, videos: [...config.videos, ...discovered] };
}

const round = (value: number, digits = 6): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

const mean = (values: number[]): number =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))];
}

function parseRate(value: string | undefined): number {
  const [numerator, denominator] = (value ?? "0/1").split("/").map(Number);
  return denominator > 0 ? numerator / denominator : 0;
}

async function capture(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} exited with code ${code}\n${stderr}`));
    });
  });
}

async function probeVideo(filePath: string): Promise<VideoMetadata> {
  const { stdout } = await capture("ffprobe", [
    "-v", "error",
    "-select_streams", "v:0",
    "-show_entries", "stream=width,height,avg_frame_rate:format=duration",
    "-of", "json",
    filePath,
  ]);
  const payload = JSON.parse(stdout) as {
    streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string }>;
    format?: { duration?: string };
  };
  const stream = payload.streams?.[0];
  const durationSeconds = Number(payload.format?.duration);
  if (!stream?.width || !stream.height || !(durationSeconds > 0)) {
    throw new Error(`ffprobe returned incomplete metadata for ${filePath}`);
  }
  return {
    durationSeconds: round(durationSeconds, 3),
    width: stream.width,
    height: stream.height,
    fps: round(parseRate(stream.avg_frame_rate), 3),
  };
}

async function detectSceneCuts(
  filePath: string,
  duration: number,
  threshold: number,
  minimumSceneSeconds: number,
): Promise<number[]> {
  const { stderr } = await capture("ffmpeg", [
    "-hide_banner",
    "-loglevel", "info",
    "-i", filePath,
    "-vf", `select=gt(scene\\,${threshold}),showinfo`,
    "-an",
    "-f", "null",
    "-",
  ]);
  const candidates: number[] = [];
  for (const match of stderr.matchAll(/pts_time:([0-9.]+)/g)) {
    const time = Number(match[1]);
    if (Number.isFinite(time)) candidates.push(time);
  }
  return buildSceneRanges(duration, candidates, minimumSceneSeconds)
    .slice(1)
    .map((scene) => scene.start);
}

async function streamAnalysisFrames(input: {
  filePath: string;
  width: number;
  height: number;
  fps: number;
  targets: Array<{ sceneIndex: number; fraction: number; time: number }>;
}): Promise<{ timeline: TimedMetrics[]; samples: ProgressiveSample[] }> {
  const frameBytes = input.width * input.height * 3;
  const targetsByFrame = new Map<number, typeof input.targets>();
  for (const target of input.targets) {
    const frame = Math.max(0, Math.round(target.time * input.fps));
    const bucket = targetsByFrame.get(frame) ?? [];
    bucket.push(target);
    targetsByFrame.set(frame, bucket);
  }

  const child = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel", "error",
    "-i", input.filePath,
    "-vf", `fps=${input.fps},scale=${input.width}:${input.height}:flags=area`,
    "-pix_fmt", "rgb24",
    "-f", "rawvideo",
    "-",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const completion = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}\n${stderr}`));
    });
  });

  const timeline: TimedMetrics[] = [];
  const samples: ProgressiveSample[] = [];
  let pending = Buffer.alloc(0);
  let frameIndex = 0;

  for await (const chunk of child.stdout) {
    pending = Buffer.concat([pending, chunk as Buffer]);
    while (pending.length >= frameBytes) {
      const frame = pending.subarray(0, frameBytes);
      pending = pending.subarray(frameBytes);
      const time = frameIndex / input.fps;
      const basic = analyzeRasterFrame(frame, input.width, input.height);
      timeline.push({ time, metrics: basic });

      const targets = targetsByFrame.get(frameIndex);
      if (targets?.length) {
        const detailed = analyzeRasterFrame(frame, input.width, input.height, { includeComponents: true });
        for (const target of targets) {
          samples.push({ ...target, time, metrics: detailed, rgb: Buffer.from(frame) });
        }
      }
      frameIndex += 1;
    }
  }
  await completion;
  return { timeline, samples };
}

function blankStartForScene(scene: SceneRange, timeline: TimedMetrics[], fps: number): number {
  const first = timeline.find(
    (frame) => frame.time >= scene.start && frame.time < scene.end && isMeaningfulVisualContent(frame.metrics),
  );
  if (!first) return scene.duration;
  return round(Math.max(0, first.time - scene.start), Math.max(1, Math.ceil(Math.log10(fps + 1))));
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function writeContactSheet(
  title: string,
  samples: ProgressiveSample[],
  width: number,
  height: number,
  outputPath: string,
): Promise<void> {
  const cols = 4;
  const tileWidth = 320;
  const tileHeight = Math.round((height / width) * tileWidth);
  const labelHeight = 36;
  const headerHeight = 44;
  const rows = Math.max(1, Math.ceil(samples.length / cols));
  const sheetWidth = cols * tileWidth;
  const sheetHeight = headerHeight + rows * (tileHeight + labelHeight);
  const composites: Parameters<ReturnType<typeof sharp>["composite"]>[0] = [];

  const header = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${sheetWidth}" height="${headerHeight}">
      <rect width="100%" height="100%" fill="#1f2937"/>
      <text x="14" y="29" font-family="Arial, sans-serif" font-size="20" font-weight="700" fill="#fff">${escapeXml(title)}</text>
    </svg>`,
  );
  composites.push({ input: header, left: 0, top: 0 });

  for (const [index, sample] of samples.entries()) {
    const left = (index % cols) * tileWidth;
    const top = headerHeight + Math.floor(index / cols) * (tileHeight + labelHeight);
    const image = await sharp(sample.rgb, { raw: { width, height, channels: 3 } })
      .resize(tileWidth, tileHeight, { fit: "fill" })
      .jpeg({ quality: 88 })
      .toBuffer();
    const area = sample.metrics.contentBounds?.area ?? 0;
    const label = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${tileWidth}" height="${labelHeight}">
        <rect width="100%" height="100%" fill="#f8fafc"/>
        <text x="9" y="23" font-family="Arial, sans-serif" font-size="14" font-weight="700" fill="#27313f">S${sample.sceneIndex + 1} · ${Math.round(sample.fraction * 100)}% · ${sample.time.toFixed(1)}s · area ${area.toFixed(2)}</text>
      </svg>`,
    );
    composites.push({ input: image, left, top });
    composites.push({ input: label, left, top: top + tileHeight });
  }

  await sharp({
    create: { width: sheetWidth, height: sheetHeight, channels: 3, background: "#eef2f6" },
  })
    .composite(composites)
    .jpeg({ quality: 90 })
    .toFile(outputPath);
}

function buildSummary(
  timeline: TimedMetrics[],
  scenes: Array<SceneRange & { blankStartSeconds: number }>,
  samples: ProgressiveSample[],
): VideoSummary {
  const base = summarizeFrameMetrics(timeline.map((frame) => frame.metrics));
  const settled = samples.filter((sample) => sample.fraction >= 0.95);
  return {
    ...base,
    sceneCount: scenes.length,
    meanBlankStartSeconds: round(mean(scenes.map((scene) => scene.blankStartSeconds)), 3),
    p90BlankStartSeconds: round(percentile(scenes.map((scene) => scene.blankStartSeconds), 0.9), 3),
    meanSettledContentAreaRatio: round(mean(settled.map((sample) => sample.metrics.contentBounds?.area ?? 0))),
    meanProgressiveComponentCount: round(mean(samples.map((sample) => sample.metrics.largeComponentCount ?? 0)), 3),
    meanProgressiveComponentAreaCv: round(mean(samples.map((sample) => sample.metrics.componentAreaCv ?? 0)), 3),
  };
}

async function analyzeVideo(
  video: BenchmarkVideo,
  config: BenchmarkConfig,
  outputRoot: string,
): Promise<VideoReport> {
  const filePath = path.resolve(root, video.path);
  if (!existsSync(filePath)) throw new Error(`Benchmark video does not exist: ${filePath}`);
  const metadata = await probeVideo(filePath);
  const threshold = video.sceneThreshold ?? 0.12;
  const cuts = video.sceneCutsSeconds ?? await detectSceneCuts(
    filePath,
    metadata.durationSeconds,
    threshold,
    config.analysis.minimumSceneSeconds,
  );
  const scenes = buildSceneRanges(metadata.durationSeconds, cuts, config.analysis.minimumSceneSeconds);
  const targets = progressiveSampleTimes(scenes, config.analysis.sceneFractions);
  const analysisHeight = Math.max(
    2,
    Math.round((config.analysis.width * metadata.height) / metadata.width / 2) * 2,
  );

  console.log(`  ${video.label}: ${metadata.durationSeconds.toFixed(1)}s, ${scenes.length} scenes`);
  const { timeline, samples } = await streamAnalysisFrames({
    filePath,
    width: config.analysis.width,
    height: analysisHeight,
    fps: config.analysis.fps,
    targets,
  });
  samples.sort((a, b) => a.time - b.time || a.sceneIndex - b.sceneIndex);

  const scenesWithMetrics = scenes.map((scene) => ({
    ...scene,
    blankStartSeconds: blankStartForScene(scene, timeline, config.analysis.fps),
  }));
  const outputDir = path.join(outputRoot, video.id);
  await mkdir(outputDir, { recursive: true });
  const contactSheet = path.join(outputDir, "contact-sheet.jpg");
  await writeContactSheet(video.label, samples, config.analysis.width, analysisHeight, contactSheet);

  return {
    id: video.id,
    provider: video.provider,
    topic: video.topic,
    label: video.label,
    benchmarkRole:
      video.benchmarkRole ?? (video.provider === "reference" ? "target" : "candidate"),
    sourcePath: filePath,
    metadata,
    sceneDetection: {
      method: video.sceneCutsSeconds ? "manual" : "ffmpeg-scene-score",
      ...(video.sceneCutsSeconds ? {} : { threshold }),
      cutsSeconds: cuts.map((cut) => round(cut, 3)),
    },
    summary: buildSummary(timeline, scenesWithMetrics, samples),
    scenes: scenesWithMetrics.map((scene) => ({
      ...scene,
      samples: samples
        .filter((sample) => sample.sceneIndex === scene.index)
        .map(({ rgb, ...sample }) => {
          void rgb;
          return sample;
        }),
    })),
    artifacts: { contactSheet },
  };
}

function averageVideoSummaries(videos: VideoReport[]): Record<string, number> {
  const fields: Array<keyof VideoSummary> = [
    "sceneCount",
    "meanBlankStartSeconds",
    "p90BlankStartSeconds",
    "meanForegroundPixelRatio",
    "meanColorPixelRatio",
    "meanContentWidthRatio",
    "meanContentHeightRatio",
    "meanContentAreaRatio",
    "meanSettledContentAreaRatio",
    "meanProgressiveComponentCount",
    "meanProgressiveComponentAreaCv",
  ];
  return Object.fromEntries(fields.map((field) => [field, round(mean(videos.map((video) => Number(video.summary[field]))))]));
}

function pairComparisons(pairs: BenchmarkPair[], videos: VideoReport[]): unknown[] {
  const byId = new Map(videos.map((video) => [video.id, video]));
  const fields: Array<keyof VideoSummary> = [
    "meanBlankStartSeconds",
    "meanContentAreaRatio",
    "meanSettledContentAreaRatio",
    "meanProgressiveComponentCount",
    "meanProgressiveComponentAreaCv",
  ];
  return pairs.map((pair) => {
    const chalk = byId.get(pair.chalk);
    const reference = byId.get(pair.reference);
    if (!chalk || !reference)
      throw new Error(`Pair ${pair.id} references a video excluded from this run`);
    return {
      id: pair.id,
      chalk: chalk.id,
      reference: reference.id,
      deltaChalkMinusReference: Object.fromEntries(
        fields.map((field) => [
          field,
          round(Number(chalk.summary[field]) - Number(reference.summary[field])),
        ]),
      ),
    };
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const configArg = args.find((arg) => !arg.startsWith("--"));
  const onlyArg = args.find((arg) => arg.startsWith("--only="))?.slice("--only=".length);
  const outputArg = args.find((arg) => arg.startsWith("--output="))?.slice("--output=".length);
  const configPath = path.resolve(root, configArg ?? "benchmarks/golden-set.json");
  const config = await withDiscoveredVideos(
    JSON.parse(await readFile(configPath, "utf8")) as BenchmarkConfig,
  );
  const selected = onlyArg
    ? config.videos.filter((video) => video.id === onlyArg || video.provider === onlyArg || video.topic === onlyArg)
    : config.videos;
  if (!selected.length) throw new Error(`No benchmark videos matched --only=${onlyArg}`);

  const outputRoot = path.resolve(root, outputArg ?? "video_analysis/golden");
  await mkdir(outputRoot, { recursive: true });
  console.log(`Video benchmark: ${selected.length} video(s)`);
  console.log(`Output: ${outputRoot}`);

  const videos: VideoReport[] = [];
  for (const video of selected) {
    videos.push(await analyzeVideo(video, config, outputRoot));
  }
  const selectedIds = new Set(videos.map((video) => video.id));
  const pairs = (config.pairs ?? []).filter(
    (pair) => selectedIds.has(pair.chalk) && selectedIds.has(pair.reference),
  );
  const report = {
    version: 1,
    generatedAt: new Date().toISOString(),
    configPath,
    analysis: config.analysis,
    providers: {
      chalk: averageVideoSummaries(
        videos.filter((video) => video.provider === "chalk" && video.benchmarkRole !== "quarantine"),
      ),
      reference: averageVideoSummaries(
        videos.filter(
          (video) => video.provider === "reference" && video.benchmarkRole !== "quarantine",
        ),
      ),
    },
    quarantined: videos
      .filter((video) => video.benchmarkRole === "quarantine")
      .map((video) => ({ id: video.id, label: video.label, sourcePath: video.sourcePath })),
    pairs: pairComparisons(pairs, videos),
    videos,
  };
  const reportPath = path.join(outputRoot, "report.json");
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`Report: ${reportPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
