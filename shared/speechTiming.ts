/**
 * Where in a spoken sentence a phrase falls.
 *
 * The narration timeline is exact at BEAT level — each clip's PCM is measured —
 * but within a beat, reveal times for individual elements are estimated, because
 * the voice (Chirp3-HD) does not report word positions. That estimate used to be
 * the phrase's CHARACTER offset as a fraction of the sentence length, which
 * assumes every character takes the same time to say. It does not:
 *
 *   "Your score can reach 850, but most people sit near 700."
 *
 * "850," is four characters — 7% of that sentence — but spoken ("eight hundred
 * fifty", plus the comma's pause) it is nearer a quarter of its duration. The
 * character model therefore places everything after a number too early, and this
 * is a system that puts numbers on screen constantly.
 *
 * So position is estimated in SYLLABLES plus punctuation pauses instead. Still an
 * estimate — only forced alignment or a mark-capable voice gives the truth — but
 * one that models what actually consumes time.
 */

/** Rough cost of a pause, in syllable-equivalents. */
const PAUSE_WEIGHT: Record<string, number> = {
  ",": 1.4,
  ";": 1.6,
  ":": 1.6,
  ".": 2.2,
  "!": 2.2,
  "?": 2.2,
  "—": 1.4,
  "–": 1.4,
};

/** Symbols that are spoken as whole words. */
const SPOKEN_SYMBOLS: Record<string, number> = {
  "%": 2, // "percent"
  $: 2, // "dollars"
  "£": 1, // "pounds"
  "€": 2, // "euros"
  "+": 1, // "plus"
  "=": 2, // "equals"
  "/": 2, // "per"
  "&": 1, // "and"
};

/** Syllables in one alphabetic word, by vowel groups — the standard heuristic. */
function wordSyllables(word: string): number {
  const clean = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!clean) return 0;
  const groups = clean.match(/[aeiouy]+/g);
  let count = groups ? groups.length : 1;
  // A trailing silent "e" ("time", "score") is not its own syllable — EXCEPT after
  // a consonant + "l", where it is the syllable: "peo-ple", "ta-ble", "lit-tle".
  const silentE =
    clean.length > 2 &&
    clean.endsWith("e") &&
    !/[aeiouy]e$/.test(clean) &&
    !/[bcdfgkmnprstvz]le$/.test(clean);
  if (silentE) count -= 1;
  return Math.max(1, count);
}

/**
 * Syllables in a run of digits, as it would be READ ALOUD.
 *
 * A four-digit run is usually a year or an amount — "850" is three digits but
 * five syllables. Roughly 1.6 syllables per digit tracks English number reading
 * far better than treating digits as characters.
 */
function digitSyllables(digits: string): number {
  return Math.max(1, Math.round(digits.length * 1.6));
}

/** Speech cost of `text` in syllable-equivalents, pauses included. */
export function spokenWeight(text: string): number {
  let weight = 0;
  const tokens = text.match(/[A-Za-z']+|\d+|[^\sA-Za-z\d]/g) ?? [];
  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      weight += digitSyllables(token);
      continue;
    }
    if (/^[A-Za-z']+$/.test(token)) {
      weight += wordSyllables(token);
      continue;
    }
    weight += SPOKEN_SYMBOLS[token] ?? PAUSE_WEIGHT[token] ?? 0;
  }
  return weight;
}

/**
 * Fraction of a sentence's spoken duration elapsed by character `index`.
 *
 * Clamped to [0, 1]; returns 0 for an empty or unmeasurable sentence so callers
 * degrade to "at the start of the beat" rather than to NaN.
 */
export function spokenFraction(narration: string, index: number): number {
  if (index <= 0) return 0;
  const total = spokenWeight(narration);
  if (total <= 0) return 0;
  const before = spokenWeight(narration.slice(0, Math.min(index, narration.length)));
  return Math.max(0, Math.min(1, before / total));
}
