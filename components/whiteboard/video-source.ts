export type VideoSource = { url: string; kind: "hls" | "mp4" };

export function selectVideoSource(input: {
  current: VideoSource | null;
  hlsUrl: string | null;
  hlsComplete?: boolean;
  hlsFailed: boolean;
  videoUrl: string | null;
}): VideoSource | null {
  const { current, hlsUrl, hlsComplete, hlsFailed, videoUrl } = input;
  const sourceStillBelongsToJob = !current || current.url === hlsUrl || current.url === videoUrl;
  if (!sourceStillBelongsToJob) {
    return hlsUrl ? { url: hlsUrl, kind: "hls" } : videoUrl ? { url: videoUrl, kind: "mp4" } : null;
  }
  if (current?.kind === "hls" && videoUrl && (hlsFailed || hlsComplete !== true)) {
    return { url: videoUrl, kind: "mp4" };
  }
  if (current) return current;
  if (hlsUrl) return { url: hlsUrl, kind: "hls" };
  if (videoUrl) return { url: videoUrl, kind: "mp4" };
  return null;
}
