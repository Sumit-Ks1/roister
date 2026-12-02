import { z } from "zod";

// ------------------------------------------------------------------ enums

export const CAMPAIGN_STATUSES = [
  "draft",
  "uploading",
  "queued",
  "running",
  "awaiting_prompt_review",
  "paused",
  "waiting_for_quota",
  "completed",
  "failed",
  "cancelled",
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export const CAMPAIGN_STAGES = [
  "import",
  "preprocess",
  "prompts",
  "company_fit",
  "title_fit",
  "post_checks",
  "finalize",
  "done",
] as const;
export type CampaignStage = (typeof CAMPAIGN_STAGES)[number];

export const FINAL_STATUSES = [
  "qualified",
  "dropped_blank_email",
  "dropped_malformed_email",
  "dropped_duplicate_email",
  "dropped_company_no_fit",
  "dropped_title_no_fit",
  "dropped_personal_email",
  "dropped_domain_mismatch",
  "pending",
] as const;
export type FinalStatus = (typeof FINAL_STATUSES)[number];

export const FINAL_STATUS_LABELS: Record<FinalStatus, string> = {
  qualified: "Qualified",
  dropped_blank_email: "Dropped – Blank email",
  dropped_malformed_email: "Dropped – Malformed email",
  dropped_duplicate_email: "Dropped – Duplicate email",
  dropped_company_no_fit: "Dropped – Company no fit",
  dropped_title_no_fit: "Dropped – Title no fit",
  dropped_personal_email: "Dropped – Personal email",
  dropped_domain_mismatch: "Dropped – Domain mismatch",
  pending: "Pending",
};

export type FitValue = "fit" | "no_fit" | "error";
export type PromptKind = "company_fit" | "title_fit";
export type RerunStage = "company_fit" | "title_fit" | "post_checks";

export const STAGE_WEIGHTS: Record<Exclude<CampaignStage, "done">, number> = {
  import: 10,
  preprocess: 5,
  prompts: 5,
  company_fit: 45,
  title_fit: 25,
  post_checks: 5,
  finalize: 5,
};

// ------------------------------------------------------------------ DTOs

export interface Counters {
  totalRows: number;
  parseErrors: number;
  imported: number;
  blankEmail: number;
  malformedEmail: number;
  duplicateEmail: number;
  afterPreprocess: number;
  companiesTotal: number;
  companiesScored: number;
  companyErrors: number;
  companyFitLeads: number;
  companyNoFitLeads: number;
  titlesTotal: number;
  titlesScored: number;
  titleFitLeads: number;
  titleNoFitLeads: number;
  personalEmailDropped: number;
  domainMismatchDropped: number;
  finalQualified: number;
}

export interface LlmStats {
  calls: number;
  tokensIn: number;
  tokensOut: number;
  cacheHits: number;
  gateDecisions: number;
  exactMatches: number;
  retries: number;
  failures: number;
  byProvider: Record<string, { calls: number; tokensIn: number; tokensOut: number }>;
}

export interface CampaignListItem {
  id: string;
  name: string;
  status: CampaignStatus;
  stage: CampaignStage;
  totalLeads: number;
  finalQualified: number;
  progress: number;
  createdAt: string;
}

export interface ActivityEntry {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface CampaignProgress {
  id: string;
  name: string;
  status: CampaignStatus;
  stage: CampaignStage;
  pauseRequested: boolean;
  progress: number;
  etaSeconds: number | null;
  stageDone: number;
  stageTotal: number;
  counters: Counters;
  error: string | null;
  icpStatus: "none" | "processing" | "ready" | "failed";
  activity: ActivityEntry[];
  quotaRetryAt: string | null;
  updatedAt: string;
}

export interface CampaignDetail extends CampaignProgress {
  reviewPromptsBeforeScoring: boolean;
  csvFilename: string | null;
  icpFilename: string | null;
  csvHeaders: string[];
  llmStats: LlmStats;
  currentCompanyPromptId: string | null;
  currentTitlePromptId: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface PromptVersion {
  id: string;
  kind: PromptKind;
  version: number;
  instructions: string;
  source: "auto" | "edited" | "template_fallback";
  createdAt: string;
}

export interface PromptsResponse {
  companyFit: { current: PromptVersion | null; history: PromptVersion[]; wrapper: string };
  titleFit: { current: PromptVersion | null; history: PromptVersion[]; wrapper: string };
  usedByFinalList: { companyPromptId: string | null; titlePromptId: string | null };
}

export interface LeadRow {
  id: string;
  rowNumber: number;
  email: string;
  firstName: string;
  lastName: string;
  company: string;
  title: string;
  companyFit: FitValue | null;
  titleFit: FitValue | null;
  finalStatus: FinalStatus;
}

export interface LeadDetail extends LeadRow {
  emailRaw: string;
  emailDomain: string | null;
  companyDomain: string | null;
  companyKey: string | null;
  preprocessStatus: "ok" | "blank_email" | "malformed_email" | "duplicate_email";
  titleNorm: string;
  titleTier: "primary" | "secondary" | "none" | null;
  personalEmailCheck: "pass" | "fail" | "exception_keep" | null;
  domainCheck: "match" | "variant_match" | "llm_match" | "ambiguous" | "mismatch" | null;
  domainCheckReason: string | null;
  companyResult: {
    fit: FitValue | null;
    confidence: number | null;
    reason: string | null;
    matchedSegment: string | null;
    source: string | null;
    gateResult: string | null;
    gateReason: string | null;
  } | null;
  titleResult: {
    fit: FitValue | null;
    tier: string | null;
    confidence: number | null;
    reason: string | null;
    source: string | null;
  } | null;
  original: Record<string, string>;
  cleaned: Record<string, string>;
}

export interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ImportErrorRow {
  rowNumber: number;
  rawExcerpt: string;
  error: string;
}

export interface Settings {
  companyBatchSize: number;
  titleBatchSize: number;
  postCheckBatchSize: number;
  llmConcurrency: number;
  gatesEnabled: boolean;
  domainCheckLlm: boolean;
  reviewPromptsDefault: boolean;
}

export const SettingsSchema = z.object({
  companyBatchSize: z.number().int().min(1).max(50),
  titleBatchSize: z.number().int().min(1).max(100),
  postCheckBatchSize: z.number().int().min(100).max(10_000),
  llmConcurrency: z.number().int().min(1).max(16),
  gatesEnabled: z.boolean(),
  domainCheckLlm: z.boolean(),
  reviewPromptsDefault: z.boolean(),
});

export interface ProviderInfo {
  name: string;
  models: string[];
  configured: boolean;
  rpm: number;
  tpm: number;
  rpd: number;
  exhaustedUntil: string | null;
}

export interface MetaResponse {
  version: string;
  mock: boolean;
  providers: ProviderInfo[];
  limits: { csvMaxBytes: number; pdfMaxBytes: number };
  adminTokenRequired: boolean;
}

// ------------------------------------------------------------------ request schemas

export const CreateCampaignSchema = z.object({
  name: z.string().trim().min(1).max(120),
  reviewPromptsBeforeScoring: z.boolean().optional(),
});

export const UpdatePromptSchema = z.object({ instructions: z.string().trim().min(20).max(20_000) });
export const RerunSchema = z.object({ fromStage: z.enum(["company_fit", "title_fit", "post_checks"]) });

export const LeadsQuerySchema = z.object({
  companyFit: z.enum(["all", "fit", "no_fit", "error", "none"]).default("all"),
  titleFit: z.enum(["all", "fit", "no_fit", "error", "none"]).default("all"),
  status: z.enum(["all", "dropped", ...FINAL_STATUSES]).default("all"),
  q: z.string().trim().max(200).default(""),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
  sort: z.enum(["row", "email", "company", "status"]).default("row"),
});
export type LeadsQuery = z.infer<typeof LeadsQuerySchema>;

export const ExportQuerySchema = LeadsQuerySchema.omit({ page: true, pageSize: true }).extend({
  scope: z.enum(["qualified", "filtered", "all"]).default("qualified"),
  ids: z.string().max(100_000).optional(),
});
export type ExportQuery = z.infer<typeof ExportQuerySchema>;

export const REQUIRED_CSV_COLUMNS = ["Email", "Title", "Company Name"] as const;
export const RECOMMENDED_CSV_COLUMNS = ["Company Website", "First Name"] as const;
// ~2 KB per row with the 49-column structure: 50k rows ≈ 100 MB, so leave headroom. Import is streamed, so size does not affect memory.
export const CSV_MAX_BYTES = 250 * 1024 * 1024;
export const PDF_MAX_BYTES = 10 * 1024 * 1024;

export const EXPORT_APPENDED_COLUMNS = [
  "Company Fit",
  "Company Fit Reason",
  "Matched Segment",
  "Title Fit",
  "Title Tier",
  "Title Fit Reason",
  "Domain Check",
  "Final Status",
] as const;
