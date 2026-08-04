import { extractJsonObject } from "../shared/extractJson";
import {
  getGoogleAccessToken,
  recordVertexSuccess,
  recordVertexThrottle,
  vertexRetryDelayMs,
  withVertexRequestSlot,
} from "./geminiClient";

/**
 * Vertex AI Gemini image generation + vision calls for the icon library.
 * Mirrors the auth/timeout/error handling of callGeminiJson (worker/agents.ts),
 * but supports image parts in both directions: reference images IN (style
 * anchors) and generated images OUT (inlineData PNG).
 */

export const ICON_IMAGE_MODEL = () => process.env.ICON_IMAGE_MODEL || "gemini-3.1-flash-lite-image";

function hasGoogleCredentials(): boolean {
  // GOOGLE_USE_ADC=1: attached-service-account credentials (GCP VM metadata).
  return Boolean(
    process.env.GOOGLE_CLOUD_PROJECT &&
    (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_USE_ADC === "1"),
  );
}

export function imageGenAvailable(): boolean {
  return hasGoogleCredentials();
}

type Part = { text: string } | { inlineData: { mimeType: string; data: string } };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const IMAGE_GENERATION_RATE_LIMIT_CODE = "IMAGE_GENERATION_RATE_LIMITED" as const;

/**
 * A routable image-model quota failure. Runtime icon generation catches this
 * exact error and switches to a checked-in asset instead of waiting for the
 * quota window to reset.
 */
export class ImageGenerationRateLimitError extends Error {
  readonly code = IMAGE_GENERATION_RATE_LIMIT_CODE;
  readonly status = 429;

  constructor(
    readonly model: string,
    readonly retryAfterMs: number,
    details?: string,
  ) {
    super(`Image model ${model} is rate limited${details ? `: ${details}` : "."}`);
    this.name = "ImageGenerationRateLimitError";
  }
}

export function isImageGenerationRateLimitError(
  error: unknown,
): error is ImageGenerationRateLimitError {
  if (error instanceof ImageGenerationRateLimitError) return true;
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    code?: unknown;
    status?: unknown;
    model?: unknown;
    retryAfterMs?: unknown;
    message?: unknown;
  };
  return (
    candidate.code === IMAGE_GENERATION_RATE_LIMIT_CODE &&
    candidate.status === 429 &&
    typeof candidate.model === "string" &&
    typeof candidate.retryAfterMs === "number" &&
    typeof candidate.message === "string"
  );
}

type ImageGenerationTransport = {
  /** Test seam; production callers use the shared Google auth client. */
  accessToken?: () => Promise<string>;
  /** Test seam; production callers use global fetch. */
  fetch?: typeof fetch;
  /** Test seam used to verify fail-fast 429 handling never sleeps. */
  sleep?: (milliseconds: number) => Promise<void>;
  /** Test seam used to verify fail-fast 429 handling skips shared throttling. */
  recordThrottle?: (retryDelayMs: number) => void;
};

async function vertexGenerateContent(
  agentName: string,
  model: string,
  parts: Part[],
  generationConfig: Record<string, unknown>,
  options: {
    failFastOnRateLimit?: boolean;
    transport?: ImageGenerationTransport;
  } = {},
): Promise<{ parts: { text?: string; inlineData?: { mimeType?: string; data?: string } }[] }> {
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  const location = process.env.VERTEX_LOCATION || "global";
  const endpoint = `https://aiplatform.googleapis.com/v1/projects/${project}/locations/${location}/publishers/google/models/${model}:generateContent`;

  const timeoutMs = Number(process.env.IMAGE_GEN_TIMEOUT_MS ?? 120000);
  const maxAttempts = Number(process.env.IMAGE_GEN_MAX_RETRIES ?? 10);
  // Image-gen quotas are per-minute and tight, and long batch runs hit transient
  // network/5xx errors too. Everything transient (429/5xx, timeouts, socket
  // errors, empty responses) retries with exponential backoff; only a definitive
  // client error (4xx other than 429) fails immediately.
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response | null = null;
    try {
      const token = await (options.transport?.accessToken ?? getGoogleAccessToken)();
      response = await withVertexRequestSlot(() =>
        (options.transport?.fetch ?? fetch)(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig,
          }),
          signal: controller.signal,
        }),
      );
    } catch (error) {
      lastError = controller.signal.aborted
        ? `timed out after ${timeoutMs}ms`
        : `transport error: ${String(error)}`;
    } finally {
      clearTimeout(timer);
    }

    if (response) {
      if (response.ok) {
        recordVertexSuccess();
        try {
          const data = await response.json();
          const outParts = data.candidates?.[0]?.content?.parts;
          if (Array.isArray(outParts) && outParts.length) {
            return { parts: outParts };
          }
          lastError = "returned no content parts";
        } catch (error) {
          lastError = `response parse error: ${String(error)}`;
        }
      } else {
        const body = await response.text().catch(() => "");
        lastError = `${response.status} ${body.slice(0, 300)}`;
        if (response.status === 429 && options.failFastOnRateLimit) {
          const retryAfterMs = vertexRetryDelayMs(response, attempt, {
            baseMs: 5_000,
            capMs: 90_000,
            multiplier: 1.8,
          });
          // A model-specific image quota must not put unrelated Vertex work
          // into the shared cooldown: this request is abandoned for local art.
          throw new ImageGenerationRateLimitError(model, retryAfterMs, lastError);
        }
        const definitiveClientError =
          response.status >= 400 && response.status < 500 && response.status !== 429;
        if (definitiveClientError) {
          throw new Error(`${agentName} failed: ${lastError}`);
        }
      }
    }

    if (attempt < maxAttempts) {
      const backoffMs = vertexRetryDelayMs(response, attempt, {
        baseMs: 5_000,
        capMs: 90_000,
        multiplier: 1.8,
      });
      if (response?.status === 429) {
        (options.transport?.recordThrottle ?? recordVertexThrottle)(backoffMs);
      }
      console.warn(
        `${agentName}: ${lastError}, retrying in ${backoffMs}ms ` +
          `(attempt ${attempt + 1}/${maxAttempts})`,
      );
      await (options.transport?.sleep ?? sleep)(backoffMs);
    }
  }
  throw new Error(`${agentName} failed after ${maxAttempts} attempts: ${lastError}`);
}

/**
 * Generate one image. Reference images (style anchors) are sent before the
 * prompt so the model locks onto the house style. Returns the PNG/JPEG bytes.
 */
export async function generateImage(input: {
  prompt: string;
  referenceImages?: Buffer[];
  model?: string;
  /** Runtime generation uses this to route quota failures to local assets. */
  failFastOnRateLimit?: boolean;
  /** Internal test seam; omit in production. */
  transport?: ImageGenerationTransport;
}): Promise<Buffer> {
  const model = input.model || ICON_IMAGE_MODEL();
  const parts: Part[] = [
    ...(input.referenceImages ?? []).map((buf) => ({
      inlineData: { mimeType: "image/png", data: buf.toString("base64") },
    })),
    { text: input.prompt },
  ];

  // Some image models reject imageConfig — retry once without it.
  const configs: Record<string, unknown>[] = [
    { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "1:1" } },
    { responseModalities: ["TEXT", "IMAGE"] },
  ];
  let lastError: unknown;
  for (const generationConfig of configs) {
    try {
      const { parts: outParts } = await vertexGenerateContent(
        "IconImageGen",
        model,
        parts,
        generationConfig,
        {
          failFastOnRateLimit: input.failFastOnRateLimit,
          transport: input.transport,
        },
      );
      const image = outParts.find((part) => part.inlineData?.data);
      if (!image?.inlineData?.data) {
        throw new Error("IconImageGen returned no image part");
      }
      return Buffer.from(image.inlineData.data, "base64");
    } catch (error) {
      lastError = error;
      // A 429 body may itself contain the digits "400" (for example in a
      // request id or quota value). Never mistake the typed quota signal for
      // an imageConfig rejection and issue a second image request.
      if (isImageGenerationRateLimitError(error)) throw error;
      // Only fall through to the reduced config on a clear 400 config rejection.
      if (!String(error).includes("400")) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Vision call returning JSON: images + prompt in, parsed JSON out. */
export async function callGeminiVisionJson(
  agentName: string,
  prompt: string,
  images: Buffer[],
  modelOverride?: string,
): Promise<unknown> {
  const model = modelOverride || process.env.GEMINI_MODEL || "gemini-3.5-flash";
  const parts: Part[] = [
    ...images.map((buf) => ({
      inlineData: { mimeType: "image/png", data: buf.toString("base64") },
    })),
    { text: prompt },
  ];
  const { parts: outParts } = await vertexGenerateContent(agentName, model, parts, {
    temperature: 0.1,
    responseMimeType: "application/json",
  });
  const text = outParts.map((part) => part.text ?? "").join("\n");
  if (!text.trim()) throw new Error(`${agentName} did not return text`);
  return extractJsonObject(text, `${agentName} response`);
}
