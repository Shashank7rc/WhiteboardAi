"use client";

import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  RotateCcw,
  Sparkles,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { publicFailureMessage } from "@/shared/publicFailure";
import { Button } from "@/components/ui/button";
import { BrandMark } from "./brand-mark";
import { Composer } from "./composer";
import { DeleteConfirmationDialog } from "./delete-confirmation-dialog";
import { generationProgressCopy } from "./generation-progress-copy";
import { VideoPlayer } from "./video-player";
import {
  type VideoJob,
  type JobStatus,
  statusLabels,
  isActive,
  canManageVideoJob,
  completedVideoDownloadUrl,
  EXAMPLE_PROMPTS,
} from "@/app/whiteboard-types";

function StatusPill({ status }: { status: JobStatus }) {
  const done = status === "completed";
  const failed = status === "failed";
  return (
    <span
      role="status"
      aria-live="polite"
      aria-atomic="true"
      aria-label={`Generation status: ${statusLabels[status]}`}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
        done
          ? "bg-emerald-500/12 text-emerald-700"
          : failed
            ? "bg-destructive/12 text-destructive"
            : "bg-amber-500/12 text-amber-700",
      )}
    >
      {done ? (
        <CheckCircle2 className="size-3.5" />
      ) : failed ? (
        <AlertTriangle className="size-3.5" />
      ) : (
        <Loader2 className="size-3.5 animate-spin" />
      )}
      {statusLabels[status]}
    </span>
  );
}

function formatDuration(seconds: number): string {
  const rounded = Math.max(1, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  const remainder = rounded % 60;
  return minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function MetadataItem({ label, value }: { label: string; value: string }) {
  return (
    <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/55 px-2.5 py-1">
      <dt className="font-medium text-foreground/70">{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function JobResponse({
  job,
  onResume,
  onRegenerate,
  onDelete,
  busy,
  deleting,
}: {
  job: VideoJob;
  onResume: () => void;
  onRegenerate: () => void;
  onDelete: () => Promise<boolean>;
  busy: boolean;
  deleting: boolean;
}) {
  const complete = job.status === "completed";
  const failed = job.status === "failed";
  const working = isActive(job.status);
  const downloadUrl = completedVideoDownloadUrl(job);
  const owned = canManageVideoJob(job);
  const progressPercent = Math.min(100, Math.max(0, Math.round(job.progress * 100)));
  const queuePosition =
    typeof job.queuePosition === "number" ? Math.max(1, Math.round(job.queuePosition)) : null;

  return (
    <div className="flex gap-2 sm:gap-3">
      <span className="mt-0.5 shrink-0">
        <BrandMark size={30} />
      </span>
      <div className="min-w-0 flex-1 space-y-3">
        <StatusPill status={job.status} />

        {(complete && job.videoUrl) || job.hlsUrl ? (
          <div className="overflow-hidden rounded-2xl border border-border bg-black shadow-sm">
            <VideoPlayer
              key={job._id}
              hlsUrl={job.hlsUrl ?? null}
              hlsComplete={job.hlsComplete}
              videoUrl={complete ? (job.videoUrl ?? null) : null}
              captionUrl={complete ? (job.captionUrl ?? null) : null}
              label={`Whiteboard explainer: ${job.prompt}`}
            />
          </div>
        ) : null}
        {complete && job.transcript ? (
          <details className="rounded-xl border border-border bg-card px-3">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-medium text-foreground">
              Read video transcript
            </summary>
            <p className="whitespace-pre-wrap border-t border-border py-3 text-sm leading-6 text-muted-foreground">
              {job.transcript}
            </p>
          </details>
        ) : null}
        {complete || (job.hlsUrl && !failed) ? null : failed ? (
          <div
            role="alert"
            className="flex flex-col items-start gap-2 rounded-2xl border border-destructive/30 bg-destructive/5 p-5"
          >
            <div className="flex items-center gap-2 font-medium text-destructive">
              <AlertTriangle className="size-4" /> Generation failed
            </div>
            <p className="text-sm text-muted-foreground">{publicFailureMessage(job.error)}</p>
          </div>
        ) : (
          <div aria-busy="true" className="rounded-2xl border border-border bg-card p-4 sm:p-5">
            <div className="flex items-center gap-2 text-sm text-foreground">
              <Loader2 className="size-4 animate-spin text-amber-600" />
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="min-w-0 flex-1"
              >
                {generationProgressCopy({
                  status: job.status,
                  progress: job.progress,
                  queuePosition,
                })}
              </span>
              <span aria-hidden="true" className="shrink-0 tabular-nums text-muted-foreground">
                {progressPercent}%
              </span>
            </div>
            <div
              role="progressbar"
              aria-label="Video generation progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPercent}
              aria-valuetext={`${progressPercent}% complete`}
              className="mt-3 h-2 w-full overflow-hidden rounded-full bg-secondary"
            >
              <div
                className="h-full rounded-full bg-primary transition-[width] duration-500"
                style={{ width: `${Math.max(4, progressPercent)}%` }}
              />
            </div>
          </div>
        )}

        <dl className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {complete && job.durationSeconds ? (
            <MetadataItem label="Length" value={formatDuration(job.durationSeconds)} />
          ) : null}
          {job.plannerSource ? <MetadataItem label="Plan" value="Teaching agents" /> : null}
          {job.audioSource ? <MetadataItem label="Voice" value="Google TTS" /> : null}
          {job.status === "queued" && queuePosition ? (
            <MetadataItem label="Queue" value={`Position ${queuePosition}`} />
          ) : null}
        </dl>

        {(failed || complete || owned) && (
          <div className="flex flex-wrap gap-2 [&>*]:min-h-11">
            {failed && owned && (
              <Button
                className="px-4"
                variant="secondary"
                size="sm"
                onClick={onResume}
                disabled={busy}
              >
                <RotateCcw className="size-4" /> Resume
              </Button>
            )}
            {downloadUrl ? (
              <Button className="px-4" asChild size="sm">
                <a href={downloadUrl} download={`chalk-${job._id.slice(-8)}.mp4`}>
                  <Download className="size-4" /> Download MP4
                </a>
              </Button>
            ) : null}
            {(failed || complete) && owned ? (
              <Button
                className="px-4"
                variant="outline"
                size="sm"
                onClick={onRegenerate}
                disabled={busy}
              >
                <RefreshCw className="size-4" /> Regenerate
              </Button>
            ) : null}
            {owned ? (
              <DeleteConfirmationDialog
                job={job}
                disabled={busy}
                deleting={deleting}
                onConfirm={onDelete}
              />
            ) : null}
          </div>
        )}
        {working && (
          <p className="text-xs text-muted-foreground">
            Feel free to wander — the tiny chalk crew will keep working in the background.
          </p>
        )}
      </div>
    </div>
  );
}

export function ChatView({
  job,
  jobLoading,
  prompt,
  onPromptChange,
  gridBackground,
  onToggleGrid,
  onSubmit,
  onResume,
  onRegenerate,
  onDelete,
  busy,
  deleting,
  submitting,
}: {
  job: VideoJob | null | undefined;
  jobLoading: boolean;
  prompt: string;
  onPromptChange: (v: string) => void;
  gridBackground: boolean;
  onToggleGrid: () => void;
  onSubmit: () => void;
  onResume: () => void;
  onRegenerate: () => void;
  onDelete: () => Promise<boolean>;
  busy: boolean;
  deleting: boolean;
  submitting: boolean;
}) {
  const showThread = Boolean(job) || jobLoading;

  // Empty state: centered hero + composer, mirroring the reference product.
  if (!showThread) {
    return (
      <div className="scrollbar-thin flex h-full flex-col items-center justify-start overflow-y-auto px-4 py-6 sm:justify-center sm:py-8">
        <div className="w-full max-w-2xl">
          <div className="mb-5 flex flex-col items-center text-center sm:mb-8">
            <BrandMark size={92} className="mb-4 size-16 sm:mb-6 sm:size-[92px]" />
            <h1 className="text-3xl font-bold tracking-tight text-foreground sm:text-5xl">
              What should <span className="text-primary">Chalk</span> make clear?
            </h1>
            <p className="mt-3 max-w-md text-muted-foreground">
              Start with a concept or a question that needs a visual explanation. Chalk writes a
              script, designs each scene, narrates it, and renders a hand-drawn video.
            </p>
            <ul
              aria-label="What to expect"
              className="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-1 text-xs font-medium text-muted-foreground"
            >
              <li>Live preview</li>
              <li>Toggle captions</li>
              <li>Downloadable MP4</li>
            </ul>
          </div>

          <Composer
            prompt={prompt}
            onPromptChange={onPromptChange}
            gridBackground={gridBackground}
            onToggleGrid={onToggleGrid}
            onSubmit={onSubmit}
            disabled={submitting}
            submitting={submitting}
          />

          <div className="mt-4 flex flex-wrap justify-center gap-2">
            {EXAMPLE_PROMPTS.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => onPromptChange(ex)}
                className="flex min-h-11 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-2 text-xs text-muted-foreground shadow-sm transition-colors hover:bg-accent hover:text-foreground"
              >
                <Sparkles className="size-3" /> {ex}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // Thread: the prompt as a user message, then the render as the response.
  return (
    <div className="flex h-full flex-col">
      <div className="scrollbar-thin flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-6 px-3 py-5 sm:px-4 sm:py-8">
          {job && (
            <div className="flex justify-end">
              <div className="max-w-[85%] rounded-2xl rounded-tr-md bg-primary px-4 py-2.5 text-primary-foreground">
                {job.prompt}
              </div>
            </div>
          )}
          {jobLoading && !job ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 text-sm text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" /> Loading chat…
            </div>
          ) : job ? (
            <JobResponse
              job={job}
              onResume={onResume}
              onRegenerate={onRegenerate}
              onDelete={onDelete}
              busy={busy}
              deleting={deleting}
            />
          ) : null}
        </div>
      </div>

      <div className="border-t border-border bg-background/80 px-3 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:px-4">
        <div className="mx-auto w-full max-w-2xl">
          <Composer
            prompt={prompt}
            onPromptChange={onPromptChange}
            gridBackground={gridBackground}
            onToggleGrid={onToggleGrid}
            onSubmit={onSubmit}
            disabled={submitting}
            submitting={submitting}
            placeholder="Start a new explanation…"
          />
        </div>
      </div>
    </div>
  );
}
