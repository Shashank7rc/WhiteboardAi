export type ByteRange = {
  start: number;
  end: number;
};

// Convex HTTP action responses are capped at 20 MiB. Keep a little headroom
// instead of discovering the platform limit after response headers are sent.
export const MAX_CONVEX_DOWNLOAD_BYTES = 19 * 1024 * 1024;

// Job/file URLs may be regenerated or retired, so neither successful download
// responses nor failures should be retained by browsers or intermediary caches.
export const DOWNLOAD_RESPONSE_CACHE_CONTROL = "no-store";

export type DownloadProxyUrlInput = {
  siteUrl: string | undefined;
  completed: boolean;
  jobId: string;
  videoFileId: string | undefined;
  videoSizeBytes: number | undefined;
};

/**
 * Return the bounded Convex proxy URL only when the final file is known to fit
 * inside the HTTP action response limit. The file id versions the path so a
 * retried job can never resolve through the previous final file's URL.
 */
export function downloadProxyUrl(input: DownloadProxyUrlInput): string | null {
  if (
    !input.siteUrl ||
    !input.completed ||
    !input.videoFileId ||
    !Number.isSafeInteger(input.videoSizeBytes) ||
    (input.videoSizeBytes ?? 0) <= 0 ||
    (input.videoSizeBytes ?? 0) > MAX_CONVEX_DOWNLOAD_BYTES
  ) {
    return null;
  }

  const siteUrl = input.siteUrl.replace(/\/+$/, "");
  return `${siteUrl}/download/${encodeURIComponent(input.jobId)}/${encodeURIComponent(input.videoFileId)}.mp4`;
}

/**
 * Produce a short, filesystem-safe name for the browser's Save dialog.
 * The job suffix keeps similarly named generations distinguishable.
 */
export function downloadFilename(prompt: string, jobId: string): string {
  const slug = prompt
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 52)
    .replace(/-+$/g, "");
  const suffix = jobId.replace(/[^a-zA-Z0-9]/g, "").slice(-8).toLowerCase() || "video";
  return `chalk-${slug || "explainer"}-${suffix}.mp4`;
}

/**
 * Parse the single byte-range form browsers use for media/download resumption.
 * `undefined` means no Range header; `null` means a malformed/unsatisfiable
 * range and should produce HTTP 416.
 */
export function parseByteRange(value: string | null, size: number): ByteRange | null | undefined {
  if (value === null) return undefined;
  if (!Number.isSafeInteger(size) || size <= 0) return null;

  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return {
      start: Math.max(0, size - suffixLength),
      end: size - 1,
    };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  ) {
    return null;
  }

  return {
    start,
    end: Math.min(requestedEnd, size - 1),
  };
}
