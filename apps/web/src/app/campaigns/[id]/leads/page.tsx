"use client";

import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Download, Search, X } from "lucide-react";
import { toast } from "sonner";
import { FINAL_STATUSES, FINAL_STATUS_LABELS, type FinalStatus, type LeadDetail } from "@roister/shared";
import { Button } from "@/components/ui/button";
import { Badge, Card, Input, NativeSelect, Sheet, Skeleton } from "@/components/ui/primitives";
import { FitPill } from "@/components/shell";
import { api, download, exportUrl } from "@/lib/api";
import { errorMessage, keys, useCampaign } from "@/lib/queries";
import { cn, fmt } from "@/lib/utils";

const PAGE_SIZE = 50;
const FIT_OPTIONS = [
  ["all", "All"],
  ["fit", "Fit"],
  ["no_fit", "No Fit"],
  ["error", "Error"],
  ["none", "Not scored"],
] as const;

export default function LeadsPage() {
  return (
    <Suspense fallback={<Skeleton className="h-96 w-full" />}>
      <Leads />
    </Suspense>
  );
}

function Leads() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();

  const filters = {
    companyFit: sp.get("companyFit") ?? "all",
    titleFit: sp.get("titleFit") ?? "all",
    status: sp.get("status") ?? "all",
    q: sp.get("q") ?? "",
  };
  const page = Math.max(1, Number(sp.get("page") ?? 1) || 1);
  const leadId = sp.get("lead");

  const setParams = (patch: Record<string, string | null>, resetPage = true) => {
    const next = new URLSearchParams(sp.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === "" || v === "all") next.delete(k);
      else next.set(k, v);
    }
    if (resetPage) next.delete("page");
    const s = next.toString();
    router.replace(s ? `${pathname}?${s}` : pathname, { scroll: false });
  };

  // Debounced search box synced to the URL.
  const [search, setSearch] = useState(filters.q);
  useEffect(() => setSearch(filters.q), [filters.q]);
  useEffect(() => {
    if (search.trim() === filters.q) return;
    const t = setTimeout(() => setParams({ q: search.trim() }), 300);
    return () => clearTimeout(t);
  }, [search]);

  const filterQs = useMemo(() => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v && v !== "all") qs.set(k, v);
    return qs;
  }, [filters.companyFit, filters.titleFit, filters.status, filters.q]);
  const listQs = useMemo(() => {
    const qs = new URLSearchParams(filterQs);
    qs.set("page", String(page));
    qs.set("pageSize", String(PAGE_SIZE));
    return qs.toString();
  }, [filterQs, page]);

  const leads = useQuery({
    queryKey: keys.leads(id, listQs),
    queryFn: () => api.leads(id, listQs),
    placeholderData: keepPreviousData,
  });

  // Selection survives paging but is cleared when the filter changes.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const filterKey = filterQs.toString();
  useEffect(() => setSelected(new Set()), [filterKey]);

  const items = leads.data?.items ?? [];
  const total = leads.data?.total ?? 0;
  const allOnPage = items.length > 0 && items.every((l) => selected.has(l.id));
  const from = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const to = Math.min(total, page * PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hasFilter = filterKey.length > 0;

  function exportCsv() {
    let qs: URLSearchParams;
    if (selected.size > 0) qs = new URLSearchParams({ scope: "all", ids: [...selected].join(",") });
    // "Qualified" alone is exactly the saved final list.
    else if (hasFilter && filterKey !== "status=qualified")
      qs = new URLSearchParams([...filterQs.entries(), ["scope", "filtered"]]);
    else qs = new URLSearchParams({ scope: "qualified" });
    void download(exportUrl(id, qs.toString())).catch((e: unknown) => toast.error(errorMessage(e)));
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search email, name, company or title"
            aria-label="Search leads"
            className="h-9 pl-9"
          />
        </div>
        <NativeSelect
          label="Company Fit"
          value={filters.companyFit}
          onChange={(e) => setParams({ companyFit: e.target.value })}
        >
          {FIT_OPTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              Company Fit: {l}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          label="Title Fit"
          value={filters.titleFit}
          onChange={(e) => setParams({ titleFit: e.target.value })}
        >
          {FIT_OPTIONS.map(([v, l]) => (
            <option key={v} value={v}>
              Title Fit: {l}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          label="Status"
          value={filters.status}
          onChange={(e) => setParams({ status: e.target.value })}
        >
          <option value="all">Status: All</option>
          <option value="qualified">Qualified</option>
          <option value="dropped">Dropped (any reason)</option>
          {FINAL_STATUSES.filter((s) => s.startsWith("dropped_")).map((s) => (
            <option key={s} value={s}>
              {FINAL_STATUS_LABELS[s]}
            </option>
          ))}
          <option value="pending">Pending</option>
        </NativeSelect>
        {hasFilter && (
          <Button variant="ghost" size="sm" onClick={() => router.replace(pathname, { scroll: false })}>
            <X /> Clear
          </Button>
        )}
        <Button onClick={exportCsv} className="ml-auto">
          <Download />
          {selected.size > 0
            ? `Export ${fmt(selected.size)} selected`
            : hasFilter && filterKey !== "status=qualified"
              ? "Export filtered"
              : "Export qualified"}
        </Button>
      </div>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="whitespace-nowrap bg-slate-50 text-left text-xs font-medium text-slate-600">
              <tr>
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    aria-label="Select all leads on this page"
                    className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                    checked={allOnPage}
                    onChange={() =>
                      setSelected((s) => {
                        const n = new Set(s);
                        items.forEach((l) => (allOnPage ? n.delete(l.id) : n.add(l.id)));
                        return n;
                      })
                    }
                  />
                </th>
                <th className="px-3 py-3">Email</th>
                <th className="px-3 py-3">First Name</th>
                <th className="px-3 py-3">Company</th>
                <th className="hidden px-3 py-3 2xl:table-cell">Title</th>
                <th className="px-3 py-3">Company Fit</th>
                <th className="px-3 py-3">Title Fit</th>
                <th className="px-3 py-3">Status</th>
              </tr>
            </thead>
            <tbody className={cn("divide-y divide-slate-100", leads.isPlaceholderData && "opacity-60")}>
              {leads.isLoading &&
                Array.from({ length: 8 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={8} className="px-4 py-3">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))}
              {leads.error && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-red-600">
                    {errorMessage(leads.error)}
                  </td>
                </tr>
              )}
              {!leads.isLoading && items.length === 0 && !leads.error && (
                <tr>
                  <td colSpan={8} className="px-4 py-14 text-center text-slate-500">
                    No leads match these filters.
                  </td>
                </tr>
              )}
              {items.map((l) => (
                <tr
                  key={l.id}
                  className={cn("cursor-pointer hover:bg-slate-50", selected.has(l.id) && "bg-blue-50/40")}
                  onClick={() => setParams({ lead: l.id }, false)}
                >
                  <td className="px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={`Select ${l.email || `row ${l.rowNumber}`}`}
                      className="h-4 w-4 rounded border-slate-300 accent-blue-600"
                      checked={selected.has(l.id)}
                      onChange={() =>
                        setSelected((s) => {
                          const n = new Set(s);
                          if (n.has(l.id)) n.delete(l.id);
                          else n.add(l.id);
                          return n;
                        })
                      }
                    />
                  </td>
                  {/* Tables ignore max-width on cells: the width limit sits on an inner block so long values
                      truncate instead of pushing the Status column off screen. */}
                  <td
                    className="px-3 py-2.5 text-slate-900"
                    title={l.title ? `${l.email} · ${l.title}` : l.email}
                  >
                    <div className="max-w-52 truncate">
                      {l.email || <span className="text-slate-400">(blank)</span>}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 text-slate-700">
                    <div className="max-w-32 truncate">{l.firstName || "—"}</div>
                  </td>
                  <td className="px-3 py-2.5 text-slate-700" title={l.company}>
                    <div className="max-w-44 truncate">{l.company || "—"}</div>
                  </td>
                  <td className="hidden px-3 py-2.5 text-slate-600 2xl:table-cell" title={l.title}>
                    <div className="max-w-48 truncate">{l.title || "—"}</div>
                  </td>
                  <td className="px-3 py-2.5">
                    <FitPill value={l.companyFit} />
                  </td>
                  <td className="px-3 py-2.5">
                    <FitPill value={l.titleFit} />
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <StatusBadge status={l.finalStatus} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-4 py-3 text-sm text-slate-600">
          <span className="tabular-nums">
            {fmt(from)}–{fmt(to)} of {fmt(total)}
            {selected.size > 0 ? ` · ${fmt(selected.size)} selected` : ""}
          </span>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setParams({ page: String(page - 1) }, false)}
              aria-label="Previous page"
            >
              <ChevronLeft />
            </Button>
            <span className="px-2 tabular-nums">
              Page {page} of {pages}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={page >= pages}
              onClick={() => setParams({ page: String(page + 1) }, false)}
              aria-label="Next page"
            >
              <ChevronRight />
            </Button>
          </div>
        </div>
      </Card>

      <LeadDrawer campaignId={id} leadId={leadId} onClose={() => setParams({ lead: null }, false)} />
    </div>
  );
}

function StatusBadge({ status }: { status: FinalStatus }) {
  const cls =
    status === "qualified"
      ? "bg-emerald-50 text-emerald-700"
      : status === "pending"
        ? "bg-slate-100 text-slate-600"
        : "bg-red-50 text-red-700";
  return <Badge className={cls}>{FINAL_STATUS_LABELS[status]}</Badge>;
}

// ------------------------------------------------------------------ drawer

function LeadDrawer({
  campaignId,
  leadId,
  onClose,
}: {
  campaignId: string;
  leadId: string | null;
  onClose: () => void;
}) {
  const lead = useQuery({
    queryKey: keys.lead(campaignId, leadId ?? ""),
    queryFn: () => api.lead(campaignId, leadId!),
    enabled: !!leadId,
  });
  const d = lead.data;
  const headers = useCampaign(campaignId).data?.csvHeaders;
  return (
    <Sheet
      open={!!leadId}
      onOpenChange={(v) => !v && onClose()}
      title={d ? d.email || `Row ${d.rowNumber}` : "Lead"}
    >
      {lead.isLoading && <Skeleton className="h-64 w-full" />}
      {lead.error && <p className="text-sm text-red-600">{errorMessage(lead.error)}</p>}
      {d && <LeadBody d={d} headers={headers} />}
    </Sheet>
  );
}

const CHECK_LABEL: Record<string, string> = {
  ok: "Valid",
  blank_email: "Blank email",
  malformed_email: "Malformed email",
  duplicate_email: "Duplicate email",
  pass: "Pass (business email)",
  fail: "Fail (personal email)",
  exception_keep: "Kept (company's own personal-email domain)",
  match: "Match",
  variant_match: "Variant match",
  llm_match: "Match (LLM adjudicated)",
  ambiguous: "Ambiguous (not adjudicated)",
  mismatch: "Mismatch",
  gate_pass: "Passed rules",
};

function LeadBody({ d, headers }: { d: LeadDetail; headers: string[] | undefined }) {
  const cr = d.companyResult;
  const tr = d.titleResult;
  // jsonb does not keep key order: show columns in the file's own order.
  const keysAll = headers?.length
    ? [...headers, ...Object.keys(d.original).filter((k) => !headers.includes(k))]
    : Object.keys(d.original);
  return (
    <div className="space-y-6 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge status={d.finalStatus} />
        <span className="text-slate-500">Row {d.rowNumber}</span>
      </div>

      <Section title="Checks">
        <dl className="grid grid-cols-[9rem_1fr] gap-x-4 gap-y-2.5">
          <Check
            label="Email"
            value={CHECK_LABEL[d.preprocessStatus] ?? d.preprocessStatus}
            bad={d.preprocessStatus !== "ok"}
          />
          <Check
            label="Company fit"
            value={<FitPill value={d.companyFit} />}
            detail={
              cr ? (
                <>
                  {cr.reason}
                  {cr.matchedSegment ? (
                    <div className="mt-1 text-slate-500">Segment: {cr.matchedSegment}</div>
                  ) : null}
                  {cr.gateResult && cr.gateResult !== "defer" ? (
                    <div className="mt-1 text-slate-500">
                      Rule gate: {cr.gateResult}
                      {cr.gateReason ? ` — ${cr.gateReason}` : ""}
                    </div>
                  ) : null}
                  <Meta source={cr.source} confidence={cr.confidence} />
                </>
              ) : null
            }
          />
          <Check
            label="Title fit"
            value={
              <span className="flex items-center gap-2">
                <FitPill value={d.titleFit} />
                {tr?.tier && tr.tier !== "none" ? (
                  <span className="text-xs capitalize text-slate-500">{tr.tier} buyer</span>
                ) : null}
              </span>
            }
            detail={
              tr ? (
                <>
                  {tr.reason}
                  <Meta source={tr.source} confidence={tr.confidence} />
                </>
              ) : null
            }
          />
          <Check
            label="Personal email"
            value={d.personalEmailCheck ? CHECK_LABEL[d.personalEmailCheck] : "—"}
            bad={d.personalEmailCheck === "fail"}
          />
          <Check
            label="Domain check"
            value={d.domainCheck ? CHECK_LABEL[d.domainCheck] : "—"}
            bad={d.domainCheck === "mismatch"}
            detail={
              d.domainCheck ? (
                <>
                  {d.emailDomain ?? "?"} ↔ {d.companyDomain ?? "no website"}
                  {d.domainCheckReason ? (
                    <div className="mt-1 text-slate-500">{d.domainCheckReason}</div>
                  ) : null}
                </>
              ) : null
            }
          />
        </dl>
      </Section>

      <Section title="Original vs cleaned">
        <div className="overflow-hidden rounded-lg border border-slate-200">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-left font-medium text-slate-600">
              <tr>
                <th className="w-1/4 px-3 py-2">Column</th>
                <th className="px-3 py-2">Original</th>
                <th className="px-3 py-2">Cleaned</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {keysAll.map((k) => {
                const o = d.original[k] ?? "";
                const c = d.cleaned[k];
                const changed = c !== undefined && c !== o;
                return (
                  <tr key={k} className={changed ? "bg-amber-50/50" : undefined}>
                    <td className="px-3 py-1.5 align-top font-medium text-slate-700">{k}</td>
                    <td className="break-all px-3 py-1.5 align-top text-slate-700">
                      {o || <span className="text-slate-400">—</span>}
                    </td>
                    <td className="break-all px-3 py-1.5 align-top text-slate-900">
                      {changed ? (
                        c || <span className="text-slate-400">(empty)</span>
                      ) : (
                        <span className="text-slate-400">same</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h3 className="mb-2.5 text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
      {children}
    </section>
  );
}

function Check({
  label,
  value,
  detail,
  bad,
}: {
  label: string;
  value: React.ReactNode;
  detail?: React.ReactNode;
  bad?: boolean;
}) {
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd>
        <div className={cn("font-medium", bad ? "text-red-700" : "text-slate-900")}>{value}</div>
        {detail ? <div className="mt-1 text-xs leading-relaxed text-slate-600">{detail}</div> : null}
      </dd>
    </>
  );
}

function Meta({ source, confidence }: { source: string | null; confidence: number | null }) {
  if (!source && confidence === null) return null;
  return (
    <div className="mt-1 text-[11px] text-slate-400">
      {source ? `Decided by: ${source}` : ""}
      {confidence !== null ? ` · confidence ${Math.round(confidence * 100)}%` : ""}
    </div>
  );
}
