"use client";

import { useParams } from "next/navigation";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Download, ExternalLink, FileSpreadsheet, FileText } from "lucide-react";
import { toast } from "sonner";
import type { IcpJson } from "@roister/core";
import { Button } from "@/components/ui/button";
import { Badge, Card, CardContent, CardHeader, CardTitle, Skeleton } from "@/components/ui/primitives";
import { api, download, fileUrl } from "@/lib/api";
import { errorMessage, keys, useCampaign } from "@/lib/queries";
import { cn, fmt } from "@/lib/utils";

export default function FilesPage() {
  const { id } = useParams<{ id: string }>();
  const { data: d } = useCampaign(id);
  const icp = useQuery({
    queryKey: [...keys.icpParsed(id), d?.icpStatus],
    queryFn: () => api.icpParsed(id),
    enabled: !!d?.icpFilename,
  });
  const errors = useQuery({
    queryKey: [...keys.importErrors(id), d?.counters.parseErrors],
    queryFn: () => api.importErrors(id),
    enabled: !!d,
  });
  const [showParsed, setShowParsed] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  if (!d) return <Skeleton className="h-64 w-full" />;
  const parsed = icp.data?.icpJson as IcpJson | null | undefined;

  return (
    <div className="space-y-5">
      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Leads CSV</CardTitle>
          </CardHeader>
          <CardContent className="flex items-center gap-3">
            <FileSpreadsheet className="h-8 w-8 shrink-0 text-emerald-600" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-slate-900">
                {d.csvFilename ?? "Not uploaded"}
              </div>
              <div className="text-xs text-slate-500">
                {fmt(d.counters.totalRows)} rows · {d.csvHeaders.length} columns
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={!d.csvFilename}
              onClick={() =>
                download(fileUrl(id, "source.csv")).catch((e: unknown) => toast.error(errorMessage(e)))
              }
            >
              <Download /> Download
            </Button>
          </CardContent>
          <p className="px-5 pb-4 text-xs text-slate-500">
            Rebuilt from the stored rows with the original column order and values (rows that could not be
            parsed are listed below).
          </p>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>ICP Document</CardTitle>
            {icp.data ? (
              <Badge
                className={cn(
                  icp.data.status === "ready"
                    ? "bg-emerald-50 text-emerald-700"
                    : icp.data.status === "failed"
                      ? "bg-red-50 text-red-700"
                      : "bg-blue-50 text-blue-700",
                )}
              >
                {icp.data.status === "ready"
                  ? "Parsed"
                  : icp.data.status === "failed"
                    ? "Parse failed"
                    : "Processing"}
              </Badge>
            ) : null}
          </CardHeader>
          <CardContent className="flex items-center gap-3">
            <FileText className="h-8 w-8 shrink-0 text-red-500" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-slate-900">
                {d.icpFilename ?? "Not uploaded"}
              </div>
              {parsed ? (
                <div className="text-xs text-slate-500">
                  {parsed.organization || "ICP"} · {parsed.segments.length} segment
                  {parsed.segments.length === 1 ? "" : "s"}
                </div>
              ) : null}
            </div>
            {d.icpFilename ? (
              <Button variant="outline" size="sm" asChild>
                <a href={fileUrl(id, "icp")} target="_blank" rel="noopener noreferrer">
                  <ExternalLink /> Open
                </a>
              </Button>
            ) : null}
          </CardContent>
          {icp.data?.error ? <p className="px-5 pb-3 text-xs text-red-600">{icp.data.error}</p> : null}
          <div className="border-t border-slate-100 px-5 py-3">
            <button
              type="button"
              onClick={() => setShowParsed((v) => !v)}
              aria-expanded={showParsed}
              disabled={!parsed}
              className="flex items-center gap-1 text-sm font-medium text-blue-700 hover:text-blue-800 disabled:text-slate-400"
            >
              <ChevronRight className={cn("h-4 w-4 transition-transform", showParsed && "rotate-90")} />
              View parsed ICP
            </button>
          </div>
        </Card>
      </div>

      {showParsed && parsed ? (
        <Card>
          <CardHeader>
            <CardTitle>Parsed ICP</CardTitle>
            <button
              type="button"
              onClick={() => setShowRaw((v) => !v)}
              className="text-xs font-medium text-slate-600 hover:text-slate-900"
            >
              {showRaw ? "Structured view" : "Extracted text"}
            </button>
          </CardHeader>
          <CardContent>
            {showRaw ? (
              <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-3 font-mono text-xs text-slate-700">
                {icp.data?.icpText}
              </pre>
            ) : (
              <ParsedIcp icp={parsed} />
            )}
          </CardContent>
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Import errors</CardTitle>
          <span className="text-xs text-slate-500">
            {fmt(d.counters.parseErrors)} rows could not be parsed
          </span>
        </CardHeader>
        {errors.data && errors.data.items.length > 0 ? (
          <div className="max-h-96 overflow-auto">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-slate-50 text-left text-xs font-medium text-slate-600">
                <tr>
                  <th className="w-20 px-5 py-2">Row</th>
                  <th className="px-5 py-2">Error</th>
                  <th className="px-5 py-2">Raw excerpt</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {errors.data.items.map((e) => (
                  <tr key={e.rowNumber}>
                    <td className="px-5 py-2 tabular-nums text-slate-700">{e.rowNumber}</td>
                    <td className="px-5 py-2 text-slate-700">{e.error}</td>
                    <td
                      className="max-w-md truncate px-5 py-2 font-mono text-xs text-slate-500"
                      title={e.rawExcerpt}
                    >
                      {e.rawExcerpt}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <CardContent className="text-sm text-slate-500">
            {errors.isLoading ? "Loading…" : "No import errors."}
          </CardContent>
        )}
      </Card>
    </div>
  );
}

function ParsedIcp({ icp }: { icp: IcpJson }) {
  return (
    <div className="space-y-5 text-sm">
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-[10rem_1fr]">
        <Field label="Organization" value={icp.organization} />
        <Field label="Seller domain" value={icp.seller_domain} />
        <Field label="Offering" value={icp.seller_offering} />
        <Field label="Best-fit segments" value={icp.best_fit_segments.join(", ")} />
      </dl>
      {icp.segments.map((s, i) => (
        <div key={i} className="rounded-lg border border-slate-200">
          <div className="border-b border-slate-100 bg-slate-50 px-4 py-2 font-medium text-slate-900">
            {s.name || `Segment ${i + 1}`}
          </div>
          <dl className="grid gap-x-6 gap-y-2 px-4 py-3 sm:grid-cols-[10rem_1fr]">
            <Field label="Description" value={s.description} />
            <Field label="Industry" value={s.industry} />
            <Field label="Niche" value={[s.niche, s.sub_niche].filter(Boolean).join(" › ")} />
            <Field
              label="Headcount"
              value={s.headcount_ranges
                .map((r) => (r.max === null ? `${fmt(r.min)}+` : `${fmt(r.min)}–${fmt(r.max)}`))
                .join(", ")}
            />
            <Field label="Target locations" value={s.target_locations.join(", ")} />
            <Field label="Primary titles" value={s.primary_titles.join(", ")} />
            <Field label="Secondary titles" value={s.secondary_titles.join(", ")} />
            <ListField label="Pains" items={s.pains} />
            <ListField label="Positive signals" items={s.positive_signals} />
            <ListField label="Negative signals" items={s.negative_signals} />
            <ListField label="Disqualifying" items={s.disqualifying_signals} />
            <Field label="Value prop" value={s.value_prop} />
          </dl>
        </div>
      ))}
    </div>
  );
}

function Field({ label, value }: { label: string; value: string }) {
  if (!value) return null;
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd className="text-slate-800">{value}</dd>
    </>
  );
}

function ListField({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd>
        <ul className="list-disc space-y-0.5 pl-4 text-slate-800">
          {items.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      </dd>
    </>
  );
}
