/**
 * runner 服务层：设置、环境、账号、任务状态写入辅助与查询投影。
 *
 * 这一层是控制器分层之间的共享能力面：阶段模块与用例执行器通过它读写任务事实，
 * 而任务领取、生命周期切换、暂停/取消仍只在 RunnerController 里决定。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Store } from "./store.js";
import { openRunnerDatabase } from "./db.js";
import { Secrets } from "./secrets.js";
import { testModelConnection, type ModelCredentials } from "./model.js";
import type { PlannerDeps } from "./planner.js";
import { parseAccount, parseEnvironment, runnerPaths, STAGE_LABEL, type RunnerPaths } from "./runner-context.js";
import { modelSettingsSchema, type Budget, type ModelSettings } from "./types.js";

export interface StoredSettings {
  model: ModelSettings | null;
  browserExecutable: string;
}

export class RunnerServices {
  private listeners = new Set<() => void>();

  constructor(
    readonly store: Store,
    readonly paths: RunnerPaths,
    readonly secrets: Secrets,
    readonly workerId: string,
  ) {}

  static async open(options: { dataDir: string; workerId?: string }): Promise<RunnerServices> {
    const paths = runnerPaths(options.dataDir);
    const db = await openRunnerDatabase(paths.databasePath);
    await mkdir(paths.evidenceRoot, { recursive: true, mode: 0o700 });
    await mkdir(paths.reportsRoot, { recursive: true, mode: 0o700 });
    const secrets = await Secrets.load(paths.secretsPath);
    const workerId = options.workerId ?? `worker-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
    const services = new RunnerServices(new Store(db, workerId), paths, secrets, workerId);
    // 启动即做一次中断识别：仍标 running 但租约失效的任务转 interrupted，等待恢复。
    for (const taskId of services.store.markStaleRunningTasksInterrupted()) {
      services.store.addEvent(taskId, "warn", "recovery", "启动检查：任务上次中断，已标记待恢复");
    }
    return services;
  }

  // ---------- 设置 ----------

  async readSettingsFile(): Promise<StoredSettings> {
    try {
      const parsed = JSON.parse(await readFile(this.paths.settingsPath, "utf8")) as StoredSettings;
      return {
        model: parsed.model ? modelSettingsSchema.parse(parsed.model) : null,
        browserExecutable: String(parsed.browserExecutable ?? ""),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { model: null, browserExecutable: "" };
      throw error;
    }
  }

  async writeSettingsFile(data: StoredSettings): Promise<void> {
    await mkdir(resolve(this.paths.settingsPath, ".."), { recursive: true, mode: 0o700 });
    await writeFile(this.paths.settingsPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  async getSettings(): Promise<{
    model: ModelSettings | null;
    hasApiKey: boolean;
    browserExecutable: string;
  }> {
    const stored = await this.readSettingsFile();
    return {
      model: stored.model,
      hasApiKey: Boolean(this.secrets.modelKey()),
      browserExecutable: stored.browserExecutable,
    };
  }

  async saveSettings(input: { model?: unknown; apiKey?: string | null; browserExecutable?: string }): Promise<void> {
    const stored = await this.readSettingsFile();
    if (input.model !== undefined) {
      stored.model = input.model ? modelSettingsSchema.parse(input.model) : null;
    }
    if (input.apiKey !== undefined) await this.secrets.setModelKey(input.apiKey);
    if (input.browserExecutable !== undefined) stored.browserExecutable = String(input.browserExecutable).trim();
    if (stored.model) {
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(stored.model.baseUrl).hostname);
      if (!this.secrets.modelKey() && !local) throw new Error("远程模型服务需要 API Key");
    }
    await this.writeSettingsFile(stored);
    this.store.saveSettings(
      stored.model ? JSON.stringify(stored.model) : null,
      Boolean(this.secrets.modelKey()),
      stored.browserExecutable,
    );
  }

  async credentials(): Promise<{ credentials: ModelCredentials; settings: ModelSettings }> {
    const stored = await this.readSettingsFile();
    if (!stored.model) throw new Error("尚未配置模型服务");
    return { settings: stored.model, credentials: { settings: stored.model, apiKey: this.secrets.modelKey() } };
  }

  async testModel(input?: { model?: unknown; apiKey?: string | null }): Promise<{ ok: boolean; models: string[]; message: string }> {
    const stored = await this.readSettingsFile();
    const model = input?.model ? modelSettingsSchema.parse(input.model) : stored.model;
    if (!model) throw new Error("尚未配置模型服务");
    const apiKey = input?.apiKey !== undefined ? input.apiKey : this.secrets.modelKey();
    return testModelConnection({ settings: model, apiKey: apiKey ?? null });
  }

  // ---------- 环境与账号 ----------

  createEnvironment(input: unknown): string {
    return this.store.createEnvironment(parseEnvironment(input));
  }

  listEnvironments(): Array<Record<string, unknown>> {
    return this.store.listEnvironments().map((row) => ({
      ...row,
      auth: JSON.parse(String(row.auth_json ?? "{}")),
    }));
  }

  createAccount(input: unknown): { id: string } {
    const parsed = parseAccount(input);
    if (!this.store.environment(parsed.environmentId)) throw new Error("目标环境不存在");
    return { id: this.store.createAccount(parsed) };
  }

  async saveAccountPassword(accountId: string, password: string): Promise<void> {
    if (!this.store.account(accountId)) throw new Error("账号不存在");
    await this.secrets.setAccountPassword(accountId, password);
  }

  listAccounts(environmentId?: string): Array<Record<string, unknown>> {
    return this.store.listAccounts(environmentId).map((row) => ({
      ...row,
      hasPassword: this.secrets.hasAccountPassword(String(row.id)),
    }));
  }

  // ---------- 任务状态写入辅助 ----------

  requireTask(taskId: string) {
    const task = this.store.task(taskId);
    if (!task) throw new Error("任务不存在");
    return task;
  }

  setStage(taskId: string, stage: string, message: string, nextAction: string): void {
    const updates: Parameters<Store["updateTask"]>[1] = { stage, message, next_action: nextAction };
    const task = this.store.task(taskId);
    if (task && ["waiting_human", "paused", "cancelling", "interrupted", "queued"].includes(task.status)) {
      updates.status = "running";
    }
    this.store.updateTask(taskId, updates);
    this.store.addEvent(taskId, "info", stage, message);
    this.notify();
  }

  plannerDeps(taskId: string, credentials: ModelCredentials): PlannerDeps {
    return {
      credentials,
      recordCall: (input) => {
        this.store.recordModelCall({ taskId, model: credentials.settings.model, ...input });
        this.notify();
      },
    };
  }

  budgetExceeded(taskId: string, budget: Budget): string {
    const task = this.store.task(taskId)!;
    if (task.model_calls >= budget.maxModelCalls) return `模型调用预算耗尽（${budget.maxModelCalls} 次）`;
    if (task.attempt_count >= budget.maxAttempts) return `执行次数预算耗尽（${budget.maxAttempts} 次）`;
    if (task.repair_count >= budget.maxRepairs) return `修复预算耗尽（${budget.maxRepairs} 次）`;
    if (task.started_at && Date.now() - task.started_at > budget.maxWallClockMs) {
      return `时间预算耗尽（${Math.round(budget.maxWallClockMs / 60_000)} 分钟）`;
    }
    return "";
  }

  controlState(taskId: string): { pause: boolean; cancel: boolean } {
    const task = this.store.task(taskId);
    return { pause: Boolean(task?.pause_requested), cancel: Boolean(task?.cancel_requested) };
  }

  /** 把 pause_requested / cancel_requested 落到最终状态；只由控制器在阶段边界调用。 */
  applyControl(taskId: string): void {
    const task = this.store.task(taskId);
    if (!task) return;
    if (task.cancel_requested) {
      this.store.updateTask(taskId, {
        status: "cancelled",
        message: "任务已取消",
        stop_reason: "用户取消",
        finished_at: Date.now(),
        cancel_requested: 0,
        pause_requested: 0,
      });
      this.store.addEvent(taskId, "warn", "control", "任务已取消");
    } else if (task.pause_requested) {
      this.store.updateTask(taskId, {
        status: "paused",
        message: "已暂停，等待继续",
        next_action: "resume",
      });
      this.store.addEvent(taskId, "info", "control", "任务已暂停，停止调度新步骤");
    }
    this.notify();
  }

  // ---------- 查询投影 ----------

  detail(taskId: string): Record<string, unknown> {
    const task = this.requireTask(taskId);
    const plan = this.store.latestPlan(taskId);
    const attempts = this.store.listAttempts(taskId);
    const pending = this.store.pendingInteractions(taskId);
    const budget = JSON.parse(task.budget_json) as Budget;
    const snapshot = JSON.parse(task.snapshot_json) as {
      environment: { name: string; baseUrl: string };
      account: { username: string } | null;
      materials: Array<{ name: string; kind: string; hash: string }>;
      task: { appVersion: string; codeCommit: string; executors: string[] };
    };
    return {
      task: {
        id: task.id,
        title: task.title,
        goal: task.goal,
        mode: task.mode,
        status: task.status,
        stage: task.stage,
        stageLabel: STAGE_LABEL[task.stage] ?? task.stage,
        message: task.message,
        nextAction: task.next_action,
        stopReason: task.stop_reason,
        snapshotHash: task.snapshot_hash,
        snapshot,
        budget,
        usage: { modelCalls: task.model_calls, attempts: task.attempt_count, repairs: task.repair_count },
        createdAt: task.created_at,
        startedAt: task.started_at,
        finishedAt: task.finished_at,
        pauseRequested: Boolean(task.pause_requested),
        cancelRequested: Boolean(task.cancel_requested),
      },
      plan: plan
        ? {
            revision: plan.revision,
            coverage: this.store.listCoverage(plan.id).map((row) => ({
              id: row.coverage_id,
              statement: row.statement,
              ruleKeys: JSON.parse(row.rule_keys_json),
            })),
            cases: this.store.listCases(taskId, plan.id).map((row) => {
              const asset = this.store.latestAsset(taskId, row.case_key);
              const caseAttempts = attempts.filter((attempt) => attempt.case_key === row.case_key);
              return {
                caseKey: row.case_key,
                title: row.title,
                type: row.type,
                ruleKeys: JSON.parse(row.rule_keys_json),
                execability: row.execability,
                blockedReason: row.blocked_reason,
                asset: asset ? { id: asset.id, revision: asset.revision, runs: asset.run_count } : null,
                attempts: caseAttempts.map((attempt) => ({
                  id: attempt.id,
                  attemptNo: attempt.attempt_no,
                  status: attempt.status,
                  conclusion: attempt.conclusion,
                  assetRevision: attempt.asset_revision,
                  failureReason: attempt.failure_reason,
                  resumedFrom: attempt.resumed_from_attempt_id,
                  startedAt: attempt.started_at,
                  finishedAt: attempt.finished_at,
                  steps: this.store.listSteps(attempt.id).map((step) => ({
                    index: step.step_index,
                    stepId: step.step_id,
                    action: step.action,
                    status: step.status,
                    error: step.error,
                    request: step.request_summary,
                    response: step.response_summary,
                    assertions: JSON.parse(String(step.assertions_json ?? "[]")),
                    evidenceIds: JSON.parse(String(step.evidence_ids_json ?? "[]")),
                  })),
                })),
              };
            }),
          }
        : null,
      rules: this.store.listRules(taskId),
      events: this.store.listEvents(taskId, 0, 60).reverse(),
      interactions: pending,
      resources: this.store.listResources(taskId),
      outbox: this.store.listOutbox(taskId),
      repairs: this.store.listRepairs(taskId),
      diagnoses: this.store.listDiagnoses(taskId),
      evidence: this.store.listEvidence(taskId),
    };
  }

  listTasks(limit = 50): Array<Record<string, unknown>> {
    return this.store.listTasks(limit).map((task) => {
      const attempts = this.store.listAttempts(task.id);
      return {
        id: task.id,
        title: task.title,
        status: task.status,
        stage: task.stage,
        mode: task.mode,
        message: task.message,
        createdAt: task.created_at,
        updatedAt: task.updated_at,
        attempts: attempts.length,
        failedAttempts: attempts.filter((attempt) => attempt.status === "failed").length,
      };
    });
  }

  report(taskId: string): { json: unknown; htmlPath: string | null } {
    const row = this.store.latestReport(taskId);
    if (!row) throw new Error("报告尚未生成");
    return { json: JSON.parse(row.json), htmlPath: row.html_path };
  }

  evidenceFile(evidenceId: string): { path: string; kind: string } {
    const row = this.store.evidence(evidenceId);
    if (!row || !row.path) throw new Error("证据不存在或无文件");
    return { path: String(row.path), kind: String(row.kind) };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(): void {
    for (const listener of this.listeners) listener();
  }

  close(): void {
    this.store.close();
  }
}
