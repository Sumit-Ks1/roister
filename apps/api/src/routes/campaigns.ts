import type { FastifyPluginAsync } from "fastify";
import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { IcpJsonSchema, systemWrapperPreview } from "@roister/core";
import {
  CreateCampaignSchema,
  ExportQuerySchema,
  LeadsQuerySchema,
  CSV_MAX_BYTES,
  PDF_MAX_BYTES,
  RerunSchema,
  UpdatePromptSchema,
  type PromptsResponse,
  type PromptVersion,
} from "@roister/shared";
import type { AppContext } from "../context.js";
import { q } from "../db/pool.js";
import { campaignPrompts, campaigns, importErrors } from "../db/schema.js";
import { importCsv } from "../pipeline/import.js";
import { isPdf, processIcp, savePromptVersion } from "../pipeline/icp.js";
import {
  approvePrompts,
  cancelCampaign,
  deleteCampaign,
  getDetail,
  getProgress,
  listCampaigns,
  loadCampaign,
  pauseCampaign,
  rerunFrom,
  resumeCampaign,
  startCampaign,
} from "../services/campaigns.js";
import { addEvent, getSettings, HttpError } from "../services/common.js";
import { exportCsv, getLead, listLeads, sourceCsv } from "../services/leads.js";
import { requireAdmin } from "./system.js";

const IdParams = z.object({ id: z.uuid() });
const LeadParams = z.object({ id: z.uuid(), leadId: z.coerce.number().int().positive() });
const KindParams = z.object({ id: z.uuid(), kind: z.enum(["company_fit", "title_fit"]) });
const strictLimit = { rateLimit: { max: 20, timeWindow: "1 minute" } };
const llmLimit = { rateLimit: { max: 30, timeWindow: "1 minute" } };

const CSV_MIME = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  "application/vnd.ms-excel",
  "application/octet-stream",
  "text/x-csv",
]);

function toPromptVersion(p: typeof campaignPrompts.$inferSelect): PromptVersion {
  return {
    id: p.id,
    kind: p.kind,
    version: p.version,
    instructions: p.instructions,
    source: p.source,
    createdAt: p.createdAt.toISOString(),
  };
}

const contentDisposition = (filename: string) =>
  `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`;

export const campaignRoutes =
  (ctx: AppContext): FastifyPluginAsync =>
  async (app) => {
    app.get("/campaigns", async (req) => {
      const { cursor } = z.object({ cursor: z.string().max(200).optional() }).parse(req.query);
      return listCampaigns(ctx, cursor);
    });

    app.post("/campaigns", async (req, reply) => {
      const body = CreateCampaignSchema.parse(req.body);
      const s = await getSettings(ctx);
      const [row] = await ctx.db
        .insert(campaigns)
        .values({
          name: body.name,
          reviewPromptsBeforeScoring: body.reviewPromptsBeforeScoring ?? s.reviewPromptsDefault,
        })
        .returning({ id: campaigns.id });
      await addEvent(ctx.pool, row!.id, `Campaign "${body.name}" created`);
      return reply.status(201).send({ id: row!.id });
    });

    app.get("/campaigns/:id", async (req) => getDetail(ctx, IdParams.parse(req.params).id));
    app.get("/campaigns/:id/progress", async (req) => getProgress(ctx, IdParams.parse(req.params).id));

    app.delete("/campaigns/:id", async (req, reply) => {
      requireAdmin(ctx, req);
      await deleteCampaign(ctx, IdParams.parse(req.params).id);
      return reply.status(204).send();
    });

    // ---------------------------------------------------------------- uploads

    app.put("/campaigns/:id/icp", { config: strictLimit }, async (req) => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      if (!["draft", "failed"].includes(c.status))
        throw new HttpError(409, "invalid_state", "The ICP can only be changed before processing starts");
      const file = await req.file({ limits: { fileSize: PDF_MAX_BYTES, files: 1 } });
      if (!file) throw new HttpError(400, "no_file", "Attach the ICP PDF as multipart field 'file'");
      const buf = await file.toBuffer();
      if (!/\.pdf$/i.test(file.filename) && file.mimetype !== "application/pdf")
        throw new HttpError(400, "invalid_file", "The ICP must be a PDF");
      if (!isPdf(buf)) throw new HttpError(400, "invalid_file", "The file is not a valid PDF");
      await q(
        ctx.pool,
        `UPDATE campaigns SET icp_filename = $2, icp_pdf = $3, icp_text = NULL, icp_json = NULL, icp_status = 'processing', icp_error = NULL,
           current_company_prompt_id = NULL, current_title_prompt_id = NULL, prompts_approved = false, updated_at = now()
         WHERE id = $1`,
        [id, file.filename.slice(0, 200), buf],
      );
      await q(ctx.pool, "DELETE FROM campaign_prompts WHERE campaign_id = $1", [id]);
      await addEvent(ctx.pool, id, `ICP uploaded: ${file.filename}`);
      // Parse + generate prompts in parallel with the CSV import.
      void processIcp(ctx, id).catch((e: Error) =>
        ctx.log.warn({ campaignId: id, err: e.message }, "ICP processing failed"),
      );
      return { ok: true };
    });

    app.put("/campaigns/:id/csv", { config: strictLimit }, async (req) => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      if (!["draft", "failed"].includes(c.status))
        throw new HttpError(409, "invalid_state", "The CSV can only be uploaded before processing starts");
      const file = await req.file();
      if (!file) throw new HttpError(400, "no_file", "Attach the leads CSV as multipart field 'file'");
      if (!/\.csv$/i.test(file.filename) && !CSV_MIME.has(file.mimetype)) {
        file.file.resume();
        throw new HttpError(400, "invalid_file", "The leads file must be a .csv");
      }
      try {
        const r = await importCsv(ctx, id, file.filename.slice(0, 200), file.file);
        if (file.file.truncated)
          throw new HttpError(
            413,
            "file_too_large",
            `CSV exceeds the ${Math.round(CSV_MAX_BYTES / 1048576)} MB limit`,
          );
        return r;
      } catch (e) {
        const msg = (e as Error).message ?? "Import failed";
        await q(
          ctx.pool,
          "UPDATE campaigns SET status = 'draft', stage = 'import', csv_filename = NULL, error = $2, updated_at = now() WHERE id = $1",
          [id, `CSV import failed: ${msg}`.slice(0, 500)],
        );
        await q(ctx.pool, "DELETE FROM leads WHERE campaign_id = $1", [id]);
        await addEvent(ctx.pool, id, `CSV import failed: ${msg.slice(0, 200)}`, "error");
        throw e;
      }
    });

    // ---------------------------------------------------------------- lifecycle

    app.post("/campaigns/:id/start", { config: llmLimit }, async (req) => {
      await startCampaign(ctx, IdParams.parse(req.params).id);
      return { ok: true };
    });
    app.post("/campaigns/:id/pause", async (req) => {
      await pauseCampaign(ctx, IdParams.parse(req.params).id);
      return { ok: true };
    });
    app.post("/campaigns/:id/resume", { config: llmLimit }, async (req) => {
      await resumeCampaign(ctx, IdParams.parse(req.params).id);
      return { ok: true };
    });
    app.post("/campaigns/:id/cancel", async (req) => {
      await cancelCampaign(ctx, IdParams.parse(req.params).id);
      return { ok: true };
    });
    app.post("/campaigns/:id/rerun", { config: llmLimit }, async (req) => {
      const { id } = IdParams.parse(req.params);
      const { fromStage } = RerunSchema.parse(req.body);
      await rerunFrom(ctx, id, fromStage);
      return { ok: true };
    });

    // ---------------------------------------------------------------- prompts

    app.get("/campaigns/:id/prompts", async (req): Promise<PromptsResponse> => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      const rows = await ctx.db
        .select()
        .from(campaignPrompts)
        .where(eq(campaignPrompts.campaignId, id))
        .orderBy(asc(campaignPrompts.kind), desc(campaignPrompts.version));
      const used = await q<{ company_prompt_id: string | null; title_prompt_id: string | null }>(
        ctx.pool,
        "SELECT company_prompt_id, title_prompt_id FROM final_leads WHERE campaign_id = $1 LIMIT 1",
        [id],
      );
      const meta = c.stageMeta as Record<string, unknown>;
      const pick = (kind: "company_fit" | "title_fit", currentId: string | null) => {
        const history = rows.filter((r) => r.kind === kind).map(toPromptVersion);
        return {
          current: history.find((h) => h.id === currentId) ?? history[0] ?? null,
          history,
          wrapper: systemWrapperPreview(kind),
        };
      };
      return {
        companyFit: pick("company_fit", c.currentCompanyPromptId),
        titleFit: pick("title_fit", c.currentTitlePromptId),
        usedByFinalList: {
          companyPromptId:
            used[0]?.company_prompt_id ??
            (typeof meta.company_fit_prompt_id === "string" ? meta.company_fit_prompt_id : null),
          titlePromptId:
            used[0]?.title_prompt_id ??
            (typeof meta.title_fit_prompt_id === "string" ? meta.title_fit_prompt_id : null),
        },
      };
    });

    app.put("/campaigns/:id/prompts/:kind", async (req) => {
      const { id, kind } = KindParams.parse(req.params);
      const { instructions } = UpdatePromptSchema.parse(req.body);
      await loadCampaign(ctx, id);
      const pid = await savePromptVersion(ctx, id, kind, instructions, "edited");
      await addEvent(
        ctx.pool,
        id,
        `${kind === "company_fit" ? "Company" : "Title"}-fit prompt edited (new version)`,
      );
      return { id: pid };
    });

    app.post("/campaigns/:id/prompts/regenerate", { config: llmLimit }, async (req) => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      if (!c.icpFilename) throw new HttpError(400, "missing_icp", "Upload an ICP first");
      if (["running", "queued"].includes(c.status) && ["company_fit", "title_fit"].includes(c.stage))
        throw new HttpError(409, "invalid_state", "Pause the campaign before regenerating prompts");
      await processIcp(ctx, id, { regenerate: true });
      return { ok: true };
    });

    app.post("/campaigns/:id/prompts/approve", async (req) => {
      await approvePrompts(ctx, IdParams.parse(req.params).id);
      return { ok: true };
    });

    // ---------------------------------------------------------------- leads + export

    app.get("/campaigns/:id/leads", async (req) => {
      const { id } = IdParams.parse(req.params);
      await loadCampaign(ctx, id);
      return listLeads(ctx, id, LeadsQuerySchema.parse(req.query));
    });

    app.get("/campaigns/:id/leads/:leadId", async (req) => {
      const { id, leadId } = LeadParams.parse(req.params);
      return getLead(ctx, id, leadId);
    });

    app.get("/campaigns/:id/export.csv", async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const query = ExportQuerySchema.parse(req.query);
      const { stream, filename } = await exportCsv(ctx, id, query);
      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", contentDisposition(filename))
        .header("Cache-Control", "no-store")
        .send(stream);
    });

    // ---------------------------------------------------------------- files

    app.get("/campaigns/:id/files/icp", async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      if (!c.icpPdf) throw new HttpError(404, "not_found", "No ICP uploaded");
      return reply
        .header("Content-Type", "application/pdf")
        .header(
          "Content-Disposition",
          contentDisposition(c.icpFilename ?? "icp.pdf").replace("attachment", "inline"),
        )
        .send(c.icpPdf);
    });

    app.get("/campaigns/:id/files/icp-parsed", async (req) => {
      const { id } = IdParams.parse(req.params);
      const c = await loadCampaign(ctx, id);
      const parsed = c.icpJson ? IcpJsonSchema.safeParse(c.icpJson) : null;
      return {
        status: c.icpStatus,
        error: c.icpError,
        icpText: c.icpText,
        icpJson: parsed?.success ? parsed.data : null,
      };
    });

    app.get("/campaigns/:id/files/source.csv", async (req, reply) => {
      const { id } = IdParams.parse(req.params);
      const { stream, filename } = await sourceCsv(ctx, id);
      return reply
        .header("Content-Type", "text/csv; charset=utf-8")
        .header("Content-Disposition", contentDisposition(filename))
        .send(stream);
    });

    app.get("/campaigns/:id/import-errors", async (req) => {
      const { id } = IdParams.parse(req.params);
      const rows = await ctx.db
        .select({
          rowNumber: importErrors.rowNumber,
          rawExcerpt: importErrors.rawExcerpt,
          error: importErrors.error,
        })
        .from(importErrors)
        .where(and(eq(importErrors.campaignId, id)))
        .orderBy(asc(importErrors.rowNumber))
        .limit(1000);
      return { items: rows.map((r) => ({ ...r, rawExcerpt: r.rawExcerpt ?? "" })) };
    });
  };
