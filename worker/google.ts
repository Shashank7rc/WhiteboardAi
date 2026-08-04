import * as textToSpeech from "@google-cloud/text-to-speech";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Timepoint } from "../shared/ssml";
import { scriptBeatId, type Storyboard } from "../shared/storyboard";
import { createAgenticStoryboard, type Outline } from "./agents";
import { probeDurationSeconds } from "./ffmpeg";

// Narration is synthesized PER BEAT: each beat is its own TTS clip, its duration
// is MEASURED from the returned PCM, and the master track is composed by placing
// every clip at exactly its beat's timeline offset. So the audio and the visual
// timeline agree BY CONSTRUCTION — no dependence on the voice returning SSML
// marks (Chirp3-HD doesn't), and no drift accumulating across a single-take
// estimate. Beat starts are exact; reveal sub-timing within a beat stays
// proportional (expandBeatTimepoints, using the designed beat's revealCues).

// Chirp3-HD returns LINEAR16 (16-bit mono PCM WAV) at 24 kHz.
const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2;
const WAV_HEADER_BYTES = 44;

// Timeline spacing (seconds). Per-clip synthesis drops the natural inter-sentence
// flow of a single take, so small gaps are re-inserted: a beat break, a larger
// scene break (lets the new title write in before its narration), plus lead-in
// and tail padding. All env-tunable.
const LEAD_SECONDS = Number(process.env.TTS_LEAD_SECONDS ?? 0.3);
const BEAT_GAP_SECONDS = Number(process.env.TTS_BEAT_GAP_SECONDS ?? 0.25);
const SCENE_GAP_SECONDS = Number(process.env.TTS_SCENE_GAP_SECONDS ?? 0.6);
const TAIL_SECONDS = Number(process.env.TTS_TAIL_SECONDS ?? 0.6);

export type AudioResult = {
  audioPath: string;
  timepoints: Timepoint[];
  durationSeconds: number;
  source: "google-tts";
};

// Early (pre-design) narration: the composed master track + EXACT per-beat
// timepoints (markName === scriptBeatId). The pipeline expands these to
// per-reveal timepoints once the designed storyboard is available.
export type ScriptAudioResult = {
  audioPath: string;
  beatTimepoints: Timepoint[];
  durationSeconds: number;
  source: "google-tts";
};

function hasGoogleCredentials(): boolean {
  // GOOGLE_USE_ADC=1: attached-service-account credentials (GCP VM metadata).
  return Boolean(
    process.env.GOOGLE_CLOUD_PROJECT &&
    (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_USE_ADC === "1"),
  );
}

export async function planStoryboard(prompt: string): Promise<{
  storyboard: Storyboard;
  source: "agents";
}> {
  // Every video is planned fresh by the AI director — no canned/case-study shortcuts.
  return createAgenticStoryboard(prompt);
}

function requireCredentials(): void {
  if (hasGoogleCredentials()) return;
  // No silent (literally silent) audio fallback: fail loudly so the job is
  // marked failed and the user can Resume/Regenerate, rather than shipping a
  // mute video that looks "completed".
  throw new Error(
    "Narration unavailable: Google Cloud Text-to-Speech credentials are not configured " +
      "(set GOOGLE_CLOUD_PROJECT and GOOGLE_APPLICATION_CREDENTIALS).",
  );
}

function wavFromPcm(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * BYTES_PER_SAMPLE, 28); // byte rate
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

let ttsClient: textToSpeech.v1beta1.TextToSpeechClient | undefined;

type RetryMetadata = {
  get?: (name: string) => unknown;
};

type TtsErrorLike = {
  code?: unknown;
  status?: unknown;
  metadata?: RetryMetadata;
  response?: { headers?: Headers | Record<string, unknown> };
  details?: unknown;
  statusDetails?: unknown;
  retryDelay?: unknown;
};

type RetryDelay = { seconds?: unknown; nanos?: unknown };

function boundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.max(minimum, Math.min(maximum, Math.floor(parsed)))
    : fallback;
}

export function configuredTtsConcurrency(): number {
  return boundedInteger(process.env.TTS_CONCURRENCY, 18, 1, 64);
}

function retryHeaderValue(headers: Headers | Record<string, unknown> | undefined): unknown {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get("retry-after");
  const entries = Object.entries(headers);
  return entries.find(([key]) => key.toLowerCase() === "retry-after")?.[1];
}

function firstMetadataValue(metadata: RetryMetadata | undefined, key: string): unknown {
  if (!metadata?.get) return undefined;
  const value = metadata.get(key);
  return Array.isArray(value) ? value[0] : value;
}

function durationMs(value: unknown): number | undefined {
  if (!value || typeof value !== "object") return undefined;
  const duration = value as RetryDelay;
  const seconds = Number(duration.seconds ?? 0);
  const nanos = Number(duration.nanos ?? 0);
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos) || seconds < 0 || nanos < 0)
    return undefined;
  return Math.round(seconds * 1_000 + nanos / 1_000_000);
}

function findRetryDelayMs(value: unknown, depth = 0): number | undefined {
  if (!value || depth > 3) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const delay = findRetryDelayMs(item, depth + 1);
      if (delay !== undefined) return delay;
    }
    return undefined;
  }
  if (typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const direct = durationMs(record.retryDelay);
  if (direct !== undefined) return direct;
  for (const key of ["details", "statusDetails", "error", "cause"]) {
    const delay = findRetryDelayMs(record[key], depth + 1);
    if (delay !== undefined) return delay;
  }
  return undefined;
}

/** Parse HTTP/gRPC retry metadata exposed by google-gax when it is available. */
export function ttsRetryAfterMs(error: unknown, now = Date.now()): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as TtsErrorLike;
  const retryAfterMs =
    firstMetadataValue(candidate.metadata, "retry-after-ms") ??
    firstMetadataValue(candidate.metadata, "x-retry-after-ms");
  if (retryAfterMs !== undefined) {
    const milliseconds = Number(retryAfterMs);
    if (Number.isFinite(milliseconds) && milliseconds >= 0) return Math.round(milliseconds);
  }

  const retryAfter =
    retryHeaderValue(candidate.response?.headers) ??
    firstMetadataValue(candidate.metadata, "retry-after");
  if (retryAfter !== undefined) {
    const text = String(retryAfter).trim();
    const seconds = Number(text);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
    const date = Date.parse(text);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }

  return (
    durationMs(candidate.retryDelay) ??
    findRetryDelayMs(candidate.details) ??
    findRetryDelayMs(candidate.statusDetails)
  );
}

/** Google/gRPC status codes and transport failures that are safe to retry. */
export function isTransientTtsError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as TtsErrorLike;
  const codes = [candidate.code, candidate.status];
  for (const code of codes) {
    if (typeof code === "number") {
      if ([2, 4, 8, 10, 13, 14, 429].includes(code) || (code >= 500 && code <= 599)) return true;
    }
    if (typeof code === "string") {
      const normalized = code.toUpperCase();
      if (
        [
          "UNKNOWN",
          "DEADLINE_EXCEEDED",
          "RESOURCE_EXHAUSTED",
          "ABORTED",
          "INTERNAL",
          "UNAVAILABLE",
          "ETIMEDOUT",
          "ECONNRESET",
          "EAI_AGAIN",
        ].includes(normalized)
      ) {
        return true;
      }
      const numeric = Number(code);
      if (Number.isFinite(numeric) && (numeric === 429 || (numeric >= 500 && numeric <= 599)))
        return true;
    }
  }
  return false;
}

/** Positive-jitter exponential backoff that never undercuts a server retry hint. */
export function ttsRetryDelayMs(
  error: unknown,
  attempt: number,
  options: { baseMs?: number; capMs?: number; random?: () => number } = {},
): number {
  const baseMs = options.baseMs ?? 800;
  const capMs = options.capMs ?? 20_000;
  const exponential = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const floor = Math.max(exponential, ttsRetryAfterMs(error) ?? 0);
  const configuredJitter = Number(process.env.TTS_RETRY_JITTER ?? 0.25);
  const jitterRatio = Number.isFinite(configuredJitter)
    ? Math.max(0, Math.min(1, configuredJitter))
    : 0.25;
  const random = options.random ?? Math.random;
  return Math.round(floor + floor * jitterRatio * Math.max(0, Math.min(1, random())));
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// One beat → raw 16-bit PCM. Chirp3-HD is a literal TTS model (ignores SSML), so
// each clip is just the plain sentence; personality is voice + speaking rate.
async function synthesizeClip(text: string): Promise<Buffer> {
  ttsClient ??= new textToSpeech.v1beta1.TextToSpeechClient();
  const languageCode = process.env.GOOGLE_TTS_LANGUAGE || "en-US";
  const voiceName = process.env.GOOGLE_TTS_VOICE || "en-US-Chirp3-HD-Charon";
  const ttsTimeoutMs = Number(process.env.TTS_TIMEOUT_MS ?? 120000);
  // Reference explainers narrate at ~125-140 wpm (calm, instructional); the
  // voice default lands well above that.
  const speakingRate = Number(process.env.TTS_SPEAKING_RATE ?? 0.93);
  const audioConfig: textToSpeech.protos.google.cloud.texttospeech.v1beta1.IAudioConfig = {
    audioEncoding: "LINEAR16",
    sampleRateHertz: SAMPLE_RATE,
  };
  if (Number.isFinite(speakingRate) && speakingRate > 0) audioConfig.speakingRate = speakingRate;

  const request: textToSpeech.protos.google.cloud.texttospeech.v1beta1.ISynthesizeSpeechRequest = {
    input: { text },
    voice: { languageCode, name: voiceName },
    audioConfig,
  };
  const [response] = await ttsClient.synthesizeSpeech(request, { timeout: ttsTimeoutMs });
  if (!response.audioContent) {
    throw new Error("Google TTS returned no audio content");
  }
  // LINEAR16 responses are WAV — strip the 44-byte header to raw PCM.
  return Buffer.from(response.audioContent as Uint8Array).subarray(WAV_HEADER_BYTES);
}

async function synthesizeClipWithRetries(text: string, id: string): Promise<Buffer> {
  let lastError: unknown;
  const maximumAttempts = boundedInteger(process.env.TTS_RETRY_ATTEMPTS, 4, 1, 8);
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    try {
      return await synthesizeClip(text);
    } catch (error) {
      lastError = error;
      if (!isTransientTtsError(error) || attempt >= maximumAttempts) break;
      const delayMs = ttsRetryDelayMs(error, attempt);
      console.warn(
        `TTS rate-limit/transient failure for beat "${id}"; retrying in ${delayMs}ms ` +
          `(attempt ${attempt + 1}/${maximumAttempts})`,
      );
      await sleep(delayMs);
    }
  }
  throw new Error(
    `TTS failed for beat "${id}" after at most ${maximumAttempts} attempts: ${String(lastError)}`,
  );
}

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

type ScriptUnit = { id: string; text: string; sceneIndex: number };

function extractScriptUnits(scenes: Outline["scenes"]): ScriptUnit[] {
  const units: ScriptUnit[] = [];
  scenes.forEach((scene, sceneIndex) => {
    scene.beats.forEach((beat, beatIndex) => {
      const text = (
        typeof beat === "string" ? beat : (beat as { narration: string }).narration
      ).trim();
      if (text) units.push({ id: scriptBeatId(sceneIndex, beatIndex), text, sceneIndex });
    });
  });
  return units;
}

// Narrate the polished SCRIPT (before scene design exists) so TTS runs in
// parallel with the scene designers. Each beat is a separate clip; the timeline
// is built from measured durations and the master WAV is composed to match.
export async function synthesizeScriptNarration(
  script: Outline,
  outputDir: string,
): Promise<ScriptAudioResult> {
  requireCredentials();

  const units = extractScriptUnits(script.scenes);
  if (!units.length) {
    throw new Error("Narration has no spoken beats to synthesize.");
  }

  // 18 is exactly 50% above the previous default of 12. mapPool still bounds
  // active RPCs, while per-request retries back off independently on pressure.
  const concurrency = configuredTtsConcurrency();
  const clips = await mapPool(units, concurrency, async (unit) => ({
    id: unit.id,
    pcm: await synthesizeClipWithRetries(unit.text, unit.id),
  }));
  const pcmById = new Map(clips.map((clip) => [clip.id, clip.pcm]));

  // Build the timeline from measured durations, then compose the master track by
  // placing each clip at exactly its beat's start offset (sample-aligned).
  const beatTimepoints: Timepoint[] = [];
  const placements: { offsetBytes: number; pcm: Buffer }[] = [];
  let cursor = LEAD_SECONDS;
  let prevScene = -1;
  for (const unit of units) {
    if (prevScene !== -1)
      cursor += unit.sceneIndex !== prevScene ? SCENE_GAP_SECONDS : BEAT_GAP_SECONDS;
    prevScene = unit.sceneIndex;
    beatTimepoints.push({ markName: unit.id, timeSeconds: cursor });
    const pcm = pcmById.get(unit.id) ?? Buffer.alloc(0);
    placements.push({ offsetBytes: Math.round(cursor * SAMPLE_RATE) * BYTES_PER_SAMPLE, pcm });
    cursor += pcm.length / (SAMPLE_RATE * BYTES_PER_SAMPLE);
  }
  const durationSeconds = cursor + TAIL_SECONDS;

  const master = Buffer.alloc(Math.ceil(durationSeconds * SAMPLE_RATE) * BYTES_PER_SAMPLE);
  for (const placement of placements) {
    const end = Math.min(placement.offsetBytes + placement.pcm.length, master.length);
    if (end > placement.offsetBytes)
      placement.pcm.copy(master, placement.offsetBytes, 0, end - placement.offsetBytes);
  }

  const audioPath = path.join(outputDir, "narration.wav");
  await writeFile(audioPath, wavFromPcm(master, SAMPLE_RATE));
  // Persist exact timing so a Resume that reuses the WAV keeps exact sync.
  await writeFile(
    path.join(outputDir, "narration-timing.json"),
    `${JSON.stringify({ version: 1, durationSeconds, beatTimepoints }, null, 2)}\n`,
    "utf8",
  );

  return { audioPath, beatTimepoints, durationSeconds, source: "google-tts" };
}

// Reuse a checkpoint's composed narration (Resume): the WAV plus the exact
// per-beat timing captured when it was first synthesized. Returns null when no
// usable checkpoint exists so the caller synthesizes fresh.
export async function loadNarrationCheckpoint(
  outputDir: string,
): Promise<ScriptAudioResult | null> {
  const audioPath = path.join(outputDir, "narration.wav");
  try {
    const durationSeconds = await probeDurationSeconds(audioPath);
    if (!(durationSeconds > 1)) return null;
    let beatTimepoints: Timepoint[] = [];
    try {
      const timing = JSON.parse(
        await readFile(path.join(outputDir, "narration-timing.json"), "utf8"),
      ) as {
        beatTimepoints?: Timepoint[];
      };
      if (Array.isArray(timing.beatTimepoints)) beatTimepoints = timing.beatTimepoints;
    } catch {
      // Timing sidecar missing/corrupt — reuse the audio, fall back to the
      // scaled estimate for timing (structure still matches the script).
    }
    return { audioPath, beatTimepoints, durationSeconds, source: "google-tts" };
  } catch {
    return null;
  }
}
