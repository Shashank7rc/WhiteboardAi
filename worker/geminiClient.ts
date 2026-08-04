import { GoogleAuth } from "google-auth-library";
import { AsyncLocalStorage } from "node:async_hooks";
import { extractJsonObject } from "../shared/extractJson";

export type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: "image/jpeg" | "image/png"; data: string } };

export type GeminiSource = { title: string; uri: string };
export type ResearchResult = { brief: string; sources: GeminiSource[] };

export function hasGoogleCredentials(): boolean {
  return Boolean(
    process.env.GOOGLE_CLOUD_PROJECT &&
    (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_USE_ADC === "1"),
  );
}

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

const CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const googleAuth = new GoogleAuth({ scopes: [CLOUD_PLATFORM_SCOPE] });
type GoogleAuthClient = Awaited<ReturnType<GoogleAuth["getClient"]>>;
let authClientPromise: Promise<GoogleAuthClient> | undefined;
let tokenRefreshPromise: Promise<string> | undefined;
let cachedToken: { value: string; expiresAt: number } | undefined;

function boundedInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

/**
 * Reuse one ADC/service-account client and its access token across all Gemini
 * reasoning, vision, and image requests in this worker process. Google auth
 * clients already refresh tokens, but sharing the in-flight refresh also avoids
 * a metadata-server burst when several scene agents start together.
 */
export async function getGoogleAccessToken(): Promise<string> {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAt - now > 60_000) return cachedToken.value;
  if (tokenRefreshPromise) return tokenRefreshPromise;

  tokenRefreshPromise = (async () => {
    authClientPromise ??= googleAuth.getClient();
    const client = await authClientPromise;
    const token = await client.getAccessToken();
    if (!token.token) throw new Error("Failed to obtain a Google Cloud access token");
    // ADC exposes expiry_date. Use a deliberately short cache only when a
    // credential implementation does not expose it, so refresh remains safe.
    const expiresAt = client.credentials.expiry_date ?? Date.now() + 5 * 60_000;
    cachedToken = { value: token.token, expiresAt };
    return token.token;
  })();
  try {
    return await tokenRefreshPromise;
  } finally {
    tokenRefreshPromise = undefined;
  }
}

export type VertexRequestPriority = "high" | "normal" | "low";
export const DEFAULT_VERTEX_MAX_CONCURRENCY = 18;
type VertexWaiter = { resolve: () => void };
const vertexWaiters: Record<VertexRequestPriority, VertexWaiter[]> = {
  high: [],
  normal: [],
  low: [],
};
const vertexPriorityContext = new AsyncLocalStorage<VertexRequestPriority>();
let vertexActive = 0;
/*
 * One budget for every Vertex call: scene design, its repairs, visual QA, icon
 * reranking and image generation all queue here.
 *
 * This was 3, and it was the single biggest cost in the product. An instrumented
 * run measured `storyboard_design` at 1169s of a 1234s pipeline — 95% — with the
 * first HLS segment published at 426s and playback stalling 456s later. Seven
 * scenes plus their repairs plus QA plus reranking, all through three slots, and
 * `SCENE_DESIGN_CONCURRENCY` was fiction because this cap sat under it. Worse,
 * the prefix runs at "high" priority, so at three slots the low-priority tail
 * design could not start at all until the opening had finished rendering.
 *
 * That same run logged ZERO throttles over twenty minutes, so the sustainable
 * rate was never anywhere near three — the pipeline simply never probed for it.
 * The AIMD below is what makes a higher ceiling safe: a 429 halves the limit and
 * starts a cooldown, and it climbs back one slot per four clean calls. It finds
 * the real quota on its own. Note that halving from 18 still lands at 9, above
 * the old fixed ceiling, so this is better than 3 even under quota pressure.
 *
 * Concurrency is pure scheduling. Every call receives identical inputs whatever
 * order it runs in, so this cannot change a frame of content or layout.
 */
let vertexLimit = boundedInteger(
  process.env.VERTEX_MAX_CONCURRENCY,
  DEFAULT_VERTEX_MAX_CONCURRENCY,
  1,
  32,
);
let vertexCooldownUntil = 0;
let vertexSuccessStreak = 0;
let vertexWakeTimer: ReturnType<typeof setTimeout> | undefined;

function configuredVertexLimit(): number {
  return boundedInteger(process.env.VERTEX_MAX_CONCURRENCY, DEFAULT_VERTEX_MAX_CONCURRENCY, 1, 32);
}

function scheduleVertexDrain(delayMs: number): void {
  if (vertexWakeTimer) clearTimeout(vertexWakeTimer);
  vertexWakeTimer = setTimeout(
    () => {
      vertexWakeTimer = undefined;
      drainVertexWaiters();
    },
    Math.max(1, delayMs),
  );
}

function drainVertexWaiters(): void {
  const configured = configuredVertexLimit();
  vertexLimit = Math.min(vertexLimit, configured);
  const cooldownMs = vertexCooldownUntil - Date.now();
  if (cooldownMs > 0) {
    if (vertexWaiterCount() > 0) scheduleVertexDrain(cooldownMs);
    return;
  }
  while (vertexWaiterCount() > 0 && vertexActive < vertexLimit) {
    const waiter =
      vertexWaiters.high.shift() ?? vertexWaiters.normal.shift() ?? vertexWaiters.low.shift();
    if (!waiter) break;
    vertexActive += 1;
    waiter.resolve();
  }
}

function vertexWaiterCount(): number {
  return vertexWaiters.high.length + vertexWaiters.normal.length + vertexWaiters.low.length;
}

async function acquireVertexSlot(priority: VertexRequestPriority): Promise<void> {
  await new Promise<void>((resolve) => {
    vertexWaiters[priority].push({ resolve });
    drainVertexWaiters();
  });
}

/** Propagate request priority through nested agent, image, and asset calls. */
export function withVertexPriority<T>(
  priority: VertexRequestPriority,
  task: () => Promise<T>,
): Promise<T> {
  return vertexPriorityContext.run(priority, task);
}

/** Share one bounded request budget across scene design, visual QA, and image generation. */
export async function withVertexRequestSlot<T>(
  task: () => Promise<T>,
  priority: VertexRequestPriority = vertexPriorityContext.getStore() ?? "normal",
): Promise<T> {
  await acquireVertexSlot(priority);
  try {
    return await task();
  } finally {
    vertexActive -= 1;
    drainVertexWaiters();
  }
}

/** AIMD-style response to quota pressure: halve concurrency and pause new calls. */
export function recordVertexThrottle(retryDelayMs: number): void {
  const now = Date.now();
  // One saturated wave can return several 429s at nearly the same time. Treat
  // those responses as one congestion episode instead of repeatedly halving
  // 18 -> 9 -> 4 -> 2 -> 1 before any reduced-rate request has been tried.
  // A 429 after the cooldown expires begins a new episode and halves again.
  if (now >= vertexCooldownUntil) {
    vertexLimit = Math.max(1, Math.floor(vertexLimit / 2));
  }
  vertexSuccessStreak = 0;
  vertexCooldownUntil = Math.max(vertexCooldownUntil, now + Math.max(1, retryDelayMs));
  drainVertexWaiters();
}

/** Recover concurrency gradually after a configurable streak of successful calls. */
export function recordVertexSuccess(): void {
  const configured = configuredVertexLimit();
  if (vertexLimit >= configured || Date.now() < vertexCooldownUntil) return;
  vertexSuccessStreak += 1;
  const recoverySuccesses = boundedInteger(process.env.VERTEX_RECOVERY_SUCCESSES, 4, 1, 100);
  if (vertexSuccessStreak >= recoverySuccesses) {
    vertexLimit += 1;
    vertexSuccessStreak = 0;
    drainVertexWaiters();
  }
}

/** Parse both legal Retry-After forms (delta seconds or an HTTP date). */
export function parseRetryAfterMs(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** Exponential backoff with positive jitter, never shorter than Retry-After. */
export function vertexRetryDelayMs(
  response: Response | null,
  attempt: number,
  options: { baseMs?: number; capMs?: number; multiplier?: number } = {},
): number {
  const baseMs = options.baseMs ?? 2_000;
  const capMs = options.capMs ?? 60_000;
  const multiplier = options.multiplier ?? 2;
  const exponential = Math.min(capMs, baseMs * multiplier ** Math.max(0, attempt - 1));
  const serverDelay = parseRetryAfterMs(response?.headers.get("retry-after") ?? null) ?? 0;
  const floor = Math.max(exponential, serverDelay);
  const configuredJitter = Number(process.env.VERTEX_RETRY_JITTER ?? 0.25);
  const jitterRatio = Number.isFinite(configuredJitter)
    ? Math.max(0, Math.min(1, configuredJitter))
    : 0.25;
  return Math.round(floor + floor * jitterRatio * Math.random());
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Shared Vertex JSON transport for every reasoning agent. */
export async function callGeminiJsonParts(
  agentName: string,
  parts: GeminiPart[],
  temperature = 0.25,
  modelOverride?: string,
  attempt = 1,
): Promise<unknown> {
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  const location = process.env.VERTEX_LOCATION || "global";
  const model = modelOverride || process.env.GEMINI_MODEL || "gemini-3.5-flash";
  const endpoint = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
  const timeoutMs = Number(process.env.GEMINI_TIMEOUT_MS ?? 90_000);
  const maximumAttempts = boundedInteger(process.env.GEMINI_RETRY_ATTEMPTS, 4, 1, 12);
  let response: Response | undefined;
  for (let currentAttempt = attempt; currentAttempt <= maximumAttempts; currentAttempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const token = await getGoogleAccessToken();
      response = await withVertexRequestSlot(() =>
        fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: { temperature, responseMimeType: "application/json" },
          }),
          signal: controller.signal,
        }),
      );
    } catch (error) {
      const reason = controller.signal.aborted
        ? `timed out after ${timeoutMs}ms (no response from Vertex)`
        : `request failed: ${String(error)}`;
      if (currentAttempt >= maximumAttempts) throw new Error(`${agentName} ${reason}`);
      const backoffMs = vertexRetryDelayMs(null, currentAttempt);
      console.warn(
        `${agentName}: ${reason}, retrying in ${backoffMs}ms ` +
          `(attempt ${currentAttempt + 1}/${maximumAttempts})`,
      );
      await sleep(backoffMs);
      continue;
    } finally {
      clearTimeout(timer);
    }

    if (response.ok) {
      recordVertexSuccess();
      break;
    }
    const body = await response.text();
    if (!TRANSIENT_STATUSES.has(response.status) || currentAttempt >= maximumAttempts) {
      throw new Error(`${agentName} failed: ${response.status} ${body}`);
    }
    const backoffMs = vertexRetryDelayMs(response, currentAttempt);
    if (response.status === 429) recordVertexThrottle(backoffMs);
    console.warn(
      `${agentName}: ${response.status} from Vertex, retrying in ${backoffMs}ms ` +
        `(attempt ${currentAttempt + 1}/${maximumAttempts})`,
    );
    await sleep(backoffMs);
  }
  if (!response?.ok) throw new Error(`${agentName} did not receive a successful response`);

  const data = (await response.json()) as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = data.candidates?.[0]?.content?.parts?.map((part) => part.text ?? "").join("\n");
  if (!text) throw new Error(`${agentName} did not return text`);
  return extractJsonObject(text, "Gemini response");
}

export async function callGeminiJson(
  agentName: string,
  prompt: string,
  temperature = 0.25,
  modelOverride?: string,
): Promise<unknown> {
  return callGeminiJsonParts(agentName, [{ text: prompt }], temperature, modelOverride);
}

async function callGeminiGrounded(
  agentName: string,
  prompt: string,
  modelOverride?: string,
): Promise<{ text: string; sources: GeminiSource[] }> {
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  const location = process.env.VERTEX_LOCATION || "global";
  const model =
    modelOverride || process.env.RESEARCH_MODEL || process.env.GEMINI_MODEL || "gemini-3.5-flash";
  const endpoint = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;
  const timeoutMs = Number(process.env.RESEARCH_TIMEOUT_MS ?? 45_000);
  const maximumAttempts = boundedInteger(process.env.RESEARCH_RETRY_ATTEMPTS, 2, 1, 6);
  let response: Response | undefined;
  for (let currentAttempt = 1; currentAttempt <= maximumAttempts; currentAttempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const token = await getGoogleAccessToken();
      response = await withVertexRequestSlot(() =>
        fetch(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            tools: [{ googleSearch: {} }],
            generationConfig: { temperature: 0.2 },
          }),
          signal: controller.signal,
        }),
      );
    } catch (error) {
      const reason = controller.signal.aborted
        ? `timed out after ${timeoutMs}ms`
        : `request failed: ${String(error)}`;
      if (currentAttempt >= maximumAttempts) throw new Error(`${agentName} ${reason}`);
      await sleep(vertexRetryDelayMs(null, currentAttempt));
      continue;
    } finally {
      clearTimeout(timer);
    }
    if (response.ok) {
      recordVertexSuccess();
      break;
    }
    const body = await response.text();
    if (!TRANSIENT_STATUSES.has(response.status) || currentAttempt >= maximumAttempts) {
      throw new Error(`${agentName} failed: ${response.status} ${body}`);
    }
    const backoffMs = vertexRetryDelayMs(response, currentAttempt);
    if (response.status === 429) recordVertexThrottle(backoffMs);
    await sleep(backoffMs);
  }
  if (!response?.ok) throw new Error(`${agentName} did not receive a successful response`);

  const data = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
      groundingMetadata?: {
        groundingChunks?: Array<{ web?: { title?: string; uri?: string } }>;
      };
    }>;
  };
  const candidate = data.candidates?.[0];
  const text = (candidate?.content?.parts ?? [])
    .map((part) => part.text ?? "")
    .join("\n")
    .trim();
  const sources: GeminiSource[] = [];
  const seen = new Set<string>();
  for (const chunk of candidate?.groundingMetadata?.groundingChunks ?? []) {
    const web = chunk.web;
    if (!web?.uri || seen.has(web.uri)) continue;
    seen.add(web.uri);
    sources.push({ title: web.title ?? web.uri, uri: web.uri });
  }
  return { text, sources };
}

/** Best-effort current-fact enrichment that never blocks a video. */
export async function researchTopic(prompt: string): Promise<ResearchResult | null> {
  if ((process.env.WEB_RESEARCH ?? "on").trim().toLowerCase() === "off") return null;
  if (!hasGoogleCredentials()) return null;

  const today = new Date().toISOString().slice(0, 10);
  const researchPrompt = `You are the fact-checker/researcher for a short explainer video. Today is ${today}.

Topic: "${prompt}"

Decide if an accurate video on this topic needs CURRENT or RECENTLY-CHANGED real-world information —
things like news, prices, versions/releases, standings, records, counts, dates, "latest", "current",
"today", "this year", or anything that changes over time and where training data may be stale.

- If it does: search the web and return a tight brief (<= 180 words) of the key up-to-date facts,
  including concrete values and dates where relevant. Use verifiable facts only.
- If the topic is timeless or conceptual, reply with exactly: NO_RESEARCH_NEEDED`;

  try {
    const { text, sources } = await callGeminiGrounded("WebResearch", researchPrompt);
    const cleaned = text.replace(/^```[a-z]*\s*|\s*```$/g, "").trim();
    if (!cleaned || /^NO_RESEARCH_NEEDED\b/i.test(cleaned) || cleaned.length < 24) {
      console.log("Web research: topic is timeless — no live facts needed.");
      return null;
    }
    console.log(`Web research: gathered ${sources.length} source(s) of current facts.`);
    return { brief: cleaned, sources };
  } catch (error) {
    console.warn(`Web research failed (non-fatal; proceeding without it): ${String(error)}`);
    return null;
  }
}
