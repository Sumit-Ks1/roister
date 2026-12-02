"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Download, Eye, MoreHorizontal, Pause, Play, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { CampaignListItem } from "@roister/shared";
import { Button } from "@/components/ui/button";
import {
  Card,
  Dialog,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  ProgressBar,
  Skeleton,
} from "@/components/ui/primitives";
import { PageTitle, StatusPill } from "@/components/shell";
import { download, exportUrl } from "@/lib/api";
import { errorMessage, useCampaignAction, useCampaigns } from "@/lib/queries";
import { fmt, fmtDate, isActive } from "@/lib/utils";
import { toast } from "sonner";

export default function CampaignsPage() {
  const { data, isLoading, error } = useCampaigns();
  const action = useCampaignAction();
  const router = useRouter();
  const [toDelete, setToDelete] = useState<CampaignListItem | null>(null);
  const [toRerun, setToRerun] = useState<CampaignListItem | null>(null);

  return (
    <>
      <PageTitle
        actions={
          <Button asChild>
            <Link href="/campaigns/new">
              <Plus /> Create Campaign
            </Link>
          </Button>
        }
      >
        Campaigns
      </PageTitle>

      <Card className="overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-xs font-medium text-slate-600">
              <tr>
                <th className="px-5 py-3">Campaign Name</th>
                <th className="px-5 py-3 text-right">Leads</th>
                <th className="px-5 py-3 text-right">Qualified</th>
                <th className="px-5 py-3">Status</th>
                <th className="px-5 py-3">Created</th>
                <th className="w-12 px-3 py-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading &&
                Array.from({ length: 3 }).map((_, i) => (
                  <tr key={i}>
                    <td colSpan={6} className="px-5 py-3.5">
                      <Skeleton className="h-5 w-full" />
                    </td>
                  </tr>
                ))}
              {error && (
                <tr>
                  <td colSpan={6} className="px-5 py-10 text-center text-red-600">
                    {errorMessage(error)}
                  </td>
                </tr>
              )}
              {data?.items.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-5 py-16 text-center">
                    <div className="mx-auto max-w-sm">
                      <p className="font-medium text-slate-900">No campaigns yet</p>
                      <p className="mt-1 text-slate-500">
                        Create a campaign, upload a leads CSV and an ICP PDF, and roister qualifies the list.
                      </p>
                      <Button asChild className="mt-4">
                        <Link href="/campaigns/new">
                          <Plus /> Create Campaign
                        </Link>
                      </Button>
                    </div>
                  </td>
                </tr>
              )}
              {data?.items.map((c) => (
                <tr
                  key={c.id}
                  className="cursor-pointer hover:bg-slate-50"
                  onClick={() => router.push(`/campaigns/${c.id}`)}
                >
                  <td className="px-5 py-3.5 font-medium text-slate-900">
                    <Link
                      href={`/campaigns/${c.id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="hover:underline"
                    >
                      {c.name}
                    </Link>
                    {isActive(c.status) && c.progress > 0 ? (
                      <ProgressBar value={c.progress} className="mt-1.5 h-1 max-w-48" />
                    ) : null}
                  </td>
                  <td className="px-5 py-3.5 text-right tabular-nums text-slate-700">{fmt(c.totalLeads)}</td>
                  <td className="px-5 py-3.5 text-right tabular-nums text-slate-700">
                    {c.status === "completed" ? fmt(c.finalQualified) : "—"}
                  </td>
                  <td className="px-5 py-3.5">
                    <StatusPill status={c.status} />
                  </td>
                  <td className="px-5 py-3.5 text-slate-600">{fmtDate(c.createdAt)}</td>
                  <td className="px-3 py-3.5" onClick={(e) => e.stopPropagation()}>
                    <Menu>
                      <MenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`Actions for ${c.name}`}>
                          <MoreHorizontal />
                        </Button>
                      </MenuTrigger>
                      <MenuContent>
                        <MenuItem onSelect={() => router.push(`/campaigns/${c.id}`)}>
                          <Eye /> Open
                        </MenuItem>
                        {["running", "queued", "waiting_for_quota", "awaiting_prompt_review"].includes(
                          c.status,
                        ) && (
                          <MenuItem onSelect={() => action.mutate({ id: c.id, action: "pause" })}>
                            <Pause /> Pause
                          </MenuItem>
                        )}
                        {(c.status === "paused" || c.status === "failed") && (
                          <MenuItem onSelect={() => action.mutate({ id: c.id, action: "resume" })}>
                            <Play /> Resume
                          </MenuItem>
                        )}
                        <MenuItem
                          disabled={
                            !["completed", "paused", "failed", "cancelled"].includes(c.status) ||
                            c.totalLeads === 0
                          }
                          onSelect={() => setToRerun(c)}
                        >
                          <RotateCcw /> Re-run…
                        </MenuItem>
                        <MenuItem
                          disabled={c.status !== "completed"}
                          onSelect={() =>
                            download(exportUrl(c.id)).catch((e: unknown) => toast.error(errorMessage(e)))
                          }
                        >
                          <Download /> Export CSV
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem danger onSelect={() => setToDelete(c)}>
                          <Trash2 /> Delete
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Dialog
        open={!!toDelete}
        onOpenChange={(v) => !v && setToDelete(null)}
        title="Delete campaign?"
        description={
          <>
            <strong>{toDelete?.name}</strong> and all of its leads, prompts and results will be permanently
            deleted.
          </>
        }
        footer={
          <>
            <Button variant="outline" onClick={() => setToDelete(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (toDelete) action.mutate({ id: toDelete.id, action: "delete" });
                setToDelete(null);
              }}
            >
              Delete
            </Button>
          </>
        }
      />

      <Dialog
        open={!!toRerun}
        onOpenChange={(v) => !v && setToRerun(null)}
        title="Re-run campaign"
        description="Re-run from a stage. Earlier results are kept; cached LLM decisions are reused, so only changed items cost new calls."
        footer={
          <>
            <Button variant="outline" onClick={() => setToRerun(null)}>
              Cancel
            </Button>
            {(["company_fit", "title_fit", "post_checks"] as const).map((s) => (
              <Button
                key={s}
                variant={s === "company_fit" ? "primary" : "outline"}
                onClick={() => {
                  if (toRerun) action.mutate({ id: toRerun.id, action: "rerun", from: s });
                  setToRerun(null);
                }}
              >
                {s === "company_fit" ? "Company Fit" : s === "title_fit" ? "Title Fit" : "Data checks"}
              </Button>
            ))}
          </>
        }
      />
    </>
  );
}
