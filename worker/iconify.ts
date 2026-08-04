import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { IconChoice } from "../shared/iconChoice";

/**
 * Long-tail icon fallback via Iconify (api.iconify.design). Searches a fixed set
 * of FILL-based icon sets for a concept's keywords, then normalises the monotone
 * SVG into the flat-colour-with-black-outline doodle style (so it blends with
 * OpenMoji) and caches it under assets/generated/iconify/. Used only when
 * OpenMoji has no confident match.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

// Fill-based sets only (stroke/outline sets like lucide/tabler need different
// handling). mdi + healthicons + game-icons cover science/medical/business well.
const PREFIXES = (process.env.ICONIFY_SETS || "mdi,healthicons,game-icons,fluent,ph").split(",");
// Matches the generated icon library's saturated palette (shared/iconLibrary.ts).
const PALETTE = [
  "#4da3ff",
  "#ffd43b",
  "#ff6b6b",
  "#51cf66",
  "#ffa94d",
  "#9775fa",
  "#66d9e8",
  "#f783ac",
];

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function boundedInteger(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function parseRetryAfterMs(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

/** Bounded exponential client backoff; a server Retry-After remains authoritative. */
export function iconifyRetryDelayMs(
  response: Response | null,
  attempt: number,
  random: () => number = Math.random,
  now = Date.now(),
): number {
  const configuredBase = Number(process.env.ICONIFY_RETRY_BASE_MS ?? 500);
  const configuredCap = Number(process.env.ICONIFY_RETRY_CAP_MS ?? 8_000);
  const configuredJitter = Number(process.env.ICONIFY_RETRY_JITTER ?? 0.25);
  const baseMs = Number.isFinite(configuredBase) ? Math.max(1, configuredBase) : 500;
  const capMs = Number.isFinite(configuredCap) ? Math.max(baseMs, configuredCap) : 8_000;
  const jitterRatio = Number.isFinite(configuredJitter)
    ? Math.max(0, Math.min(1, configuredJitter))
    : 0.25;
  const exponential = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const serverDelay = parseRetryAfterMs(response?.headers.get("retry-after") ?? null, now) ?? 0;
  const clientDelay = exponential + exponential * jitterRatio * Math.max(0, Math.min(1, random()));
  return Math.round(Math.max(serverDelay, clientDelay));
}

async function fetchIconify(url: string): Promise<Response> {
  const configuredTimeout = Number(process.env.ICONIFY_TIMEOUT_MS ?? 8_000);
  const timeoutMs = Number.isFinite(configuredTimeout) ? Math.max(1_000, configuredTimeout) : 8_000;
  const maxAttempts = boundedInteger(process.env.ICONIFY_RETRY_ATTEMPTS, 4, 1, 8);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response | null = null;
    try {
      response = await fetch(url, { signal: controller.signal });
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }

    if (response && (response.ok || !TRANSIENT_STATUSES.has(response.status))) {
      return response;
    }
    if (attempt >= maxAttempts) {
      if (response) return response;
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    }

    const delayMs = iconifyRetryDelayMs(response, attempt);
    if (response?.body) await response.body.cancel().catch(() => undefined);
    await sleep(delayMs);
  }

  throw new Error("Iconify request failed without a response");
}

function accentFor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

async function searchIconify(
  query: string,
  exclude?: Set<string>,
): Promise<{ prefix: string; name: string } | null> {
  const url = `https://api.iconify.design/search?query=${encodeURIComponent(query)}&prefixes=${PREFIXES.join(",")}&limit=16`;
  const response = await fetchIconify(url);
  if (!response.ok) return null;
  const data = (await response.json()) as { icons?: string[] };
  for (const id of data.icons ?? []) {
    const [prefix, name] = id.split(":");
    if (!prefix || !name) continue;
    if (exclude?.has(`iconify:${prefix}:${name}`)) continue;
    return { prefix, name };
  }
  return null;
}

function normalizeBody(body: string, w: number, h: number, accent: string): string {
  // Colour the monotone shape and add a black outline to fill paths. Paths that
  // already carry a stroke (outline sets) are left alone to avoid double strokes.
  const sw = (Math.max(w, h) / 30).toFixed(2);
  const coloured = body.replace(/fill="currentColor"/g, `fill="${accent}"`);
  return coloured.replace(
    /<path (?![^>]*stroke=)/g,
    `<path stroke="#111" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round" `,
  );
}

async function fetchAndNormalize(prefix: string, name: string): Promise<IconChoice | null> {
  const safe = `${prefix}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const rel = `assets/generated/iconify/${safe}.svg`;
  const abs = path.join(root, rel);
  const iconRef = `iconify:${prefix}:${name}`;
  const label = name.replace(/[-_]+/g, " ");
  if (existsSync(abs)) return { iconRef, svgPath: rel, label };

  const response = await fetchIconify(`https://api.iconify.design/${prefix}.json?icons=${name}`);
  if (!response.ok) return null;
  const data = (await response.json()) as {
    width?: number;
    height?: number;
    icons?: Record<string, { body: string; width?: number; height?: number }>;
  };
  const icon = data.icons?.[name];
  if (!icon) return null;
  const w = icon.width ?? data.width ?? 24;
  const h = icon.height ?? data.height ?? 24;
  const accent = accentFor(name);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" fill="${accent}">${normalizeBody(icon.body, w, h, accent)}</svg>`;
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, svg);
  return { iconRef, svgPath: rel, label };
}

export async function resolveIconifyIcon(
  query: string,
  exclude?: Set<string>,
): Promise<IconChoice | null> {
  try {
    const match = await searchIconify(query, exclude);
    if (!match) return null;
    return await fetchAndNormalize(match.prefix, match.name);
  } catch {
    return null;
  }
}
