import { GoogleAuth } from "google-auth-library";

/**
 * Vertex AI text embeddings (model from EMBED_MODEL, default gemini-embedding-001,
 * 768-dim). Used to index the icon-library + OpenMoji sets and to embed concept
 * queries for nearest-neighbour icon lookup. IMPORTANT: EMBED_MODEL must stay the
 * SAME model the prebuilt embedding indexes were built with, or query/doc
 * vectors won't be comparable.
 */

export const EMBED_DIM = 768;

type EmbeddingPrediction = { embeddings?: { values?: number[] } };
type EmbeddingResponse = { predictions?: EmbeddingPrediction[] };

type EmbeddingRetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  maximumDelayMs?: number;
  fetch?: typeof fetch;
  sleep?: (milliseconds: number) => Promise<void>;
  random?: () => number;
};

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

export function configuredEmbeddingConcurrency(): number {
  return boundedInteger(process.env.EMBED_CONCURRENCY, 2, 1, 8);
}

function hasCredentials(): boolean {
  // GOOGLE_USE_ADC=1: attached-service-account credentials (GCP VM metadata).
  return Boolean(
    process.env.GOOGLE_CLOUD_PROJECT &&
    (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_USE_ADC === "1"),
  );
}

let authClient: Awaited<ReturnType<GoogleAuth["getClient"]>> | null = null;
async function getToken(): Promise<string> {
  if (!authClient) {
    const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/cloud-platform"] });
    authClient = await auth.getClient();
  }
  const token = await authClient.getAccessToken();
  if (!token.token) throw new Error("Failed to obtain Google access token for embeddings");
  return token.token;
}

export function embeddingsAvailable(): boolean {
  return hasCredentials();
}

/**
 * Embed a batch of texts. `taskType` is RETRIEVAL_DOCUMENT for the icon index and
 * RETRIEVAL_QUERY for concept lookups. Returns L2-normalised vectors so that
 * cosine similarity is a plain dot product.
 */
export async function embedTexts(
  texts: string[],
  taskType: "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" = "RETRIEVAL_QUERY",
  onProgress?: (done: number, total: number) => void,
): Promise<number[][]> {
  if (!texts.length) return [];
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  const location = process.env.VERTEX_EMBED_LOCATION || "us-central1";
  const model = process.env.EMBED_MODEL || "gemini-embedding-001";
  const endpoint = `https://${location}-aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:predict`;
  const token = await getToken();

  const batchSize = model.includes("gemini") ? 100 : 25;
  // The project's embedding quota rejects bursts, so pace requests apart.
  const delayMs = model.includes("gemini") ? Number(process.env.EMBED_DELAY_MS ?? 3000) : 0;
  const batches = Array.from({ length: Math.ceil(texts.length / batchSize) }, (_, index) => {
    const start = index * batchSize;
    return { start, texts: texts.slice(start, start + batchSize) };
  });
  // Serial batching was the old default. Two lanes are the safe rounded-up
  // 50% increase (1 * 1.5 => 2), with independent pacing between requests in
  // each lane so a large index does not create an unbounded burst.
  const concurrency = configuredEmbeddingConcurrency();
  let completed = 0;
  const predictions = await mapOrderedWithConcurrency(
    batches,
    concurrency,
    delayMs,
    async (batch) => {
      const data = await postEmbeddingWithRetry(endpoint, token, {
        instances: batch.texts.map((content) => ({ content, task_type: taskType })),
        parameters: { outputDimensionality: EMBED_DIM },
      });
      const vectors = (data.predictions ?? []).map((pred) =>
        normalize(pred.embeddings?.values ?? []),
      );
      completed += batch.texts.length;
      onProgress?.(Math.min(completed, texts.length), texts.length);
      return vectors;
    },
  );
  return predictions.flat();
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Ordered bounded parallel map; every lane is paced independently. */
export async function mapOrderedWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  delayMs: number,
  map: (item: T, index: number) => Promise<R>,
  sleepFn: (milliseconds: number) => Promise<void> = sleep,
): Promise<R[]> {
  if (!items.length) return [];
  const workerCount = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results: R[] = new Array(items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async (_, lane) => {
      let first = true;
      for (let index = lane; index < items.length; index += workerCount) {
        if (!first && delayMs > 0) await sleepFn(delayMs);
        first = false;
        results[index] = await map(items[index], index);
      }
    }),
  );
  return results;
}

/** Parse both legal Retry-After forms (delta seconds or an HTTP date). */
export function embeddingRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** Positive-jitter exponential delay, never shorter than Retry-After. */
export function embeddingRetryDelayMs(
  response: Response | null,
  attempt: number,
  options: Pick<EmbeddingRetryOptions, "baseDelayMs" | "maximumDelayMs" | "random"> = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const maximumDelayMs = options.maximumDelayMs ?? 30_000;
  const exponential = Math.min(maximumDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const serverDelay = embeddingRetryAfterMs(response?.headers.get("retry-after") ?? null) ?? 0;
  const floor = Math.max(exponential, serverDelay);
  const configuredJitter = Number(process.env.EMBED_RETRY_JITTER ?? 0.25);
  const jitterRatio = Number.isFinite(configuredJitter)
    ? Math.max(0, Math.min(1, configuredJitter))
    : 0.25;
  const random = options.random ?? Math.random;
  return Math.round(floor + floor * jitterRatio * Math.max(0, Math.min(1, random())));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export async function postEmbeddingWithRetry(
  endpoint: string,
  token: string,
  body: unknown,
  options: EmbeddingRetryOptions = {},
): Promise<EmbeddingResponse> {
  const attempts = options.attempts ?? boundedInteger(process.env.EMBED_RETRY_ATTEMPTS, 7, 1, 10);
  const fetchImpl = options.fetch ?? fetch;
  const sleepFn = options.sleep ?? sleep;
  let lastFailure = "rate limited";
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let response: Response | null = null;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.ok) return response.json() as Promise<EmbeddingResponse>;
      const responseText = await response.text();
      lastFailure = `${response.status} ${responseText}`.trim();
      if (!isRetryableStatus(response.status)) {
        throw new Error(`Vertex embeddings failed: ${lastFailure}`);
      }
    } catch (error) {
      // Preserve explicit permanent HTTP failures; fetch transport errors are
      // transient and use the same bounded backoff path as 5xx responses.
      if (error instanceof Error && error.message.startsWith("Vertex embeddings failed:"))
        throw error;
      lastFailure = String(error);
    }

    if (attempt >= attempts) break;
    const delayMs = embeddingRetryDelayMs(response, attempt, options);
    await sleepFn(delayMs);
  }
  throw new Error(`Vertex embeddings failed after ${attempts} attempts: ${lastFailure}`);
}

function normalize(vec: number[]): number[] {
  let sum = 0;
  for (const v of vec) sum += v * v;
  const norm = Math.sqrt(sum) || 1;
  return vec.map((v) => v / norm);
}
