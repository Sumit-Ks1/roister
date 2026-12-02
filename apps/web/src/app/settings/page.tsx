"use client";

import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, CircleSlash, Clock, Loader2, Save } from "lucide-react";
import { toast } from "sonner";
import { SettingsSchema, type Settings } from "@roister/shared";
import { Button } from "@/components/ui/button";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Skeleton,
  Switch,
} from "@/components/ui/primitives";
import { PageTitle } from "@/components/shell";
import { adminToken, api } from "@/lib/api";
import { errorMessage, keys } from "@/lib/queries";
import { fmt, fmtBytes, fmtDateTime } from "@/lib/utils";

const NUMBER_FIELDS: {
  key: "companyBatchSize" | "titleBatchSize" | "postCheckBatchSize" | "llmConcurrency";
  label: string;
  help: string;
  min: number;
  max: number;
}[] = [
  {
    key: "companyBatchSize",
    label: "Company batch size",
    help: "Unique companies per LLM call (1–50).",
    min: 1,
    max: 50,
  },
  {
    key: "titleBatchSize",
    label: "Title batch size",
    help: "Unique titles per LLM call (1–100).",
    min: 1,
    max: 100,
  },
  {
    key: "postCheckBatchSize",
    label: "Data-check batch size",
    help: "Leads per post-fit check batch (100–10,000).",
    min: 100,
    max: 10_000,
  },
  {
    key: "llmConcurrency",
    label: "LLM concurrency",
    help: "Parallel LLM calls; rate limits per provider still apply (1–16).",
    min: 1,
    max: 16,
  },
];

const TOGGLES: {
  key: "gatesEnabled" | "domainCheckLlm" | "reviewPromptsDefault";
  label: string;
  help: string;
}[] = [
  {
    key: "gatesEnabled",
    label: "Firmographic rule gates",
    help: "Decide clear size/location mismatches without an LLM call.",
  },
  {
    key: "domainCheckLlm",
    label: "LLM domain adjudication",
    help: "Ask the LLM about ambiguous email-vs-website domains (otherwise they are kept as ambiguous).",
  },
  {
    key: "reviewPromptsDefault",
    label: "Review prompts before scoring (default)",
    help: "Default for the toggle on the create-campaign form.",
  },
];

export default function SettingsPage() {
  const qc = useQueryClient();
  const meta = useQuery({ queryKey: keys.meta, queryFn: api.meta, refetchInterval: 30_000 });
  const settings = useQuery({ queryKey: keys.settings, queryFn: api.settings });
  const [form, setForm] = useState<Settings | null>(null);
  const [token, setToken] = useState("");

  useEffect(() => {
    if (settings.data && !form) setForm(settings.data);
  }, [settings.data, form]);
  useEffect(() => setToken(adminToken.get()), []);

  const parsed = form ? SettingsSchema.safeParse(form) : null;
  const dirty = !!form && !!settings.data && JSON.stringify(form) !== JSON.stringify(settings.data);

  const save = useMutation({
    mutationFn: (s: Settings) => api.saveSettings(s),
    onSuccess: (s) => {
      qc.setQueryData(keys.settings, s);
      setForm(s);
      toast.success("Settings saved");
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <>
      <PageTitle>Settings</PageTitle>
      <div className="grid max-w-4xl gap-5">
        <Card>
          <CardHeader>
            <CardTitle>LLM providers</CardTitle>
            {meta.data?.mock ? (
              <Badge className="bg-amber-50 text-amber-800">Mock mode (no API keys)</Badge>
            ) : null}
          </CardHeader>
          {!meta.data ? (
            <CardContent>
              <Skeleton className="h-24 w-full" />
            </CardContent>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-slate-50 text-left text-xs font-medium text-slate-600">
                  <tr>
                    <th className="px-5 py-2.5">Provider</th>
                    <th className="px-5 py-2.5">Models (in order)</th>
                    <th className="px-5 py-2.5 text-right">RPM</th>
                    <th className="px-5 py-2.5 text-right">TPM</th>
                    <th className="px-5 py-2.5 text-right">RPD</th>
                    <th className="px-5 py-2.5">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {meta.data.providers.map((p) => (
                    <tr key={p.name}>
                      <td className="px-5 py-2.5 font-medium capitalize text-slate-900">{p.name}</td>
                      <td className="px-5 py-2.5 font-mono text-xs text-slate-600">
                        {p.models.join(", ") || "—"}
                      </td>
                      <td className="px-5 py-2.5 text-right tabular-nums">{p.rpm ? fmt(p.rpm) : "—"}</td>
                      <td className="px-5 py-2.5 text-right tabular-nums">{p.tpm ? fmt(p.tpm) : "—"}</td>
                      <td className="px-5 py-2.5 text-right tabular-nums">{p.rpd ? fmt(p.rpd) : "—"}</td>
                      <td className="px-5 py-2.5">
                        {!p.configured ? (
                          <span className="inline-flex items-center gap-1.5 text-slate-500">
                            <CircleSlash className="h-4 w-4" /> No key
                          </span>
                        ) : p.exhaustedUntil ? (
                          <span className="inline-flex items-center gap-1.5 text-violet-700">
                            <Clock className="h-4 w-4" /> Quota until {fmtDateTime(p.exhaustedUntil)}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-emerald-700">
                            <CheckCircle2 className="h-4 w-4" /> Ready
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="border-t border-slate-100 px-5 py-3 text-xs text-slate-500">
                Keys are configured on the server only and never sent to the browser. Calls fail over in the
                order shown. Upload limits: CSV {fmtBytes(meta.data.limits.csvMaxBytes)}, ICP{" "}
                {fmtBytes(meta.data.limits.pdfMaxBytes)} · API v{meta.data.version}
              </p>
            </div>
          )}
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Processing</CardTitle>
          </CardHeader>
          <CardContent>
            {!form ? (
              <Skeleton className="h-64 w-full" />
            ) : (
              <form
                className="space-y-6"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (parsed?.success) save.mutate(parsed.data);
                }}
              >
                <div className="grid gap-5 sm:grid-cols-2">
                  {NUMBER_FIELDS.map((f) => {
                    const invalid =
                      !Number.isInteger(form[f.key]) || form[f.key] < f.min || form[f.key] > f.max;
                    return (
                      <div key={f.key} className="space-y-1.5">
                        <Label htmlFor={f.key}>{f.label}</Label>
                        <Input
                          id={f.key}
                          type="number"
                          inputMode="numeric"
                          min={f.min}
                          max={f.max}
                          value={Number.isNaN(form[f.key]) ? "" : form[f.key]}
                          aria-invalid={invalid}
                          aria-describedby={`${f.key}-help`}
                          onChange={(e) => setForm({ ...form, [f.key]: e.target.valueAsNumber })}
                          className={
                            invalid ? "border-red-300 focus:border-red-500 focus:ring-red-500/20" : undefined
                          }
                        />
                        <p id={`${f.key}-help`} className="text-xs text-slate-500">
                          {f.help}
                        </p>
                      </div>
                    );
                  })}
                </div>
                <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                  {TOGGLES.map((t) => (
                    <div key={t.key} className="flex items-start justify-between gap-4 px-4 py-3">
                      <div>
                        <Label htmlFor={t.key}>{t.label}</Label>
                        <p className="mt-0.5 text-xs text-slate-500">{t.help}</p>
                      </div>
                      <Switch
                        id={t.key}
                        checked={form[t.key]}
                        onCheckedChange={(v) => setForm({ ...form, [t.key]: v })}
                      />
                    </div>
                  ))}
                </div>
                <div className="flex justify-end gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!dirty}
                    onClick={() => settings.data && setForm(settings.data)}
                  >
                    Reset
                  </Button>
                  <Button type="submit" disabled={!dirty || !parsed?.success || save.isPending}>
                    {save.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save settings
                  </Button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>

        {meta.data?.adminTokenRequired ? (
          <Card>
            <CardHeader>
              <CardTitle>Admin token</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-sm text-slate-600">
                This server requires an admin token to change settings or delete campaigns. It is stored only
                in this browser.
              </p>
              <div className="flex gap-2">
                <Input
                  type="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  aria-label="Admin token"
                  autoComplete="off"
                />
                <Button
                  variant="outline"
                  onClick={() => {
                    adminToken.set(token.trim());
                    toast.success(token.trim() ? "Token saved in this browser" : "Token cleared");
                  }}
                >
                  Save
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : null}
      </div>
    </>
  );
}
