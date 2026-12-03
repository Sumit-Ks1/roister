import { z } from "zod";

const bool = z
  .string()
  .optional()
  // empty (e.g. `DB_SSL=` copied from .env.example) means "not set": use the default / auto-detection
  .transform((v) =>
    v === undefined || v.trim() === ""
      ? undefined
      : ["1", "true", "yes", "on"].includes(v.trim().toLowerCase()),
  );
const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().nonnegative());

const EnvSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: int(4000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.string().default("info"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_URL_UNPOOLED: z.string().optional(),
  DB_POOL_MAX: int(5),
  DB_SSL: bool,
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  WEB_ORIGIN_REGEX: z.string().optional(),
  ADMIN_TOKEN: z.string().optional(),
  WORKER_MODE: z.enum(["all", "api", "worker"]).default("all"),
  LLM_MOCK: bool,
  LLM_PROVIDERS: z.string().default("gemini,groq,openrouter"),
  LLM_CONCURRENCY: int(4),
  LLM_TIMEOUT_MS: int(45_000),
  COMPANY_BATCH_SIZE: int(20),
  TITLE_BATCH_SIZE: int(50),
  POST_CHECK_BATCH_SIZE: int(2000),
  GATES_ENABLED: bool,
  DOMAIN_CHECK_LLM: bool,
  REVIEW_PROMPTS_DEFAULT: bool,
  QUOTA_RETRY_SECONDS: int(60),
  STALE_BATCH_SECONDS: int(120),
});

export type Env = z.infer<typeof EnvSchema> & {
  llmMock: boolean;
  gatesEnabled: boolean;
  domainCheckLlm: boolean;
  reviewPromptsDefault: boolean;
  isProd: boolean;
  instanceId: string;
};

export interface ProviderConfig {
  name: string;
  apiKey: string;
  baseURL: string;
  models: string[];
  rpm: number;
  tpm: number;
  rpd: number;
  reasoningEffort?: string;
  jsonMode: boolean;
}

const PROVIDER_DEFAULTS: Record<
  string,
  { baseURL: string; model: string; rpm: number; tpm: number; rpd: number }
> = {
  gemini: {
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    // 2.5 Flash-Lite is only served to projects that used it before; new keys get 3.5 (404 → next model).
    model: "gemini-3.5-flash-lite,gemini-2.5-flash-lite",
    rpm: 15,
    tpm: 250_000,
    rpd: 500,
  },
  groq: {
    baseURL: "https://api.groq.com/openai/v1",
    model: "openai/gpt-oss-20b",
    rpm: 30,
    tpm: 8000,
    rpd: 1000,
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    model: "openai/gpt-oss-20b:free",
    rpm: 20,
    tpm: 100_000,
    rpd: 50,
  },
};

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment: ${msg}`);
  }
  const e = parsed.data;
  return {
    ...e,
    llmMock: e.LLM_MOCK ?? false,
    gatesEnabled: e.GATES_ENABLED ?? true,
    domainCheckLlm: e.DOMAIN_CHECK_LLM ?? true,
    reviewPromptsDefault: e.REVIEW_PROMPTS_DEFAULT ?? false,
    isProd: e.NODE_ENV === "production",
    instanceId: `${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
  };
}

/** Providers are configured entirely from env: names, keys, base URLs, model lists and limits. */
export function loadProviders(env: Env, source: NodeJS.ProcessEnv = process.env): ProviderConfig[] {
  const out: ProviderConfig[] = [];
  for (const raw of env.LLM_PROVIDERS.split(",")) {
    const name = raw.trim().toLowerCase();
    if (!name) continue;
    const P = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const d = PROVIDER_DEFAULTS[name];
    const apiKey = source[`${P}_API_KEY`] ?? "";
    const baseURL = source[`${P}_BASE_URL`] ?? d?.baseURL ?? "";
    const models = (source[`${P}_MODEL`] ?? d?.model ?? "")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    const num = (k: string, def: number): number => {
      const v = Number(source[`${P}_${k}`]);
      return Number.isFinite(v) && v > 0 ? v : def;
    };
    out.push({
      name,
      apiKey,
      baseURL,
      models,
      rpm: num("RPM", d?.rpm ?? 10),
      tpm: num("TPM", d?.tpm ?? 50_000),
      rpd: num("RPD", d?.rpd ?? 500),
      reasoningEffort: source[`${P}_REASONING_EFFORT`] || undefined,
      jsonMode: (source[`${P}_JSON_MODE`] ?? "true").toLowerCase() !== "false",
    });
  }
  return out;
}
