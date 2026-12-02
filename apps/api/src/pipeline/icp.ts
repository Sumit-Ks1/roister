import { extractText, getDocumentProxy } from "unpdf";
import {
  IcpJsonSchema,
  companyMetaPrompt,
  extractJson,
  icpIsUsable,
  icpNormalizeMessages,
  mergeIcp,
  parseIcpText,
  templateCompanyInstructions,
  templateTitleInstructions,
  titleMetaPrompt,
  type IcpJson,
} from "@roister/core";
import type { PromptKind } from "@roister/shared";
import type { AppContext } from "../context.js";
import { q, q1 } from "../db/pool.js";
import { QuotaExhaustedError } from "../llm/router.js";
import { addEvent, bumpStats, statsDelta } from "../services/common.js";

export function isPdf(buf: Buffer): boolean {
  return buf.length > 5 && buf.subarray(0, 1024).includes(Buffer.from("%PDF-"));
}

export async function pdfToText(buf: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text } = await extractText(pdf, { mergePages: true });
  return (Array.isArray(text) ? text.join("\n") : text).slice(0, 40_000);
}

const inflight = new Map<string, Promise<void>>();

/** A problem with the ICP itself (no text, no segments): retrying cannot help, so it fails at once. */
export class IcpContentError extends Error {}

const ICP_ATTEMPTS = 3;

/**
 * Step 4 (runs in parallel with import/preprocess): PDF -> text -> deterministic label parser -> one LLM
 * normalisation call (parser wins on labelled fields) -> company/title prompts (LLM meta-prompts with
 * deterministic template fallback). Deduplicated per campaign in-process.
 */
export function processIcp(
  ctx: AppContext,
  campaignId: string,
  opts: { regenerate?: boolean } = {},
): Promise<void> {
  const existing = inflight.get(campaignId);
  if (existing) return existing;
  const p = processIcpWithRetry(ctx, campaignId, opts).finally(() => inflight.delete(campaignId));
  inflight.set(campaignId, p);
  return p;
}

/**
 * Transient errors (a DB connection that timed out on a starved 0.1-CPU instance, a Neon wake-up, a network
 * blip) are retried with backoff before the ICP is marked failed, so one slow connect cannot fail a campaign.
 */
async function processIcpWithRetry(
  ctx: AppContext,
  campaignId: string,
  opts: { regenerate?: boolean },
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await doProcessIcp(ctx, campaignId, opts);
      return;
    } catch (e) {
      const msg = (e as Error).message;
      if (!(e instanceof IcpContentError) && attempt < ICP_ATTEMPTS) {
        ctx.log.warn({ campaignId, attempt, err: msg }, "ICP processing failed; retrying");
        await new Promise((r) => setTimeout(r, 2_000 * 3 ** (attempt - 1)));
        continue;
      }
      await q(
        ctx.pool,
        "UPDATE campaigns SET icp_status = 'failed', icp_error = $2, updated_at = now() WHERE id = $1",
        [campaignId, msg.slice(0, 500)],
      ).catch(() => undefined);
      await addEvent(ctx.pool, campaignId, `ICP processing failed: ${msg}`, "error").catch(() => undefined);
      throw e;
    }
  }
}

async function doProcessIcp(
  ctx: AppContext,
  campaignId: string,
  opts: { regenerate?: boolean },
): Promise<void> {
  const row = await q1<{ icp_pdf: Buffer | null; icp_json: IcpJson | null; icp_text: string | null }>(
    ctx.pool,
    "SELECT icp_pdf, icp_json, icp_text FROM campaigns WHERE id = $1",
    [campaignId],
  );
  if (!row?.icp_pdf) throw new IcpContentError("No ICP uploaded");
  await q(
    ctx.pool,
    "UPDATE campaigns SET icp_status = 'processing', icp_error = NULL, updated_at = now() WHERE id = $1",
    [campaignId],
  );
  let icp = row.icp_json ? IcpJsonSchema.parse(row.icp_json) : null;
  if (!icp) {
    const text =
      row.icp_text ??
      (await pdfToText(row.icp_pdf).catch((e: unknown) => {
        throw new IcpContentError(`Could not read the PDF: ${(e as Error).message}`);
      }));
    if (!text.trim())
      throw new IcpContentError("The PDF contains no extractable text (is it a scanned image?)");
    const parsed = parseIcpText(text).icp;
    let llmIcp: IcpJson | null = null;
    if (!ctx.llm.isMock && ctx.llm.hasProviders) {
      try {
        const res = await ctx.llm.call({
          kind: "icp_normalize",
          messages: icpNormalizeMessages(text),
          maxTokens: 3000,
          json: true,
        });
        await bumpStats(ctx.pool, campaignId, statsDelta(res));
        const r = IcpJsonSchema.safeParse(extractJson(res.text));
        if (r.success) llmIcp = r.data;
      } catch (e) {
        ctx.log.warn(
          { campaignId, err: (e as Error).message },
          "ICP LLM normalisation failed; using parser output",
        );
      }
    }
    icp = mergeIcp(parsed, llmIcp);
    if (!icpIsUsable(icp))
      throw new IcpContentError(
        "Could not find any segment details (industry, titles, headcount…) in the ICP PDF",
      );
    await q(ctx.pool, "UPDATE campaigns SET icp_text = $2, icp_json = $3, updated_at = now() WHERE id = $1", [
      campaignId,
      text,
      JSON.stringify(icp),
    ]);
    await addEvent(
      ctx.pool,
      campaignId,
      `ICP parsed: ${icp.segments.length} detailed segment(s): ${icp.segments.map((s) => s.name).join(", ")}`,
    );
  }
  const have = await q<{ kind: PromptKind }>(
    ctx.pool,
    "SELECT DISTINCT kind FROM campaign_prompts WHERE campaign_id = $1",
    [campaignId],
  );
  const kinds: PromptKind[] = ["company_fit", "title_fit"];
  const todo = opts.regenerate ? kinds : kinds.filter((k) => !have.some((h) => h.kind === k));
  await Promise.all(todo.map((k) => generatePrompt(ctx, campaignId, k, icp)));
  await q(ctx.pool, "UPDATE campaigns SET icp_status = 'ready', updated_at = now() WHERE id = $1", [
    campaignId,
  ]);
}

async function generatePrompt(
  ctx: AppContext,
  campaignId: string,
  kind: PromptKind,
  icp: IcpJson,
): Promise<void> {
  let instructions = "";
  let source: "auto" | "template_fallback" = "template_fallback";
  if (ctx.llm.hasProviders && !ctx.llm.isMock) {
    try {
      const res = await ctx.llm.call({
        kind: kind === "company_fit" ? "prompt_company" : "prompt_title",
        messages: kind === "company_fit" ? companyMetaPrompt(icp) : titleMetaPrompt(icp),
        icp,
        maxTokens: 1500,
        json: false,
      });
      await bumpStats(ctx.pool, campaignId, statsDelta(res));
      const text = res.text.replace(/^```[a-z]*\s*|```\s*$/g, "").trim();
      if (text.length >= 200) {
        instructions = text;
        source = "auto";
      }
    } catch (e) {
      const why = e instanceof QuotaExhaustedError ? "LLM quota exhausted" : (e as Error).message;
      ctx.log.warn({ campaignId, kind, err: why }, "prompt generation via LLM failed; using template");
      await addEvent(
        ctx.pool,
        campaignId,
        `${label(kind)} prompt: LLM unavailable (${why.slice(0, 120)}), used ICP template`,
        "warn",
      );
    }
  }
  if (!instructions) {
    instructions = kind === "company_fit" ? templateCompanyInstructions(icp) : templateTitleInstructions(icp);
    source = ctx.llm.isMock ? "auto" : "template_fallback";
  }
  await savePromptVersion(ctx, campaignId, kind, instructions, source);
  await addEvent(
    ctx.pool,
    campaignId,
    `${label(kind)} prompt generated (${source === "auto" ? "from ICP" : "ICP template"})`,
  );
}

const label = (k: PromptKind) => (k === "company_fit" ? "Company-fit" : "Title-fit");

export async function savePromptVersion(
  ctx: AppContext,
  campaignId: string,
  kind: PromptKind,
  instructions: string,
  source: "auto" | "edited" | "template_fallback",
): Promise<string> {
  // Retry on a concurrent version race (unique campaign_id, kind, version).
  for (let i = 0; i < 3; i++) {
    try {
      const row = await q1<{ id: string }>(
        ctx.pool,
        `WITH v AS (SELECT coalesce(max(version), 0) + 1 AS n FROM campaign_prompts WHERE campaign_id = $1 AND kind = $2)
         INSERT INTO campaign_prompts (campaign_id, kind, version, instructions, source)
         SELECT $1, $2, v.n, $3, $4 FROM v RETURNING id`,
        [campaignId, kind, instructions, source],
      );
      await q(
        ctx.pool,
        `UPDATE campaigns SET
           current_company_prompt_id = CASE WHEN $3 = 'company_fit' THEN $2::uuid ELSE current_company_prompt_id END,
           current_title_prompt_id = CASE WHEN $3 = 'title_fit' THEN $2::uuid ELSE current_title_prompt_id END,
           updated_at = now()
         WHERE id = $1`,
        [campaignId, row!.id, kind],
      );
      return row!.id;
    } catch (e) {
      if ((e as { code?: string }).code !== "23505" || i === 2) throw e;
    }
  }
  throw new Error("unreachable");
}
