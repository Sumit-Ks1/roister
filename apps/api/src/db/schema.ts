import {
  bigint,
  bigserial,
  boolean,
  customType,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";
import { CAMPAIGN_STAGES, CAMPAIGN_STATUSES, FINAL_STATUSES } from "@roister/shared";

/** Mirrors migrations.ts (the SQL is the source of truth for DDL; this file types the queries). */

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const campaignStatus = pgEnum("campaign_status", CAMPAIGN_STATUSES);
export const campaignStage = pgEnum("campaign_stage", CAMPAIGN_STAGES);
export const preprocessStatus = pgEnum("preprocess_status", [
  "ok",
  "blank_email",
  "malformed_email",
  "duplicate_email",
]);
export const fitValue = pgEnum("fit_value", ["fit", "no_fit", "error"]);
export const titleTier = pgEnum("title_tier", ["primary", "secondary", "none"]);
export const personalCheck = pgEnum("personal_check", ["pass", "fail", "exception_keep"]);
export const domainCheck = pgEnum("domain_check", [
  "match",
  "variant_match",
  "llm_match",
  "ambiguous",
  "mismatch",
]);
export const finalStatus = pgEnum("final_status", FINAL_STATUSES);
export const promptKind = pgEnum("prompt_kind", ["company_fit", "title_fit"]);
export const promptSource = pgEnum("prompt_source", ["auto", "edited", "template_fallback"]);
export const batchStatus = pgEnum("batch_status", ["pending", "running", "done", "failed"]);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const campaigns = pgTable("campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  status: campaignStatus("status").notNull().default("draft"),
  stage: campaignStage("stage").notNull().default("import"),
  pauseRequested: boolean("pause_requested").notNull().default(false),
  reviewPromptsBeforeScoring: boolean("review_prompts_before_scoring").notNull().default(false),
  promptsApproved: boolean("prompts_approved").notNull().default(false),
  csvFilename: text("csv_filename"),
  csvHeaders: jsonb("csv_headers").$type<string[]>().notNull().default([]),
  columnMap: jsonb("column_map").$type<Record<string, string>>().notNull().default({}),
  icpFilename: text("icp_filename"),
  icpPdf: bytea("icp_pdf"),
  icpText: text("icp_text"),
  icpJson: jsonb("icp_json"),
  icpStatus: text("icp_status").notNull().default("none"),
  icpError: text("icp_error"),
  currentCompanyPromptId: uuid("current_company_prompt_id"),
  currentTitlePromptId: uuid("current_title_prompt_id"),
  totalRows: integer("total_rows").notNull().default(0),
  parseErrors: integer("parse_errors").notNull().default(0),
  imported: integer("imported").notNull().default(0),
  blankEmail: integer("blank_email").notNull().default(0),
  malformedEmail: integer("malformed_email").notNull().default(0),
  duplicateEmail: integer("duplicate_email").notNull().default(0),
  afterPreprocess: integer("after_preprocess").notNull().default(0),
  companiesTotal: integer("companies_total").notNull().default(0),
  companiesScored: integer("companies_scored").notNull().default(0),
  companyErrors: integer("company_errors").notNull().default(0),
  companyFitLeads: integer("company_fit_leads").notNull().default(0),
  companyNoFitLeads: integer("company_no_fit_leads").notNull().default(0),
  titlesTotal: integer("titles_total").notNull().default(0),
  titlesScored: integer("titles_scored").notNull().default(0),
  titleFitLeads: integer("title_fit_leads").notNull().default(0),
  titleNoFitLeads: integer("title_no_fit_leads").notNull().default(0),
  personalEmailDropped: integer("personal_email_dropped").notNull().default(0),
  domainMismatchDropped: integer("domain_mismatch_dropped").notNull().default(0),
  finalQualified: integer("final_qualified").notNull().default(0),
  llmStats: jsonb("llm_stats").$type<Record<string, number>>().notNull().default({}),
  stageMeta: jsonb("stage_meta").$type<Record<string, unknown>>().notNull().default({}),
  runSettings: jsonb("run_settings"),
  quotaRetryAt: ts("quota_retry_at"),
  error: text("error"),
  createdAt: ts("created_at").notNull().defaultNow(),
  startedAt: ts("started_at"),
  completedAt: ts("completed_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  heartbeatAt: ts("heartbeat_at"),
});

export const campaignPrompts = pgTable(
  "campaign_prompts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id").notNull(),
    kind: promptKind("kind").notNull(),
    version: integer("version").notNull(),
    instructions: text("instructions").notNull(),
    source: promptSource("source").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [unique().on(t.campaignId, t.kind, t.version)],
);

export const leads = pgTable("leads", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  campaignId: uuid("campaign_id").notNull(),
  rowNumber: integer("row_number").notNull(),
  raw: jsonb("raw").$type<Record<string, string>>().notNull(),
  clean: jsonb("clean").$type<Record<string, string>>().notNull().default({}),
  emailRaw: text("email_raw"),
  emailNorm: text("email_norm"),
  emailDomain: text("email_domain"),
  title: text("title"),
  titleNorm: text("title_norm"),
  companyName: text("company_name"),
  companyKey: text("company_key"),
  companyDomain: text("company_domain"),
  website: text("website"),
  firstNameClean: text("first_name_clean"),
  lastNameClean: text("last_name_clean"),
  fullNameClean: text("full_name_clean"),
  companyNameClean: text("company_name_clean"),
  preprocessStatus: preprocessStatus("preprocess_status").notNull(),
  companyFit: fitValue("company_fit"),
  titleFit: fitValue("title_fit"),
  titleTier: titleTier("title_tier"),
  personalEmailCheck: personalCheck("personal_email_check"),
  domainCheck: domainCheck("domain_check"),
  domainCheckReason: text("domain_check_reason"),
  finalStatus: finalStatus("final_status").notNull().default("pending"),
  companyPromptId: uuid("company_prompt_id"),
  titlePromptId: uuid("title_prompt_id"),
});

export const importErrors = pgTable("import_errors", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  campaignId: uuid("campaign_id").notNull(),
  rowNumber: integer("row_number").notNull(),
  rawExcerpt: text("raw_excerpt"),
  error: text("error").notNull(),
});

export const campaignCompanies = pgTable(
  "campaign_companies",
  {
    campaignId: uuid("campaign_id").notNull(),
    companyKey: text("company_key").notNull(),
    payload: jsonb("payload").notNull(),
    leadCount: integer("lead_count").notNull().default(0),
    gateResult: text("gate_result"),
    gateReason: text("gate_reason"),
    fit: fitValue("fit"),
    confidence: real("confidence"),
    reason: text("reason"),
    matchedSegment: text("matched_segment"),
    source: text("source"),
    promptId: uuid("prompt_id"),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.companyKey] })],
);

export const campaignTitles = pgTable(
  "campaign_titles",
  {
    campaignId: uuid("campaign_id").notNull(),
    titleNorm: text("title_norm").notNull(),
    sampleTitle: text("sample_title").notNull(),
    leadCount: integer("lead_count").notNull().default(0),
    fit: fitValue("fit"),
    tier: titleTier("tier"),
    confidence: real("confidence"),
    reason: text("reason"),
    source: text("source"),
    promptId: uuid("prompt_id"),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.titleNorm] })],
);

export const jobBatches = pgTable(
  "job_batches",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    campaignId: uuid("campaign_id").notNull(),
    stage: campaignStage("stage").notNull(),
    batchNo: integer("batch_no").notNull(),
    itemKeys: jsonb("item_keys").$type<unknown[]>().notNull(),
    status: batchStatus("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lockedBy: text("locked_by"),
    lockedAt: ts("locked_at"),
    heartbeatAt: ts("heartbeat_at"),
    error: text("error"),
    createdAt: ts("created_at").notNull().defaultNow(),
    doneAt: ts("done_at"),
  },
  (t) => [unique().on(t.campaignId, t.stage, t.batchNo)],
);

export const llmCache = pgTable("llm_cache", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  result: jsonb("result").notNull(),
  provider: text("provider"),
  model: text("model"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const finalLeads = pgTable(
  "final_leads",
  {
    campaignId: uuid("campaign_id").notNull(),
    leadId: bigint("lead_id", { mode: "number" }).notNull(),
    rowNumber: integer("row_number").notNull(),
    exportRow: jsonb("export_row").$type<Record<string, string>>().notNull(),
    companyPromptId: uuid("company_prompt_id"),
    titlePromptId: uuid("title_prompt_id"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.leadId] })],
);

export const campaignEvents = pgTable("campaign_events", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  campaignId: uuid("campaign_id").notNull(),
  at: ts("at").notNull().defaultNow(),
  level: text("level").notNull().default("info"),
  message: text("message").notNull(),
});

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});
