"use client";

import Link from "next/link";
import { useParams, usePathname } from "next/navigation";
import { ArrowLeft, Download, Pause, Play, Square } from "lucide-react";
import { toast } from "sonner";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, Skeleton } from "@/components/ui/primitives";
import { StatusPill } from "@/components/shell";
import { download, exportUrl } from "@/lib/api";
import { errorMessage, useCampaignAction, useProgress } from "@/lib/queries";
import { cn } from "@/lib/utils";

export default function CampaignLayout({ children }: { children: React.ReactNode }) {
  const { id } = useParams<{ id: string }>();
  const path = usePathname();
  const { data: p, error } = useProgress(id);
  const action = useCampaignAction();
  const [confirmCancel, setConfirmCancel] = useState(false);

  const tabs = [
    { href: `/campaigns/${id}`, label: "Overview" },
    { href: `/campaigns/${id}/prompts`, label: "Prompts" },
    { href: `/campaigns/${id}/files`, label: "Files" },
    { href: `/campaigns/${id}/leads`, label: "Leads" },
  ];

  if (error) {
    return (
      <div className="py-20 text-center">
        <p className="font-medium text-slate-900">{errorMessage(error)}</p>
        <Button variant="outline" asChild className="mt-4">
          <Link href="/campaigns">Back to campaigns</Link>
        </Button>
      </div>
    );
  }

  const canPause =
    p &&
    (["queued", "waiting_for_quota", "awaiting_prompt_review"].includes(p.status) ||
      (p.status === "running" && !p.pauseRequested));
  const canResume =
    p &&
    (p.status === "paused" ||
      (p.status === "failed" && p.stage !== "import") ||
      (p.status === "running" && p.pauseRequested));
  const canCancel = p && !["completed", "cancelled", "draft"].includes(p.status);

  return (
    <>
      <Link
        href="/campaigns"
        className="mb-3 inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft className="h-4 w-4" /> Campaigns
      </Link>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {p ? (
            <>
              <h1 className="truncate text-2xl font-semibold tracking-tight text-slate-900">{p.name}</h1>
              <StatusPill status={p.status} pausing={p.pauseRequested} />
            </>
          ) : (
            <Skeleton className="h-8 w-72" />
          )}
        </div>
        {p ? (
          <div className="flex flex-wrap gap-2">
            {canPause && (
              <Button variant="outline" onClick={() => action.mutate({ id, action: "pause" })}>
                <Pause /> Pause
              </Button>
            )}
            {canResume && (
              <Button variant="outline" onClick={() => action.mutate({ id, action: "resume" })}>
                <Play /> Resume
              </Button>
            )}
            {canCancel && (
              <Button
                variant="ghost"
                className="text-red-600 hover:bg-red-50"
                onClick={() => setConfirmCancel(true)}
              >
                <Square /> Cancel
              </Button>
            )}
            {p.status === "completed" && (
              <Button
                onClick={() => download(exportUrl(id)).catch((e: unknown) => toast.error(errorMessage(e)))}
              >
                <Download /> Export CSV
              </Button>
            )}
          </div>
        ) : null}
      </div>

      <nav
        aria-label="Campaign sections"
        className="mb-6 flex gap-1 overflow-x-auto border-b border-slate-200"
      >
        {tabs.map((t) => {
          const active = t.label === "Overview" ? path === t.href : path?.startsWith(t.href);
          return (
            <Link
              key={t.href}
              href={t.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "-mb-px whitespace-nowrap border-b-2 px-3.5 py-2.5 text-sm font-medium transition-colors",
                active
                  ? "border-blue-600 text-blue-700"
                  : "border-transparent text-slate-600 hover:border-slate-300 hover:text-slate-900",
              )}
            >
              {t.label}
            </Link>
          );
        })}
      </nav>

      {children}

      <Dialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel processing?"
        description="Processing stops and the campaign is marked cancelled. Results so far are kept, and you can re-run it later."
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmCancel(false)}>
              Keep running
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                action.mutate({ id, action: "cancel" });
                setConfirmCancel(false);
              }}
            >
              Cancel campaign
            </Button>
          </>
        }
      />
    </>
  );
}
