"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Download,
  FileWarning,
  Info,
  ListChecks,
  PauseCircle,
} from "lucide-react";
import { toast } from "sonner";
import type { CampaignDetail, CampaignProgress } from "@roister/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, ProgressBar, Skeleton } from "@/components/ui/primitives";
import { StatCard, Stepper } from "@/components/shell";
import { download, exportUrl } from "@/lib/api";
import { errorMessage, useCampaign, useCampaignAction, useProgress } from "@/lib/queries";
import { cn, fmt, fmtDateTime, fmtDuration } from "@/lib/utils";

const STAGE_LABEL: Record<string, string> = {
  import: "Importing leads",
  preprocess: "Cleaning leads",
  prompts: "Generating prompts from the ICP",
  company_fit: "Scoring company fit",
  title_fit: "Scoring title fit",
  post_checks: "Running data checks",
  finalize: "Saving the final list",
  done: "Done",
};

export default function OverviewPage() {
  const { id } = useParams<{ id: string }>();
  const { data: p } = useProgress(id);
  const { data: d } = useCampaign(id);

  if (!p) return <OverviewSkeleton />;
  if (p.status === "completed" && d) return <Results d={d} />;
  return <Processing p={p} d={d} />;
}

function OverviewSkeleton() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-24 w-full" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20" />
        ))}
      </div>
      <Skeleton className="h-48 w-full" />
    </div>
  );
}

// ------------------------------------------------------------------ processing view

function Processing({ p, d }: { p: CampaignProgress; d: CampaignDetail | undefined }) {
  const action = useCampaignAction();
  const c = p.counters;
  const tone = p.status === "paused" ? "amber" : p.status === "waiting_for_quota" ? "purple" : "blue";
  const stageUnit =
    p.stage === "company_fit"
      ? "companies"
      : p.stage === "title_fit"
        ? "titles"
        : p.stage === "import"
          ? "rows"
          : "leads";

  return (
    <div className="space-y-5">
      <StatusBanner
        p={p}
        onApprove={() => action.mutate({ id: p.id, action: "approve" })}
        onResume={() => action.mutate({ id: p.id, action: "resume" })}
      />

      <Card>
        <CardContent className="space-y-6 py-6">
          <Stepper stage={p.stage} status={p.status} />
          <div>
            <div className="mb-2 flex items-end justify-between gap-3 text-sm">
              <div>
                <div className="font-medium text-slate-900">
                  {p.status === "draft"
                    ? "Not started"
                    : p.status === "paused"
                      ? "Paused"
                      : `${STAGE_LABEL[p.stage] ?? "Processing leads"}…`}
                </div>
                {p.stageTotal > 0 && p.stage !== "done" ? (
                  <div className="mt-0.5 text-xs text-slate-500">
                    {fmt(p.stageDone)} / {fmt(p.stageTotal)} {stageUnit}
                  </div>
                ) : null}
              </div>
              <div className="text-right">
                <div className="text-lg font-semibold tabular-nums text-slate-900">
                  {Math.floor(p.progress)}%
                </div>
                {p.etaSeconds !== null && p.status === "running" ? (
                  <div className="text-xs text-slate-500">about {fmtDuration(p.etaSeconds)} left</div>
                ) : null}
              </div>
            </div>
            <ProgressBar value={p.progress} tone={tone} />
          </div>
        </CardContent>
      </Card>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard
          label="Leads Imported"
          value={fmt(c.imported)}
          sub={c.parseErrors ? `${fmt(c.parseErrors)} unparseable rows` : undefined}
        />
        <StatCard label="After Cleaning" value={p.stage === "import" ? "—" : fmt(c.afterPreprocess)} />
        <StatCard
          label="Companies Scored"
          value={fmt(c.companiesScored)}
          sub={c.companiesTotal ? `of ${fmt(c.companiesTotal)} unique` : undefined}
        />
        <StatCard
          label="Titles Scored"
          value={fmt(c.titlesScored)}
          sub={c.titlesTotal ? `of ${fmt(c.titlesTotal)} unique` : undefined}
        />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <ActivityLog p={p} className="lg:col-span-2" />
        <Card>
          <CardHeader>
            <CardTitle>Run details</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <Row label="Leads file" value={d?.csvFilename ?? "—"} />
            <Row label="ICP" value={d?.icpFilename ?? "—"} />
            <Row
              label="ICP status"
              value={
                p.icpStatus === "ready"
                  ? "Parsed"
                  : p.icpStatus === "failed"
                    ? "Failed"
                    : p.icpStatus === "processing"
                      ? "Processing…"
                      : "—"
              }
            />
            <Row label="Started" value={d?.startedAt ? fmtDateTime(d.startedAt) : "—"} />
            <Row label="LLM calls" value={fmt(d?.llmStats.calls)} />
            <Row label="Cache hits" value={fmt(d?.llmStats.cacheHits)} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function StatusBanner({
  p,
  onApprove,
  onResume,
}: {
  p: CampaignProgress;
  onApprove: () => void;
  onResume: () => void;
}) {
  if (p.status === "awaiting_prompt_review")
    return (
      <Banner tone="sky" icon={<ListChecks />}>
        <span className="flex-1">
          The company-fit and title-fit prompts were generated from the ICP. Review or edit them, then approve
          to start scoring.
        </span>
        <Button size="sm" variant="outline" asChild>
          <Link href={`/campaigns/${p.id}/prompts`}>Review prompts</Link>
        </Button>
        <Button size="sm" onClick={onApprove}>
          Approve &amp; start
        </Button>
      </Banner>
    );
  if (p.status === "waiting_for_quota")
    return (
      <Banner tone="violet" icon={<Clock />}>
        <span className="flex-1">
          All LLM providers are out of quota. Processing resumes automatically
          {p.quotaRetryAt ? ` at ${fmtDateTime(p.quotaRetryAt)}` : " when quota frees up"} — no work is lost.
        </span>
      </Banner>
    );
  if (p.status === "failed")
    return (
      <Banner tone="red" icon={<AlertCircle />}>
        <span className="flex-1">{p.error ?? "Processing failed."}</span>
        {p.stage !== "import" && (
          <Button size="sm" variant="outline" onClick={onResume}>
            Resume from last batch
          </Button>
        )}
      </Banner>
    );
  if (p.status === "paused")
    return (
      <Banner tone="amber" icon={<PauseCircle />}>
        <span className="flex-1">
          Paused. Completed batches are saved; resuming continues where it stopped.
        </span>
      </Banner>
    );
  if (p.status === "cancelled")
    return (
      <Banner tone="slate" icon={<Info />}>
        <span className="flex-1">
          This campaign was cancelled. Results so far are kept; use Re-run from the dashboard to process it
          again.
        </span>
      </Banner>
    );
  if (p.status === "draft" && p.error)
    return (
      <Banner tone="red" icon={<FileWarning />}>
        <span className="flex-1">{p.error}</span>
      </Banner>
    );
  if (p.icpStatus === "failed")
    return (
      <Banner tone="amber" icon={<FileWarning />}>
        <span className="flex-1">
          The ICP could not be fully parsed; template prompts are used. Check the Prompts tab.
        </span>
      </Banner>
    );
  return null;
}

function Banner({
  tone,
  icon,
  children,
}: {
  tone: "sky" | "violet" | "red" | "amber" | "slate";
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  const tones = {
    sky: "border-sky-200 bg-sky-50 text-sky-900",
    violet: "border-violet-200 bg-violet-50 text-violet-900",
    red: "border-red-200 bg-red-50 text-red-800",
    amber: "border-amber-200 bg-amber-50 text-amber-900",
    slate: "border-slate-200 bg-slate-50 text-slate-800",
  };
  return (
    <div
      role="status"
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 text-sm [&>svg]:h-5 [&>svg]:w-5 [&>svg]:shrink-0",
        tones[tone],
      )}
    >
      {icon}
      {children}
    </div>
  );
}

function ActivityLog({ p, className }: { p: CampaignProgress; className?: string }) {
  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle>Activity</CardTitle>
      </CardHeader>
      <CardContent className="py-2">
        {p.activity.length === 0 ? (
          <p className="py-4 text-sm text-slate-500">No activity yet.</p>
        ) : (
          <ol className="max-h-72 divide-y divide-slate-100 overflow-y-auto text-sm" aria-live="polite">
            {p.activity.map((a, i) => (
              <li key={`${a.at}-${i}`} className="flex gap-3 py-2">
                <time className="w-28 shrink-0 tabular-nums text-xs leading-5 text-slate-500">
                  {fmtDateTime(a.at)}
                </time>
                <span
                  className={cn(
                    "leading-5",
                    a.level === "error"
                      ? "text-red-700"
                      : a.level === "warn"
                        ? "text-amber-700"
                        : "text-slate-700",
                  )}
                >
                  {a.message}
                </span>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  );
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="shrink-0 whitespace-nowrap text-slate-500">{label}</span>
      <span className="truncate text-right font-medium tabular-nums text-slate-800">{value}</span>
    </div>
  );
}

// ------------------------------------------------------------------ results (completed)

function Results({ d }: { d: CampaignDetail }) {
  const c = d.counters;
  const s = d.llmStats;
  const duration =
    d.startedAt && d.completedAt
      ? (new Date(d.completedAt).getTime() - new Date(d.startedAt).getTime()) / 1000
      : null;
  const breakdown: [string, number][] = [
    ["Blank emails (dropped)", c.blankEmail],
    ["Malformed emails (dropped)", c.malformedEmail],
    ["Duplicate emails (dropped)", c.duplicateEmail],
    ["Company no fit", c.companyNoFitLeads],
    ["Title no fit", c.titleNoFitLeads],
    ["Import (parse) errors", c.parseErrors],
  ];

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Total Imported" value={fmt(c.imported)} />
        <StatCard label="After Cleaning" value={fmt(c.afterPreprocess)} />
        <StatCard label="Company Fit" value={fmt(c.companyFitLeads)} />
        <StatCard label="Title Fit" value={fmt(c.titleFitLeads)} />
      </div>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <StatCard label="Dropped – Personal Email" value={fmt(c.personalEmailDropped)} />
        <StatCard label="Dropped – Domain Mismatch" value={fmt(c.domainMismatchDropped)} />
        <StatCard label="Final Qualified Leads" value={fmt(c.finalQualified)} highlight />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Processing Breakdown</CardTitle>
          </CardHeader>
          <CardContent className="py-1">
            <dl className="divide-y divide-slate-100 text-sm">
              {breakdown.map(([label, n]) => (
                <div key={label} className="flex justify-between py-2.5">
                  <dt className="text-slate-700">{label}</dt>
                  <dd className="tabular-nums font-medium text-slate-900">{fmt(n)}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Run statistics</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <Row label="Unique companies scored" value={fmt(c.companiesScored)} />
            <Row label="Unique titles scored" value={fmt(c.titlesScored)} />
            <Row label="LLM calls" value={fmt(s.calls)} />
            <Row label="Cache hits" value={fmt(s.cacheHits)} />
            <Row label="Decided by rules" value={fmt(s.gateDecisions + s.exactMatches)} />
            <Row label="Tokens (in / out)" value={`${fmt(s.tokensIn)} / ${fmt(s.tokensOut)}`} />
            {s.retries > 0 ? <Row label="Retries" value={fmt(s.retries)} /> : null}
            {c.companyErrors > 0 ? <Row label="Unscored companies" value={fmt(c.companyErrors)} /> : null}
            <Row label="Duration" value={fmtDuration(duration)} />
            {Object.keys(s.byProvider).length > 0 ? (
              <div className="border-t border-slate-100 pt-2 text-xs text-slate-500">
                {Object.entries(s.byProvider)
                  .map(([name, v]) => `${name}: ${fmt(v.calls)} calls`)
                  .join(" · ")}
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button asChild>
          <Link href={`/campaigns/${d.id}/leads?status=qualified`}>
            <CheckCircle2 /> View Qualified Leads
          </Link>
        </Button>
        <Button
          variant="outline"
          onClick={() => download(exportUrl(d.id)).catch((e: unknown) => toast.error(errorMessage(e)))}
        >
          <Download /> Export CSV
        </Button>
        <Button variant="ghost" asChild>
          <Link href="/campaigns">Return to Dashboard</Link>
        </Button>
      </div>

      <ActivityLog p={d} />
    </div>
  );
}
