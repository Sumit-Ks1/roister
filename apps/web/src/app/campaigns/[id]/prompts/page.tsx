"use client";

import { useParams } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Copy, Loader2, RefreshCw, RotateCcw, Save } from "lucide-react";
import { toast } from "sonner";
import type { CampaignStatus, PromptKind, PromptVersion, PromptsResponse } from "@roister/shared";
import { Button } from "@/components/ui/button";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Dialog,
  NativeSelect,
  Skeleton,
} from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { errorMessage, keys, useCampaignAction, useProgress } from "@/lib/queries";
import { cn, fmtDateTime, isActive } from "@/lib/utils";

const SOURCE_LABEL: Record<PromptVersion["source"], string> = {
  auto: "Generated",
  edited: "Edited",
  template_fallback: "Template",
};

export default function PromptsPage() {
  const { id } = useParams<{ id: string }>();
  const { data: p } = useProgress(id);
  const qc = useQueryClient();
  const action = useCampaignAction();
  const icpBusy = p?.icpStatus === "processing" || p?.stage === "prompts";
  const prompts = useQuery({
    queryKey: keys.prompts(id),
    queryFn: () => api.prompts(id),
    // Prompts appear a few seconds after the ICP upload; poll until both exist.
    refetchInterval: (q) =>
      !q.state.data?.companyFit.current || !q.state.data?.titleFit.current || icpBusy ? 2_000 : false,
  });
  const [confirmRegen, setConfirmRegen] = useState(false);

  const regenerate = useMutation({
    mutationFn: () => api.regeneratePrompts(id),
    onSuccess: () => toast.success("Prompts regenerated from the ICP"),
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.prompts(id) }),
  });

  const data = prompts.data;
  const running =
    !!p && ["running", "queued"].includes(p.status) && ["company_fit", "title_fit"].includes(p.stage);

  return (
    <div className="space-y-5">
      {p?.status === "awaiting_prompt_review" && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900">
          <span className="flex-1">
            Scoring is waiting for your review. Edit and save the prompts if needed, then approve.
          </span>
          <Button
            size="sm"
            onClick={() => action.mutate({ id, action: "approve" })}
            disabled={action.isPending}
          >
            <Check /> Approve &amp; start scoring
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-slate-600">
          Prompts are generated from the ICP. Edit the instructions; the output contract below each prompt is
          fixed so results stay machine-readable.
        </p>
        <Button
          variant="outline"
          size="sm"
          onClick={() => setConfirmRegen(true)}
          disabled={regenerate.isPending || running || icpBusy}
        >
          {regenerate.isPending || icpBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />} Regenerate
          from ICP
        </Button>
      </div>

      {!data ? (
        <div className="grid gap-5 xl:grid-cols-2">
          <Skeleton className="h-96" />
          <Skeleton className="h-96" />
        </div>
      ) : (
        <div className="grid gap-5 xl:grid-cols-2">
          <PromptCard
            id={id}
            kind="company_fit"
            title="Company-Fit Prompt"
            block={data.companyFit}
            usedId={data.usedByFinalList.companyPromptId}
            status={p?.status}
          />
          <PromptCard
            id={id}
            kind="title_fit"
            title="Title-Fit Prompt"
            block={data.titleFit}
            usedId={data.usedByFinalList.titlePromptId}
            status={p?.status}
          />
        </div>
      )}

      <Dialog
        open={confirmRegen}
        onOpenChange={setConfirmRegen}
        title="Regenerate prompts from the ICP?"
        description="New prompt versions are created from the ICP. Earlier versions stay in the history, and existing results are unchanged until you re-run."
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmRegen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => {
                regenerate.mutate();
                setConfirmRegen(false);
              }}
            >
              Regenerate
            </Button>
          </>
        }
      />
    </div>
  );
}

function PromptCard({
  id,
  kind,
  title,
  block,
  usedId,
  status,
}: {
  id: string;
  kind: PromptKind;
  title: string;
  block: PromptsResponse["companyFit"];
  usedId: string | null;
  status: CampaignStatus | undefined;
}) {
  const qc = useQueryClient();
  const action = useCampaignAction();
  const current = block.current;
  const [text, setText] = useState(current?.instructions ?? "");
  const [base, setBase] = useState<string | null>(current?.id ?? null);
  const [copied, setCopied] = useState(false);
  const [showWrapper, setShowWrapper] = useState(false);
  const [savedAndStale, setSavedAndStale] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  // Load the server's current version when it changes (and the user has not started editing a different one).
  useEffect(() => {
    if (
      current &&
      current.id !== base &&
      (text === "" || text === block.history.find((h) => h.id === base)?.instructions)
    ) {
      setText(current.instructions);
      setBase(current.id);
    }
  }, [current, base, text, block.history]);

  // Autosize.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 240), 720)}px`;
  }, [text]);

  const dirty = !!current && text.trim() !== current.instructions.trim();
  const tooShort = text.trim().length < 20;
  const save = useMutation({
    mutationFn: () => api.savePrompt(id, kind, text.trim()),
    onSuccess: (r) => {
      setBase(r.id);
      toast.success(`${title} saved as a new version`);
      if (usedId) setSavedAndStale(true);
    },
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.prompts(id) }),
  });

  const differsFromUsed = !!usedId && !!current && current.id !== usedId;
  const canRerun = !!status && !isActive(status) && status !== "draft";

  return (
    <Card className="flex flex-col">
      <CardHeader>
        <div className="flex min-w-0 items-center gap-2">
          <CardTitle>{title}</CardTitle>
          {current ? (
            <Badge className="bg-slate-100 text-slate-700">
              v{current.version} · {SOURCE_LABEL[current.source]}
            </Badge>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5">
          {block.history.length > 1 && (
            <NativeSelect
              label={`${title} version history`}
              value=""
              onChange={(e) => {
                const v = block.history.find((h) => h.id === e.target.value);
                if (v) {
                  setText(v.instructions);
                  toast.info(`Loaded v${v.version} into the editor — Save to make it current`);
                }
              }}
              className="h-8 text-xs"
            >
              <option value="" disabled>
                History ({block.history.length})
              </option>
              {block.history.map((h) => (
                <option key={h.id} value={h.id}>
                  v{h.version} · {SOURCE_LABEL[h.source]} · {fmtDateTime(h.createdAt)}
                  {h.id === usedId ? " · used for results" : ""}
                </option>
              ))}
            </NativeSelect>
          )}
          <Button
            variant="ghost"
            size="icon"
            aria-label={`Copy ${title}`}
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? <Check className="text-emerald-600" /> : <Copy />}
          </Button>
        </div>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3">
        {!current ? (
          <div className="flex min-h-60 flex-col items-center justify-center gap-2 text-sm text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin" />
            Generating from the ICP…
          </div>
        ) : (
          <>
            <label htmlFor={`prompt-${kind}`} className="sr-only">
              {title} instructions
            </label>
            <textarea
              id={`prompt-${kind}`}
              ref={ref}
              value={text}
              onChange={(e) => setText(e.target.value)}
              spellCheck={false}
              className="w-full resize-y rounded-lg border border-slate-200 bg-slate-50/60 px-3 py-2.5 font-mono text-[12.5px] leading-relaxed text-slate-800 focus:border-blue-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => save.mutate()} disabled={!dirty || tooShort || save.isPending}>
                {save.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save
              </Button>
              {dirty && (
                <Button size="sm" variant="ghost" onClick={() => setText(current.instructions)}>
                  Discard changes
                </Button>
              )}
              {(savedAndStale || differsFromUsed) && canRerun ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  onClick={() => {
                    action.mutate({ id, action: "rerun", from: kind });
                    setSavedAndStale(false);
                  }}
                >
                  <RotateCcw /> Re-run from {kind === "company_fit" ? "Company Fit" : "Title Fit"}
                </Button>
              ) : null}
              {tooShort && <span className="text-xs text-red-600">At least 20 characters</span>}
            </div>
            {differsFromUsed && !dirty ? (
              <p className="text-xs text-amber-700">
                This version differs from the one used for the current results. Re-run to apply it.
              </p>
            ) : null}
          </>
        )}

        <div className="mt-auto border-t border-slate-100 pt-3">
          <button
            type="button"
            onClick={() => setShowWrapper((v) => !v)}
            aria-expanded={showWrapper}
            className="flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
          >
            <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", showWrapper && "rotate-90")} />
            System wrapper (not editable)
          </button>
          {showWrapper && (
            <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-900 px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-slate-100">
              {block.wrapper}
            </pre>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
