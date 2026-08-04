import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";

export type JobStatus =
  | "queued"
  | "planning"
  | "generating_audio"
  | "laying_out"
  | "rendering"
  | "completed"
  | "failed";

export type VideoJob = {
  _id: Id<"videoJobs">;
  prompt: string;
  status: JobStatus;
  progress: number;
  message?: string;
  error?: string;
  videoUrl?: string | null;
  captionUrl?: string | null;
  transcript?: string | null;
  thumbnailUrl?: string | null;
  queuePosition?: number | null;
  videoSizeBytes?: number;
  // Stable HTTP endpoint that streams the completed MP4 with attachment
  // headers. It is deliberately absent until Convex has the final storage file.
  downloadUrl?: string | null;
  // Live HLS stream: set while the render is streaming (and after, until the
  // page reloads with a completed MP4 available).
  hlsUrl?: string | null;
  hlsComplete?: boolean;
  durationSeconds?: number;
  plannerSource?: string;
  audioSource?: string;
  createdAt?: number;
  // Owner display name (gallery) and whether the viewer owns this job.
  ownerName?: string | null;
  mine?: boolean;
};

export type SidebarJob = Pick<VideoJob, "_id" | "prompt" | "status"> & {
  createdAt: number;
};

export type GalleryJob = Pick<
  VideoJob,
  "_id" | "prompt" | "status" | "videoUrl" | "thumbnailUrl" | "durationSeconds" | "mine"
>;

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
};

// Keep stable local names while using Convex's generated, end-to-end typed API.
export const createVideoJobRef = api.jobs.createVideoJob;
export const getVideoJobRef = api.jobs.getVideoJob;
export const retryVideoJobRef = api.jobs.retryVideoJob;
export const regenerateVideoJobRef = api.jobs.regenerateVideoJob;
export const deleteVideoJobRef = api.jobs.deleteVideoJob;
export const listMyVideoJobsRef = api.jobs.listMyVideoJobs;
export const listGalleryJobsRef = api.jobs.listGalleryJobs;
export const countGalleryJobsRef = api.jobs.countGalleryJobs;

export const signUpRef = api.auth.signUp;
export const signInRef = api.auth.signIn;
export const signOutRef = api.auth.signOut;
export const meRef = api.auth.me;

export const AUTH_TOKEN_KEY = "chalk-auth-token";

export const statusLabels: Record<JobStatus, string> = {
  queued: "Queued",
  planning: "Planning the script",
  generating_audio: "Designing scenes + narration",
  laying_out: "Laying out the timeline",
  rendering: "Rendering the video",
  completed: "Completed",
  failed: "Failed",
};

export const ACTIVE_STATUSES: JobStatus[] = [
  "queued",
  "planning",
  "generating_audio",
  "laying_out",
  "rendering",
];

export function isActive(status: JobStatus): boolean {
  return ACTIVE_STATUSES.includes(status);
}

// Fail closed while a job query is loading or when older query payloads do not
// include an ownership flag.
export function canManageVideoJob(job: Pick<VideoJob, "mine">): boolean {
  return job.mine === true;
}

export function deleteConfirmationCopy(job: Pick<VideoJob, "status">): {
  title: string;
  description: string;
  actionLabel: string;
  subjectLabel: string;
} {
  if (job.status === "completed") {
    return {
      title: "Delete chat and video?",
      description:
        "This permanently deletes the chat, rendered MP4, and streaming video files. This action cannot be undone.",
      actionLabel: "Delete chat & video",
      subjectLabel: "Video",
    };
  }
  if (isActive(job.status)) {
    return {
      title: "Delete this generation?",
      description:
        "This permanently deletes the chat and stops this generation. This action cannot be undone.",
      actionLabel: "Delete chat",
      subjectLabel: "Chat",
    };
  }
  return {
    title: "Delete this chat?",
    description: "This permanently deletes this chat. This action cannot be undone.",
    actionLabel: "Delete chat",
    subjectLabel: "Chat",
  };
}

export function completedVideoDownloadUrl(job: VideoJob): string | null {
  if (job.status !== "completed") return null;
  return job.downloadUrl ?? job.videoUrl ?? null;
}

export const EXAMPLE_PROMPTS = [
  "Explain how credit scores work",
  "How does the water cycle work?",
  "Why is the sky blue?",
  "How do stablecoin cross-border payments work?",
];
