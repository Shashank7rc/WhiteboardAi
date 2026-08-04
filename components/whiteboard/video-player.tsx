"use client";

import { Captions, CaptionsOff } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { selectVideoSource, type VideoSource } from "./video-source";
import { hlsAutoplayHasEnoughBuffer } from "./video-buffer";
import { captionTracksAreShowing, setCaptionTracksEnabled } from "./video-captions";

/**
 * The job's video surface, with live streaming:
 *   • If a live HLS stream exists when the player first attaches, it stays on
 *     HLS while healthy. Completion appends #EXT-X-ENDLIST; a fatal stream error
 *     instead falls back to the canonical MP4 as soon as that URL is available.
 *   • If there's no live stream at attach time (a fresh load of a completed
 *     job), it plays the MP4.
 * A healthy source stays locked to avoid resetting playback. Fatal HLS errors
 * retain the current position and fall back once the completed MP4 is available.
 */
export function VideoPlayer({
  hlsUrl,
  hlsComplete,
  videoUrl,
  captionUrl,
  label,
}: {
  hlsUrl: string | null;
  hlsComplete?: boolean;
  videoUrl: string | null;
  captionUrl?: string | null;
  label: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const trackRef = useRef<HTMLTrackElement>(null);
  const hlsRef = useRef<{ destroy: () => void } | null>(null);
  const videoUrlRef = useRef(videoUrl);
  const hlsCompleteRef = useRef(hlsComplete === true);
  const autoplayCheckRef = useRef<(() => void) | null>(null);
  const fallbackPlaybackRef = useRef<{ time: number; shouldPlay: boolean } | null>(null);
  const [src, setSrc] = useState<VideoSource | null>(null);
  const [hlsFailed, setHlsFailed] = useState(false);
  const [captionsEnabled, setCaptionsEnabled] = useState(true);
  const descriptionId = useId();

  // HLS callbacks can outlive the render that created them, while the completed
  // MP4 normally arrives in a later render. Read the latest fallback URL without
  // rebuilding a healthy hls.js instance whenever that prop changes.
  useEffect(() => {
    videoUrlRef.current = videoUrl;
  }, [videoUrl]);

  useEffect(() => {
    hlsCompleteRef.current = hlsComplete === true;
    autoplayCheckRef.current?.();
  }, [hlsComplete]);

  useEffect(() => {
    const sourceStillBelongsToJob = !src || src.url === hlsUrl || src.url === videoUrl;
    if (!sourceStillBelongsToJob) {
      fallbackPlaybackRef.current = null;
      setHlsFailed(false);
    }
    const next = selectVideoSource({
      current: src,
      hlsUrl,
      hlsComplete,
      hlsFailed: sourceStillBelongsToJob ? hlsFailed : false,
      videoUrl,
    });
    if (next?.url !== src?.url || next?.kind !== src?.kind) {
      if (sourceStillBelongsToJob && src?.kind === "hls" && next?.kind === "mp4") {
        const video = ref.current;
        fallbackPlaybackRef.current ??= {
          time: video && Number.isFinite(video.currentTime) ? video.currentTime : 0,
          shouldPlay: Boolean(video && !video.paused && !video.ended),
        };
      }
      setSrc(next);
    }
  }, [src, hlsComplete, hlsFailed, hlsUrl, videoUrl]);

  useEffect(() => {
    const video = ref.current;
    if (!video || !src) return;
    let cancelled = false;
    let sourceReady = src.kind === "mp4";
    let requireHlsRunway = false;
    let recoveryAttempted = false;
    let fallbackRestored = false;
    let autoplayAttempted = false;
    const fallbackPlayback = src.kind === "mp4" ? fallbackPlaybackRef.current : null;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const playWhenReady = () => {
      if (cancelled || !sourceReady || video.readyState < HTMLMediaElement.HAVE_METADATA) {
        return;
      }
      if (fallbackPlayback && !fallbackRestored) {
        const duration =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : Number.POSITIVE_INFINITY;
        const restoredTime = Math.max(0, Math.min(fallbackPlayback.time, duration - 0.05));
        if (Number.isFinite(restoredTime)) video.currentTime = restoredTime;
        fallbackRestored = true;
        fallbackPlaybackRef.current = null;
      }

      if (reduceMotion || (fallbackPlayback && !fallbackPlayback.shouldPlay)) return;
      if (
        requireHlsRunway &&
        !hlsAutoplayHasEnoughBuffer({
          ranges: video.buffered,
          currentTime: video.currentTime,
          duration: video.duration,
          complete: hlsCompleteRef.current,
        })
      ) {
        return;
      }
      if (autoplayAttempted) return;
      autoplayAttempted = true;
      void video.play().catch(() => {
        /* autoplay policy — controls remain */
      });
    };
    autoplayCheckRef.current = playWhenReady;
    const fallBackToMp4 = () => {
      if (cancelled || src.kind !== "hls") return;
      fallbackPlaybackRef.current ??= {
        time: Number.isFinite(video.currentTime) ? video.currentTime : 0,
        shouldPlay: !video.paused && !video.ended,
      };
      setHlsFailed(true);
      const completedUrl = videoUrlRef.current;
      if (completedUrl) setSrc({ url: completedUrl, kind: "mp4" });
    };

    const handleNativeHlsError = () => {
      fallBackToMp4();
    };

    video.addEventListener("loadedmetadata", playWhenReady);
    video.addEventListener("canplay", playWhenReady);
    video.addEventListener("progress", playWhenReady);
    if (src.kind === "hls") video.addEventListener("error", handleNativeHlsError);

    if (src.kind === "hls") {
      // ALWAYS prefer hls.js when MSE is available: desktop Chrome answers
      // "maybe" to canPlayType('application/vnd.apple.mpegurl') but its native
      // demuxer then fails to parse — a black player. Native HLS is only the
      // fallback for MSE-less browsers (iOS Safari). hls.js is browser-only —
      // lazy-load so SSR never touches it.
      void import("hls.js")
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (Hls.isSupported()) {
            // Keep enough media locally to absorb normal variation between
            // rolling scene windows. The 120s ceiling leaves ample headroom
            // above the 60s target without allowing unbounded MSE growth.
            const hls = new Hls({
              startPosition: 0,
              maxBufferLength: 60,
              maxMaxBufferLength: 120,
            });
            requireHlsRunway = true;
            hlsRef.current = hls;
            hls.on(Hls.Events.MEDIA_ATTACHED, () => {
              if (!cancelled) hls.loadSource(src.url);
            });
            hls.on(Hls.Events.MANIFEST_PARSED, () => {
              sourceReady = true;
              playWhenReady();
            });
            hls.on(Hls.Events.BUFFER_APPENDED, () => {
              playWhenReady();
            });
            hls.on(Hls.Events.ERROR, (_event, data) => {
              if (cancelled || !data.fatal) return;

              // Keep the preview alive while the canonical MP4 is still being
              // assembled. If recovery does not hold, the pending fallback is
              // applied as soon as the completed MP4 URL arrives.
              if (!recoveryAttempted && !videoUrlRef.current) {
                recoveryAttempted = true;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
                else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
              }
              fallBackToMp4();
            });
            hls.attachMedia(video);
          } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
            sourceReady = true;
            video.src = src.url;
            playWhenReady();
          } else {
            console.warn(
              "This browser supports neither MediaSource nor native HLS — live preview unavailable.",
            );
            fallBackToMp4();
          }
        })
        .catch((error) => {
          console.warn(
            "Could not initialize live HLS playback; waiting for the completed MP4.",
            error,
          );
          fallBackToMp4();
        });
    } else {
      video.src = src.url;
      playWhenReady();
    }
    return () => {
      cancelled = true;
      video.removeEventListener("loadedmetadata", playWhenReady);
      video.removeEventListener("canplay", playWhenReady);
      video.removeEventListener("progress", playWhenReady);
      video.removeEventListener("error", handleNativeHlsError);
      if (autoplayCheckRef.current === playWhenReady) autoplayCheckRef.current = null;
      hlsRef.current?.destroy();
      hlsRef.current = null;
    };
  }, [src]);

  // `default` only controls a track's initial browser preference. Explicitly
  // set TextTrack.mode as well so the visible toggle works after an HLS attach,
  // an HLS-to-MP4 fallback, and a late caption URL arriving at completion.
  useEffect(() => {
    const video = ref.current;
    const track = trackRef.current;
    if (!video || !track || !captionUrl) return;

    const applyPreference = () => {
      setCaptionTracksEnabled(video.textTracks, captionsEnabled);
    };
    applyPreference();
    track.addEventListener("load", applyPreference);
    video.addEventListener("loadedmetadata", applyPreference);
    return () => {
      track.removeEventListener("load", applyPreference);
      video.removeEventListener("loadedmetadata", applyPreference);
    };
  }, [captionUrl, captionsEnabled, src]);

  // Keep the custom button accurate if the viewer uses the browser's native CC
  // menu instead. TextTrackList emits `change` when its selected mode changes.
  useEffect(() => {
    const tracks = ref.current?.textTracks;
    if (!tracks || !captionUrl) return;
    const syncNativePreference = () => {
      setCaptionsEnabled(captionTracksAreShowing(tracks));
    };
    tracks.addEventListener("change", syncNativePreference);
    return () => tracks.removeEventListener("change", syncNativePreference);
  }, [captionUrl]);

  if (!src) return null;
  return (
    <div className="relative">
      <video
        ref={ref}
        className="aspect-video w-full"
        controls
        playsInline
        preload="metadata"
        crossOrigin={captionUrl ? "anonymous" : undefined}
        aria-label={label}
        aria-describedby={descriptionId}
      >
        {captionUrl ? (
          <track
            ref={trackRef}
            kind="captions"
            src={captionUrl}
            srcLang="en"
            label="English"
            default={captionsEnabled}
          />
        ) : null}
        Your browser does not support HTML video playback.
      </video>
      {captionUrl ? (
        <button
          type="button"
          aria-pressed={captionsEnabled}
          aria-label={`Turn captions ${captionsEnabled ? "off" : "on"}`}
          title={`Turn captions ${captionsEnabled ? "off" : "on"}`}
          onClick={() => setCaptionsEnabled((enabled) => !enabled)}
          className="absolute right-3 top-3 z-10 inline-flex min-h-9 items-center gap-1.5 rounded-full border border-white/25 bg-black/75 px-3 text-xs font-semibold text-white shadow-lg backdrop-blur-sm transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-black"
        >
          {captionsEnabled ? (
            <Captions className="size-4" aria-hidden="true" />
          ) : (
            <CaptionsOff className="size-4" aria-hidden="true" />
          )}
          CC {captionsEnabled ? "On" : "Off"}
        </button>
      ) : null}
      <p id={descriptionId} className="sr-only">
        Narrated whiteboard video with synchronized on-screen educational text
        {captionUrl ? " and English captions" : ""}. Live playback may begin before the complete
        video finishes rendering.
      </p>
    </div>
  );
}
