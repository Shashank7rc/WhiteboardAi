"use client";

import { useRef } from "react";
import { Film, Play, Images, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";
import { type GalleryJob, type VideoJob } from "@/app/whiteboard-types";

function formatDuration(seconds: number): string {
  const rounded = Math.max(1, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes
    ? `${minutes}:${remainder.toString().padStart(2, "0")}`
    : `0:${remainder.toString().padStart(2, "0")}`;
}

function GalleryCard({ job, onOpen }: { job: GalleryJob; onOpen: (id: VideoJob["_id"]) => void }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  return (
    <button
      type="button"
      onClick={() => onOpen(job._id)}
      title={job.prompt}
      aria-label={`Open video: ${job.prompt}. ${job.mine ? "Created by you" : "Community video"}${job.durationSeconds ? `. ${formatDuration(job.durationSeconds)}` : ""}`}
      onMouseEnter={() => {
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const v = videoRef.current;
        if (v) {
          v.currentTime = 0;
          void v.play().catch(() => {});
        }
      }}
      onMouseLeave={() => {
        const v = videoRef.current;
        if (v) {
          v.pause();
          v.currentTime = 0;
        }
      }}
      className={cn(
        "group flex min-h-11 flex-col overflow-hidden rounded-2xl border border-border bg-card text-left shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md",
      )}
    >
      <div className="relative aspect-video overflow-hidden bg-black">
        {/* #t=0.6 makes the browser paint a real frame as the poster. */}
        <video
          ref={videoRef}
          src={job.videoUrl ? `${job.videoUrl}#t=0.6` : undefined}
          poster={job.thumbnailUrl ?? undefined}
          muted
          playsInline
          preload="metadata"
          tabIndex={-1}
          aria-hidden="true"
          className="size-full object-cover"
        />
        <span className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition-opacity group-hover:bg-black/20 group-hover:opacity-100 group-focus-visible:bg-black/20 group-focus-visible:opacity-100">
          <span className="flex size-11 items-center justify-center rounded-full bg-white/90 text-primary">
            <Play className="size-5" />
          </span>
        </span>
        {job.durationSeconds ? (
          <span className="absolute bottom-2 right-2 rounded-md bg-black/70 px-1.5 py-0.5 text-xs font-medium text-white">
            {formatDuration(job.durationSeconds)}
          </span>
        ) : null}
      </div>
      <div className="p-3">
        <p className="line-clamp-2 text-sm font-medium text-foreground">{job.prompt}</p>
        <div className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <span className="truncate">{job.mine ? "Your video" : "Community video"}</span>
          {job.mine && (
            <span className="rounded-full bg-primary/10 px-1.5 py-0.5 font-medium text-primary">
              You
            </span>
          )}
        </div>
      </div>
    </button>
  );
}

export function GalleryView({
  jobs,
  onOpen,
}: {
  jobs: GalleryJob[] | undefined;
  onOpen: (id: VideoJob["_id"]) => void;
}) {
  const done = (jobs ?? []).filter((j) => j.status === "completed" && j.videoUrl);

  return (
    <div className="scrollbar-thin h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-4 py-5 sm:px-6 sm:py-8">
        <div className="mb-6 flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-xl bg-secondary text-secondary-foreground">
            <Images className="size-5" />
          </span>
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-foreground">Gallery</h1>
            <p className="text-sm text-muted-foreground">
              {jobs === undefined
                ? "Loading finished videos…"
                : `${done.length} finished video${done.length === 1 ? "" : "s"}`}
            </p>
          </div>
        </div>

        {jobs === undefined ? (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-center gap-2 rounded-2xl border border-dashed border-border py-20 text-sm text-muted-foreground"
          >
            <Loader2 className="size-5 animate-spin" aria-hidden="true" /> Loading the community
            gallery…
          </div>
        ) : done.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border py-20 text-center">
            <Film className="size-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              No finished videos have been shared yet. Start a chat and create the first community
              explainer.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {done.map((job) => (
              <GalleryCard key={job._id} job={job} onOpen={onOpen} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
