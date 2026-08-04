import { rm } from "node:fs/promises";
import path from "node:path";

// Renderer-only scratch. Checkpoints such as storyboard.json, narration audio,
// and timing metadata live directly under outputDir and intentionally survive
// a failed job so Resume can reuse them.
export const FAILED_RENDER_SCRATCH_DIRECTORIES = [
  "frames",
  "hls",
  "prefix-hls",
  // Compatibility with the first progressive renderer layout and with a
  // consolidated prefix scratch root during rolling worker upgrades.
  "prefix-frames",
  "prefix",
] as const;

export async function cleanFailedRenderScratch(outputDir: string): Promise<void> {
  await Promise.all(
    FAILED_RENDER_SCRATCH_DIRECTORIES.map((directory) =>
      rm(path.join(outputDir, directory), { recursive: true, force: true }),
    ),
  );
}
