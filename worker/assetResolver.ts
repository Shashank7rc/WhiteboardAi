import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { assetKeys } from "../shared/assetCatalog";
import { isIconRefDenied, resolveOpenMojiAssetInfo } from "../shared/openMojiAssets";
import { iconLibraryEntryById, normalizeConcept } from "../shared/iconLibrary";
import { cachedLibraryMatches } from "../shared/iconLibraryEmbeddings";
import { cachedRerank } from "../shared/iconRerankCache";
import { cachedMatches, contextualIconQuery } from "../shared/openMojiEmbeddings";
import { numericArg } from "../shared/numericArg";
import type { StylePackId } from "../shared/stylePacks";
import { validateStoryboard, type ResolvedAsset, type Storyboard } from "../shared/storyboard";
import { ensureLibraryIcon } from "./iconLibraryGen";

const HOUSE_STYLE_BIAS = { provider: "icon-library" as const, bonus: 0.06 };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// The persisted binding is self-describing: viewBox read once from the SVG at
// bind time, qaScore from generation-time QA (library icons: bbox coverage).
const viewBoxCache = new Map<string, string | undefined>();
type OpticalMetadata = Pick<ResolvedAsset, "opticalBounds" | "opticalCenter">;
const opticalMetadataCache = new Map<string, Promise<OpticalMetadata>>();

function viewBoxOf(svgPath: string): string | undefined {
  if (viewBoxCache.has(svgPath)) return viewBoxCache.get(svgPath);
  let viewBox: string | undefined;
  try {
    viewBox = readFileSync(path.join(root, svgPath), "utf8").match(/\sviewBox="([^"]+)"/)?.[1];
  } catch {
    viewBox = undefined;
  }
  viewBoxCache.set(svgPath, viewBox);
  return viewBox;
}

function qaScoreOf(iconRef: string): number | undefined {
  if (!iconRef.startsWith("iclib:")) return undefined;
  const qa = iconLibraryEntryById(iconRef.slice("iclib:".length))?.qa;
  if (!qa) return undefined;
  if (!qa.depicts || !qa.styleOk) return 0;
  return Math.max(0, Math.min(1, qa.coverage));
}

export function opticalMetadataOf(svgPath: string): Promise<OpticalMetadata> {
  const cached = opticalMetadataCache.get(svgPath);
  if (cached) return cached;

  const pending = (async () => {
    try {
      const { data, info } = await sharp(path.join(root, svgPath))
        .resize(256, 256, {
          fit: "contain",
          background: { r: 255, g: 255, b: 255, alpha: 0 },
        })
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      let left = info.width;
      let top = info.height;
      let right = -1;
      let bottom = -1;
      for (let y = 0; y < info.height; y += 1) {
        for (let x = 0; x < info.width; x += 1) {
          const alpha = data[(y * info.width + x) * info.channels + 3];
          if (alpha < 16) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      }
      if (right < left || bottom < top) return {};
      const round = (value: number) => Number(value.toFixed(4));
      const opticalBounds = {
        x: round(left / info.width),
        y: round(top / info.height),
        width: round((right - left + 1) / info.width),
        height: round((bottom - top + 1) / info.height),
      };
      return {
        opticalBounds,
        opticalCenter: {
          x: round(opticalBounds.x + opticalBounds.width / 2),
          y: round(opticalBounds.y + opticalBounds.height / 2),
        },
      };
    } catch {
      return {};
    }
  })();
  opticalMetadataCache.set(svgPath, pending);
  return pending;
}

async function enrichBinding(binding: ResolvedAsset): Promise<ResolvedAsset> {
  if (binding.opticalBounds && binding.opticalCenter) return binding;
  return { ...binding, ...(await opticalMetadataOf(binding.svgPath)) };
}

async function makeBinding(input: {
  provider: ResolvedAsset["provider"];
  iconRef: string;
  svgPath: string;
  label?: string;
}): Promise<ResolvedAsset> {
  const optical = await opticalMetadataOf(input.svgPath);
  return {
    provider: input.provider,
    iconRef: input.iconRef,
    svgPath: input.svgPath,
    label: input.label,
    viewBox: viewBoxOf(input.svgPath),
    qaScore: qaScoreOf(input.iconRef),
    ...optical,
  };
}

export type AssetResolutionRecord = {
  assetKey: string;
  label?: string;
  sceneId: string;
  beatId: string;
  provider: "icon-library" | "local-openmoji" | "unresolved";
  strategy:
    | "library-curated"
    | "library-semantic"
    | "library-generated"
    | "openmoji-curated"
    | "openmoji-semantic"
    | "checkpoint-bound"
    | "unresolved";
  iconRef?: string;
  svgPath?: string;
  model?: string;
  reason?: string;
};

type AssetRequest = {
  assetKey: string;
  label?: string;
  preferImagery: boolean;
  sceneId: string;
  sceneTitle: string;
  beatId: string;
  narration: string;
};

type SemanticResolution = NonNullable<ReturnType<typeof resolveOpenMojiAssetInfo>>;

type AssetResolutionPlan = {
  request: AssetRequest;
  requestIndex: number;
  direct?: SemanticResolution;
  directBinding?: Promise<ResolvedAsset>;
  terminalRecord?: AssetResolutionRecord;
};

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, Math.floor(limit)), items.length) }, () => worker()),
  );
  return results;
}

export type PreparedStoryboardAssets = {
  storyboard: Storyboard;
  records: AssetResolutionRecord[];
  style: AssetStyleReport;
  /** Number of novel-library generation attempts reserved by this pass. */
  generatedAttempts: number;
};

export type AssetStylePolicy = "house" | "openmoji" | "best-match";

export type AssetStyleReport = {
  policy: AssetStylePolicy;
  pack?: StylePackId;
  preferredProvider: ResolvedAsset["provider"];
  strict: boolean;
  boundCount: number;
  cohesionScore: number;
  targetCohesionScore: number;
  meetsTarget: boolean;
  exceptions: Array<{
    assetKey: string;
    label?: string;
    sceneId: string;
    provider: ResolvedAsset["provider"];
    reason?: string;
  }>;
};

function requestId(sceneId: string, assetKey: string, label?: string): string {
  return `${sceneId}::${assetKey}::${label ?? ""}`;
}

function requestContext(request: AssetRequest): string {
  return `${request.sceneTitle}. ${request.narration}`;
}

function isCheckedInAsset(
  candidate: Pick<SemanticResolution, "provider" | "iconRef" | "svgPath">,
  exclude?: Set<string>,
): boolean {
  if (exclude?.has(candidate.iconRef) || isIconRefDenied(candidate.iconRef)) return false;
  const relative = path.normalize(candidate.svgPath).replaceAll("\\", "/");
  const expectedRoot =
    candidate.provider === "icon-library"
      ? "assets/generated/icon-library/svg/"
      : "assets/vendor/openmoji/";
  return relative.startsWith(expectedRoot) && existsSync(path.join(root, relative));
}

/**
 * Emergency-only semantic lookup for image-model quota failures.
 *
 * Normal resolution intentionally rejects weak matches so a novel house icon
 * can be generated. Once that model returns 429, generation is no longer a
 * timely option: use the context-aware rerank first, then the highest cosine
 * match from the two local indexes even when it is below the normal quality
 * floor. A generic checked-in concept glyph is the final safety net.
 */
export function bestCheckedInRateLimitFallback(input: {
  assetKey: string;
  label?: string;
  preferImagery?: boolean;
  sceneTitle: string;
  narration: string;
  exclude?: Set<string>;
  stylePack?: StylePackId;
}): SemanticResolution | null {
  const context = `${input.sceneTitle}. ${input.narration}`;
  const direct = resolveOpenMojiAssetInfo(
    input.assetKey,
    input.label,
    input.exclude,
    input.preferImagery,
    HOUSE_STYLE_BIAS,
    undefined,
    input.stylePack,
    context,
  );
  if (direct && isCheckedInAsset(direct, input.exclude)) return direct;

  const queryKey = contextualIconQuery(input.assetKey, input.label, context);
  const reranked = cachedRerank(queryKey);
  if (reranked) {
    const candidate: SemanticResolution = {
      provider: reranked.source,
      id: `rate-limit-rerank.${reranked.iconRef}`,
      iconRef: reranked.iconRef,
      svgPath: reranked.svgPath,
      label: reranked.label,
      strategy: "semantic",
    };
    if (isCheckedInAsset(candidate, input.exclude)) return candidate;
  }

  const candidates: Array<{ score: number; resolution: SemanticResolution }> = [];
  for (const match of cachedLibraryMatches(queryKey) ?? []) {
    const entry = iconLibraryEntryById(match.id);
    if (!entry) continue;
    const resolution: SemanticResolution = {
      provider: "icon-library",
      id: `rate-limit-library.${entry.id}`,
      iconRef: `iclib:${entry.id}`,
      svgPath: entry.svgPath,
      label: entry.label,
      concepts: entry.synonyms,
      strategy: "semantic",
    };
    if (isCheckedInAsset(resolution, input.exclude)) {
      candidates.push({ score: match.score, resolution });
    }
  }
  for (const match of cachedMatches(queryKey) ?? []) {
    const resolution: SemanticResolution = {
      provider: "local-openmoji",
      id: `rate-limit-openmoji.${match.hexcode}`,
      iconRef: `openmoji:${match.hexcode}`,
      svgPath: match.svgPath,
      label: match.label,
      strategy: "semantic",
    };
    if (isCheckedInAsset(resolution, input.exclude)) {
      candidates.push({ score: match.score, resolution });
    }
  }
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.resolution.provider === "icon-library") -
        Number(a.resolution.provider === "icon-library") ||
      a.resolution.iconRef.localeCompare(b.resolution.iconRef),
  );
  if (candidates[0]) return candidates[0].resolution;

  // No semantic cache is possible in a fully-offline warm pass. Walk the
  // curated catalog as a deterministic last resort, honouring scene de-dup, so
  // a quota failure still cannot turn a renderable asset into "unresolved".
  for (const assetKey of ["generic", ...assetKeys.filter((key) => key !== "generic")]) {
    const generic = resolveOpenMojiAssetInfo(
      assetKey,
      undefined,
      input.exclude,
      false,
      HOUSE_STYLE_BIAS,
      undefined,
      input.stylePack,
      context,
    );
    if (generic && isCheckedInAsset(generic, input.exclude)) return generic;
  }
  return null;
}

function collectAssetRequests(storyboard: Storyboard): AssetRequest[] {
  const requests = new Map<string, AssetRequest>();

  for (const scene of storyboard.scenes) {
    for (const beat of scene.beats) {
      const add = (
        assetKey: string | undefined,
        label?: string,
        preferImagery = false,
        bound?: ResolvedAsset,
      ) => {
        if (!assetKey || bound) return;
        const id = requestId(scene.id, assetKey, label);
        if (requests.has(id)) return;
        requests.set(id, {
          assetKey,
          label,
          preferImagery,
          sceneId: scene.id,
          sceneTitle: scene.title,
          beatId: beat.id,
          narration: beat.narration,
        });
      };

      // Rich scenes render elements[] and never draw the legacy beat.visual.
      // Resolving that hidden representative icon wastes generation budget and
      // distorts the video-wide provider count.
      if (!beat.elements?.length) {
        add(beat.visual.assetKey, beat.visual.label, false, beat.visual.resolvedAsset);
      }
      for (const element of beat.elements ?? []) {
        if (element.type === "asset" || element.type === "logo") {
          // Resolve by the same hint + priority the renderer uses, so the
          // generation decision matches what actually gets drawn.
          add(
            element.assetKey,
            element.searchHint ?? element.label ?? element.text,
            Boolean(element.searchHint),
            element.resolvedAsset,
          );
        }
      }
    }
  }

  return [...requests.values()];
}

function collectExistingBindingRecords(storyboard: Storyboard): AssetResolutionRecord[] {
  const records = new Map<string, AssetResolutionRecord>();
  for (const scene of storyboard.scenes) {
    for (const beat of scene.beats) {
      const add = (
        assetKey: string | undefined,
        label: string | undefined,
        bound: ResolvedAsset | undefined,
      ) => {
        if (!assetKey || !bound) return;
        const id = requestId(scene.id, assetKey, label);
        if (records.has(id)) return;
        records.set(id, {
          assetKey,
          label,
          sceneId: scene.id,
          beatId: beat.id,
          provider: bound.provider,
          strategy: "checkpoint-bound",
          iconRef: bound.iconRef,
          svgPath: bound.svgPath,
          reason: "Reused the exact provider and SVG stored in the render checkpoint.",
        });
      };
      if (!beat.elements?.length)
        add(beat.visual.assetKey, beat.visual.label, beat.visual.resolvedAsset);
      for (const element of beat.elements ?? []) {
        if (element.type !== "asset" && element.type !== "logo") continue;
        add(
          element.assetKey,
          element.searchHint ?? element.label ?? element.text,
          element.resolvedAsset,
        );
      }
    }
  }
  return [...records.values()];
}

function configuredStylePolicy(override?: AssetStylePolicy): AssetStylePolicy {
  if (override) return override;
  const value = (process.env.VIDEO_ICON_STYLE ?? "house").trim().toLowerCase();
  if (value === "openmoji") return "openmoji";
  if (value === "best-match" || value === "best_match" || value === "mixed") return "best-match";
  return "house";
}

export async function prepareStoryboardAssets(
  storyboard: Storyboard,
  options: {
    stylePolicy?: AssetStylePolicy;
    stylePack?: StylePackId;
    novelIconBudget?: number;
    /** Internal seam for focused resolver tests; production uses ensureLibraryIcon. */
    iconGenerator?: typeof ensureLibraryIcon;
    onProgress?: (progress: {
      completed: number;
      total: number;
      message: string;
    }) => void | Promise<void>;
  } = {},
): Promise<PreparedStoryboardAssets> {
  const records: AssetResolutionRecord[] = collectExistingBindingRecords(storyboard);
  const bindings = new Map<string, ResolvedAsset>();
  const policy = configuredStylePolicy(options.stylePolicy);
  const strictProvider: ResolvedAsset["provider"] | undefined =
    policy === "house" ? "icon-library" : policy === "openmoji" ? "local-openmoji" : undefined;
  const usedByScene = new Map<string, Set<string>>();
  const usedIn = (sceneId: string): Set<string> => {
    let used = usedByScene.get(sceneId);
    if (!used) {
      used = new Set<string>();
      usedByScene.set(sceneId, used);
    }
    return used;
  };
  // Persisted bindings are immutable, but new concepts in the same scene must
  // route around them instead of silently reusing their glyph.
  for (const record of records) {
    if (record.iconRef) usedIn(record.sceneId).add(record.iconRef);
  }

  const requests = collectAssetRequests(storyboard);
  const novelIconBudget = Math.max(
    0,
    Math.floor(
      options.novelIconBudget === undefined
        ? numericArg(process.env.NOVEL_ICON_BUDGET, 4)
        : Number.isFinite(options.novelIconBudget)
          ? options.novelIconBudget
          : 0,
    ),
  );
  const sceneConcurrency = Math.max(
    1,
    Math.floor(numericArg(process.env.ASSET_SCENE_CONCURRENCY, 6)),
  );
  const requestRecords = new Array<AssetResolutionRecord | undefined>(requests.length);
  const plans = new Array<AssetResolutionPlan>(requests.length);
  const requestGroups = storyboard.scenes
    .map((scene) =>
      requests
        .map((request, requestIndex) => ({ request, requestIndex }))
        .filter(({ request }) => request.sceneId === scene.id),
    )
    .filter((group) => group.length > 0);

  // Phase 1 is read-only with respect to the generated library. Requests remain
  // sequential inside a scene (preserving glyph uniqueness) while independent
  // scenes resolve in parallel. Optical metadata work starts immediately and is
  // cached by SVG path.
  await mapWithConcurrency(requestGroups, sceneConcurrency, async (group) => {
    for (const { request, requestIndex } of group) {
      const excluded = usedIn(request.sceneId);
      let resolved = resolveOpenMojiAssetInfo(
        request.assetKey,
        request.label,
        excluded,
        request.preferImagery,
        HOUSE_STYLE_BIAS,
        strictProvider,
        options.stylePack,
        requestContext(request),
      );
      // OpenMoji-lock mode cannot generate matching provider assets. Preserve
      // the former compatibility fallback and record it as a style exception.
      if (!resolved && strictProvider === "local-openmoji") {
        resolved = resolveOpenMojiAssetInfo(
          request.assetKey,
          request.label,
          excluded,
          request.preferImagery,
          HOUSE_STYLE_BIAS,
          undefined,
          options.stylePack,
          requestContext(request),
        );
      }

      const plan: AssetResolutionPlan = { request, requestIndex };
      if (resolved) {
        const isLibrary = resolved.provider === "icon-library";
        plan.direct = resolved;
        plan.directBinding = makeBinding({
          provider: resolved.provider,
          iconRef: resolved.iconRef,
          svgPath: resolved.svgPath,
          label: resolved.label,
        });
        plan.terminalRecord = {
          assetKey: request.assetKey,
          label: request.label,
          sceneId: request.sceneId,
          beatId: request.beatId,
          provider: resolved.provider,
          strategy: isLibrary
            ? resolved.strategy === "curated"
              ? "library-curated"
              : "library-semantic"
            : resolved.strategy === "curated"
              ? "openmoji-curated"
              : "openmoji-semantic",
          iconRef: resolved.iconRef,
          svgPath: resolved.svgPath,
          reason: isLibrary
            ? resolved.strategy === "curated"
              ? "Exact concept match in the house icon library."
              : "Matched the house icon library (embedding)."
            : resolved.strategy === "curated"
              ? "Matched curated OpenMoji manifest."
              : "Matched OpenMoji (embedding/keyword).",
        };
        excluded.add(resolved.iconRef);
      } else if (strictProvider === "local-openmoji") {
        plan.terminalRecord = {
          assetKey: request.assetKey,
          label: request.label,
          sceneId: request.sceneId,
          beatId: request.beatId,
          provider: "unresolved",
          strategy: "unresolved",
          reason:
            "No semantically acceptable OpenMoji candidate was available under the requested style policy.",
        };
      }
      plans[requestIndex] = plan;
    }
    return undefined;
  });

  // Deterministically reserve the per-job generation budget by first appearance
  // in storyboard order. Distinct concepts can then run concurrently; repeated
  // concepts share one in-flight result and never consume the budget twice.
  const generationCandidates = new Map<string, AssetRequest>();
  for (const plan of plans) {
    if (plan.terminalRecord) continue;
    const key = normalizeConcept(plan.request.assetKey);
    if (!generationCandidates.has(key) && generationCandidates.size < novelIconBudget) {
      generationCandidates.set(key, plan.request);
    }
  }
  const generatedEntries = [...generationCandidates.entries()];
  const generationResults = new Map<string, Awaited<ReturnType<typeof ensureLibraryIcon>>>();
  if (generatedEntries.length) {
    await options.onProgress?.({
      completed: 0,
      total: requests.length,
      message: `Generating and checking ${generatedEntries.length} missing house-style icon(s)`,
    });
  }
  let generationRateLimit: Extract<
    Awaited<ReturnType<typeof ensureLibraryIcon>>,
    { ok: false; failureKind: "rate-limited" }
  > | null = null;
  const generated = await mapWithConcurrency(
    generatedEntries,
    Math.max(1, Math.floor(numericArg(process.env.NOVEL_ICON_CONCURRENCY, 3))),
    async ([key, request]) => {
      // Once one image request proves the model's quota is exhausted, do not
      // launch more queued requests into the same quota window. Calls already
      // in flight may settle; every later concept shares the routable failure
      // and takes the local semantic fallback in phase 2.
      if (generationRateLimit) return [key, generationRateLimit] as const;
      const result = await (options.iconGenerator ?? ensureLibraryIcon)({
        concept: request.assetKey,
        label: request.label,
        pack: options.stylePack,
        failFastOnRateLimit: true,
        log: (message) => console.log(`Icon library: ${message}`),
      });
      if (!result.ok && result.failureKind === "rate-limited") {
        generationRateLimit ??= result;
      }
      return [key, result] as const;
    },
  );
  for (const [key, result] of generated) generationResults.set(key, result);

  let progressCompleted = 0;
  let progressWrites = Promise.resolve();
  const queueProgress = (request: AssetRequest) => {
    progressCompleted += 1;
    const completed = progressCompleted;
    progressWrites = progressWrites.then(async () => {
      await options.onProgress?.({
        completed,
        total: requests.length,
        message: `Resolved icon ${completed} of ${requests.length}: ${request.label ?? request.assetKey}`,
      });
    });
  };

  // Phase 2 commits bindings. Scene order remains sequential, while separate
  // scenes and their optical-metadata reads proceed independently. Records are
  // stored by original request index and flattened only after all work settles.
  await mapWithConcurrency(requestGroups, sceneConcurrency, async (group) => {
    for (const { request, requestIndex } of group) {
      const plan = plans[requestIndex];
      const id = requestId(request.sceneId, request.assetKey, request.label);
      const excluded = usedIn(request.sceneId);
      if (plan.direct && plan.directBinding && plan.terminalRecord) {
        bindings.set(id, await plan.directBinding);
        requestRecords[requestIndex] = plan.terminalRecord;
        queueProgress(request);
        continue;
      }
      if (plan.terminalRecord) {
        requestRecords[requestIndex] = plan.terminalRecord;
        queueProgress(request);
        continue;
      }

      const generationKey = normalizeConcept(request.assetKey);
      const generation = generationResults.get(generationKey) ?? {
        ok: false as const,
        failureKind: "quality-or-generation" as const,
        reason:
          `Per-job novel-icon budget (${novelIconBudget}) reached; ` +
          "using the best recorded semantic fallback.",
      };
      const generatedRef = generation.ok ? `iclib:${generation.entry.id}` : undefined;
      if (generation.ok && generatedRef && !excluded.has(generatedRef)) {
        bindings.set(
          id,
          await makeBinding({
            provider: "icon-library",
            iconRef: generatedRef,
            svgPath: generation.entry.svgPath,
            label: generation.entry.label,
          }),
        );
        requestRecords[requestIndex] = {
          assetKey: request.assetKey,
          label: request.label,
          sceneId: request.sceneId,
          beatId: request.beatId,
          provider: "icon-library",
          strategy: "library-generated",
          iconRef: generatedRef,
          svgPath: generation.entry.svgPath,
          model: generation.entry.model,
          reason: "Generated a new house-style icon (image model + QA).",
        };
        excluded.add(generatedRef);
        queueProgress(request);
        continue;
      }

      const generationReason = generation.ok
        ? "The generated icon was already used by another concept in this scene."
        : generation.reason;
      const rateLimited = !generation.ok && generation.failureKind === "rate-limited";
      const fallback = rateLimited
        ? bestCheckedInRateLimitFallback({
            assetKey: request.assetKey,
            label: request.label,
            preferImagery: request.preferImagery,
            sceneTitle: request.sceneTitle,
            narration: request.narration,
            exclude: excluded,
            stylePack: options.stylePack,
          })
        : strictProvider === "icon-library"
          ? resolveOpenMojiAssetInfo(
              request.assetKey,
              request.label,
              excluded,
              request.preferImagery,
              HOUSE_STYLE_BIAS,
              undefined,
              options.stylePack,
              requestContext(request),
            )
          : null;
      if (fallback) {
        bindings.set(
          id,
          await makeBinding({
            provider: fallback.provider,
            iconRef: fallback.iconRef,
            svgPath: fallback.svgPath,
            label: fallback.label,
          }),
        );
        requestRecords[requestIndex] = {
          assetKey: request.assetKey,
          label: request.label,
          sceneId: request.sceneId,
          beatId: request.beatId,
          provider: fallback.provider,
          strategy:
            fallback.provider === "icon-library"
              ? fallback.strategy === "curated"
                ? "library-curated"
                : "library-semantic"
              : fallback.strategy === "curated"
                ? "openmoji-curated"
                : "openmoji-semantic",
          iconRef: fallback.iconRef,
          svgPath: fallback.svgPath,
          reason: `House-style generation failed (${generationReason}); retained the best semantic fallback as a recorded style exception.`,
        };
        excluded.add(fallback.iconRef);
      } else {
        requestRecords[requestIndex] = {
          assetKey: request.assetKey,
          label: request.label,
          sceneId: request.sceneId,
          beatId: request.beatId,
          provider: "unresolved",
          strategy: "unresolved",
          reason: generationReason,
        };
        console.warn(`Icon library: no icon for "${request.assetKey}"; ${generationReason}`);
      }
      queueProgress(request);
    }
    return undefined;
  });
  await progressWrites;
  records.push(
    ...requestRecords.filter((record): record is AssetResolutionRecord => Boolean(record)),
  );
  await options.onProgress?.({
    completed: requests.length,
    total: requests.length,
    message: `Resolved ${requests.length} scene-local icon request(s)`,
  });

  const preparedScenes = await Promise.all(
    storyboard.scenes.map(async (scene) => ({
      ...scene,
      beats: await Promise.all(
        scene.beats.map(async (beat) => ({
          ...beat,
          visual: {
            ...beat.visual,
            resolvedAsset: beat.visual.resolvedAsset
              ? await enrichBinding(beat.visual.resolvedAsset)
              : bindings.get(requestId(scene.id, beat.visual.assetKey, beat.visual.label)),
          },
          elements: beat.elements
            ? await Promise.all(
                beat.elements.map(async (element) => {
                  if (element.type !== "asset" && element.type !== "logo") return element;
                  const label = element.searchHint ?? element.label ?? element.text;
                  return {
                    ...element,
                    resolvedAsset: element.resolvedAsset
                      ? await enrichBinding(element.resolvedAsset)
                      : bindings.get(requestId(scene.id, element.assetKey ?? "generic", label)),
                  };
                }),
              )
            : undefined,
        })),
      ),
    })),
  );

  const prepared = validateStoryboard({
    ...storyboard,
    scenes: preparedScenes,
  });

  const bound = records.filter(
    (record): record is AssetResolutionRecord & { provider: ResolvedAsset["provider"] } =>
      record.provider === "icon-library" || record.provider === "local-openmoji",
  );
  const counts = {
    "icon-library": bound.filter((record) => record.provider === "icon-library").length,
    "local-openmoji": bound.filter((record) => record.provider === "local-openmoji").length,
  };
  const preferredProvider =
    strictProvider ??
    (counts["icon-library"] >= counts["local-openmoji"] ? "icon-library" : "local-openmoji");
  const preferredCount = counts[preferredProvider];
  const cohesionScore = bound.length ? Number((preferredCount / bound.length).toFixed(4)) : 1;
  const exceptions = bound
    .filter((record) => record.provider !== preferredProvider)
    .map((record) => ({
      assetKey: record.assetKey,
      label: record.label,
      sceneId: record.sceneId,
      provider: record.provider,
      reason: record.reason,
    }));

  return {
    storyboard: prepared,
    records,
    generatedAttempts: generatedEntries.length,
    style: {
      policy,
      pack: options.stylePack,
      preferredProvider,
      strict: Boolean(strictProvider),
      boundCount: bound.length,
      cohesionScore,
      targetCohesionScore: 0.85,
      meetsTarget: cohesionScore >= 0.85,
      exceptions,
    },
  };
}
