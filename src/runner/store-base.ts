/**
 * runner 仓储公共基类：持有连接与 SQL 辅助方法。
 *
 * 拆成 base / store / store-exec 三层的唯一原因是仓库 max-lines 约束；
 * 对外仍是同一个 Store 实例，控制器不感知分层。
 */
import type { Database } from "./db.js";
import type { ConclusionStatus, TaskStatus } from "./types.js";

export interface TaskRow {
  id: string;
  title: string;
  goal: string;
  mode: string;
  status: TaskStatus;
  environment_id: string;
  account_id: string | null;
  input_json: string;
  snapshot_json: string;
  snapshot_hash: string;
  budget_json: string;
  stage: string;
  message: string;
  next_action: string;
  stop_reason: string;
  pause_requested: number;
  cancel_requested: number;
  model_calls: number;
  attempt_count: number;
  repair_count: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface AttemptRow {
  id: string;
  task_id: string;
  run_id: string;
  case_key: string;
  attempt_no: number;
  asset_id: string | null;
  asset_revision: number | null;
  status: string;
  conclusion: ConclusionStatus;
  resumed_from_attempt_id: string | null;
  worker_id: string;
  vars_json: string;
  resume_step_index: number;
  failure_reason: string;
  started_at: number;
  finished_at: number | null;
}

export class StoreBase {
  constructor(
    readonly db: Database,
    readonly workerId: string,
  ) {}

  close(): void {
    this.db.close();
  }

  one<T>(sql: string, ...params: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: Array<string | number | null>): void {
    this.db.prepare(sql).run(...params);
  }
}
