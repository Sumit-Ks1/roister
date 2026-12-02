"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { RerunStage } from "@roister/shared";
import { api, ApiError } from "./api";
import { isActive } from "./utils";

export const keys = {
  campaigns: ["campaigns"] as const,
  campaign: (id: string) => ["campaign", id] as const,
  progress: (id: string) => ["progress", id] as const,
  prompts: (id: string) => ["prompts", id] as const,
  leads: (id: string, qs: string) => ["leads", id, qs] as const,
  lead: (id: string, leadId: string) => ["lead", id, leadId] as const,
  importErrors: (id: string) => ["import-errors", id] as const,
  icpParsed: (id: string) => ["icp-parsed", id] as const,
  settings: ["settings"] as const,
  meta: ["meta"] as const,
};

export const errorMessage = (e: unknown): string =>
  e instanceof ApiError || e instanceof Error ? e.message : "Something went wrong";

export function useCampaigns() {
  return useQuery({
    queryKey: keys.campaigns,
    queryFn: api.listCampaigns,
    refetchInterval: (q) => (q.state.data?.items.some((c) => isActive(c.status)) ? 3_000 : false),
  });
}

/** Live progress: polled every 2 s while the campaign is active (also keeps the free API instance awake). */
export function useProgress(id: string) {
  return useQuery({
    queryKey: keys.progress(id),
    queryFn: () => api.progress(id),
    refetchInterval: (q) => (isActive(q.state.data?.status) || q.state.data?.pauseRequested ? 2_000 : false),
  });
}

export function useCampaign(id: string) {
  const progress = useProgress(id);
  return useQuery({
    queryKey: [...keys.campaign(id), progress.data?.status, progress.data?.stage, progress.data?.updatedAt],
    queryFn: () => api.campaign(id),
    placeholderData: (prev) => prev,
    refetchInterval: false,
  });
}

export function useCampaignAction() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (
      a:
        | { id: string; action: "start" | "pause" | "resume" | "cancel" | "delete" | "approve" }
        | { id: string; action: "rerun"; from: RerunStage },
    ) => {
      switch (a.action) {
        case "start":
          return api.start(a.id);
        case "pause":
          return api.pause(a.id);
        case "resume":
          return api.resume(a.id);
        case "cancel":
          return api.cancel(a.id);
        case "delete":
          return api.remove(a.id);
        case "approve":
          return api.approvePrompts(a.id);
        case "rerun":
          return api.rerun(a.id, a.from);
      }
    },
    onMutate: async (a) => {
      // Optimistic pause/resume on the progress view.
      if (a.action !== "pause" && a.action !== "resume") return;
      await qc.cancelQueries({ queryKey: keys.progress(a.id) });
      qc.setQueryData(keys.progress(a.id), (old: Awaited<ReturnType<typeof api.progress>> | undefined) =>
        old
          ? {
              ...old,
              pauseRequested: a.action === "pause",
              status: a.action === "resume" ? "running" : old.status,
            }
          : old,
      );
    },
    onSuccess: (_d, a) => {
      const labels: Record<string, string> = {
        start: "Processing started",
        pause: "Pausing after in-flight batches…",
        resume: "Resumed",
        cancel: "Campaign cancelled",
        delete: "Campaign deleted",
        approve: "Prompts approved — scoring started",
        rerun: "Re-run started",
      };
      toast.success(labels[a.action]);
    },
    onError: (e) => toast.error(errorMessage(e)),
    onSettled: (_d, _e, a) => {
      void qc.invalidateQueries({ queryKey: keys.campaigns });
      void qc.invalidateQueries({ queryKey: keys.progress(a.id) });
      void qc.invalidateQueries({ queryKey: keys.campaign(a.id) });
      if (a.action === "rerun") void qc.invalidateQueries({ queryKey: ["leads", a.id] });
    },
  });
}
