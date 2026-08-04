"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ConvexProvider, ConvexReactClient, useMutation, useQuery } from "convex/react";
import { Loader2, Menu, SquareDashedMousePointer } from "lucide-react";
import { Toaster, toast } from "sonner";

import { TooltipProvider } from "@/components/ui/tooltip";
import { Sidebar } from "@/components/whiteboard/sidebar";
import { ChatView } from "@/components/whiteboard/chat-view";
import { GalleryView } from "@/components/whiteboard/gallery-view";
import { AuthView } from "@/components/whiteboard/auth-view";
import { BrandMark } from "@/components/whiteboard/brand-mark";
import {
  blockUnavailableGeneration,
  GENERATION_PAUSED_TOAST,
} from "@/components/whiteboard/generation-availability";
import {
  type AuthUser,
  type GalleryJob,
  type SidebarJob,
  type VideoJob,
  AUTH_TOKEN_KEY,
  canManageVideoJob,
  countGalleryJobsRef,
  createVideoJobRef,
  deleteVideoJobRef,
  getVideoJobRef,
  regenerateVideoJobRef,
  retryVideoJobRef,
  listMyVideoJobsRef,
  listGalleryJobsRef,
  meRef,
  signOutRef,
} from "@/app/whiteboard-types";

function SetupView() {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-background p-6">
      <div className="flex max-w-md flex-col items-center gap-4 rounded-2xl border border-border bg-card p-8 text-center shadow-sm">
        <BrandMark size={56} />
        <div className="flex items-center gap-2 text-lg font-semibold">
          <SquareDashedMousePointer className="size-5" /> Connect your backend
        </div>
        <p className="text-sm text-muted-foreground">
          Set <code className="rounded bg-secondary px-1 py-0.5">NEXT_PUBLIC_CONVEX_URL</code> in
          your environment, then start the Convex dev server and the render worker.
        </p>
        <pre className="w-full overflow-x-auto rounded-lg bg-secondary p-3 text-left text-xs text-secondary-foreground">{`npm run convex:dev
npm run worker
npm run dev`}</pre>
      </div>
    </div>
  );
}

function ConfiguredApp({
  generationEnabled,
  token,
  user,
  onSignOut,
}: {
  generationEnabled: boolean;
  token: string;
  user: AuthUser;
  onSignOut: () => void;
}) {
  const [view, setView] = useState<"chat" | "gallery">("chat");
  const [jobId, setJobId] = useState<VideoJob["_id"] | null>(null);
  const [prompt, setPrompt] = useState("");
  const [gridBackground, setGridBackground] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const closeMobileSidebar = useCallback(() => setMobileSidebarOpen(false), []);

  const createVideoJob = useMutation(createVideoJobRef);
  const deleteVideoJob = useMutation(deleteVideoJobRef);
  const regenerateVideoJob = useMutation(regenerateVideoJobRef);
  const retryVideoJob = useMutation(retryVideoJobRef);
  const job = useQuery(getVideoJobRef, jobId ? { jobId, token } : "skip") as
    | VideoJob
    | null
    | undefined;
  // Sidebar = only my chats; gallery = everyone's finished videos.
  const myJobs = useQuery(listMyVideoJobsRef, { token }) as SidebarJob[] | undefined;
  // The gallery is a low-freshness surface and can contain dozens of signed
  // storage URLs. Subscribe only while it is visible; the selected chat and
  // sidebar remain reactive throughout generation.
  const galleryJobs = useQuery(listGalleryJobsRef, view === "gallery" ? { token } : "skip") as
    | GalleryJob[]
    | undefined;
  const galleryCount = useQuery(countGalleryJobsRef, {}) as number | undefined;

  const jobLoading = jobId !== null && job === undefined;

  // Another tab may delete the currently open job. Treat that reactive null as
  // a closed thread instead of leaving a stale selection behind.
  useEffect(() => {
    if (jobId !== null && job === null) {
      setJobId(null);
      setView("chat");
    }
  }, [job, jobId]);

  function onNewChat() {
    setView("chat");
    setJobId(null);
    setPrompt("");
    setMobileSidebarOpen(false);
  }

  function onSelectChat(id: VideoJob["_id"]) {
    setView("chat");
    setJobId(id);
    setMobileSidebarOpen(false);
  }

  function onOpenGallery() {
    setView("gallery");
    setMobileSidebarOpen(false);
  }

  // Paused-generation mode keeps the normal authenticated product available,
  // but every paid generation entry point explains the pause and opens the
  // completed gallery instead of creating a job.
  function blockedByAvailability(): boolean {
    return blockUnavailableGeneration({
      generationEnabled,
      notify: () =>
        toast.warning(GENERATION_PAUSED_TOAST.title, {
          description: GENERATION_PAUSED_TOAST.description,
          duration: 6000,
        }),
      openGallery: onOpenGallery,
    });
  }

  async function onSubmit() {
    const source = prompt.trim();
    if (source.length < 8 || submitting) return;
    if (blockedByAvailability()) return;
    setSubmitting(true);
    try {
      const id = await createVideoJob({ prompt: source, gridBackground, token });
      setJobId(id);
      setView("chat");
      setPrompt("");
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message.replace(/^\[.*?\]\s*/, "")
          : "Could not start the video.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  // Resume: re-run the SAME job (reuses saved checkpoints on the worker side).
  async function onResume() {
    if (!job || !canManageVideoJob(job) || busy) return;
    if (blockedByAvailability()) return;
    setBusy(true);
    try {
      await retryVideoJob({ jobId: job._id, token });
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message.replace(/^\[.*?\]\s*/, "") : "Could not resume.",
      );
    } finally {
      setBusy(false);
    }
  }

  // Regenerate: an owner-only fresh AI pass from the same prompt.
  async function onRegenerate() {
    if (!job || !canManageVideoJob(job) || busy) return;
    if (blockedByAvailability()) return;
    setBusy(true);
    try {
      const id = await regenerateVideoJob({ jobId: job._id, token });
      setJobId(id);
      setView("chat");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message.replace(/^\[.*?\]\s*/, "") : "Could not regenerate.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function onDelete(): Promise<boolean> {
    if (!job || !canManageVideoJob(job) || deleting) return false;
    const hasVideo = job.status === "completed";
    setDeleting(true);
    try {
      await deleteVideoJob({ jobId: job._id, token });
      setJobId(null);
      setPrompt("");
      setView("chat");
      toast.success(hasVideo ? "Chat and video deleted" : "Chat deleted");
      return true;
    } catch (err) {
      toast.error(
        err instanceof Error
          ? err.message.replace(/^\[.*?\]\s*/, "")
          : "Could not delete this chat.",
      );
      return false;
    } finally {
      setDeleting(false);
    }
  }

  return (
    <TooltipProvider delayDuration={200}>
      <div className="flex h-dvh w-full overflow-hidden bg-background text-foreground">
        <a
          href="#studio-main"
          className="sr-only fixed left-3 top-3 z-[70] rounded-lg bg-primary px-4 py-3 text-sm font-medium text-primary-foreground focus:not-sr-only"
        >
          Skip to studio
        </a>
        <Sidebar
          jobs={myJobs}
          activeJobId={jobId}
          view={view}
          collapsed={collapsed}
          mobileOpen={mobileSidebarOpen}
          onCloseMobile={closeMobileSidebar}
          onToggleCollapse={() => setCollapsed((c) => !c)}
          onNewChat={onNewChat}
          onSelectChat={onSelectChat}
          onOpenGallery={onOpenGallery}
          galleryCount={galleryCount ?? 0}
          userLabel={user.displayName}
          onSignOut={onSignOut}
        />

        <main
          id="studio-main"
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col overflow-hidden outline-none"
        >
          <header className="flex min-h-14 shrink-0 items-center gap-3 border-b border-border bg-background/95 px-3 backdrop-blur md:hidden">
            <button
              type="button"
              onClick={() => {
                setCollapsed(false);
                setMobileSidebarOpen(true);
              }}
              aria-label="Open navigation"
              aria-controls="studio-sidebar"
              aria-expanded={mobileSidebarOpen}
              className="flex size-11 items-center justify-center rounded-xl text-foreground transition-colors hover:bg-accent"
            >
              <Menu className="size-5" />
            </button>
            <BrandMark size={26} />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-foreground">
                {view === "gallery" ? "Community gallery" : "Chalk studio"}
              </p>
              <p className="truncate text-xs text-muted-foreground">
                {view === "gallery" ? "Browse finished explainers" : "Create a visual explanation"}
              </p>
            </div>
          </header>
          {view === "gallery" ? (
            <GalleryView jobs={galleryJobs} onOpen={onSelectChat} />
          ) : (
            <ChatView
              job={jobId ? job : null}
              jobLoading={jobLoading}
              prompt={prompt}
              onPromptChange={setPrompt}
              gridBackground={gridBackground}
              onToggleGrid={() => setGridBackground((g) => !g)}
              onSubmit={onSubmit}
              onResume={onResume}
              onRegenerate={onRegenerate}
              onDelete={onDelete}
              busy={busy || submitting || deleting}
              deleting={deleting}
              submitting={submitting}
            />
          )}
        </main>
      </div>
    </TooltipProvider>
  );
}

// Auth gate: reads the persisted token, validates it against the backend, and
// shows the sign-in screen until there's a real session.
function AuthGate({ generationEnabled }: { generationEnabled: boolean }) {
  const [token, setToken] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    try {
      setToken(localStorage.getItem(AUTH_TOKEN_KEY));
    } catch {
      // localStorage unavailable — user just signs in fresh
    }
    setReady(true);
  }, []);

  const me = useQuery(meRef, token ? { token } : "skip") as AuthUser | null | undefined;
  const signOut = useMutation(signOutRef);

  const onAuthed = useCallback((newToken: string) => {
    try {
      localStorage.setItem(AUTH_TOKEN_KEY, newToken);
    } catch {
      // ignore — session lives in memory for this tab
    }
    setToken(newToken);
  }, []);

  const onSignOut = useCallback(async () => {
    const current = token;
    setToken(null);
    try {
      localStorage.removeItem(AUTH_TOKEN_KEY);
    } catch {
      // ignore
    }
    if (current) await signOut({ token: current }).catch(() => {});
  }, [token, signOut]);

  // A stored token that the backend rejects (expired/cleared) — drop it.
  useEffect(() => {
    if (token && me === null) {
      setToken(null);
      try {
        localStorage.removeItem(AUTH_TOKEN_KEY);
      } catch {
        // ignore
      }
    }
  }, [token, me]);

  if (!ready || (token && me === undefined)) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex min-h-dvh items-center justify-center bg-background"
      >
        <Loader2 className="size-6 animate-spin text-muted-foreground" aria-hidden="true" />
        <span className="sr-only">Loading Chalk studio</span>
      </div>
    );
  }

  if (!token || !me) {
    return <AuthView generationEnabled={generationEnabled} onAuthed={onAuthed} />;
  }

  return (
    <ConfiguredApp
      generationEnabled={generationEnabled}
      token={token}
      user={me}
      onSignOut={onSignOut}
    />
  );
}

export default function ClientApp({
  convexUrl,
  generationEnabled = true,
}: {
  convexUrl: string;
  generationEnabled?: boolean;
}) {
  const convex = useMemo(() => (convexUrl ? new ConvexReactClient(convexUrl) : null), [convexUrl]);

  return (
    <>
      <Toaster
        position="top-center"
        toastOptions={{
          classNames: {
            toast: "!rounded-xl !border !border-border !bg-card !text-foreground !shadow-lg",
            description: "!text-muted-foreground",
          },
        }}
      />
      {!convex ? (
        <SetupView />
      ) : (
        <ConvexProvider client={convex}>
          <AuthGate generationEnabled={generationEnabled} />
        </ConvexProvider>
      )}
    </>
  );
}
