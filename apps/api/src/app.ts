import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import { CSV_MAX_BYTES } from "@roister/shared";
import type { AppContext } from "./context.js";
import { HttpError } from "./services/common.js";
import { campaignRoutes } from "./routes/campaigns.js";
import { systemRoutes } from "./routes/system.js";

export function corsOriginChecker(env: AppContext["env"]): (origin: string | undefined) => boolean {
  const list = env.WEB_ORIGIN.split(",")
    .map((s) => s.trim().replace(/\/$/, ""))
    .filter(Boolean);
  const re = env.WEB_ORIGIN_REGEX ? new RegExp(env.WEB_ORIGIN_REGEX) : null;
  return (origin) => {
    if (!origin) return true; // same-origin / curl / server-to-server
    if (list.includes(origin)) return true;
    if (re?.test(origin)) return true;
    if (!env.isProd && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
    return false;
  };
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: ctx.log as FastifyBaseLogger,
    bodyLimit: 1024 * 1024,
    trustProxy: true,
    disableRequestLogging: false,
    requestIdHeader: "x-request-id",
  });

  const allowed = corsOriginChecker(ctx.env);
  await app.register(cors, {
    origin: (origin, cb) => cb(null, allowed(origin)),
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id"],
    exposedHeaders: ["Content-Disposition", "X-Request-Id"],
    maxAge: 600,
  });
  await app.register(helmet, {
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: false, // JSON API; no HTML is served
  });
  await app.register(rateLimit, {
    global: true,
    max: 600,
    timeWindow: "1 minute",
    allowList: (req: FastifyRequest) => req.url === "/healthz",
  });
  await app.register(multipart, {
    limits: { fileSize: CSV_MAX_BYTES, files: 1, fields: 5, parts: 6, fieldSize: 1024 },
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) return reply.status(err.statusCode).send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError) {
      const message = err.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
      return reply.status(400).send({ error: { code: "validation_error", message } });
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    const message =
      status === 413
        ? "File too large"
        : status === 429
          ? "Too many requests, please slow down"
          : status >= 500 && ctx.env.isProd
            ? "Internal server error"
            : (e.message ?? "Error");
    return reply.status(status).send({ error: { code: e.code ?? (status >= 500 ? "internal" : "bad_request"), message } });
  });
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: "not_found", message: "Route not found" } }));

  await app.register(systemRoutes(ctx));
  await app.register(campaignRoutes(ctx));
  return app;
}
