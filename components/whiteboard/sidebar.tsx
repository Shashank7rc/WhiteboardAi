"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Images,
  MessageSquare,
  Loader2,
  User,
  LogOut,
  X,
} from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { BrandMark } from "./brand-mark";
import { type SidebarJob, type VideoJob, isActive, statusLabels } from "@/app/whiteboard-types";

function startOfToday(): number {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function StatusMark({ job }: { job: SidebarJob }) {
  if (isActive(job.status)) {
    return (
      <span className="flex shrink-0 items-center text-amber-700" title={statusLabels[job.status]}>
        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
        <span className="sr-only">Status: {statusLabels[job.status]}</span>
      </span>
    );
  }
  if (job.status === "failed") {
    return (
      <span className="flex shrink-0 items-center text-destructive" title="Failed">
        <AlertTriangle className="size-3.5" aria-hidden="true" />
        <span className="sr-only">Status: Failed</span>
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center text-emerald-700" title="Completed">
      <CheckCircle2 className="size-3.5" aria-hidden="true" />
      <span className="sr-only">Status: Completed</span>
    </span>
  );
}

function ChatRow({
  job,
  active,
  onSelect,
}: {
  job: SidebarJob;
  active: boolean;
  onSelect: (id: VideoJob["_id"]) => void;
}) {
  return (
    <button
      type="button"
      onClick={() => onSelect(job._id)}
      title={job.prompt}
      aria-current={active ? "page" : undefined}
      aria-label={`${job.prompt}. Status: ${statusLabels[job.status]}`}
      className={cn(
        "group flex min-h-11 w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm transition-colors",
        active
          ? "bg-sidebar-accent text-sidebar-accent-foreground"
          : "text-sidebar-foreground/80 hover:bg-sidebar-accent/60",
      )}
    >
      <span className="truncate">{job.prompt}</span>
      <span className="ml-auto flex items-center">
        <StatusMark job={job} />
      </span>
    </button>
  );
}

export function Sidebar({
  jobs,
  activeJobId,
  view,
  collapsed,
  mobileOpen,
  onCloseMobile,
  onToggleCollapse,
  onNewChat,
  onSelectChat,
  onOpenGallery,
  galleryCount,
  userLabel,
  onSignOut,
}: {
  jobs: SidebarJob[] | undefined;
  activeJobId: string | null;
  view: "chat" | "gallery";
  collapsed: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onToggleCollapse: () => void;
  onNewChat: () => void;
  onSelectChat: (id: VideoJob["_id"]) => void;
  onOpenGallery: () => void;
  galleryCount: number;
  userLabel: string;
  onSignOut: () => void;
}) {
  const [query, setQuery] = useState("");
  const searchId = useId();
  const sidebarRef = useRef<HTMLElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!mobileOpen) return;
    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusFrame = window.requestAnimationFrame(() => closeButtonRef.current?.focus());

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onCloseMobile();
        return;
      }
      if (event.key !== "Tab") return;

      const focusable = sidebarRef.current?.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable?.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("keydown", onKeyDown);
      previouslyFocused?.focus();
    };
  }, [mobileOpen, onCloseMobile]);

  const { today, earlier } = useMemo(() => {
    const list = (jobs ?? []).filter((j) =>
      query.trim() ? j.prompt.toLowerCase().includes(query.trim().toLowerCase()) : true,
    );
    const cutoff = startOfToday();
    return {
      today: list.filter((j) => (j.createdAt ?? 0) >= cutoff),
      earlier: list.filter((j) => (j.createdAt ?? 0) < cutoff),
    };
  }, [jobs, query]);

  if (collapsed) {
    return (
      <aside
        id="studio-sidebar"
        aria-label="Studio navigation"
        className="hidden h-full w-[60px] shrink-0 flex-col items-center gap-2 border-r border-sidebar-border bg-sidebar py-3 md:flex"
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          className="mb-1 flex size-11 items-center justify-center rounded-xl hover:bg-sidebar-accent"
          aria-label="Expand sidebar"
        >
          <BrandMark size={30} />
        </button>
        <RailButton label="New chat" onClick={onNewChat}>
          <Plus className="size-5" />
        </RailButton>
        <RailButton label="Gallery" onClick={onOpenGallery} active={view === "gallery"}>
          <Images className="size-5" />
        </RailButton>
        <RailButton label="Expand" onClick={onToggleCollapse}>
          <PanelLeftOpen className="size-5" />
        </RailButton>
      </aside>
    );
  }

  return (
    <>
      <button
        type="button"
        aria-label="Close navigation"
        aria-hidden={!mobileOpen}
        tabIndex={mobileOpen ? 0 : -1}
        onClick={onCloseMobile}
        className={cn(
          "fixed inset-0 z-40 bg-foreground/30 backdrop-blur-[1px] transition-opacity md:hidden",
          mobileOpen ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
        )}
      />
      <aside
        ref={sidebarRef}
        id="studio-sidebar"
        role={mobileOpen ? "dialog" : undefined}
        aria-modal={mobileOpen ? true : undefined}
        aria-label="Studio navigation"
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex h-dvh w-[min(88vw,320px)] shrink-0 flex-col border-r border-sidebar-border bg-sidebar shadow-2xl transition-transform duration-200 md:static md:z-auto md:h-full md:w-[272px] md:translate-x-0 md:shadow-none",
          mobileOpen ? "visible translate-x-0" : "invisible -translate-x-full md:visible",
        )}
      >
        {/* Brand + collapse */}
        <div className="flex min-h-14 items-center gap-2 px-4 pb-1 pt-2 md:pt-4">
          <BrandMark size={30} />
          <span className="text-lg font-semibold tracking-tight text-sidebar-foreground">
            Chalk
          </span>
          <Button
            ref={closeButtonRef}
            variant="ghost"
            size="icon"
            onClick={onCloseMobile}
            className="ml-auto size-11 text-muted-foreground md:hidden"
            aria-label="Close navigation"
          >
            <X className="size-5" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={onToggleCollapse}
            className="ml-auto hidden size-9 text-muted-foreground md:inline-flex"
            aria-label="Collapse sidebar"
          >
            <PanelLeftClose className="size-4" />
          </Button>
        </div>

        {/* Primary actions */}
        <div className="flex flex-col gap-2 px-3 pt-3">
          <Button
            variant="outline"
            onClick={onNewChat}
            className="h-11 justify-start gap-2 rounded-xl bg-card font-medium shadow-sm"
          >
            <Plus className="size-4" /> New chat
          </Button>
          <button
            type="button"
            onClick={onOpenGallery}
            aria-current={view === "gallery" ? "page" : undefined}
            className={cn(
              "flex h-11 items-center gap-2 rounded-xl border border-border bg-card px-3 text-sm font-medium shadow-sm transition-colors hover:bg-accent",
              view === "gallery" && "ring-2 ring-ring",
            )}
          >
            <Images className="size-4" /> Gallery
            {galleryCount > 0 && (
              <span className="ml-auto rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground">
                {galleryCount}
              </span>
            )}
          </button>
        </div>

        {/* Search */}
        <div className="px-3 pt-3">
          <label htmlFor={searchId} className="sr-only">
            Search your chats
          </label>
          <div className="flex h-11 items-center gap-2 rounded-lg border border-border bg-card px-2.5 focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-1">
            <Search className="size-4 text-muted-foreground" aria-hidden="true" />
            <input
              id={searchId}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search chats"
              className="h-full min-w-0 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </div>
        </div>

        {/* History */}
        <div className="scrollbar-thin mt-2 flex-1 overflow-y-auto px-3 pb-2">
          {jobs === undefined ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 px-2.5 py-4 text-sm text-muted-foreground"
            >
              <Loader2 className="size-4 animate-spin" /> Loading…
            </div>
          ) : today.length === 0 && earlier.length === 0 ? (
            <EmptyHistory hasQuery={Boolean(query.trim())} />
          ) : (
            <>
              <ChatGroup
                label="Today"
                jobs={today}
                activeJobId={activeJobId}
                view={view}
                onSelect={onSelectChat}
              />
              <ChatGroup
                label="Earlier"
                jobs={earlier}
                activeJobId={activeJobId}
                view={view}
                onSelect={onSelectChat}
              />
            </>
          )}
        </div>

        {/* User footer */}
        <div className="border-t border-sidebar-border p-3">
          <div className="flex items-center gap-2 rounded-lg px-2 py-1.5">
            <span className="flex size-8 items-center justify-center rounded-full bg-secondary text-secondary-foreground">
              <User className="size-4" />
            </span>
            <span className="truncate text-sm font-medium text-sidebar-foreground">
              {userLabel}
            </span>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => {
                    onCloseMobile();
                    onSignOut();
                  }}
                  aria-label="Sign out"
                  className="ml-auto flex size-11 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground"
                >
                  <LogOut className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">Sign out</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </aside>
    </>
  );
}

function ChatGroup({
  label,
  jobs,
  activeJobId,
  view,
  onSelect,
}: {
  label: string;
  jobs: SidebarJob[];
  activeJobId: string | null;
  view: "chat" | "gallery";
  onSelect: (id: VideoJob["_id"]) => void;
}) {
  if (jobs.length === 0) return null;
  return (
    <div className="mb-2">
      <div className="px-2.5 pb-1 pt-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="flex flex-col gap-0.5">
        {jobs.map((job) => (
          <ChatRow
            key={job._id}
            job={job}
            active={view === "chat" && job._id === activeJobId}
            onSelect={onSelect}
          />
        ))}
      </div>
    </div>
  );
}

function EmptyHistory({ hasQuery }: { hasQuery: boolean }) {
  return (
    <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-muted-foreground">
      {hasQuery ? (
        <>
          <Search className="size-5" />
          <span>No chats match your search.</span>
        </>
      ) : (
        <>
          <MessageSquare className="size-5" />
          <span>No chats yet. Start one above.</span>
        </>
      )}
    </div>
  );
}

function RailButton({
  children,
  label,
  onClick,
  active,
}: {
  children: React.ReactNode;
  label: string;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          className={cn(
            "flex size-11 items-center justify-center rounded-xl text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent",
            active && "bg-sidebar-accent text-sidebar-accent-foreground",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}
