"use client";

import { useState } from "react";
import { Loader2, Trash2 } from "lucide-react";

import { type VideoJob, deleteConfirmationCopy } from "@/app/whiteboard-types";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";

export function DeleteConfirmationDialog({
  job,
  disabled,
  deleting,
  onConfirm,
}: {
  job: VideoJob;
  disabled: boolean;
  deleting: boolean;
  onConfirm: () => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const copy = deleteConfirmationCopy(job);

  async function confirmDelete() {
    if (deleting) return;
    if (await onConfirm()) setOpen(false);
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!deleting) setOpen(nextOpen);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button className="min-h-11 px-4" variant="destructive" size="sm" disabled={disabled}>
          <Trash2 className="size-4" />
          {copy.actionLabel}
        </Button>
      </AlertDialogTrigger>

      <AlertDialogContent
        aria-busy={deleting}
        onEscapeKeyDown={(event) => {
          if (deleting) event.preventDefault();
        }}
      >
        <div className="flex size-11 items-center justify-center rounded-full bg-destructive/10 text-destructive">
          <Trash2 className="size-5" />
        </div>

        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
        </AlertDialogHeader>

        <div className="rounded-xl border border-border bg-secondary/55 px-4 py-3">
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">
            {copy.subjectLabel}
          </p>
          <p className="line-clamp-2 text-sm font-medium leading-5 text-foreground">{job.prompt}</p>
        </div>

        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-11" disabled={deleting}>
            Cancel
          </AlertDialogCancel>
          <Button
            className="min-h-11"
            variant="destructive"
            onClick={confirmDelete}
            disabled={deleting}
          >
            {deleting ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}
            {deleting ? "Deleting..." : copy.actionLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
