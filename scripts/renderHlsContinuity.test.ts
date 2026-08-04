import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { compileVideo } from "../shared/layout";
import { validateStoryboard } from "../shared/storyboard";
import { renderHlsPrefix, renderVideo } from "../worker/render";

const mediaToolsAvailable =
  spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("ffprobe", ["-version"], { stdio: "ignore" }).status === 0;

function toneWav(durationSeconds: number, sampleRate = 24_000): Buffer {
  const sampleCount = Math.round(durationSeconds * sampleRate);
  const dataBytes = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataBytes, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    wav.writeInt16LE(
      Math.round(Math.sin((sample / sampleRate) * Math.PI * 2 * 220) * 3_000),
      44 + sample * 2,
    );
  }
  return wav;
}

function packetWindow(filePath: string, stream: "v:0" | "a:0"): { start: number; end: number } {
  const result = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      stream,
      "-show_entries",
      "packet=pts_time,duration_time",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const packets = (
    JSON.parse(result.stdout) as {
      packets?: Array<{ pts_time?: string; duration_time?: string }>;
    }
  ).packets;
  assert.ok(packets?.length, `${stream} packets missing from ${filePath}`);
  const starts = packets
    .map((packet) => Number(packet.pts_time))
    .filter((value) => Number.isFinite(value));
  const ends = packets
    .map((packet) => Number(packet.pts_time) + Number(packet.duration_time ?? 0))
    .filter((value) => Number.isFinite(value));
  return { start: Math.min(...starts), end: Math.max(...ends) };
}

test(
  "FFmpeg prefix and tail segments preserve continuous absolute A/V timestamps",
  { skip: !mediaToolsAvailable, timeout: 120_000 },
  async () => {
    const outputDir = await mkdtemp(path.join(os.tmpdir(), "chalk-hls-continuity-"));
    try {
      const audioPath = path.join(outputDir, "narration.wav");
      await writeFile(audioPath, toneWav(8));
      const storyboard = validateStoryboard({
        title: "Continuity",
        durationSeconds: 20,
        scenes: [
          {
            id: "scene_1",
            title: "ONE CONTINUOUS IDEA",
            composition: "flow",
            beats: [
              {
                id: "beat_1",
                narration: "The first half appears.",
                visual: {
                  type: "asset",
                  assetKey: "idea",
                  label: "FIRST",
                  shape: "square",
                  position: "left",
                },
                elements: [
                  {
                    id: "el_first",
                    type: "text",
                    text: "FIRST",
                    x: 240,
                    y: 280,
                    fontSize: 48,
                    revealStep: 0,
                  },
                ],
              },
              {
                id: "beat_2",
                narration: "Then the second half follows.",
                visual: {
                  type: "asset",
                  assetKey: "result",
                  label: "SECOND",
                  shape: "square",
                  position: "right",
                },
                elements: [
                  {
                    id: "el_second",
                    type: "text",
                    text: "SECOND",
                    x: 780,
                    y: 280,
                    fontSize: 48,
                    revealStep: 0,
                  },
                ],
              },
            ],
          },
        ],
      });
      const compiled = compileVideo(
        storyboard,
        [
          { markName: "beat_1", timeSeconds: 0 },
          { markName: "beat_2", timeSeconds: 4 },
        ],
        8,
        { width: 640, height: 360, fps: 4 },
        { tolerateLayoutErrors: true },
      );

      const segmentPaths: string[] = [];
      const capturedSegmentOrder: number[] = [];
      const capturedSegmentCounts = new Map<number, number>();
      const capturedSegmentsDirectory = path.join(outputDir, "captured-segments");
      await mkdir(capturedSegmentsDirectory);
      const captureSegment = async (segmentPath: string, index: number): Promise<void> => {
        capturedSegmentOrder.push(index);
        capturedSegmentCounts.set(index, (capturedSegmentCounts.get(index) ?? 0) + 1);
        const capturedPath = path.join(capturedSegmentsDirectory, `seg_${index}.ts`);
        await copyFile(segmentPath, capturedPath);
        segmentPaths[index] = capturedPath;
      };

      const firstCommitted = await renderHlsPrefix(compiled, audioPath, outputDir, {
        segmentSeconds: 2,
        maxSegments: 1,
        onSegment: captureSegment,
      });
      assert.equal(firstCommitted, 1);
      const cacheDirectory = path.join(outputDir, "frames", "cache");
      const firstPrefixCacheFiles = (await readdir(cacheDirectory)).filter((file) =>
        file.endsWith(".png"),
      );
      assert.ok(firstPrefixCacheFiles.length > 0);
      const firstPrefixCache = new Map(
        await Promise.all(
          firstPrefixCacheFiles.map(async (file) => {
            const filePath = path.join(cacheDirectory, file);
            return [
              file,
              {
                bytes: await readFile(filePath),
                modified: (await stat(filePath)).mtimeMs,
              },
            ] as const;
          }),
        ),
      );
      const normalizedAudioPath = path.join(outputDir, "normalized-narration.wav");
      const normalizedAfterFirstPrefix = await stat(normalizedAudioPath);

      const committed = await renderHlsPrefix(compiled, audioPath, outputDir, {
        segmentSeconds: 2,
        startSegment: firstCommitted,
        maxSegments: 2,
        onSegment: captureSegment,
      });
      assert.equal(committed, 2);
      assert.equal(
        (await stat(normalizedAudioPath)).mtimeMs,
        normalizedAfterFirstPrefix.mtimeMs,
        "prefix extension renormalized narration",
      );
      for (const [file, snapshot] of firstPrefixCache) {
        const filePath = path.join(cacheDirectory, file);
        assert.equal(
          (await stat(filePath)).mtimeMs,
          snapshot.modified,
          `${file} was rerasterized during prefix extension`,
        );
        assert.deepEqual(
          await readFile(filePath),
          snapshot.bytes,
          `${file} changed during prefix extension`,
        );
      }

      const extendedPrefixCacheFiles = (await readdir(cacheDirectory)).filter((file) =>
        file.endsWith(".png"),
      );
      const extendedPrefixCache = new Map(
        await Promise.all(
          extendedPrefixCacheFiles.map(async (file) => {
            const filePath = path.join(cacheDirectory, file);
            return [
              file,
              {
                bytes: await readFile(filePath),
                modified: (await stat(filePath)).mtimeMs,
              },
            ] as const;
          }),
        ),
      );
      const twiceExtended = await renderHlsPrefix(compiled, audioPath, outputDir, {
        segmentSeconds: 2,
        startSegment: committed,
        maxSegments: 3,
        onSegment: captureSegment,
      });
      assert.equal(twiceExtended, 3);
      const normalizedBeforeFinal = await stat(normalizedAudioPath);
      await renderVideo(compiled, audioPath, outputDir, undefined, {
        segmentSeconds: 2,
        startSegment: twiceExtended,
        onSegment: captureSegment,
      });
      assert.equal((await stat(normalizedAudioPath)).mtimeMs, normalizedBeforeFinal.mtimeMs);
      for (const [file, snapshot] of extendedPrefixCache) {
        const filePath = path.join(cacheDirectory, file);
        assert.equal((await stat(filePath)).mtimeMs, snapshot.modified, `${file} was rerasterized`);
        assert.deepEqual(await readFile(filePath), snapshot.bytes, `${file} cache bytes changed`);
      }
      assert.equal(segmentPaths.length, 4);
      assert.ok(segmentPaths.every(Boolean));
      assert.deepEqual(capturedSegmentOrder, [0, 1, 2, 3]);
      assert.deepEqual(
        [...capturedSegmentCounts.entries()],
        [
          [0, 1],
          [1, 1],
          [2, 1],
          [3, 1],
        ],
        "rolling append ranges emitted a duplicate segment or left a gap",
      );

      const videoWindows = segmentPaths.map((segment) => packetWindow(segment, "v:0"));
      const audioWindows = segmentPaths.map((segment) => packetWindow(segment, "a:0"));
      for (let index = 0; index < segmentPaths.length; index += 1) {
        const expectedStart = index * 2;
        if (index > 0) {
          assert.ok(
            Math.abs(videoWindows[index].start - expectedStart) <= 0.1,
            `segment ${index} video starts at ${videoWindows[index].start}, expected ${expectedStart}`,
          );
          assert.ok(
            Math.abs(audioWindows[index].start - expectedStart) <= 0.1,
            `segment ${index} audio starts at ${audioWindows[index].start}, expected ${expectedStart}`,
          );
        }
        assert.ok(Math.abs(videoWindows[index].start - audioWindows[index].start) <= 0.15);
        if (index === 0) continue;
        const videoBoundary = videoWindows[index].start - videoWindows[index - 1].end;
        const audioBoundary = audioWindows[index].start - audioWindows[index - 1].end;
        assert.ok(videoBoundary <= 0.1 && videoBoundary >= -0.6);
        assert.ok(audioBoundary <= 0.1 && audioBoundary >= -0.6);
      }
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  },
);
