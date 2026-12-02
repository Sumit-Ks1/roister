"use client";

import type {
  CampaignDetail,
  CampaignListItem,
  CampaignProgress,
  ImportErrorRow,
  LeadDetail,
  LeadRow,
  MetaResponse,
  Paged,
  PromptKind,
  PromptsResponse,
  RerunStage,
  Settings,
} from "@roister/shared";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000").replace(/\/$/, "");

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------------ cold-start state (free hosting sleeps)

type Listener = () => void;
let waking = false;
const listeners = new Set<Listener>();
function setWaking(v: boolean) {
  if (waking === v) return;
  waking = v;
  listeners.forEach((l) => l());
}
export const coldStart = {
  subscribe(l: Listener) {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get: () => waking,
};

const TOKEN_KEY = "roister-admin-token";
/** Optional ADMIN_TOKEN (only needed when the API sets one): kept in this browser only. */
export const adminToken = {
  get: (): string => (typeof window === "undefined" ? "" : (window.localStorage.getItem(TOKEN_KEY) ?? "")),
  set: (v: string) =>
    v ? window.localStorage.setItem(TOKEN_KEY, v) : window.localStorage.removeItem(TOKEN_KEY),
};
const authHeaders = (): Record<string, string> => {
  const t = adminToken.get();
  return t ? { Authorization: `Bearer ${t}` } : {};
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRYABLE = new Set([502, 503, 504]);

/**
 * fetch with cold-start handling: if the API has not answered within 3 s we show the "waking up" banner,
 * and network errors / 502-504 (Render while booting) are retried with backoff for up to ~90 s.
 */
async function request<T>(path: string, init: RequestInit & { raw?: boolean } = {}): Promise<T> {
  const deadline = Date.now() + 90_000;
  let attempt = 0;
  for (;;) {
    const timer = setTimeout(() => setWaking(true), 3_000);
    try {
      const res = await fetch(`${API_URL}${path}`, {
        ...init,
        headers: {
          ...(init.body && !(init.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
          ...authHeaders(),
          ...init.headers,
        },
      });
      clearTimeout(timer);
      if (RETRYABLE.has(res.status) && Date.now() < deadline) {
        setWaking(true);
        await sleep(Math.min(8_000, 1_000 * 2 ** attempt++));
        continue;
      }
      setWaking(false);
      if (!res.ok) {
        let code = "http_error";
        let message = `Request failed (${res.status})`;
        try {
          const body = (await res.json()) as { error?: { code?: string; message?: string } };
          code = body.error?.code ?? code;
          message = body.error?.message ?? message;
        } catch {
          /* non-JSON error */
        }
        throw new ApiError(res.status, code, message);
      }
      if (init.raw) return res as unknown as T;
      if (res.status === 204) return undefined as T;
      return (await res.json()) as T;
    } catch (e) {
      clearTimeout(timer);
      if (e instanceof ApiError) throw e;
      if (Date.now() >= deadline) {
        setWaking(false);
        throw new ApiError(0, "network_error", "Cannot reach the server. Please try again.");
      }
      setWaking(true);
      await sleep(Math.min(8_000, 1_000 * 2 ** attempt++));
    }
  }
}

const json = (body: unknown): RequestInit => ({ body: JSON.stringify(body) });

export const api = {
  meta: () => request<MetaResponse>("/meta"),
  listCampaigns: () => request<{ items: CampaignListItem[]; nextCursor: string | null }>("/campaigns"),
  createCampaign: (name: string, reviewPromptsBeforeScoring: boolean) =>
    request<{ id: string }>("/campaigns", { method: "POST", ...json({ name, reviewPromptsBeforeScoring }) }),
  campaign: (id: string) => request<CampaignDetail>(`/campaigns/${id}`),
  progress: (id: string) => request<CampaignProgress>(`/campaigns/${id}/progress`),
  start: (id: string) => request<{ ok: true }>(`/campaigns/${id}/start`, { method: "POST" }),
  pause: (id: string) => request<{ ok: true }>(`/campaigns/${id}/pause`, { method: "POST" }),
  resume: (id: string) => request<{ ok: true }>(`/campaigns/${id}/resume`, { method: "POST" }),
  cancel: (id: string) => request<{ ok: true }>(`/campaigns/${id}/cancel`, { method: "POST" }),
  rerun: (id: string, fromStage: RerunStage) =>
    request<{ ok: true }>(`/campaigns/${id}/rerun`, { method: "POST", ...json({ fromStage }) }),
  remove: (id: string) => request<void>(`/campaigns/${id}`, { method: "DELETE" }),
  prompts: (id: string) => request<PromptsResponse>(`/campaigns/${id}/prompts`),
  savePrompt: (id: string, kind: PromptKind, instructions: string) =>
    request<{ id: string }>(`/campaigns/${id}/prompts/${kind}`, { method: "PUT", ...json({ instructions }) }),
  regeneratePrompts: (id: string) =>
    request<{ ok: true }>(`/campaigns/${id}/prompts/regenerate`, { method: "POST" }),
  approvePrompts: (id: string) =>
    request<{ ok: true }>(`/campaigns/${id}/prompts/approve`, { method: "POST" }),
  leads: (id: string, qs: string) => request<Paged<LeadRow>>(`/campaigns/${id}/leads?${qs}`),
  lead: (id: string, leadId: string) => request<LeadDetail>(`/campaigns/${id}/leads/${leadId}`),
  importErrors: (id: string) => request<{ items: ImportErrorRow[] }>(`/campaigns/${id}/import-errors`),
  icpParsed: (id: string) =>
    request<{
      status: string;
      error: string | null;
      icpText: string | null;
      icpJson: Record<string, unknown> | null;
    }>(`/campaigns/${id}/files/icp-parsed`),
  settings: () => request<Settings>("/settings"),
  saveSettings: (s: Settings) => request<Settings>("/settings", { method: "PUT", ...json(s) }),
  wake: () => request<{ ok: boolean }>("/healthz"),
};

export const exportUrl = (id: string, qs = "") =>
  `${API_URL}/campaigns/${id}/export.csv${qs ? `?${qs}` : ""}`;
export const fileUrl = (id: string, file: "icp" | "source.csv") => `${API_URL}/campaigns/${id}/files/${file}`;

/** Multipart upload straight to the API (never through Vercel) with progress events. */
export function uploadFile(
  path: string,
  file: File,
  onProgress: (fraction: number) => void,
): { promise: Promise<unknown>; abort: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise((resolve, reject) => {
    xhr.open("PUT", `${API_URL}${path}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let body: unknown = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        /* ignore */
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve(body);
      } else {
        const err = (body as { error?: { code?: string; message?: string } } | null)?.error;
        reject(
          new ApiError(
            xhr.status,
            err?.code ?? "upload_failed",
            err?.message ?? `Upload failed (${xhr.status})`,
          ),
        );
      }
    };
    xhr.onerror = () => reject(new ApiError(0, "network_error", "Upload failed: network error"));
    xhr.onabort = () => reject(new ApiError(0, "aborted", "Upload cancelled"));
    const fd = new FormData();
    fd.append("file", file, file.name);
    xhr.send(fd);
  });
  return { promise, abort: () => xhr.abort() };
}

/** Download via fetch so API errors can be shown as toasts instead of a broken file. */
export async function download(url: string): Promise<void> {
  const res = await request<Response>(url.replace(API_URL, ""), { raw: true });
  const blob = await res.blob();
  const cd = res.headers.get("content-disposition") ?? "";
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd) ?? /filename="([^"]+)"/.exec(cd);
  const name = m?.[1] ? decodeURIComponent(m[1]) : "export.csv";
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
