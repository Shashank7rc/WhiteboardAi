/**
 * Retiring the OpenMoji fallback.
 *
 * OpenMoji is a second visual dialect. Every time a scene falls back to it the
 * video mixes house icons with emoji-flat ones, which is exactly what the house
 * library exists to prevent — so the fallback is meant to be temporary.
 *
 * It cannot simply be deleted: while library coverage is partial, dropping it
 * would leave blank slots instead of slightly-off icons. So retirement is a
 * switch with a measured precondition, not a code change.
 *
 * - `ICON_OPENMOJI_FALLBACK=off` disables the tier now (for testing what a
 *   library-only video looks like, or once coverage is genuinely there).
 * - `--coverage` on the generator reports the fraction; at or above
 *   OPENMOJI_RETIREMENT_COVERAGE the fallback can be turned off for good.
 */

/** Fraction of OpenMoji concepts the library must cover before retiring it. */
export const OPENMOJI_RETIREMENT_COVERAGE = 0.9;

/**
 * Whether the OpenMoji fallback tier is still allowed to resolve icons.
 * Read per call (not cached) so a test or a worker can flip it at runtime.
 */
export function openMojiFallbackEnabled(): boolean {
  const flag = (process.env.ICON_OPENMOJI_FALLBACK ?? "on").trim().toLowerCase();
  return flag !== "off" && flag !== "false" && flag !== "0";
}
