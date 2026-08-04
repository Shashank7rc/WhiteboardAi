import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../shared/loadDotenv";
import { assetCatalog, assetKeys, type KnownAssetKey } from "../shared/assetCatalog";
import {
  entryPack,
  findLibraryIcon,
  iconLibraryEntries,
  iconLibraryRoot,
  normalizeConcept,
  reloadIconLibrary,
  removeLibraryEntry,
  writeLibraryEntry,
} from "../shared/iconLibrary";
import {
  DEFAULT_DEDUP_THRESHOLD,
  candidateFromEntry,
  planIconDedup,
  type DedupCandidate,
} from "../shared/iconDedup";
import { OPENMOJI_RETIREMENT_COVERAGE } from "../shared/openMojiRetirement";
import { numericArg } from "../shared/numericArg";
import { libraryIndexVectors, reloadLibraryIndex, writeLibraryIndex } from "../shared/iconLibraryEmbeddings";
import { embeddingsAvailable, embedTexts, EMBED_DIM } from "../worker/embeddings";
import { DEFAULT_STYLE_PACK, isStylePackId, stylePack, stylePackIds, type StylePackId } from "../shared/stylePacks";
import { ensureLibraryIcon, loadStyleAnchors, styleContractPrompt } from "../worker/iconLibraryGen";
import { generateImage, imageGenAvailable } from "../worker/imageGen";

/**
 * Build the house icon library (style-locked whiteboard doodle icons).
 *
 *   npx tsx scripts/generate-icon-library.ts --anchors
 *       Generate 3 candidates for each archetype concept into
 *       assets/generated/icon-library/anchor-candidates/. Hand-pick the best,
 *       copy them into assets/generated/icon-library/anchors/ — they become the
 *       style references locked into every later generation.
 *
 *   npx tsx scripts/generate-icon-library.ts
 *       Generate an icon for every curated asset-catalog concept (skips ones
 *       already in the manifest), then rebuild the embedding index.
 *
 *   npx tsx scripts/generate-icon-library.ts --concepts "rocket,piggy bank"
 *   npx tsx scripts/generate-icon-library.ts --file concepts.txt
 *   npx tsx scripts/generate-icon-library.ts --index-only
 *
 *   npx tsx scripts/generate-icon-library.ts --openmoji
 *       Generate a house-style icon for EVERY meaningful OpenMoji concept
 *       (~2,200 after dropping flags, skin-tone variants and duplicates), so the
 *       library can fully replace OpenMoji. Resumable: already-covered concepts
 *       are skipped, so rerun the same command after any interruption.
 *
 *   npx tsx scripts/generate-icon-library.ts --pack systems --concepts "load balancer,message queue"
 *       Generate into the flat-technical pack instead of the hand-drawn one.
 *       Coverage is tracked per pack, so this never reuses a doodle icon.
 *
 *   npx tsx scripts/generate-icon-library.ts --coverage
 *       Report how much of each concept source the library covers, per pack.
 *       Read-only — this is the number that decides when OpenMoji can retire.
 *
 *   npx tsx scripts/generate-icon-library.ts --dedup [--apply]
 *       Find near-identical icons and fold each group into one entry. Prints the
 *       plan and changes NOTHING unless --apply is passed.
 *
 *   npx tsx scripts/generate-icon-library.ts --openmoji --budget 25
 *       Generate until roughly $25 of image generations have been spent, then
 *       stop. Resumable — rerun to continue where it left off.
 *
 * Flags: --limit N   --concurrency N (default 2)   --skip-vision-qa   --dry-run
 *        --budget USD (estimated spend cap for this run)
 *        --threshold N (dedup similarity, default 0.94)   --apply
 *        --pack doodle|systems (default doodle)
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// Rough per-icon cost: one image generation plus one vision-QA call. This is an
// ESTIMATE used only to turn a budget into a count — override it with the rate
// you are actually billed.
const COST_PER_ICON_USD = Number(process.env.ICON_COST_PER_ICON ?? 0.04) || 0.04;

type Args = {
  anchors: boolean;
  dedup: boolean;
  apply: boolean;
  threshold: number;
  coverage: boolean;
  budgetUsd: number;
  dryRun: boolean;
  indexOnly: boolean;
  openmoji: boolean;
  skipVisionQa: boolean;
  limit: number;
  concurrency: number;
  concurrencyExplicit?: boolean;
  concepts: string[];
  pack: StylePackId;
};

function parseArgs(argv: string[]): Args {
  const args: Args = { anchors: false, dedup: false, apply: false, threshold: DEFAULT_DEDUP_THRESHOLD, coverage: false, budgetUsd: Infinity, dryRun: false, indexOnly: false, openmoji: false, skipVisionQa: false, limit: Infinity, concurrency: 2, concepts: [], pack: DEFAULT_STYLE_PACK };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--anchors") args.anchors = true;
    else if (arg === "--dedup") args.dedup = true;
    else if (arg === "--coverage") args.coverage = true;
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--budget") args.budgetUsd = numericArg(argv[++i], Infinity);
    else if (arg === "--threshold") args.threshold = numericArg(argv[++i], DEFAULT_DEDUP_THRESHOLD);
    else if (arg === "--openmoji") args.openmoji = true;
    else if (arg === "--index-only") args.indexOnly = true;
    else if (arg === "--skip-vision-qa") args.skipVisionQa = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--limit") args.limit = numericArg(argv[++i], Infinity);
    else if (arg === "--pack") {
      const value = String(argv[++i] ?? "");
      if (!isStylePackId(value)) throw new Error(`--pack must be one of: ${stylePackIds.join(", ")}`);
      args.pack = value;
    }
    else if (arg === "--concurrency") {
      args.concurrency = Math.max(1, Number(argv[++i] ?? 2) || 2);
      args.concurrencyExplicit = true;
    }
    else if (arg === "--concepts") {
      args.concepts.push(...String(argv[++i] ?? "").split(",").map((c) => c.trim()).filter(Boolean));
    } else if (arg === "--file") {
      const file = String(argv[++i] ?? "");
      args.concepts.push(
        ...readFileSync(path.resolve(root, file), "utf8")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line && !line.startsWith("#")),
      );
    }
  }
  return args;
}

type Concept = { concept: string; label: string; synonyms: string[] };

function catalogConcepts(): Concept[] {
  return assetKeys.map((key: KnownAssetKey) => ({
    concept: key,
    label: assetCatalog[key].label,
    synonyms: assetCatalog[key].tags,
  }));
}

type OpenMojiSearchIndex = {
  entries: { hexcode: string; label: string; concepts: string[]; group: string; subgroup: string }[];
};

// Concepts that can NEVER pass the icon QA (or make no sense as doodles), so
// generating them only burns money: anything flag-like (state/regional flags
// hide outside the unicode flags group), text-bearing symbols (blood-type and
// UI buttons, keycaps, ordinal medals), and the 24 "N o'clock" clock faces.
const DOOMED_LABEL = /\bflags?\b|\bbutton\b|\bkeycap\b|o.clock\b|(1st|2nd|3rd) place|\bsymbol for\b/i;

/**
 * Every meaningful OpenMoji concept: drop flags, skin-tone components and
 * text-doomed symbols (no value in a whiteboard explainer), dedupe by
 * normalized label, keep the OpenMoji concept keywords as synonyms so search
 * coverage carries over.
 */
function openMojiConcepts(): Concept[] {
  const indexPath = path.join(root, "assets", "vendor", "openmoji", "search-index.json");
  const index = JSON.parse(readFileSync(indexPath, "utf8")) as OpenMojiSearchIndex;
  const out: Concept[] = [];
  const seen = new Set<string>();
  for (const entry of index.entries) {
    if (entry.group === "flags" || entry.group === "component") continue;
    if (/skin tone/i.test(entry.label)) continue;
    if (DOOMED_LABEL.test(entry.label)) continue;
    const key = normalizeConcept(entry.label);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const taxonomy = new Set([normalizeConcept(entry.group), normalizeConcept(entry.subgroup)]);
    const synonyms = entry.concepts
      .map(normalizeConcept)
      .filter((c) => c && c !== key && !taxonomy.has(c))
      .slice(0, 8);
    out.push({ concept: entry.label, label: entry.label, synonyms });
  }
  out.sort((a, b) => a.label.localeCompare(b.label));
  return out;
}

// Archetype concepts for the golden anchor set — a spread of shapes (object,
// creature, building, device, symbol) so the style locks across categories.
const ANCHOR_CONCEPTS = [
  "light bulb",
  "rocket",
  "bank building",
  "padlock",
  "brain",
  "robot",
  "magnifying glass",
  "piggy bank",
  "gear",
  "trophy",
  "hourglass",
  "shield",
];

async function generateAnchorCandidates(pack: StylePackId): Promise<void> {
  if (!imageGenAvailable()) {
    throw new Error("Google credentials are required (GOOGLE_CLOUD_PROJECT + GOOGLE_APPLICATION_CREDENTIALS).");
  }
  const outDir = path.join(iconLibraryRoot, `anchor-candidates-${pack}`);
  mkdirSync(outDir, { recursive: true });
  for (const concept of ANCHOR_CONCEPTS) {
    for (let variant = 1; variant <= 3; variant += 1) {
      const file = path.join(outDir, `${normalizeConcept(concept).replace(/\s+/g, "-")}_${variant}.png`);
      if (existsSync(file)) {
        console.log(`anchor ${path.basename(file)}: exists, skipping`);
        continue;
      }
      try {
        const png = await generateImage({ prompt: styleContractPrompt(concept, undefined, pack) });
        writeFileSync(file, png);
        console.log(`anchor ${path.basename(file)}: written`);
      } catch (error) {
        console.warn(`anchor ${path.basename(file)}: failed — ${String(error)}`);
      }
    }
  }
  console.log(`\nAnchor candidates in ${outDir}`);
  console.log(`Pick the best (aim for 10-15 across different concepts) and COPY them into:`);
  console.log(`  ${path.join(iconLibraryRoot, stylePack(pack).anchorsDir)}`);
  console.log(`Those become the style references for every subsequent generation.`);
}

async function rebuildIndex(): Promise<void> {
  reloadIconLibrary();
  const entries = iconLibraryEntries();
  if (!entries.length) {
    console.log("Index: library is empty — nothing to index.");
    return;
  }
  if (!embeddingsAvailable()) {
    console.warn("Index: embeddings unavailable (no Google credentials) — direct concept matching still works.");
    return;
  }
  const docs = entries.map((entry) => [entry.label, entry.concept, ...entry.synonyms].filter(Boolean).join(". "));
  console.log(`Index: embedding ${docs.length} library entries...`);
  const vectors = await embedTexts(docs, "RETRIEVAL_DOCUMENT", (done, total) => {
    console.log(`Index: ${done}/${total}`);
  });
  writeLibraryIndex(
    EMBED_DIM,
    entries.map((entry) => ({ id: entry.id, label: entry.label, svgPath: entry.svgPath })),
    vectors,
  );
  console.log(`Index: wrote ${entries.length} vectors.`);
}

/**
 * Report library coverage per pack, against every concept source the resolver
 * can be asked for. This is the number that decides whether OpenMoji can be
 * retired: while it is low, dropping the fallback would leave blank icons.
 */
function reportCoverage(): void {
  reloadIconLibrary();
  const entries = iconLibraryEntries();
  const byPack = new Map<StylePackId, number>();
  for (const entry of entries) {
    const pack = entryPack(entry);
    byPack.set(pack, (byPack.get(pack) ?? 0) + 1);
  }

  console.log(`Icon library: ${entries.length} icons`);
  for (const pack of stylePackIds) {
    console.log(`  pack "${pack}": ${byPack.get(pack) ?? 0}`);
  }

  const openMoji = openMojiConcepts();
  const sources: { name: string; concepts: Concept[] }[] = [
    { name: "curated asset catalog", concepts: catalogConcepts() },
    { name: "OpenMoji concepts", concepts: openMoji },
  ];
  for (const pack of stylePackIds) {
    console.log(`\nCoverage for pack "${pack}":`);
    for (const source of sources) {
      const covered = source.concepts.filter((c) => findLibraryIcon(c.concept, c.label, pack)).length;
      const total = source.concepts.length;
      const percent = total ? ((covered / total) * 100).toFixed(1) : "0.0";
      console.log(`  ${source.name.padEnd(24)} ${String(covered).padStart(5)}/${total}  (${percent}%)`);
    }
  }

  const covered = openMoji.filter((c) => findLibraryIcon(c.concept, c.label)).length;
  const ratio = openMoji.length ? covered / openMoji.length : 0;
  console.log(
    `\nOpenMoji fallback: ${ratio >= OPENMOJI_RETIREMENT_COVERAGE ? "READY TO RETIRE" : "still required"} ` +
      `(${(ratio * 100).toFixed(1)}% of ${openMoji.length} concepts covered; ` +
      `retirement threshold ${(OPENMOJI_RETIREMENT_COVERAGE * 100).toFixed(0)}%).`,
  );
  if (ratio < OPENMOJI_RETIREMENT_COVERAGE) {
    console.log(`  Remaining: ${openMoji.length - covered} concepts. Generate with --openmoji.`);
  }
}

/**
 * Fold near-identical icons together. Dry-run by default: this deletes library
 * entries, so it prints the whole plan and waits to be told to apply it.
 */
async function dedupLibrary(threshold: number, apply: boolean): Promise<void> {
  reloadIconLibrary();
  reloadLibraryIndex();
  const index = libraryIndexVectors();
  if (!index) {
    console.error("Dedup needs the embedding index. Run with --index-only first.");
    process.exitCode = 1;
    return;
  }

  const entries = new Map(iconLibraryEntries().map((entry) => [entry.id, entry]));
  const candidates: DedupCandidate[] = [];
  index.entries.forEach((meta, i) => {
    const entry = entries.get(meta.id);
    if (!entry) return; // indexed but since removed
    candidates.push(candidateFromEntry(entry, index.vectors.subarray(i * index.dim, (i + 1) * index.dim)));
  });

  // The index is built by a separate step, so it can lag the manifest. Dedup
  // that silently examines half the library is worse than none.
  if (candidates.length < entries.size) {
    console.warn(
      `WARNING: the embedding index covers ${candidates.length} of ${entries.size} icons — ` +
        `${entries.size - candidates.length} were added since it was last built and are NOT being ` +
        `checked. Run --index-only first for a complete pass.
`,
    );
  }

  const clusters = planIconDedup(candidates, threshold);
  if (!clusters.length) {
    console.log(`Dedup: no near-duplicates above ${threshold} among ${candidates.length} icons.`);
    return;
  }

  const dropped = clusters.reduce((sum, cluster) => sum + cluster.drop.length, 0);
  console.log(`Dedup: ${clusters.length} group(s), ${dropped} icon(s) to fold in (threshold ${threshold}).\n`);
  for (const cluster of clusters) {
    console.log(`  keep "${cluster.keep}"`);
    for (const drop of cluster.drop) {
      console.log(`    <- "${drop.id}" (${drop.score.toFixed(3)})`);
    }
  }

  if (!apply) {
    console.log(`\nDry run — nothing changed. Re-run with --apply to merge.`);
    return;
  }

  for (const cluster of clusters) {
    const survivor = entries.get(cluster.keep);
    if (!survivor) continue;
    writeLibraryEntry({ ...survivor, synonyms: cluster.mergedSynonyms });
    for (const drop of cluster.drop) {
      const loser = entries.get(drop.id);
      removeLibraryEntry(drop.id);
      // Files are moved aside rather than deleted: a bad merge is then a copy
      // back, not a regeneration.
      if (loser) {
        const attic = path.join(iconLibraryRoot, "merged");
        mkdirSync(attic, { recursive: true });
        for (const rel of [loser.svgPath, loser.pngPath]) {
          if (!rel) continue;
          const from = path.join(root, rel);
          if (existsSync(from)) renameSync(from, path.join(attic, path.basename(rel)));
        }
      }
    }
  }
  console.log(`\nMerged ${dropped} icon(s); originals moved to assets/generated/icon-library/merged/.`);
  await rebuildIndex();
}

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, () => worker()));
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.anchors) {
    await generateAnchorCandidates(args.pack);
    return;
  }
  if (args.indexOnly) {
    await rebuildIndex();
    return;
  }
  if (args.coverage) {
    reportCoverage();
    return;
  }
  if (args.dedup) {
    await dedupLibrary(args.threshold, args.apply);
    return;
  }

  if (!imageGenAvailable()) {
    throw new Error("Google credentials are required (GOOGLE_CLOUD_PROJECT + GOOGLE_APPLICATION_CREDENTIALS).");
  }
  if (!loadStyleAnchors(4, args.pack).length) {
    console.warn(
      `WARNING: no style anchors found in assets/generated/icon-library/${stylePack(args.pack).anchorsDir}/ — ` +
        `style will drift between icons.\n` +
        `Run with --anchors --pack ${args.pack} first, hand-pick the golden set, then re-run this batch.`,
    );
  }

  const wanted: Concept[] = args.concepts.length
    ? args.concepts.map((concept) => ({ concept, label: concept, synonyms: [] }))
    : args.openmoji
      ? openMojiConcepts()
      : catalogConcepts();

  // The parallel-5 default for the big OpenMoji replacement run (an explicit
  // --concurrency always wins).
  const concurrency = args.openmoji && !args.concurrencyExplicit ? 5 : args.concurrency;

  // findLibraryIcon also matches labels/synonyms, so concepts already covered
  // by an earlier run (or an equivalent icon) are skipped, making reruns cheap.
  // Coverage is per PACK: a concept drawn in doodle is not covered for systems,
  // so a second pack starts from zero rather than silently reusing the first.
  const remaining = wanted.filter((c) => !findLibraryIcon(c.concept, c.label, args.pack));

  // Finishing the library is thousands of paid generations, so it runs in
  // budgeted chunks: --budget caps the spend, --limit caps the count, and both
  // are resumable because a covered concept is skipped on the next run.
  const budgetCap = Number.isFinite(args.budgetUsd)
    ? Math.max(0, Math.floor(args.budgetUsd / COST_PER_ICON_USD))
    : Infinity;
  const cap = Math.min(Number.isFinite(args.limit) ? args.limit : Infinity, budgetCap);
  const todo = remaining.slice(0, Number.isFinite(cap) ? cap : undefined);

  if (Number.isFinite(args.budgetUsd)) {
    console.log(
      `Budget: $${args.budgetUsd.toFixed(2)} at an ESTIMATED $${COST_PER_ICON_USD.toFixed(4)}/icon ` +
        `=> up to ${budgetCap} icons this run (${remaining.length} still uncovered). ` +
        `Set ICON_COST_PER_ICON to match your actual billed rate.`,
    );
  }

  console.log(
    `Library: ${iconLibraryEntries().length} existing icons; pack "${args.pack}"; ` +
      `generating ${todo.length} of ${wanted.length} concepts (concurrency ${concurrency}).`,
  );
  if (args.dryRun) {
    console.log(`Dry run — no generation. Would generate ${todo.length} icon(s):`);
    for (const concept of todo.slice(0, 40)) console.log(`  ${concept.concept}`);
    if (todo.length > 40) console.log(`  ... and ${todo.length - 40} more`);
    console.log(`Estimated spend: $${(todo.length * COST_PER_ICON_USD).toFixed(2)}.`);
    return;
  }

  let ok = 0;
  let failed = 0;
  const started = Date.now();
  await mapWithConcurrency(todo, concurrency, async (concept) => {
    const result = await ensureLibraryIcon({
      concept: concept.concept,
      label: concept.label,
      synonyms: concept.synonyms,
      skipVisionQa: args.skipVisionQa,
      pack: args.pack,
      log: (message) => console.log(message),
    });
    if (result.ok) ok += 1;
    else {
      failed += 1;
      console.warn(`FAILED "${concept.concept}": ${result.reason}`);
    }
    const done = ok + failed;
    if (done % 25 === 0 || done === todo.length) {
      const perMin = done / Math.max(1, (Date.now() - started) / 60000);
      const etaMin = Math.round((todo.length - done) / Math.max(0.1, perMin));
      console.log(`--- progress: ${done}/${todo.length} (${ok} ok, ${failed} failed) · ${perMin.toFixed(1)}/min · ~${etaMin} min left ---`);
    }
  });
  console.log(
    `\nDone: ${ok} accepted, ${failed} failed. ` +
      `Estimated spend this run: $${((ok + failed) * COST_PER_ICON_USD).toFixed(2)}.`,
  );

  await rebuildIndex();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
