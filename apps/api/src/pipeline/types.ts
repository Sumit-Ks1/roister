import type { ColumnMap } from "@roister/core";
import type { CampaignStage, CampaignStatus, Settings } from "@roister/shared";

export interface CampaignRow {
  id: string;
  name: string;
  status: CampaignStatus;
  stage: CampaignStage;
  pause_requested: boolean;
  review_prompts_before_scoring: boolean;
  prompts_approved: boolean;
  column_map: ColumnMap;
  icp_json: unknown;
  icp_status: string;
  current_company_prompt_id: string | null;
  current_title_prompt_id: string | null;
  stage_meta: Record<string, unknown>;
  run_settings: Settings | null;
  started_at: Date | null;
}

export const CAMPAIGN_ROW_SQL = `SELECT id, name, status, stage, pause_requested, review_prompts_before_scoring, prompts_approved,
  column_map, icp_json, icp_status, current_company_prompt_id, current_title_prompt_id, stage_meta, run_settings, started_at
  FROM campaigns WHERE id = $1`;

export interface BatchRow {
  id: number;
  batch_no: number;
  item_keys: unknown[];
  attempts: number;
}

export type BatchStageName = "company_fit" | "title_fit" | "post_checks";

export interface BatchStage {
  stage: BatchStageName;
  /** Create job_batches (and any deterministic results). Idempotent; runs in one transaction. */
  plan(c: CampaignRow, s: Settings): Promise<void>;
  /** Process one claimed batch; result writes + marking the batch done happen in one transaction. */
  process(c: CampaignRow, b: BatchRow, s: Settings): Promise<void>;
  /** All batches done: either queue a retry round ("more") or propagate results and advance ("advance"). */
  complete(c: CampaignRow, s: Settings): Promise<"more" | "advance">;
}
