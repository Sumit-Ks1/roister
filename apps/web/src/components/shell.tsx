"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useSyncExternalStore } from "react";
import { Layers, Loader2, Settings as SettingsIcon } from "lucide-react";
import type { CampaignStage, CampaignStatus } from "@roister/shared";
import { coldStart } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Badge } from "./ui/primitives";

export function Sidebar() {
  const path = usePathname();
  const items = [
    { href: "/campaigns", label: "Campaigns", icon: Layers },
    { href: "/settings", label: "Settings", icon: SettingsIcon },
  ];
  return (
    <aside className="sticky top-0 z-20 flex shrink-0 border-b border-slate-200 bg-white md:h-screen md:w-56 md:flex-col md:border-b-0 md:border-r">
      <div className="flex items-center px-5 py-4 md:py-6">
        <Link href="/campaigns" className="text-xl font-bold tracking-tight text-slate-900">
          roister
        </Link>
      </div>
      <nav aria-label="Main" className="flex flex-1 items-center gap-1 px-3 md:flex-col md:items-stretch">
        {items.map((it) => {
          const active = path?.startsWith(it.href);
          return (
            <Link
              key={it.href}
              href={it.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
                active
                  ? "bg-blue-50 text-blue-700"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900",
              )}
            >
              <it.icon className="h-4 w-4" />
              {it.label}
            </Link>
          );
        })}
      </nav>
    </aside>
  );
}

export function ColdStartBanner() {
  const waking = useSyncExternalStore(coldStart.subscribe, coldStart.get, () => false);
  if (!waking) return null;
  return (
    <div
      role="status"
      className="flex items-center justify-center gap-2 bg-amber-50 px-4 py-2 text-sm text-amber-800 border-b border-amber-200"
    >
      <Loader2 className="h-4 w-4 animate-spin" />
      Waking up the server (free hosting), this can take up to a minute…
    </div>
  );
}

const STATUS_STYLE: Record<CampaignStatus, { label: string; cls: string }> = {
  draft: { label: "Draft", cls: "bg-slate-100 text-slate-700" },
  uploading: { label: "Uploading", cls: "bg-blue-50 text-blue-700" },
  queued: { label: "Queued", cls: "bg-blue-50 text-blue-700" },
  running: { label: "Processing", cls: "bg-blue-50 text-blue-700" },
  awaiting_prompt_review: { label: "Review prompts", cls: "bg-sky-50 text-sky-700" },
  paused: { label: "Paused", cls: "bg-amber-50 text-amber-700" },
  waiting_for_quota: { label: "Waiting for quota", cls: "bg-violet-50 text-violet-700" },
  completed: { label: "Completed", cls: "bg-emerald-50 text-emerald-700" },
  failed: { label: "Failed", cls: "bg-red-50 text-red-700" },
  cancelled: { label: "Cancelled", cls: "bg-slate-100 text-slate-600" },
};

export function StatusPill({ status, pausing }: { status: CampaignStatus; pausing?: boolean }) {
  const s =
    pausing && status === "running"
      ? { label: "Pausing…", cls: "bg-amber-50 text-amber-700" }
      : STATUS_STYLE[status];
  return <Badge className={cn("ring-1 ring-inset ring-black/5", s.cls)}>{s.label}</Badge>;
}

export function FitPill({ value }: { value: "fit" | "no_fit" | "error" | null }) {
  if (!value) return <span className="text-slate-400">—</span>;
  const map = {
    fit: { label: "Fit", cls: "bg-emerald-50 text-emerald-700" },
    no_fit: { label: "No Fit", cls: "bg-red-50 text-red-700" },
    error: { label: "Error", cls: "bg-amber-50 text-amber-700" },
  } as const;
  return <Badge className={map[value].cls}>{map[value].label}</Badge>;
}

const STEPS: { key: string; label: string; stages: CampaignStage[] }[] = [
  { key: "import", label: "Import", stages: ["import"] },
  { key: "clean", label: "Clean", stages: ["preprocess", "prompts"] },
  { key: "company", label: "Company Fit", stages: ["company_fit"] },
  { key: "title", label: "Title Fit", stages: ["title_fit"] },
  { key: "finalize", label: "Finalize", stages: ["post_checks", "finalize"] },
];
const STAGE_ORDER: CampaignStage[] = [
  "import",
  "preprocess",
  "prompts",
  "company_fit",
  "title_fit",
  "post_checks",
  "finalize",
  "done",
];

export function Stepper({ stage, status }: { stage: CampaignStage; status: CampaignStatus }) {
  const cur = STAGE_ORDER.indexOf(stage);
  const sub =
    stage === "prompts"
      ? "Generating prompts"
      : stage === "post_checks"
        ? "Post-fit checks"
        : stage === "preprocess"
          ? "Preprocessing"
          : null;
  return (
    <ol className="flex items-start" aria-label="Pipeline progress">
      {STEPS.map((s, i) => {
        const last = Math.max(...s.stages.map((x) => STAGE_ORDER.indexOf(x)));
        const first = Math.min(...s.stages.map((x) => STAGE_ORDER.indexOf(x)));
        const done = status === "completed" || cur > last;
        const active = !done && cur >= first && cur <= last;
        return (
          <li key={s.key} className="relative flex flex-1 flex-col items-center text-center">
            {i > 0 && (
              <span
                aria-hidden
                className={cn(
                  "absolute right-1/2 top-3 h-0.5 w-full -translate-y-1/2",
                  done || active ? "bg-blue-600" : "bg-slate-200",
                )}
              />
            )}
            <span
              className={cn(
                "relative z-10 flex h-6 w-6 items-center justify-center rounded-full border-2 bg-white",
                done
                  ? "border-blue-600 bg-blue-600 text-white"
                  : active
                    ? "border-blue-600"
                    : "border-slate-300",
              )}
            >
              {done ? (
                <svg viewBox="0 0 20 20" fill="currentColor" className="h-3.5 w-3.5" aria-hidden>
                  <path
                    fillRule="evenodd"
                    d="M16.7 5.3a1 1 0 010 1.4l-8 8a1 1 0 01-1.4 0l-4-4a1 1 0 111.4-1.4L8 12.6l7.3-7.3a1 1 0 011.4 0z"
                    clipRule="evenodd"
                  />
                </svg>
              ) : active ? (
                <span className="h-2 w-2 rounded-full bg-blue-600" />
              ) : null}
            </span>
            <span
              className={cn("mt-2 text-xs font-medium", done || active ? "text-slate-900" : "text-slate-500")}
            >
              {s.label}
            </span>
            {active && sub && s.stages.includes(stage) ? (
              <span className="mt-0.5 text-[11px] text-blue-600">{sub}</span>
            ) : null}
            <span className="sr-only">{done ? "done" : active ? "in progress" : "pending"}</span>
          </li>
        );
      })}
    </ol>
  );
}

export function StatCard({
  label,
  value,
  highlight,
  sub,
}: {
  label: string;
  value: React.ReactNode;
  highlight?: boolean;
  sub?: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border px-4 py-3",
        highlight ? "border-emerald-200 bg-emerald-50" : "border-slate-200 bg-white",
      )}
    >
      <div className={cn("text-xs", highlight ? "text-emerald-800" : "text-slate-500")}>{label}</div>
      <div
        className={cn(
          "mt-1 text-2xl font-semibold tabular-nums",
          highlight ? "text-emerald-900" : "text-slate-900",
        )}
      >
        {value}
      </div>
      {sub ? <div className="mt-0.5 text-xs text-slate-500">{sub}</div> : null}
    </div>
  );
}

export function PageTitle({ children, actions }: { children: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight text-slate-900">{children}</h1>
      {actions}
    </div>
  );
}
