/**
 * A numeric CLI flag value.
 *
 * `Number(raw) || fallback` silently turns an explicit `0` into the fallback.
 * On the icon generator's `--limit` that meant a flag asking for NO generations
 * started an unbounded paid run instead. Zero is a legitimate value and must
 * survive; only genuinely unusable input falls back.
 */
export function numericArg(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
