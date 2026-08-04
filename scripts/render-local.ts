import "../worker/env";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runVideoPipeline } from "../worker/pipeline";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

/**
 * `--hls` wires the segment callbacks the product path uses.
 *
 * Without it `onSegment` is undefined, the pipeline encodes no segments at all,
 * and the progressive-streaming path never runs — so the milestones that matter
 * for live playback (`first_hls_segment_published` above all) are never recorded
 * locally. Time-to-first-frame was therefore only ever measurable in production.
 * This does not change the finished MP4; it just also writes the segments and
 * the milestones to `timings.json`.
 */
const argv = process.argv.slice(2);
const hls = argv.includes("--hls");
const prompt =
  argv.filter((arg) => arg !== "--hls").join(" ").trim() ||
  "Explain how a deterministic explainer video compiler turns a prompt into synced visuals";
const slug = new Date().toISOString().replace(/[:.]/g, "-");
const outputDir = path.join(root, "outputs", `local-${slug}`);

console.log(`Prompt: ${prompt}`);
console.log(`Output directory: ${outputDir}`);
if (hls) console.log("Live HLS: on (segments + streaming milestones)");

const startedAt = Date.now();
const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1);
const segments: { index: number; at: number; durationSeconds: number }[] = [];

const result = await runVideoPipeline({
  prompt,
  outputDir,
  onProgress(progress) {
    const pct = Math.round(progress.progress * 100);
    console.log(`[${elapsed()}s] [${pct}%] ${progress.stage}: ${progress.message}`);
  },
  ...(hls
    ? {
        async onSegment(segmentPath: string, index: number, durationSeconds: number) {
          const at = (Date.now() - startedAt) / 1000;
          segments.push({ index, at, durationSeconds });
          const playable = segments.reduce((sum, s) => sum + s.durationSeconds, 0);
          console.log(
            `[${at.toFixed(1)}s] SEGMENT ${index} (+${durationSeconds.toFixed(1)}s, ` +
              `${playable.toFixed(1)}s playable) ${path.basename(segmentPath)}`,
          );
        },
        async onSegmentsComplete() {
          console.log(`[${elapsed()}s] all segments published`);
        },
      }
    : {}),
});

const totalSeconds = (Date.now() - startedAt) / 1000;
console.log("\nDone");
console.log(`Video: ${result.outputPath}`);
console.log(`Planner: ${result.plannerSource}`);
console.log(`Audio: ${result.audioSource}`);
console.log(`Duration: ${result.durationSeconds.toFixed(2)}s`);
console.log(`Wall clock: ${totalSeconds.toFixed(1)}s (${(totalSeconds / result.durationSeconds).toFixed(1)}x realtime)`);

if (hls && segments.length) {
  // The number that decides whether live playback is possible: generation must
  // finish before playback drains the buffer, i.e. total <= start + duration.
  const first = segments[0];
  const latestStartWithoutStall = totalSeconds - result.durationSeconds;
  console.log(`\nFirst segment at ${first.at.toFixed(1)}s`);
  console.log(
    `Earliest stall-free start: ${Math.max(0, latestStartWithoutStall).toFixed(1)}s ` +
      `(playback must not begin before generation is this far ahead)`,
  );
  console.log(
    latestStartWithoutStall <= first.at
      ? "  -> generation outpaces playback: streaming from the first segment is safe"
      : `  -> starting at ${first.at.toFixed(1)}s WILL stall; generation is too slow by ` +
          `${(latestStartWithoutStall - first.at).toFixed(1)}s`,
  );
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    path.join(outputDir, "segment-timeline.json"),
    `${JSON.stringify({ totalSeconds, durationSeconds: result.durationSeconds, segments }, null, 2)}\n`,
    "utf8",
  );
}
