import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  cleanFailedRenderScratch,
  FAILED_RENDER_SCRATCH_DIRECTORIES,
} from "../worker/workerScratch";

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

test("failed render cleanup removes every scratch layout and preserves resume checkpoints", async () => {
  const outputDir = await mkdtemp(path.join(os.tmpdir(), "chalk-worker-scratch-"));
  try {
    for (const directory of FAILED_RENDER_SCRATCH_DIRECTORIES) {
      const target = path.join(outputDir, directory, "nested");
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, "scratch.bin"), "scratch");
    }
    const checkpoints = [
      "storyboard.json",
      "narration.wav",
      "narration-timing.json",
      "timings.json",
    ];
    for (const checkpoint of checkpoints) {
      await writeFile(path.join(outputDir, checkpoint), checkpoint);
    }

    await cleanFailedRenderScratch(outputDir);
    // Repeating cleanup also proves missing directories are harmless.
    await cleanFailedRenderScratch(outputDir);

    for (const directory of FAILED_RENDER_SCRATCH_DIRECTORIES) {
      assert.equal(await exists(path.join(outputDir, directory)), false);
    }
    for (const checkpoint of checkpoints) {
      assert.equal(await exists(path.join(outputDir, checkpoint)), true);
    }
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
