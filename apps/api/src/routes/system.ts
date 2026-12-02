import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { CSV_MAX_BYTES, PDF_MAX_BYTES, SettingsSchema, type MetaResponse } from "@roister/shared";
import type { AppContext } from "../context.js";
import { q1 } from "../db/pool.js";
import { getSettings, HttpError, saveSettings } from "../services/common.js";

export const VERSION = "1.0.0";
const bootedAt = Date.now();

export function requireAdmin(ctx: AppContext, req: FastifyRequest): void {
  const token = ctx.env.ADMIN_TOKEN;
  if (!token) return;
  if (req.headers.authorization !== `Bearer ${token}`)
    throw new HttpError(401, "unauthorized", "Admin token required");
}

export const systemRoutes =
  (ctx: AppContext): FastifyPluginAsync =>
  async (app) => {
    // Keep-alive target: must NOT touch the database (Neon scale-to-zero).
    app.get("/healthz", async () => ({
      ok: true,
      uptime: Math.round((Date.now() - bootedAt) / 1000),
      rssMb: Math.round(process.memoryUsage.rss() / 1048576),
    }));

    app.get("/readyz", async () => {
      const r = await q1<{ id: string }>(
        ctx.pool,
        "SELECT id FROM schema_migrations ORDER BY id DESC LIMIT 1",
      );
      return { ok: true, migration: r?.id ?? null };
    });

    app.get("/meta", async (): Promise<MetaResponse> => ({
      version: VERSION,
      mock: ctx.llm.isMock,
      providers: ctx.llm.status(),
      limits: { csvMaxBytes: CSV_MAX_BYTES, pdfMaxBytes: PDF_MAX_BYTES },
      adminTokenRequired: !!ctx.env.ADMIN_TOKEN,
    }));

    app.get("/settings", async () => getSettings(ctx));

    app.put("/settings", async (req) => {
      requireAdmin(ctx, req);
      const body = SettingsSchema.parse(req.body);
      return saveSettings(ctx, body);
    });
  };
