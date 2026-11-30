/**
 * runner 仓储：任务、材料、规则、计划、覆盖与用例的持久化。
 *
 * 幂等与所有权：会改变任务状态的写入都限定在控制器里，且任务领取使用 task_leases 事务；
 * 仓储本身不做权限判断，只保证 SQL 只有一处。
 *
 * 分层说明：执行域（资产、尝试、步骤、证据、外部写入、报告）在 store-ops.ts；
 * 拆分的唯一原因是仓库 max-lines 约束，对外仍是同一个 Store 实例。
 */
import { transaction } from "./db.js";
import { id, now } from "./db.js";
import type { AttemptRow, TaskRow } from "./store-base.js";
import { StoreOps } from "./store-ops.js";
import type { Budget, TaskInput, TaskStatus } from "./types.js";

export type { AttemptRow, TaskRow } from "./store-base.js";

export class Store extends StoreOps {

  // ---- settings / environments / accounts ----

  settings(): { model_json: string | null; has_api_key: number; browser_executable: string } {
    return (
      this.one<{ model_json: string | null; has_api_key: number; browser_executable: string }>(
        "SELECT model_json, has_api_key, browser_executable FROM settings WHERE id=1",
      ) ?? { model_json: null, has_api_key: 0, browser_executable: "" }
    );
  }

  saveSettings(modelJson: string | null, hasApiKey: boolean, browserExecutable: string): void {
    this.run(
      `INSERT INTO settings(id, model_json, has_api_key, browser_executable, updated_at)
       VALUES(1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET model_json=excluded.model_json, has_api_key=excluded.has_api_key,
         browser_executable=excluded.browser_executable, updated_at=excluded.updated_at`,
      modelJson,
      hasApiKey ? 1 : 0,
      browserExecutable,
      now(),
    );
  }

  createEnvironment(input: {
    name: string;
    baseUrl: string;
    apiBaseUrl: string;
    healthPath: string;
    appVersion: string;
    browser: string;
    authJson?: string;
    platform?: string;
    deviceId?: string;
    miniProgramName?: string;
    entryMode?: string;
  }): string {
    const environmentId = id("env");
    this.run(
      `INSERT INTO environments(id,name,base_url,api_base_url,health_path,app_version,browser,auth_json,platform,device_id,mini_program_name,entry_mode,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      environmentId,
      input.name,
      input.baseUrl,
      input.apiBaseUrl,
      input.healthPath,
      input.appVersion,
      input.browser,
      input.authJson ?? "{}",
      input.platform ?? "web",
      input.deviceId ?? "",
      input.miniProgramName ?? "",
      input.entryMode ?? "manual",
      now(),
    );
    return environmentId;
  }

  listEnvironments(): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM environments ORDER BY created_at");
  }

  environment(environmentId: string): Record<string, unknown> | undefined {
    return this.one("SELECT * FROM environments WHERE id=?", environmentId);
  }

  createAccount(input: {
    environmentId: string;
    name: string;
    username: string;
    password: string;
    role: string;
  }): string {
    const accountId = id("acct");
    this.run(
      `INSERT INTO accounts(id,environment_id,name,username,role,created_at) VALUES(?,?,?,?,?,?)`,
      accountId,
      input.environmentId,
      input.name,
      input.username,
      input.role,
      now(),
    );
    return accountId;
  }

  listAccounts(environmentId?: string): Array<Record<string, unknown>> {
    return environmentId
      ? this.all("SELECT * FROM accounts WHERE environment_id=? ORDER BY created_at", environmentId)
      : this.all("SELECT * FROM accounts ORDER BY created_at");
  }

  account(accountId: string): Record<string, unknown> | undefined {
    return this.one("SELECT * FROM accounts WHERE id=?", accountId);
  }

  // ---- tasks ----

  createTask(input: {
    taskInput: TaskInput;
    snapshot: unknown;
    snapshotHash: string;
    budget: Budget;
  }): string {
    const taskId = id("task");
    const timestamp = now();
    this.run(
      `INSERT INTO tasks(id,title,goal,mode,status,environment_id,account_id,input_json,snapshot_json,
        snapshot_hash,budget_json,stage,message,next_action,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      taskId,
      input.taskInput.title,
      input.taskInput.goal,
      input.taskInput.mode,
      "queued",
      input.taskInput.environmentId,
      input.taskInput.accountId ?? null,
      JSON.stringify(input.taskInput),
      JSON.stringify(input.snapshot),
      input.snapshotHash,
      JSON.stringify(input.budget),
      "intake",
      "已排队，等待 Worker 领取",
      "worker-pickup",
      timestamp,
      timestamp,
    );
    this.addEvent(taskId, "info", "intake", "任务已创建");
    return taskId;
  }

  task(taskId: string): TaskRow | undefined {
    return this.one<TaskRow>("SELECT * FROM tasks WHERE id=?", taskId);
  }

  listTasks(limit = 50): TaskRow[] {
    return this.all<TaskRow>("SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?", limit);
  }

  /** Worker 领取：queued 且未申请取消的任务。 */
  listRunnableTasks(): TaskRow[] {
    return this.all<TaskRow>(
      "SELECT * FROM tasks WHERE status='queued' AND cancel_requested=0 ORDER BY created_at LIMIT 5",
    );
  }

  /** 中断恢复：interrupted 状态的任务需要在租约可用时重新推进。 */
  listInterruptedTasks(): TaskRow[] {
    return this.all<TaskRow>(
      "SELECT * FROM tasks WHERE status='interrupted' AND cancel_requested=0 ORDER BY updated_at LIMIT 5",
    );
  }

  latestAttemptForCase(taskId: string, caseKey: string): AttemptRow | undefined {
    return this.one<AttemptRow>(
      "SELECT * FROM attempts WHERE task_id=? AND case_key=? ORDER BY attempt_no DESC LIMIT 1",
      taskId,
      caseKey,
    );
  }

  /** 已结束的尝试（passed/failed/blocked/cancelled）不需要重复执行。 */
  latestSettledAttempt(taskId: string, caseKey: string): AttemptRow | undefined {
    return this.one<AttemptRow>(
      `SELECT * FROM attempts WHERE task_id=? AND case_key=? AND status IN ('passed','failed','blocked','cancelled')
       ORDER BY attempt_no DESC LIMIT 1`,
      taskId,
      caseKey,
    );
  }

  openOutboxForStep(attemptId: string, stepIndex: number): Record<string, unknown> | undefined {
    return this.one(
      "SELECT * FROM outbox WHERE attempt_id=? AND step_index=? ORDER BY created_at DESC LIMIT 1",
      attemptId,
      stepIndex,
    );
  }

  updateTask(
    taskId: string,
    fields: Partial<{
      status: TaskStatus;
      stage: string;
      message: string;
      next_action: string;
      stop_reason: string;
      pause_requested: number;
      cancel_requested: number;
      started_at: number | null;
      finished_at: number | null;
    }>,
  ): void {
    const keys = Object.keys(fields) as Array<keyof typeof fields>;
    if (!keys.length) return;
    const assignments = keys.map((key) => `${key}=?`).join(", ");
    const values = keys.map((key) => fields[key] as string | number | null);
    this.run(`UPDATE tasks SET ${assignments}, updated_at=? WHERE id=?`, ...values, now(), taskId);
  }

  bumpTaskCounter(taskId: string, field: "model_calls" | "attempt_count" | "repair_count", delta = 1): void {
    this.run(`UPDATE tasks SET ${field}=${field}+?, updated_at=? WHERE id=?`, delta, now(), taskId);
  }

  addEvent(taskId: string, severity: string, stage: string, message: string, detail: unknown = {}): void {
    this.run(
      "INSERT INTO task_events(task_id,at,severity,stage,message,detail_json) VALUES(?,?,?,?,?,?)",
      taskId,
      now(),
      severity,
      stage,
      message,
      JSON.stringify(detail),
    );
  }

  listEvents(taskId: string, afterId = 0, limit = 100): Array<Record<string, unknown>> {
    return this.all(
      "SELECT * FROM task_events WHERE task_id=? AND id>? ORDER BY id LIMIT ?",
      taskId,
      afterId,
      limit,
    );
  }

  addRevision(taskId: string, kind: string, reason: string, detail: unknown): void {
    this.run(
      "INSERT INTO task_revisions(task_id,kind,reason,detail_json,created_at) VALUES(?,?,?,?,?)",
      taskId,
      kind,
      reason,
      JSON.stringify(detail),
      now(),
    );
  }

  // ---- leases ----

  tryAcquireLease(taskId: string, ttlMs = 10_000): boolean {
    const timestamp = now();
    return transaction(this.db, () => {
      const existing = this.one<{ worker_id: string; expires_at: number }>(
        "SELECT worker_id, expires_at FROM task_leases WHERE task_id=?",
        taskId,
      );
      if (existing && existing.worker_id !== this.workerId && existing.expires_at > timestamp) {
        return false;
      }
      this.run(
        `INSERT INTO task_leases(task_id,worker_id,acquired_at,expires_at) VALUES(?,?,?,?)
         ON CONFLICT(task_id) DO UPDATE SET worker_id=excluded.worker_id,
           acquired_at=excluded.acquired_at, expires_at=excluded.expires_at`,
        taskId,
        this.workerId,
        timestamp,
        timestamp + ttlMs,
      );
      return true;
    });
  }

  heartbeatLease(taskId: string, ttlMs = 10_000): boolean {
    const result = this.db
      .prepare(
        "UPDATE task_leases SET expires_at=? WHERE task_id=? AND worker_id=?",
      )
      .run(now() + ttlMs, taskId, this.workerId);
    return Number(result.changes) > 0;
  }

  releaseLease(taskId: string): void {
    this.run("DELETE FROM task_leases WHERE task_id=? AND worker_id=?", taskId, this.workerId);
  }

  tryAcquireDeviceLease(input: { deviceKey: string; taskId: string; ttlMs: number }): boolean {
    const timestamp = now();
    return transaction(this.db, () => {
      const existing = this.one<{ task_id: string; expires_at: number }>(
        "SELECT task_id, expires_at FROM device_leases WHERE device_key=?",
        input.deviceKey,
      );
      if (existing && existing.task_id !== input.taskId && existing.expires_at > timestamp) {
        return false;
      }
      this.run(
        `INSERT INTO device_leases(device_key,task_id,acquired_at,expires_at) VALUES(?,?,?,?)
         ON CONFLICT(device_key) DO UPDATE SET task_id=excluded.task_id,
           acquired_at=excluded.acquired_at, expires_at=excluded.expires_at`,
        input.deviceKey,
        input.taskId,
        timestamp,
        timestamp + input.ttlMs,
      );
      return true;
    });
  }

  deviceLease(deviceKey: string): { task_id: string; expires_at: number } | undefined {
    return this.one("SELECT task_id, expires_at FROM device_leases WHERE device_key=?", deviceKey);
  }

  heartbeatDeviceLease(deviceKey: string, ttlMs: number): void {
    this.run("UPDATE device_leases SET expires_at=? WHERE device_key=?", now() + ttlMs, deviceKey);
  }

  releaseDeviceLease(deviceKey: string, taskId: string): void {
    this.run("DELETE FROM device_leases WHERE device_key=? AND task_id=?", deviceKey, taskId);
  }

  leaseOwner(taskId: string): { worker_id: string; expires_at: number } | undefined {
    return this.one("SELECT worker_id, expires_at FROM task_leases WHERE task_id=?", taskId);
  }

  /** 重启恢复：把仍标记 running 但租约已失效的任务标记为 interrupted。 */
  markStaleRunningTasksInterrupted(): string[] {
    const timestamp = now();
    const stale = this.all<{ id: string }>(
      `SELECT t.id FROM tasks t LEFT JOIN task_leases l ON l.task_id=t.id
       WHERE t.status IN ('running','cancelling') AND (l.expires_at IS NULL OR l.expires_at<=?)`,
      timestamp,
    );
    for (const task of stale) {
      this.run(
        "UPDATE tasks SET status='interrupted', stage='recovery', message='检测到进程中断，等待恢复检查', updated_at=? WHERE id=?",
        timestamp,
        task.id,
      );
      this.addEvent(task.id, "warn", "recovery", "进程中断后识别到未完成的任务");
      this.run(
        `UPDATE attempts SET status='unknown', conclusion='unknown', failure_reason='进程中断，结果未知'
         WHERE task_id=? AND status='running'`,
        task.id,
      );
      this.run(
        "UPDATE steps SET status='unknown', error='进程中断，结果未知' WHERE task_id=? AND status='running'",
        task.id,
      );
    }
    return stale.map((item) => item.id);
  }

  /** 恢复时把此前中断的「运行中」证据状态收敛为确定值。 */
  resolveInterruptedAttempts(taskId: string): void {
    this.run(
      "DELETE FROM task_leases WHERE task_id=? AND expires_at<=?",
      taskId,
      now(),
    );
  }

  // ---- materials / rules ----

  addMaterial(input: {
    taskId: string;
    name: string;
    kind: string;
    hash: string;
    contentText: string;
    sourcePath: string | null;
  }): string {
    const materialId = id("mat");
    this.run(
      `INSERT INTO materials(id,task_id,name,kind,hash,content_text,source_path,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
      materialId,
      input.taskId,
      input.name,
      input.kind,
      input.hash,
      input.contentText,
      input.sourcePath,
      now(),
    );
    return materialId;
  }

  listMaterials(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM materials WHERE task_id=? ORDER BY created_at", taskId);
  }

  replaceRules(
    taskId: string,
    rules: Array<{
      key: string;
      text: string;
      category: string;
      status: string;
      quote: string;
      origin: string;
      materialId?: string;
    }>,
  ): void {
    transaction(this.db, () => {
      this.run("DELETE FROM rules WHERE task_id=?", taskId);
      for (const rule of rules) {
        this.run(
          `INSERT INTO rules(id,task_id,rule_key,text,category,status,source_material_id,source_quote,origin,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?)`,
          id("rule"),
          taskId,
          rule.key,
          rule.text,
          rule.category,
          rule.status,
          rule.materialId ?? null,
          rule.quote,
          rule.origin,
          now(),
        );
      }
    });
  }

  listRules(taskId: string): Array<{
    rule_key: string;
    text: string;
    category: string;
    status: string;
    source_quote: string;
  }> {
    return this.all("SELECT rule_key, text, category, status, source_quote FROM rules WHERE task_id=? ORDER BY rule_key", taskId);
  }

  // ---- plans / coverage / cases ----

  savePlan(
    taskId: string,
    revision: number,
    planJson: unknown,
    coverage: Array<{ id: string; statement: string; ruleKeys: string[] }>,
    cases: Array<{
      caseKey: string;
      title: string;
      type: string;
      ruleKeys: string[];
      caseJson: unknown;
      execability: string;
      blockedReason: string;
    }>,
    note: string,
    reusedAssets: Array<{caseKey:string; revision:number; dsl:unknown; note:string}> = [],
  ): string {
    const planId = id("plan");
    transaction(this.db, () => {
      this.run(
        "INSERT INTO plans(id,task_id,revision,plan_json,note,created_at) VALUES(?,?,?,?,?,?)",
        planId,
        taskId,
        revision,
        JSON.stringify(planJson),
        note,
        now(),
      );
      for (const item of coverage) {
        this.run(
          "INSERT INTO coverage(id,task_id,plan_id,coverage_id,statement,rule_keys_json,created_at) VALUES(?,?,?,?,?,?,?)",
          id("cov"),
          taskId,
          planId,
          item.id,
          item.statement,
          JSON.stringify(item.ruleKeys),
          now(),
        );
      }
      for (const item of cases) {
        this.run(
          `INSERT INTO cases(id,task_id,plan_id,case_key,title,type,rule_keys_json,case_json,execability,blocked_reason,created_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          id("case"),
          taskId,
          planId,
          item.caseKey,
          item.title,
          item.type,
          JSON.stringify(item.ruleKeys),
          JSON.stringify(item.caseJson),
          item.execability,
          item.blockedReason,
          now(),
        );
      }
      // 复用计划和真正要执行的资产一起提交；进程重启不会遇到仅复制了一半的审核基线。
      for (const asset of reusedAssets) this.insertAsset({taskId, source:"reused", ...asset});
    });
    return planId;
  }

  latestPlan(taskId: string): { id: string; revision: number; plan_json: string } | undefined {
    return this.one(
      "SELECT id, revision, plan_json FROM plans WHERE task_id=? ORDER BY revision DESC LIMIT 1",
      taskId,
    );
  }

  planCount(taskId: string): number {
    const row = this.one<{ count: number }>("SELECT count(*) AS count FROM plans WHERE task_id=?", taskId);
    return Number(row?.count ?? 0);
  }

  listCoverage(planId: string): Array<{ coverage_id: string; statement: string; rule_keys_json: string }> {
    return this.all("SELECT coverage_id, statement, rule_keys_json FROM coverage WHERE plan_id=? ORDER BY coverage_id", planId);
  }

  listCases(taskId: string, planId?: string): Array<{
    case_key: string;
    title: string;
    type: string;
    rule_keys_json: string;
    case_json: string;
    execability: string;
    blocked_reason: string;
  }> {
    return planId
      ? this.all(
          "SELECT case_key,title,type,rule_keys_json,case_json,execability,blocked_reason FROM cases WHERE task_id=? AND plan_id=? ORDER BY case_key",
          taskId,
          planId,
        )
      : this.all(
          `SELECT case_key,title,type,rule_keys_json,case_json,execability,blocked_reason FROM cases
           WHERE task_id=? AND plan_id=(SELECT id FROM plans WHERE task_id=? ORDER BY revision DESC LIMIT 1) ORDER BY case_key`,
          taskId,
          taskId,
        );
  }
}
