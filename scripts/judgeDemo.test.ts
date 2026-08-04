import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

import {
  JUDGE_DEMOS,
  JUDGE_EVIDENCE,
  JUDGE_PIPELINE_STEPS,
  WATER_CYCLE_TRANSCRIPT,
} from "../components/whiteboard/judge-demo-data";

type UnknownRecord = Record<string, unknown>;

function records(value: unknown): UnknownRecord[] {
  assert.ok(Array.isArray(value));
  assert.ok(value.length > 0);
  assert.ok(value.every((item) => typeof item === "object" && item !== null));
  return value as UnknownRecord[];
}

function stringField(record: UnknownRecord, field: string): string {
  const value = record[field];
  if (typeof value !== "string") {
    assert.fail(`Expected ${field} to be a string`);
  }
  assert.ok(value.length > 0, `Expected ${field} not to be empty`);
  return value;
}

function stringsWithin(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsWithin);
  if (value && typeof value === "object") {
    return Object.values(value as UnknownRecord).flatMap(stringsWithin);
  }
  return [];
}

test("curated showcase demos are unique and feature the generated water-cycle lesson", () => {
  const demos = records(JUDGE_DEMOS);
  const ids = demos.map((demo) => stringField(demo, "id"));
  const prompts = demos.map((demo) => stringField(demo, "prompt"));

  assert.equal(new Set(ids).size, ids.length);
  assert.equal(new Set(prompts).size, prompts.length);

  const featuredCopy = stringsWithin(demos[0]).join(" ");
  assert.match(featuredCopy, /water cycle/i);
  assert.match(featuredCopy, /\/landing\/water-cycle\.mp4/);
  assert.match(featuredCopy, /\/landing\/water-cycle-poster\.png/);
  assert.match(featuredCopy, /\/landing\/water-cycle\.vtt/);
});

test("every curated public media reference exists and is non-empty", async () => {
  const assetPaths = stringsWithin(JUDGE_DEMOS).filter((value) =>
    /^\/(?:[^?#]+)\.(?:mp4|vtt|png|jpe?g|webp)(?:[?#].*)?$/i.test(value),
  );

  assert.ok(assetPaths.length >= 3);
  for (const assetPath of new Set(assetPaths)) {
    const relativePath = assetPath.replace(/[?#].*$/, "").replace(/^\/+/, "");
    const fullPath = path.join(process.cwd(), "public", ...relativePath.split("/"));
    const metadata = await stat(fullPath);
    assert.ok(metadata.isFile(), `${assetPath} must resolve to a file`);
    assert.ok(metadata.size > 0, `${assetPath} must not be empty`);

    if (assetPath.endsWith(".vtt")) {
      assert.match(await readFile(fullPath, "utf8"), /^WEBVTT\b/);
    }
  }
});

test("showcase evidence, architecture, and transcript remain substantive and neutral", () => {
  assert.ok(records(JUDGE_PIPELINE_STEPS).length >= 3);
  assert.ok(records(JUDGE_EVIDENCE).length >= 3);
  assert.ok(records(WATER_CYCLE_TRANSCRIPT).length >= 3);

  const publicCopy = stringsWithin([JUDGE_DEMOS, JUDGE_PIPELINE_STEPS, JUDGE_EVIDENCE]).join(" ");
  assert.doesNotMatch(
    publicCopy,
    /usually ready|\b2\s*(?:-|to)\s*3\s*(?:minutes?|mins?)\b|\bjudge\b|AI credits|no credits/i,
  );
});
