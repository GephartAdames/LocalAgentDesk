/**
 * runner 的 SQLite 存储与迁移。
 *
 * 状态所有者：本库是测试任务、计划、用例、资产、尝试、证据元数据、外部写入、报告的唯一事实源。
 * ZCode 会话库不参与；证据二进制落盘，库里只存路径与摘要。
 *
 * 迁移策略：PRAGMA user_version 单调递增，每一步在事务内执行；新增对象只加表/加列，
 * 不回改已发布迁移，避免已运行的数据目录被降级写出。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export type Database = DatabaseSync;

const MIGRATIONS: Array<{ version: number; sql: string }> = [
  {
    version: 1,
    sql: `
      CREATE TABLE settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        model_json TEXT,
        has_api_key INTEGER NOT NULL DEFAULT 0,
        browser_executable TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE environments (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_base_url TEXT NOT NULL,
        health_path TEXT NOT NULL DEFAULT '/healthz',
        app_version TEXT NOT NULL DEFAULT '',
        browser TEXT NOT NULL DEFAULT 'auto',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE accounts (
        id TEXT PRIMARY KEY,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        name TEXT NOT NULL,
        username TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'user',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        environment_id TEXT NOT NULL REFERENCES environments(id),
        account_id TEXT,
        input_json TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        snapshot_hash TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'intake',
        message TEXT NOT NULL DEFAULT '',
        next_action TEXT NOT NULL DEFAULT '',
        stop_reason TEXT NOT NULL DEFAULT '',
        pause_requested INTEGER NOT NULL DEFAULT 0,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        model_calls INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        repair_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        started_at INTEGER,
        finished_at INTEGER
      );
      CREATE INDEX idx_tasks_status ON tasks(status, created_at);

      CREATE TABLE task_leases (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        worker_id TEXT NOT NULL,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        at INTEGER NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        stage TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_task_events ON task_events(task_id, id);

      CREATE TABLE task_revisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE materials (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        hash TEXT NOT NULL,
        content_text TEXT NOT NULL,
        source_path TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE rules (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        rule_key TEXT NOT NULL,
        text TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'business',
        status TEXT NOT NULL DEFAULT 'confirmed',
        source_material_id TEXT,
        source_quote TEXT NOT NULL DEFAULT '',
        origin TEXT NOT NULL DEFAULT 'model',
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, rule_key)
      );

      CREATE TABLE plans (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, revision)
      );

      CREATE TABLE coverage (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        coverage_id TEXT NOT NULL,
        statement TEXT NOT NULL,
        rule_keys_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE cases (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
        case_key TEXT NOT NULL,
        title TEXT NOT NULL,
        type TEXT NOT NULL,
        rule_keys_json TEXT NOT NULL,
        case_json TEXT NOT NULL,
        execability TEXT NOT NULL DEFAULT 'executable',
        blocked_reason TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, plan_id, case_key)
      );

      CREATE TABLE assets (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        case_key TEXT NOT NULL,
        revision INTEGER NOT NULL,
        dsl_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        source TEXT NOT NULL DEFAULT 'model',
        superseded_by TEXT,
        note TEXT NOT NULL DEFAULT '',
        run_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, case_key, revision)
      );

      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_no INTEGER NOT NULL,
        trigger TEXT NOT NULL,
        status TEXT NOT NULL,
        worker_id TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE(task_id, run_no)
      );

      CREATE TABLE attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        case_key TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        asset_id TEXT,
        asset_revision INTEGER,
        status TEXT NOT NULL,
        conclusion TEXT NOT NULL DEFAULT 'not_run',
        resumed_from_attempt_id TEXT,
        worker_id TEXT NOT NULL DEFAULT '',
        vars_json TEXT NOT NULL DEFAULT '{}',
        resume_step_index INTEGER NOT NULL DEFAULT 0,
        failure_reason TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        UNIQUE(task_id, case_key, attempt_no)
      );
      CREATE INDEX idx_attempts_task ON attempts(task_id, started_at);

      CREATE TABLE steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
        step_index INTEGER NOT NULL,
        step_id TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        request_summary TEXT NOT NULL DEFAULT '',
        response_summary TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        assertions_json TEXT NOT NULL DEFAULT '[]',
        evidence_ids_json TEXT NOT NULL DEFAULT '[]',
        vars_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX idx_steps_attempt ON steps(attempt_id, step_index);

      CREATE TABLE evidence (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT,
        case_key TEXT NOT NULL DEFAULT '',
        step_index INTEGER,
        kind TEXT NOT NULL,
        path TEXT,
        summary TEXT NOT NULL DEFAULT '',
        content_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_evidence_task ON evidence(task_id, created_at);

      CREATE TABLE interactions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        answer_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        answered_at INTEGER
      );
      CREATE INDEX idx_interactions_task ON interactions(task_id, status);

      CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        case_key TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        step_id TEXT NOT NULL DEFAULT '',
        intent TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        resource_id TEXT NOT NULL DEFAULT '',
        response_summary TEXT NOT NULL DEFAULT '',
        reconcile_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_outbox_attempt ON outbox(attempt_id, status);

      CREATE TABLE resources (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        environment_id TEXT NOT NULL,
        type TEXT NOT NULL,
        identifier TEXT NOT NULL,
        cleanup_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'created',
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        cleaned_at INTEGER
      );
      CREATE INDEX idx_resources_task ON resources(task_id, status);

      CREATE TABLE diagnoses (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        category TEXT NOT NULL,
        confidence TEXT NOT NULL DEFAULT 'medium',
        summary TEXT NOT NULL,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        undetermined INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE repairs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        diagnosis_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        old_asset_id TEXT,
        new_asset_id TEXT,
        verified_attempt_id TEXT,
        detail_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE reviews (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        result_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        json TEXT NOT NULL,
        html_path TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(task_id, revision)
      );

      CREATE TABLE model_calls (
        id TEXT PRIMARY KEY,
        task_id TEXT,
        purpose TEXT NOT NULL,
        status TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        model TEXT NOT NULL DEFAULT '',
        error TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE late_results (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        attempt_id TEXT NOT NULL,
        source TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        applied INTEGER NOT NULL DEFAULT 0,
        received_at INTEGER NOT NULL
      );
    `,
  },
  {
    // 目标环境的鉴权约定随环境变化（登录路径、token 字段、请求头），必须按环境保存而不是写死。
    version: 2,
    sql: `
      ALTER TABLE environments ADD COLUMN auth_json TEXT NOT NULL DEFAULT '{}';
    `,
  },
  {
    // 人工交互必须绑定到具体步骤：恢复执行时要能取回「该步骤」已答复的答案，
    // 而不是重新发起一次等待，否则人工接管后永远无法继续。
    version: 3,
    sql: `
      ALTER TABLE interactions ADD COLUMN step_index INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    // 清理需要按用例独立执行：资源表必须记住「属于哪个用例」，否则一个用例的清理动作
    // 会把其它用例刚创建、尚未断言的资源一起删掉。
    version: 4,
    sql: `
      ALTER TABLE resources ADD COLUMN case_key TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    // 人工答案按「任务 + 用例 + 变量名」复用：恢复后重新执行该用例时，人工步骤直接取已答值，
    // 不再依赖尝试内步骤下标（下标会因资产修订变化而漂移）。
    version: 5,
    sql: `
      CREATE TABLE human_answers (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        case_key TEXT NOT NULL,
        variable TEXT NOT NULL,
        answer TEXT NOT NULL,
        interaction_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY(task_id, case_key, variable)
      );
      ALTER TABLE interactions ADD COLUMN answer_variable TEXT NOT NULL DEFAULT '';
    `,
  },
  {
    // 手机任务：环境需要记录平台、设备与小程序入口；设备租约保证同一设备同时只被一个任务占用。
    version: 6,
    sql: `
      ALTER TABLE environments ADD COLUMN platform TEXT NOT NULL DEFAULT 'web';
      ALTER TABLE environments ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE environments ADD COLUMN mini_program_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE environments ADD COLUMN entry_mode TEXT NOT NULL DEFAULT 'manual';
      CREATE TABLE device_leases (
        device_key TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 7,
    sql: `
      CREATE TABLE codex_plan_reviews (
        requestId TEXT PRIMARY KEY,
        taskId TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        reviewAgentId TEXT NOT NULL,
        threadId TEXT NOT NULL,
        configRevision INTEGER NOT NULL,
        planRevision INTEGER NOT NULL,
        snapshotHash TEXT NOT NULL,
        planHash TEXT NOT NULL,
        packageJson TEXT NOT NULL,
        status TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        turnId TEXT,
        decision TEXT,
        summary TEXT NOT NULL DEFAULT '',
        UNIQUE(threadId, turnId)
      );
      CREATE INDEX idx_codex_plan_reviews_task ON codex_plan_reviews(taskId);
    `,
  },
];

export function openDatabase(path: string): Database {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA busy_timeout=4000");
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("PRAGMA synchronous=NORMAL");
  return db;
}

export async function openRunnerDatabase(path: string): Promise<Database> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const db = openDatabase(path);
  migrate(db);
  return db;
}

export function migrate(db: Database): void {
  const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
  const current = Number(row?.user_version ?? 0);
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    transaction(db, () => {
      // 两个工作台可能同时启动；等待写锁后重新确认该迁移是否已被另一进程提交。
      const version = db.prepare("PRAGMA user_version").get() as { user_version:number };
      if (version.user_version >= migration.version) return;
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version=${migration.version}`);
    });
  }
}

export function transaction<T>(db: Database, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = operation();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* 回滚失败时保留原始错误，避免掩盖真正的失败原因。 */
    }
    throw error;
  }
}

export function now(): number {
  return Date.now();
}

export function id(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}
