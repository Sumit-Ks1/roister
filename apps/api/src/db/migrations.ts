/**
 * SQL migrations, embedded so the bundled server needs no files on disk. Applied at start-up under a
 * Postgres advisory lock (Render free has no pre-deploy hook). Never edit an applied migration: add one.
 */
export interface Migration {
  id: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    id: "0001_init",
    sql: /* sql */ `
CREATE TYPE campaign_status AS ENUM ('draft','uploading','queued','running','awaiting_prompt_review','paused','waiting_for_quota','completed','failed','cancelled');
CREATE TYPE campaign_stage AS ENUM ('import','preprocess','prompts','company_fit','title_fit','post_checks','finalize','done');
CREATE TYPE preprocess_status AS ENUM ('ok','blank_email','malformed_email','duplicate_email');
CREATE TYPE fit_value AS ENUM ('fit','no_fit','error');
CREATE TYPE title_tier AS ENUM ('primary','secondary','none');
CREATE TYPE personal_check AS ENUM ('pass','fail','exception_keep');
CREATE TYPE domain_check AS ENUM ('match','variant_match','llm_match','ambiguous','mismatch');
CREATE TYPE final_status AS ENUM ('qualified','dropped_blank_email','dropped_malformed_email','dropped_duplicate_email','dropped_company_no_fit','dropped_title_no_fit','dropped_personal_email','dropped_domain_mismatch','pending');
CREATE TYPE prompt_kind AS ENUM ('company_fit','title_fit');
CREATE TYPE prompt_source AS ENUM ('auto','edited','template_fallback');
CREATE TYPE batch_status AS ENUM ('pending','running','done','failed');

CREATE TABLE campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  status campaign_status NOT NULL DEFAULT 'draft',
  stage campaign_stage NOT NULL DEFAULT 'import',
  pause_requested boolean NOT NULL DEFAULT false,
  review_prompts_before_scoring boolean NOT NULL DEFAULT false,
  prompts_approved boolean NOT NULL DEFAULT false,
  csv_filename text,
  csv_headers jsonb NOT NULL DEFAULT '[]'::jsonb,
  column_map jsonb NOT NULL DEFAULT '{}'::jsonb,
  icp_filename text,
  icp_pdf bytea,
  icp_text text,
  icp_json jsonb,
  icp_status text NOT NULL DEFAULT 'none',
  icp_error text,
  current_company_prompt_id uuid,
  current_title_prompt_id uuid,
  total_rows integer NOT NULL DEFAULT 0,
  parse_errors integer NOT NULL DEFAULT 0,
  imported integer NOT NULL DEFAULT 0,
  blank_email integer NOT NULL DEFAULT 0,
  malformed_email integer NOT NULL DEFAULT 0,
  duplicate_email integer NOT NULL DEFAULT 0,
  after_preprocess integer NOT NULL DEFAULT 0,
  companies_total integer NOT NULL DEFAULT 0,
  companies_scored integer NOT NULL DEFAULT 0,
  company_errors integer NOT NULL DEFAULT 0,
  company_fit_leads integer NOT NULL DEFAULT 0,
  company_no_fit_leads integer NOT NULL DEFAULT 0,
  titles_total integer NOT NULL DEFAULT 0,
  titles_scored integer NOT NULL DEFAULT 0,
  title_fit_leads integer NOT NULL DEFAULT 0,
  title_no_fit_leads integer NOT NULL DEFAULT 0,
  personal_email_dropped integer NOT NULL DEFAULT 0,
  domain_mismatch_dropped integer NOT NULL DEFAULT 0,
  final_qualified integer NOT NULL DEFAULT 0,
  llm_stats jsonb NOT NULL DEFAULT '{}'::jsonb,
  stage_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_settings jsonb,
  quota_retry_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz
);
CREATE INDEX campaigns_created_idx ON campaigns (created_at DESC, id DESC);
CREATE INDEX campaigns_active_idx ON campaigns (status) WHERE status IN ('queued','running','waiting_for_quota');

CREATE TABLE campaign_prompts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  kind prompt_kind NOT NULL,
  version integer NOT NULL,
  instructions text NOT NULL,
  source prompt_source NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (campaign_id, kind, version)
);

CREATE TABLE leads (
  id bigserial PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  raw jsonb NOT NULL,
  clean jsonb NOT NULL DEFAULT '{}'::jsonb,
  email_raw text,
  email_norm text,
  email_domain text,
  title text,
  title_norm text,
  company_name text,
  company_key text,
  company_domain text,
  website text,
  first_name_clean text,
  last_name_clean text,
  full_name_clean text,
  company_name_clean text,
  preprocess_status preprocess_status NOT NULL,
  company_fit fit_value,
  title_fit fit_value,
  title_tier title_tier,
  personal_email_check personal_check,
  domain_check domain_check,
  domain_check_reason text,
  final_status final_status NOT NULL DEFAULT 'pending',
  company_prompt_id uuid,
  title_prompt_id uuid
);
-- Lead rows are ~2 KB: move the raw jsonb out of line (superseded by 0002: 256 also pushed the small text columns out).
ALTER TABLE leads SET (toast_tuple_target = 256);
CREATE INDEX leads_status_idx ON leads (campaign_id, final_status, id);
CREATE INDEX leads_company_idx ON leads (campaign_id, company_key);
CREATE INDEX leads_title_idx ON leads (campaign_id, title_norm);
CREATE INDEX leads_email_idx ON leads (campaign_id, email_norm);
CREATE INDEX leads_row_idx ON leads (campaign_id, row_number);

CREATE TABLE import_errors (
  id bigserial PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  row_number integer NOT NULL,
  raw_excerpt text,
  error text NOT NULL
);
CREATE INDEX import_errors_campaign_idx ON import_errors (campaign_id, row_number);

CREATE TABLE campaign_companies (
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  company_key text NOT NULL,
  payload jsonb NOT NULL,
  lead_count integer NOT NULL DEFAULT 0,
  gate_result text,
  gate_reason text,
  fit fit_value,
  confidence real,
  reason text,
  matched_segment text,
  source text,
  prompt_id uuid,
  PRIMARY KEY (campaign_id, company_key)
);

CREATE TABLE campaign_titles (
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  title_norm text NOT NULL,
  sample_title text NOT NULL,
  lead_count integer NOT NULL DEFAULT 0,
  fit fit_value,
  tier title_tier,
  confidence real,
  reason text,
  source text,
  prompt_id uuid,
  PRIMARY KEY (campaign_id, title_norm)
);

CREATE TABLE job_batches (
  id bigserial PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  stage campaign_stage NOT NULL,
  batch_no integer NOT NULL,
  item_keys jsonb NOT NULL,
  status batch_status NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  locked_by text,
  locked_at timestamptz,
  heartbeat_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  done_at timestamptz,
  UNIQUE (campaign_id, stage, batch_no)
);
CREATE INDEX job_batches_claim_idx ON job_batches (campaign_id, stage, status, batch_no);

CREATE TABLE llm_cache (
  key text PRIMARY KEY,
  kind text NOT NULL,
  result jsonb NOT NULL,
  provider text,
  model text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE final_leads (
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  lead_id bigint NOT NULL,
  row_number integer NOT NULL,
  export_row jsonb NOT NULL,
  company_prompt_id uuid,
  title_prompt_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, lead_id)
);
CREATE INDEX final_leads_row_idx ON final_leads (campaign_id, row_number);

CREATE TABLE campaign_events (
  id bigserial PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  at timestamptz NOT NULL DEFAULT now(),
  level text NOT NULL DEFAULT 'info',
  message text NOT NULL
);
CREATE INDEX campaign_events_idx ON campaign_events (campaign_id, id DESC);

CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "0002_toast_target",
    // With toast_tuple_target = 256 Postgres kept toasting until rows were under 256 bytes, which also moved
    // email_norm, company_key, title_norm … out of line: every read became a TOAST lookup and a sort of 24k
    // emails took ~10 s. 1024 still moves the ~2 KB raw jsonb out (keeping the heap small for list scans)
    // while the remaining ~400-byte row stays inline. Applies to rows written from now on.
    sql: /* sql */ `
ALTER TABLE leads SET (toast_tuple_target = 1024);
`,
  },
];
