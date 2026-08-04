import { entryPack, type IconLibraryEntry } from "./iconLibrary";
import type { StylePackId } from "./stylePacks";

/**
 * Near-duplicate detection for the icon library.
 *
 * The library grows one concept at a time and nobody is checking it against
 * itself, so it accumulates pairs like "trash can" / "waste basket" that are the
 * same drawing under two names. Two nearly identical icons in one scene read as
 * a bug, and every duplicate is a wasted generation.
 *
 * This is the offline half: given the entries and their embedding vectors, plan
 * which to keep and which to fold into it. Nothing here touches disk — the CLI
 * applies the plan, and only when asked.
 */

export type DedupCandidate = {
  id: string;
  concept: string;
  label: string;
  synonyms: string[];
  pack: StylePackId;
  /** 0..1 quality from generation-time QA; higher survives a tie. */
  quality: number;
  /** L2-normalised embedding of the entry's text. */
  vector: Float32Array | number[];
};

export type DedupCluster = {
  /** The entry that stays. */
  keep: string;
  /** Entries folded into it, most similar first. */
  drop: { id: string; score: number }[];
  /** Search terms the survivor inherits so nothing becomes unfindable. */
  mergedSynonyms: string[];
};

/** Default similarity above which two library entries are the same icon. */
export const DEFAULT_DEDUP_THRESHOLD = 0.94;

export function candidateFromEntry(entry: IconLibraryEntry, vector: Float32Array | number[]): DedupCandidate {
  const qa = entry.qa;
  // Coverage is the only continuous QA signal; a failed judgement drops the
  // entry below any passing one so a rejected icon never outranks a good one.
  const quality = qa ? (qa.depicts && qa.styleOk ? 0.5 + qa.coverage / 2 : qa.coverage / 4) : 0.25;
  return {
    id: entry.id,
    concept: entry.concept,
    label: entry.label,
    synonyms: entry.synonyms ?? [],
    pack: entryPack(entry),
    quality,
    vector,
  };
}

function cosine(a: Float32Array | number[], b: Float32Array | number[]): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < length; i += 1) dot += a[i] * b[i];
  return dot;
}

/**
 * Which of two duplicates survives: the better-QA icon, then the one carrying
 * more search terms, then the shorter id — deterministic all the way down, so
 * re-running the plan never proposes the opposite merge.
 */
function preferred(a: DedupCandidate, b: DedupCandidate): DedupCandidate {
  if (a.quality !== b.quality) return a.quality > b.quality ? a : b;
  if (a.synonyms.length !== b.synonyms.length) return a.synonyms.length > b.synonyms.length ? a : b;
  if (a.id.length !== b.id.length) return a.id.length < b.id.length ? a : b;
  return a.id <= b.id ? a : b;
}

/**
 * Group near-identical entries into clusters, one survivor each.
 *
 * Similarity is transitive here (A~B and B~C put all three together) because the
 * point is one icon per visual concept, not one per pair. Entries from DIFFERENT
 * style packs are never merged: the same concept drawn in doodle and in systems
 * is two icons on purpose.
 */
export function planIconDedup(
  candidates: DedupCandidate[],
  threshold = DEFAULT_DEDUP_THRESHOLD,
): DedupCluster[] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let current = id;
    while (parent.get(current) !== current) {
      const next = parent.get(current)!;
      parent.set(current, parent.get(next)!);
      current = next;
    }
    return current;
  };
  const union = (a: string, b: string) => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootA, rootB);
  };

  for (const candidate of candidates) parent.set(candidate.id, candidate.id);

  const pairScore = new Map<string, number>();
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      if (a.pack !== b.pack) continue;
      const score = cosine(a.vector, b.vector);
      if (score < threshold) continue;
      pairScore.set(`${a.id}|${b.id}`, score);
      pairScore.set(`${b.id}|${a.id}`, score);
      union(a.id, b.id);
    }
  }

  const groups = new Map<string, DedupCandidate[]>();
  for (const candidate of candidates) {
    const root = find(candidate.id);
    const group = groups.get(root) ?? [];
    group.push(candidate);
    groups.set(root, group);
  }

  const clusters: DedupCluster[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = group.reduce(preferred);
    const drop = group
      .filter((candidate) => candidate.id !== keep.id)
      .map((candidate) => ({ id: candidate.id, score: pairScore.get(`${keep.id}|${candidate.id}`) ?? threshold }))
      .sort((a, b) => b.score - a.score);

    // The survivor inherits every name the dropped icons answered to, so a
    // concept that used to resolve never becomes unfindable after a merge.
    const inherited = new Set(keep.synonyms);
    for (const candidate of group) {
      if (candidate.id === keep.id) continue;
      inherited.add(candidate.concept);
      inherited.add(candidate.label);
      for (const synonym of candidate.synonyms) inherited.add(synonym);
    }
    inherited.delete(keep.concept);
    inherited.delete(keep.label);

    clusters.push({
      keep: keep.id,
      drop,
      mergedSynonyms: [...inherited].map((term) => term.trim()).filter(Boolean).sort(),
    });
  }

  return clusters.sort((a, b) => a.keep.localeCompare(b.keep));
}
