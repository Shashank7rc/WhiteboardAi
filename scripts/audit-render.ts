/**
 * Audit a finished render.
 *
 * Answers the two questions that actually matter after a generation: is the
 * diagram GRAMMAR being used (groups, bullets, tones, labelled connectors), and
 * does each scene FILL the frame? Both were previously checked by hand with
 * throwaway one-liners, which is how a scene shipped at 8% ink coverage without
 * anyone noticing.
 *
 * Fill is measured exactly the way the renderer measures it — same fit transform,
 * same ink coverage — so the numbers here are the ones the frame will show.
 *
 *   npm run audit:render                      # most recent outputs/local-*
 *   npm run audit:render -- outputs/local-…   # a specific run
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sceneFitTokens } from "../shared/designTokens";
import {
  sceneFitScale,
  sceneFitTarget,
  sceneInkCoverage,
  sceneMaxIconPx,
  sceneMinTextPx,
  visualSceneBounds,
} from "../shared/geometry";
import type { Storyboard, VisualElement } from "../shared/storyboard";

type Diagnostic = { severity: string; code: string; message: string; sceneId?: string };

const RENDER = { width: 1920, height: 1080 };

function latestRun(): string {
  const runs = readdirSync("outputs")
    .filter((name) => name.startsWith("local-"))
    .sort();
  if (!runs.length) throw new Error("no outputs/local-* runs found");
  return join("outputs", runs[runs.length - 1]);
}

function readJson<T>(dir: string, name: string): T | null {
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8")) as T;
  } catch {
    return null;
  }
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

const dir = process.argv[2] ?? latestRun();
const storyboard = readJson<Storyboard>(dir, "storyboard.json");
if (!storyboard) throw new Error(`no storyboard.json in ${dir}`);
const diagnostics = readJson<Diagnostic[]>(dir, "layout-diagnostics.json") ?? [];
const reductions = readJson<unknown[]>(dir, "scene-reductions.json");

console.log(`\n${dir}\n${"=".repeat(dir.length)}`);

// --- Diagram grammar -------------------------------------------------------
// Phase 1 added groups, bullets, tones, connector chips and margin notes. All of
// them are OPTIONAL for the designer, so counting them is the only way to know
// whether the prompt is landing or the model is ignoring it.
const grammar = { groups: 0, bullets: 0, tone: 0, chips: 0, notes: 0, elements: 0 };
for (const scene of storyboard.scenes) {
  for (const beat of scene.beats) {
    for (const element of beat.elements ?? []) {
      grammar.elements += 1;
      if (element.layoutRole === "container") grammar.groups += 1;
      if (element.type === "bullets") grammar.bullets += 1;
      if (element.tone) grammar.tone += 1;
      if (element.pill) grammar.chips += 1;
      if (element.id.endsWith("_n")) grammar.notes += 1;
    }
  }
}
console.log(`\nGRAMMAR  ${storyboard.scenes.length} scenes, ${grammar.elements} elements`);
console.log(
  `  groups ${grammar.groups}   bullets ${grammar.bullets}   toned ${grammar.tone}` +
    `   connector chips ${grammar.chips}   margin notes ${grammar.notes}`,
);
for (const [name, count] of [["groups", grammar.groups], ["bullets", grammar.bullets]] as const) {
  if (count === 0) console.log(`  ! ${name} never fired — the designer is ignoring that part of the grammar`);
}

// --- Frame fill ------------------------------------------------------------
// The failure mode is a PORTRAIT composition: the fit takes min(fitX, fitY), so a
// full-height box pins the scale to 1.0 and the width is dead however few objects
// are on the board.
const target = sceneFitTarget(RENDER.width, RENDER.height);
console.log(`\nFILL     board ${Math.round(target.width)}x${Math.round(target.height)}`);
const thin: string[] = [];
for (const scene of storyboard.scenes) {
  const elements: VisualElement[] = scene.beats.flatMap((beat) => beat.elements ?? []);
  const bounds = visualSceneBounds(elements);
  if (!bounds) continue;
  const scale = sceneFitScale(bounds, target, RENDER.height, sceneMaxIconPx(elements), sceneMinTextPx(elements));
  const width = (bounds.width * scale) / target.width;
  const height = (bounds.height * scale) / target.height;
  const ink = sceneInkCoverage(elements, target, scale);
  const flag = ink < sceneFitTokens.minimumInkCoverage ? " SPARSE" : "";
  if (flag) thin.push(scene.id);
  console.log(
    `  ${scene.id.padEnd(9)} ${String(elements.length).padStart(3)} els  ` +
      `zoom ${scale.toFixed(2)}x  fills ${pct(width).padStart(4)} w / ${pct(height).padStart(4)} h  ` +
      `ink ${pct(ink).padStart(4)}${flag}`,
  );
}

// --- Diagnostics -----------------------------------------------------------
console.log(`\nDIAGNOSTICS`);
const counts = new Map<string, number>();
for (const diagnostic of diagnostics) counts.set(diagnostic.code, (counts.get(diagnostic.code) ?? 0) + 1);
if (!counts.size) console.log("  none");
for (const [code, count] of [...counts].sort((a, b) => b[1] - a[1])) {
  const severity = diagnostics.find((d) => d.code === code)?.severity ?? "";
  console.log(`  ${severity.padEnd(7)} ${code} x${count}`);
}

const fatal = diagnostics.filter((d) => d.severity === "error");
console.log(`\n  fatal: ${fatal.length ? fatal.map((d) => `${d.sceneId}:${d.code}`).join(", ") : "none"}`);
console.log(
  `  scenes reduced to fit: ${reductions ? `${reductions.length} (see scene-reductions.json)` : "none"}`,
);
if (thin.length) {
  console.log(
    `  ${thin.length}/${storyboard.scenes.length} scenes below the ${pct(sceneFitTokens.minimumInkCoverage)} ` +
      `ink floor: ${thin.join(", ")}`,
  );
}
console.log("");
