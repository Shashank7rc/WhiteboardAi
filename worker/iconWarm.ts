import type { Storyboard } from "../shared/storyboard";
import {
  cachedMatches,
  contextualIconQuery,
  embeddingIndexAvailable,
  matchVector,
  normalizeQuery,
  saveQueryCache,
  setQueryMatches,
} from "../shared/openMojiEmbeddings";
import {
  cachedLibraryMatches,
  libraryIndexAvailable,
  matchLibraryVector,
  saveLibraryCache,
  setLibraryMatches,
} from "../shared/iconLibraryEmbeddings";
import { cachedChoice, saveChoices, setChoice } from "../shared/iconChoice";
import { embeddingsAvailable, embedTexts } from "./embeddings";
import { resolveIconifyIcon } from "./iconify";
import { qaCheckIcons } from "./iconQa";

// Above this OpenMoji cosine score we trust OpenMoji and skip the Iconify fallback.
// Gemini embedding cosines are compressed (~0.55-0.75), so wrong proxies still
// clear ~0.6; only a clearly-strong match (>=0.66) keeps OpenMoji.
const OPENMOJI_CONFIDENT = 0.66;

type Query = { queryKey: string; text: string; search: string };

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

function collectQueries(storyboard: Storyboard): Query[] {
  const seen = new Set<string>();
  const queries: Query[] = [];
  const add = (
    key?: string,
    label?: string,
    imagery?: string,
    context?: string,
    alreadyBound = false,
  ) => {
    if (!key || alreadyBound) return;
    // Must match preflight's scene-contextual query so an ambiguous noun cannot
    // inherit a cached meaning from a different scene or video.
    const queryKey = contextualIconQuery(key, label, context);
    if (!queryKey || seen.has(queryKey)) return;
    seen.add(queryKey);
    // Iconify is keyword-based: prefer the concrete imagery hint, else the concept
    // noun (assetKey), else the caption when the key is a generic placeholder.
    const keyTerm = normalizeQuery(key, "");
    const imageryTerm = normalizeQuery(imagery ?? "", "");
    const search =
      imageryTerm ||
      (!keyTerm || keyTerm === "generic" || keyTerm === "concept"
        ? normalizeQuery(label ?? "", "")
        : keyTerm);
    queries.push({ queryKey, text: queryKey, search });
  };
  for (const scene of storyboard.scenes) {
    for (const beat of scene.beats) {
      const context = `${scene.title}. ${beat.narration}`;
      if (!beat.elements?.length) {
        add(
          beat.visual.assetKey,
          beat.visual.label,
          undefined,
          context,
          Boolean(beat.visual.resolvedAsset),
        );
      }
      for (const element of beat.elements ?? []) {
        if (element.type === "asset" || element.type === "logo") {
          const hint = element.searchHint ?? element.label ?? element.text;
          add(
            element.assetKey,
            hint,
            element.searchHint,
            context,
            Boolean(element.resolvedAsset),
          );
        }
      }
    }
  }
  return queries;
}

/**
 * Pipeline pre-pass. (1) Embeds each distinct concept and caches its OpenMoji
 * nearest-neighbours. (2) For concepts OpenMoji can't confidently match, pulls a
 * long-tail icon from Iconify and caches the choice. Both feed the synchronous
 * render-time resolver. No-op (harmless) when embeddings/index are unavailable.
 */
export async function warmIconEmbeddings(storyboard: Storyboard): Promise<void> {
  if (!embeddingIndexAvailable()) return;
  const queries = collectQueries(storyboard);

  // (1) Embed each concept once, then cache nearest-neighbours from BOTH the
  // house icon-library and the OpenMoji indexes (one query vector, two lookups).
  const hasLibrary = libraryIndexAvailable();
  const toEmbed = queries.filter(
    (q) => !cachedMatches(q.queryKey) || (hasLibrary && !cachedLibraryMatches(q.queryKey)),
  );
  if (toEmbed.length && embeddingsAvailable()) {
    try {
      const vectors = await embedTexts(
        toEmbed.map((q) => q.text),
        "RETRIEVAL_QUERY",
      );
      toEmbed.forEach((query, i) => {
        const vector = vectors[i];
        if (!vector) return;
        setQueryMatches(query.queryKey, matchVector(vector, 8));
        if (hasLibrary) setLibraryMatches(query.queryKey, matchLibraryVector(vector, 8));
      });
      saveQueryCache();
      if (hasLibrary) saveLibraryCache();
    } catch (error) {
      console.warn(`Icon embedding warm pass failed; using keyword matching. ${String(error)}`);
    }
  }

  // (2) Visual QA gate: rasterize the top candidates this video could pick and
  // deny silhouette-blob glyphs before the resolver ever selects one. Library
  // icons already passed generation-time QA, so only OpenMoji is checked here.
  try {
    const candidates = new Map<string, string>();
    for (const query of queries) {
      for (const m of cachedMatches(query.queryKey)?.slice(0, 3) ?? []) {
        candidates.set(`openmoji:${m.hexcode}`, m.svgPath);
      }
    }
    await qaCheckIcons(candidates);
  } catch (error) {
    console.warn(`Icon QA pass failed (non-fatal): ${String(error)}`);
  }

  // (3) Iconify long-tail fallback — only when NEITHER index has a confident hit.
  const iconifyQueries = queries.filter((query) => {
    if (cachedChoice(query.queryKey) || !query.search) return false;
    const top = cachedMatches(query.queryKey)?.[0]?.score ?? 0;
    const libTop = cachedLibraryMatches(query.queryKey)?.[0]?.score ?? 0;
    return Math.max(top, libTop) < OPENMOJI_CONFIDENT;
  });
  // Iconify lookups are network-bound HTTP, not model calls, so they are not
  // subject to the Vertex budget. Its retrying transport absorbs transient
  // throttles while this wider pool clears independent cache misses quickly.
  const configuredIconifyConcurrency = Number(process.env.ICONIFY_CONCURRENCY ?? 12);
  const iconifyConcurrency = Number.isFinite(configuredIconifyConcurrency)
    ? Math.max(1, Math.floor(configuredIconifyConcurrency))
    : 12;
  const choices = await mapWithConcurrency(iconifyQueries, iconifyConcurrency, (query) =>
    resolveIconifyIcon(query.search),
  );
  let changed = false;
  // Commit in source-query order, regardless of network completion order, so
  // the persisted cache remains deterministic.
  iconifyQueries.forEach((query, index) => {
    const choice = choices[index];
    if (!choice) return;
    setChoice(query.queryKey, choice);
    changed = true;
  });
  if (changed) saveChoices();
}
