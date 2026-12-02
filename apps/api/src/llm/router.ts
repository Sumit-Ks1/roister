import OpenAI from "openai";
import pLimit from "p-limit";
import type { Logger } from "pino";
import { mockRespond, type ChatMessage, type IcpJson, type LlmTaskKind } from "@roister/core";
import type { ProviderConfig } from "../config.js";

export interface LlmRequest {
  kind: LlmTaskKind;
  messages: ChatMessage[];
  /** Structured items (used by the mock provider; real providers read them from the messages). */
  items?: unknown[];
  icp?: IcpJson | null;
  maxTokens: number;
  json: boolean;
}

export interface LlmResponse {
  text: string;
  provider: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

/** Every configured model is out of quota (daily) or unavailable: the caller should pause and retry later. */
export class QuotaExhaustedError extends Error {
  constructor(
    public readonly retryAt: Date,
    message = "All LLM providers are rate-limited or out of quota",
  ) {
    super(message);
    this.name = "QuotaExhaustedError";
  }
}

export class LlmCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LlmCallError";
  }
}

/** Continuous-refill token bucket. */
class Bucket {
  private tokens: number;
  private last = Date.now();
  constructor(
    private readonly capacity: number,
    private readonly perMs: number,
  ) {
    this.tokens = capacity;
  }
  private refill(): void {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.perMs);
    this.last = now;
  }
  /** ms until `n` tokens are available (0 = now). Requests larger than capacity wait for a full bucket. */
  waitFor(n: number): number {
    this.refill();
    const need = Math.min(n, this.capacity);
    return this.tokens >= need ? 0 : Math.ceil((need - this.tokens) / this.perMs);
  }
  take(n: number): void {
    this.refill();
    this.tokens -= Math.min(n, this.capacity);
  }
  drain(): void {
    this.refill();
    this.tokens = Math.min(this.tokens, 0);
  }
}

interface Slot {
  provider: string;
  model: string;
  client: OpenAI;
  cfg: ProviderConfig;
  rpm: Bucket;
  tpm: Bucket;
  dayCount: number;
  dayStart: number;
  cooldownUntil: number;
  exhaustedUntil: number;
  failures: number;
  circuitOpenUntil: number;
  jsonMode: boolean;
  reasoning: boolean;
  dropReasoningParam: boolean;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const jitter = (ms: number) => Math.round(ms * (0.75 + Math.random() * 0.5));
const estimateTokens = (messages: ChatMessage[]): number =>
  Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 3.6);

/** "2m59.56s", "1.5s", "300ms", "45" -> ms */
export function parseDuration(v: string | null | undefined): number | null {
  if (!v) return null;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  let ms = 0;
  let matched = false;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    matched = true;
    const n = Number(m[1]);
    ms += m[2] === "h" ? n * 3_600_000 : m[2] === "m" ? n * 60_000 : m[2] === "s" ? n * 1000 : n;
  }
  if (matched) return Math.round(ms);
  const date = Date.parse(s);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

const nextUtcMidnight = (): number => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
};

export interface RouterStatus {
  name: string;
  models: string[];
  configured: boolean;
  rpm: number;
  tpm: number;
  rpd: number;
  exhaustedUntil: string | null;
}

export class LlmRouter {
  private readonly slots: Slot[] = [];
  private readonly limit: ReturnType<typeof pLimit>;

  constructor(
    private readonly providers: ProviderConfig[],
    private readonly opts: { mock: boolean; concurrency: number; timeoutMs: number; log: Logger },
  ) {
    this.limit = pLimit(Math.max(1, opts.concurrency));
    for (const p of providers) {
      if (!p.apiKey || !p.baseURL) continue;
      const client = new OpenAI({
        apiKey: p.apiKey,
        baseURL: p.baseURL,
        maxRetries: 0,
        timeout: opts.timeoutMs,
      });
      for (const model of p.models) {
        this.slots.push({
          provider: p.name,
          model,
          client,
          cfg: p,
          rpm: new Bucket(p.rpm, p.rpm / 60_000),
          tpm: new Bucket(p.tpm, p.tpm / 60_000),
          dayCount: 0,
          dayStart: Date.now(),
          cooldownUntil: 0,
          exhaustedUntil: 0,
          failures: 0,
          circuitOpenUntil: 0,
          jsonMode: p.jsonMode,
          reasoning: /gpt-oss|deepseek-r1|qwq|reason|thinking|\bo[134]\b/i.test(model),
          dropReasoningParam: false,
        });
      }
    }
  }

  setConcurrency(n: number): void {
    const v = Math.max(1, Math.min(16, Math.floor(n)));
    if (this.limit.concurrency !== v) this.limit.concurrency = v;
  }

  get isMock(): boolean {
    return this.opts.mock;
  }

  get hasProviders(): boolean {
    return this.opts.mock || this.slots.length > 0;
  }

  status(): RouterStatus[] {
    return this.providers.map((p) => {
      const slots = this.slots.filter((s) => s.provider === p.name);
      const until = Math.max(0, ...slots.map((s) => (s.exhaustedUntil > Date.now() ? s.exhaustedUntil : 0)));
      return {
        name: p.name,
        models: p.models,
        configured: slots.length > 0,
        rpm: p.rpm,
        tpm: p.tpm,
        rpd: p.rpd,
        exhaustedUntil:
          slots.length > 0 && slots.every((s) => s.exhaustedUntil > Date.now())
            ? new Date(until).toISOString()
            : null,
      };
    });
  }

  /** Run one chat completion through the global concurrency limit with failover and backoff. */
  call(req: LlmRequest): Promise<LlmResponse> {
    return this.limit(() => (this.opts.mock ? this.callMock(req) : this.callReal(req)));
  }

  private async callMock(req: LlmRequest): Promise<LlmResponse> {
    const t0 = Date.now();
    const text = mockRespond(req.kind, req.items ?? [], req.icp ?? null);
    const tokensIn = estimateTokens(req.messages);
    return {
      text,
      provider: "mock",
      model: "mock-heuristic",
      tokensIn,
      tokensOut: Math.ceil(text.length / 4),
      latencyMs: Date.now() - t0,
    };
  }

  private available(s: Slot, now: number): boolean {
    if (now - s.dayStart > 86_400_000) {
      s.dayStart = now;
      s.dayCount = 0;
    }
    return s.exhaustedUntil <= now && s.circuitOpenUntil <= now;
  }

  /** Pick the slot that can serve soonest (priority order breaks ties). Throws when nothing can. */
  private async acquire(estTokens: number): Promise<Slot> {
    for (;;) {
      const now = Date.now();
      const live = this.slots.filter((s) => this.available(s, now));
      if (live.length === 0) {
        const retry = Math.min(
          ...this.slots.map((s) => Math.max(s.exhaustedUntil, s.circuitOpenUntil)),
          now + 60_000,
        );
        throw new QuotaExhaustedError(new Date(Math.max(retry, now + 5_000)));
      }
      let best: Slot | undefined;
      let bestWait = Number.POSITIVE_INFINITY;
      for (const s of live) {
        const wait = Math.max(s.cooldownUntil - now, s.rpm.waitFor(1), s.tpm.waitFor(estTokens), 0);
        if (wait < bestWait) {
          bestWait = wait;
          best = s;
        }
      }
      if (!best) throw new QuotaExhaustedError(new Date(now + 60_000));
      if (bestWait <= 0) {
        best.rpm.take(1);
        best.tpm.take(estTokens);
        best.dayCount++;
        if (best.dayCount >= best.cfg.rpd) best.exhaustedUntil = nextUtcMidnight();
        return best;
      }
      // Minute-level waits are fine; anything beyond 2 minutes means quota is effectively gone.
      if (bestWait > 120_000) throw new QuotaExhaustedError(new Date(now + bestWait));
      await sleep(Math.min(bestWait, 5_000));
    }
  }

  private async callReal(req: LlmRequest): Promise<LlmResponse> {
    if (this.slots.length === 0)
      throw new LlmCallError("No LLM provider configured (set an API key or LLM_MOCK=true)");
    const est = estimateTokens(req.messages) + req.maxTokens;
    let hardFailures = 0;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 12; attempt++) {
      const slot = await this.acquire(est);
      const t0 = Date.now();
      try {
        const body: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
          model: slot.model,
          messages: req.messages,
          temperature: 0,
          max_tokens: slot.reasoning ? req.maxTokens + 1024 : req.maxTokens,
        };
        if (req.json && slot.jsonMode) body.response_format = { type: "json_object" };
        const effort = slot.cfg.reasoningEffort ?? (slot.reasoning ? "low" : undefined);
        if (effort && !slot.dropReasoningParam) body.reasoning_effort = effort as OpenAI.ReasoningEffort;
        const { data, response } = await slot.client.chat.completions.create(body).withResponse();
        this.readHeaders(slot, response.headers, est);
        const text = data.choices[0]?.message?.content ?? "";
        slot.failures = 0;
        const out: LlmResponse = {
          text,
          provider: slot.provider,
          model: slot.model,
          tokensIn: data.usage?.prompt_tokens ?? estimateTokens(req.messages),
          tokensOut: data.usage?.completion_tokens ?? Math.ceil(text.length / 4),
          latencyMs: Date.now() - t0,
        };
        this.opts.log.info(
          {
            provider: out.provider,
            model: out.model,
            kind: req.kind,
            items: req.items?.length ?? 0,
            latencyMs: out.latencyMs,
            tokensIn: out.tokensIn,
            tokensOut: out.tokensOut,
            outcome: "ok",
          },
          "llm call",
        );
        if (!text.trim()) throw new LlmCallError("empty completion");
        return out;
      } catch (e) {
        lastErr = e;
        const status = (e as { status?: number }).status;
        const msg = String((e as Error).message ?? e).slice(0, 300);
        const headers = (e as { headers?: Headers }).headers;
        this.opts.log.warn(
          {
            provider: slot.provider,
            model: slot.model,
            kind: req.kind,
            status,
            latencyMs: Date.now() - t0,
            outcome: "error",
            err: msg,
          },
          "llm call failed",
        );
        if (status === 429) {
          const retryAfter = parseDuration(headers?.get?.("retry-after")) ?? null;
          if (
            /per day|daily|RPD|requests per day|quota|exceeded your current|credits/i.test(msg) &&
            !/per minute|RPM|TPM/i.test(msg)
          ) {
            slot.exhaustedUntil = Date.now() + Math.max(retryAfter ?? 0, 60 * 60_000);
          } else {
            slot.cooldownUntil =
              Date.now() + jitter(retryAfter ?? Math.min(60_000, 2_000 * 2 ** Math.min(attempt, 5)));
            slot.rpm.drain();
          }
          continue;
        }
        if (status === 400 || status === 422) {
          // Unsupported optional parameters: drop them for this model and retry immediately.
          if (body400(msg, "response_format") && slot.jsonMode) {
            slot.jsonMode = false;
            continue;
          }
          if (body400(msg, "reasoning") && !slot.dropReasoningParam) {
            slot.dropReasoningParam = true;
            continue;
          }
        }
        if (status === 401 || status === 403 || status === 404) {
          // Bad key / model id: take this model out for an hour and fail over.
          slot.exhaustedUntil = Date.now() + 60 * 60_000;
          continue;
        }
        hardFailures++;
        slot.failures++;
        if (slot.failures >= 5) {
          slot.circuitOpenUntil = Date.now() + 60_000;
          slot.failures = 0;
        }
        if (hardFailures >= 3) break;
        await sleep(jitter(1_000 * 2 ** hardFailures));
      }
    }
    throw new LlmCallError(
      `LLM call failed: ${String((lastErr as Error)?.message ?? lastErr).slice(0, 200)}`,
    );
  }

  private readHeaders(slot: Slot, h: Headers, est: number): void {
    const remReq = Number(h.get("x-ratelimit-remaining-requests"));
    const remTok = Number(h.get("x-ratelimit-remaining-tokens"));
    if (h.get("x-ratelimit-remaining-requests") !== null && remReq <= 0) {
      const reset = parseDuration(h.get("x-ratelimit-reset-requests")) ?? 60_000;
      // Groq reports daily request quota here; long resets mean the model is exhausted for the day.
      if (reset > 120_000) slot.exhaustedUntil = Date.now() + reset;
      else slot.cooldownUntil = Date.now() + reset;
    }
    if (h.get("x-ratelimit-remaining-tokens") !== null && remTok < est) {
      const reset = parseDuration(h.get("x-ratelimit-reset-tokens")) ?? 10_000;
      slot.cooldownUntil = Math.max(slot.cooldownUntil, Date.now() + reset);
    }
  }
}

function body400(msg: string, param: string): boolean {
  return new RegExp(param, "i").test(msg);
}
