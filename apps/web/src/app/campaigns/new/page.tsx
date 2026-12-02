"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import Papa from "papaparse";
import { AlertTriangle, ArrowLeft, Loader2 } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { mapColumns, missingRequired, RECOMMENDED_FIELDS } from "@roister/core";
import { CSV_MAX_BYTES, PDF_MAX_BYTES } from "@roister/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, Input, Label, Switch } from "@/components/ui/primitives";
import { Dropzone } from "@/components/dropzone";
import { PageTitle } from "@/components/shell";
import { api, uploadFile } from "@/lib/api";
import { errorMessage, keys } from "@/lib/queries";
import { fmtBytes } from "@/lib/utils";

const FIELD_LABELS: Record<string, string> = {
  email: "Email",
  title: "Title",
  companyName: "Company Name",
  companyWebsite: "Company Website",
  firstName: "First Name",
};

interface CsvPreview {
  headers: string[];
  rows: string[][];
  missing: string[];
  missingRecommended: string[];
}

/** Parse only the first few rows in the browser to check columns before uploading anything. */
async function previewCsv(file: File): Promise<CsvPreview> {
  // The first 256 KB is plenty for a header + 5 rows and keeps very large files instant.
  const text = await file.slice(0, 256 * 1024).text();
  const { data } = Papa.parse<string[]>(text, { preview: 6, skipEmptyLines: true });
  const rows = data.slice();
  const headers = (rows.shift() ?? []).map((h) => h.trim());
  const map = mapColumns(headers);
  return {
    headers,
    rows,
    missing: missingRequired(map).map((f) => FIELD_LABELS[f] ?? f),
    missingRecommended: RECOMMENDED_FIELDS.filter((f) => !map[f]).map((f) => FIELD_LABELS[f] ?? f),
  };
}

export default function NewCampaignPage() {
  const router = useRouter();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: keys.settings, queryFn: api.settings });
  const [name, setName] = useState("");
  const [csv, setCsv] = useState<File | null>(null);
  const [icp, setIcp] = useState<File | null>(null);
  const [preview, setPreview] = useState<CsvPreview | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const [icpError, setIcpError] = useState<string | null>(null);
  const [review, setReview] = useState<boolean | null>(null);
  const [csvProgress, setCsvProgress] = useState<number | null>(null);
  const [icpProgress, setIcpProgress] = useState<number | null>(null);
  const [phase, setPhase] = useState<"idle" | "creating" | "uploading" | "importing" | "starting">("idle");
  const [formError, setFormError] = useState<string | null>(null);

  const reviewPrompts = review ?? settings.data?.reviewPromptsDefault ?? false;
  const busy = phase !== "idle";

  useEffect(() => {
    setPreview(null);
    setCsvError(null);
    if (!csv) return;
    if (!/\.csv$/i.test(csv.name)) return setCsvError("The leads file must be a .csv");
    if (csv.size > CSV_MAX_BYTES)
      return setCsvError(`File is ${fmtBytes(csv.size)}; the limit is ${fmtBytes(CSV_MAX_BYTES)}`);
    if (csv.size === 0) return setCsvError("The file is empty");
    let alive = true;
    previewCsv(csv)
      .then((p) => {
        if (!alive) return;
        setPreview(p);
        if (p.headers.length === 0) setCsvError("No header row found");
        else if (p.missing.length)
          setCsvError(`Missing required column${p.missing.length > 1 ? "s" : ""}: ${p.missing.join(", ")}`);
      })
      .catch(() => alive && setCsvError("Could not read this CSV"));
    return () => {
      alive = false;
    };
  }, [csv]);

  useEffect(() => {
    setIcpError(null);
    if (!icp) return;
    if (!/\.pdf$/i.test(icp.name) && icp.type !== "application/pdf") setIcpError("The ICP must be a PDF");
    else if (icp.size > PDF_MAX_BYTES)
      setIcpError(`File is ${fmtBytes(icp.size)}; the limit is ${fmtBytes(PDF_MAX_BYTES)}`);
  }, [icp]);

  const canSubmit = !busy && name.trim().length > 0 && !!csv && !!icp && !csvError && !icpError && !!preview;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit || !csv || !icp) return;
    setFormError(null);
    let id: string | null = null;
    try {
      setPhase("creating");
      id = (await api.createCampaign(name.trim(), reviewPrompts)).id;
      setPhase("uploading");
      setCsvProgress(0);
      setIcpProgress(0);
      // ICP first-in-flight so prompt generation overlaps the CSV import.
      const icpUp = uploadFile(`/campaigns/${id}/icp`, icp, setIcpProgress).promise;
      const csvUp = uploadFile(`/campaigns/${id}/csv`, csv, (f) => {
        setCsvProgress(f);
        if (f >= 1) setPhase("importing");
      }).promise;
      await Promise.all([icpUp, csvUp]);
      setPhase("starting");
      await api.start(id);
      void qc.invalidateQueries({ queryKey: keys.campaigns });
      router.push(`/campaigns/${id}`);
    } catch (err) {
      // Remove the half-created draft so retrying from this form doesn't leave duplicates behind.
      if (id) await api.remove(id).catch(() => undefined);
      setPhase("idle");
      setFormError(errorMessage(err));
      setCsvProgress(null);
      setIcpProgress(null);
    }
  }

  const phaseLabel = {
    idle: "Create Campaign",
    creating: "Creating…",
    uploading: "Uploading…",
    importing: "Importing leads…",
    starting: "Starting…",
  }[phase];

  return (
    <>
      <Link
        href="/campaigns"
        className="mb-3 inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900"
      >
        <ArrowLeft className="h-4 w-4" /> Campaigns
      </Link>
      <PageTitle>New Campaign</PageTitle>

      <form onSubmit={submit} className="max-w-3xl">
        <Card>
          <CardContent className="space-y-6 py-6">
            <div className="space-y-1.5">
              <Label htmlFor="name">Campaign Name</Label>
              <Input
                id="name"
                value={name}
                maxLength={120}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Honeybadger – Tech Companies"
                disabled={busy}
                autoFocus
              />
            </div>

            <Dropzone
              label="Leads CSV"
              hint="CSV (up to ~30,000 rows)"
              accept=".csv,text/csv"
              file={csv}
              onFile={setCsv}
              progress={csvProgress}
              error={csvError}
              disabled={busy}
            >
              {preview && preview.headers.length > 0 && !csvError ? (
                <div className="mt-3">
                  {preview.missingRecommended.length > 0 && (
                    <p className="mb-2 flex items-center gap-1.5 text-xs text-amber-700">
                      <AlertTriangle className="h-3.5 w-3.5" />
                      Recommended column{preview.missingRecommended.length > 1 ? "s" : ""} missing:{" "}
                      {preview.missingRecommended.join(", ")} — results may be less accurate.
                    </p>
                  )}
                  <div className="max-h-56 overflow-auto rounded-lg border border-slate-200">
                    <table className="w-max min-w-full text-xs">
                      <thead className="sticky top-0 bg-slate-50 text-left text-slate-600">
                        <tr>
                          {preview.headers.map((h, i) => (
                            <th key={i} className="whitespace-nowrap px-2.5 py-1.5 font-medium">
                              {h}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {preview.rows.map((r, i) => (
                          <tr key={i}>
                            {preview.headers.map((_, j) => (
                              <td
                                key={j}
                                className="max-w-48 truncate whitespace-nowrap px-2.5 py-1.5 text-slate-700"
                              >
                                {r[j] ?? ""}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mt-1.5 text-xs text-slate-500">
                    Preview of the first {preview.rows.length} rows · {preview.headers.length} columns
                  </p>
                </div>
              ) : null}
            </Dropzone>

            <Dropzone
              label="ICP Document (PDF)"
              hint="PDF (up to 10 MB)"
              accept=".pdf,application/pdf"
              file={icp}
              onFile={setIcp}
              progress={icpProgress}
              error={icpError}
              disabled={busy}
            />

            <div className="flex items-start justify-between gap-4 rounded-lg border border-slate-200 px-4 py-3">
              <div>
                <Label htmlFor="review">Review prompts before scoring</Label>
                <p className="mt-0.5 text-xs text-slate-500">
                  Pause after the company-fit and title-fit prompts are generated from the ICP, so you can
                  edit and approve them first.
                </p>
              </div>
              <Switch id="review" checked={reviewPrompts} onCheckedChange={setReview} disabled={busy} />
            </div>

            {formError ? (
              <div
                role="alert"
                className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
              >
                {formError}
              </div>
            ) : null}
          </CardContent>
        </Card>

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button variant="outline" asChild>
            <Link href="/campaigns">Cancel</Link>
          </Button>
          <Button type="submit" disabled={!canSubmit}>
            {busy ? <Loader2 className="animate-spin" /> : null}
            {phaseLabel}
          </Button>
        </div>
      </form>
    </>
  );
}
