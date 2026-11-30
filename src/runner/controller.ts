/**
 * 任务控制器：runner 的唯一边界与任务生命周期的唯一所有者。
 *
 * 职责分工：
 * - 本文件：任务领取（租约）、阶段推进顺序、暂停/取消/恢复、人工交互入口、最终状态。
 * - planning.ts / execution.ts / cleanup.ts / reporting.ts：各阶段的具体工作，只通过 host 写库。
 * - runner-services.ts：设置、环境、账号与查询投影。
 *
 * 阶段顺序：intake → extract-rules → plan → review → assets → execute → reconcile → cleanup → report。
 * 中断恢复：进程重启后 markStaleRunningTasksInterrupted() 把无租约的 running 任务转 interrupted，
 * Worker 重新领取时从 tasks.stage 继续；已结束的用例不重复执行。
 */
import { loadMaterialFile, materialFromText, type LoadedMaterial } from "./materials.js";
import { RunnerReviewGate, type ResolveReviewAgent, type RunnerReviewReceipt } from "./codex-review.js";
import { transaction } from "./db.js";
import { CancelledError } from "./exec-context.js";
import { stageCleanup } from "./cleanup.js";
import { ExecutionStage } from "./execution.js";
import { PlanStage } from "./planning.js";
import { stageReport } from "./reporting.js";
import type { RunnerPaths, StageError } from "./runner-context.js";
import type { RunnerHost } from "./runner-host.js";
import { BudgetStop, STAGE_LABEL } from "./runner-context.js";
import { RunnerServices } from "./runner-services.js";
import { interactionAnswerSchema, taskInputSchema, type Budget, type TaskInput } from "./types.js";
import type { ModelCredentials } from "./model.js";
import type { PlannerDeps } from "./planner.js";

export type { RunnerPaths } from "./runner-context.js";

export class RunnerController implements RunnerHost {
  private workerTimer: ReturnType<typeof setInterval> | undefined;
  private readonly active = new Map<string, { abort: AbortController; promise: Promise<void> }>();
  private stopping = false;
  private readonly planStage: PlanStage;
  private readonly executionStage: ExecutionStage;

  readonly reviewGate: RunnerReviewGate;

  private constructor(readonly services: RunnerServices, resolveReviewAgent?: ResolveReviewAgent) {
    this.reviewGate = new RunnerReviewGate(services.store, resolveReviewAgent);
    this.planStage = new PlanStage(this);
    this.executionStage = new ExecutionStage(this);
  }

  static async open(options: { dataDir: string; workerId?: string; resolveReviewAgent?: ResolveReviewAgent }): Promise<RunnerController> {
    const services = await RunnerServices.open(options);
    return new RunnerController(services, options.resolveReviewAgent);
  }

  get store() {
    return this.services.store;
  }

  get paths(): RunnerPaths {
    return this.services.paths;
  }

  get secrets() {
    return this.services.secrets;
  }

  get workerId(): string {
    return this.services.workerId;
  }

  // ---------- RunnerHost ----------

  setStage(taskId: string, stage: string, message: string, nextAction: string): void {
    this.services.setStage(taskId, stage, message, nextAction);
  }

  notify(): void {
    this.services.notify();
  }

  plannerDeps(taskId: string, credentials: ModelCredentials): PlannerDeps {
    return this.services.plannerDeps(taskId, credentials);
  }

  budgetExceeded(taskId: string, budget: Budget): string {
    return this.services.budgetExceeded(taskId, budget);
  }

  controlState(taskId: string): { pause: boolean; cancel: boolean } {
    return this.services.controlState(taskId);
  }

  applyControl(taskId: string): void {
    this.services.applyControl(taskId);
  }

  // ---------- 设置 / 环境 / 账号（委托给 services） ----------

  getSettings() {
    return this.services.getSettings();
  }

  saveSettings(input: { model?: unknown; apiKey?: string | null; browserExecutable?: string }) {
    return this.services.saveSettings(input);
  }

  async credentials() {
    return this.services.credentials();
  }

  testModel(input?: { model?: unknown; apiKey?: string | null }) {
    return this.services.testModel(input);
  }

  createEnvironment(input: unknown): string {
    return this.services.createEnvironment(input);
  }

  listEnvironments(): Array<Record<string, unknown>> {
    return this.services.listEnvironments();
  }

  createAccount(input: unknown): { id: string } {
    return this.services.createAccount(input);
  }

  saveAccountPassword(accountId: string, password: string): Promise<void> {
    return this.services.saveAccountPassword(accountId, password);
  }

  listAccounts(environmentId?: string): Array<Record<string, unknown>> {
    return this.services.listAccounts(environmentId);
  }

  detail(taskId: string): Record<string, unknown> {
    return { ...this.services.detail(taskId), codexReview: this.reviewGate.current(taskId) };
  }

  async recordCodexReview(receipt: RunnerReviewReceipt): Promise<void> {
    await this.reviewGate.record(receipt);
    this.notify();
  }

  async confirmCodexReview(taskId: string, target: {requestId:string; planHash:string}): Promise<void> {
    await this.reviewGate.confirm(taskId, target);
    this.notify();
  }

  async renewCodexReview(taskId: string, target: {requestId:string; planHash:string}): Promise<void> {
    await this.reviewGate.renew(taskId, target);
    this.notify();
  }

  listTasks(limit = 50): Array<Record<string, unknown>> {
    return this.services.listTasks(limit);
  }

  report(taskId: string) {
    return this.services.report(taskId);
  }

  evidenceFile(evidenceId: string) {
    return this.services.evidenceFile(evidenceId);
  }

  subscribe(listener: () => void): () => void {
    return this.services.subscribe(listener);
  }

  close(): void {
    this.services.close();
  }

  // ---------- 任务创建 ----------

  async createTask(input: unknown): Promise<{ taskId: string }> {
    const parsed: TaskInput = taskInputSchema.parse(input);
    const environment = this.store.environment(parsed.environmentId);
    if (!environment) throw new Error("目标环境不存在");
    const account = parsed.accountId ? this.store.account(parsed.accountId) : undefined;
    if (parsed.accountId && !account) throw new Error("账号不存在");
    if (account && account.environment_id !== parsed.environmentId) throw new Error("账号不属于该目标环境");
    if (!parsed.materialPaths.length && !parsed.materialTexts.length) {
      throw new Error("至少提供一个需求材料文件或文本");
    }
    const materials: LoadedMaterial[] = [];
    for (const path of parsed.materialPaths) materials.push(await loadMaterialFile(path));
    for (const item of parsed.materialTexts) materials.push(materialFromText(item.name, item.content));

    // 快照不可变：任务创建后，环境、账号、材料哈希与预算都以此为准。
    const reviewBinding = parsed.reviewAgentId ? await this.reviewGate.bindingFor(parsed.reviewAgentId) : null;
    const snapshot = {
      ...(reviewBinding ? { reviewAgentId: parsed.reviewAgentId, reviewBinding } : {}),
      version: 1,
      createdAt: new Date().toISOString(),
      task: {
        title: parsed.title,
        goal: parsed.goal,
        mode: parsed.mode,
        executors: parsed.executors,
        allowedWrites: parsed.allowedWrites,
        cleanupMode: parsed.cleanupMode,
        appVersion: parsed.appVersion,
        codeCommit: parsed.codeCommit,
        targetAllowlist: parsed.targetAllowlist,
        reuseCaseKeys: parsed.reuseCaseKeys,
        reuseFromTaskId: parsed.reuseFromTaskId ?? null,
      },
      environment: {
        id: String(environment.id),
        name: String(environment.name),
        baseUrl: String(environment.base_url),
        apiBaseUrl: String(environment.api_base_url),
        appVersion: String(environment.app_version),
        platform: String(environment.platform ?? "web"),
        deviceId: String(environment.device_id ?? ""),
        miniProgramName: String(environment.mini_program_name ?? ""),
        entryMode: String(environment.entry_mode ?? "manual"),
        auth: JSON.parse(String(environment.auth_json ?? "{}")),
      },
      account: account ? { id: String(account.id), username: String(account.username), role: String(account.role) } : null,
      cleanupAccountId: parsed.cleanupAccountId ?? null,
      materials: materials.map((material) => ({
        name: material.name,
        kind: material.kind,
        hash: material.hash,
        sourcePath: material.sourcePath,
      })),
      budget: parsed.budget,
    };
    const snapshotHash = (await import("node:crypto")).createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
    const taskId = transaction(this.store.db, () => {
      const taskId = this.store.createTask({ taskInput: parsed, snapshot, snapshotHash, budget: parsed.budget });
      for (const material of materials) {
        this.store.addMaterial({
          taskId,
          name: material.name,
          kind: material.kind,
          hash: material.hash,
          contentText: material.contentText,
          sourcePath: material.sourcePath,
        });
      }
      return taskId;
    });
    this.notify();
    return { taskId };
  }

  // ---------- Worker 与租约 ----------

  startWorkerLoop(intervalMs = 800): void {
    if (this.workerTimer) return;
    this.stopping = false;
    this.workerTimer = setInterval(() => {
      if (this.stopping) return;
      void this.pickAndRun().catch(() => {});
    }, intervalMs);
    this.workerTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.workerTimer) {
      clearInterval(this.workerTimer);
      this.workerTimer = undefined;
    }
    for (const [taskId, entry] of this.active) {
      entry.abort.abort();
      this.store.addEvent(taskId, "warn", "shutdown", "进程关闭，当前尝试中断");
      this.store.releaseLease(taskId);
    }
    await Promise.allSettled([...this.active.values()].map((entry) => entry.promise));
    await this.cleanupAfterShutdown();
  }

  /** 关闭时把被中断的尝试标为 unknown，避免下次启动把它们当成成功或失败。 */
  private async cleanupAfterShutdown(): Promise<void> {
    for (const taskId of this.store.markStaleRunningTasksInterrupted()) {
      this.store.addEvent(taskId, "warn", "recovery", "关闭时发现未完成尝试，已标记待恢复");
    }
  }

  /** 领取可运行任务：queued 或 interrupted（恢复）。租约保证同一任务只有一个有效所有者。 */
  private async pickAndRun(): Promise<void> {
    if (this.stopping) return;
    const candidates = [...this.store.listRunnableTasks(), ...this.store.listInterruptedTasks()];
    for (const task of candidates) {
      if (this.active.has(task.id)) continue;
      if (!this.store.tryAcquireLease(task.id)) continue;
      const abort = new AbortController();
      const promise = this.runTask(task.id, abort.signal).finally(() => {
        this.active.delete(task.id);
        this.store.releaseLease(task.id);
      });
      this.active.set(task.id, { abort, promise });
      void promise;
      return;
    }
  }

  /** 供测试与 API 直接推进一次（不等待轮询）；仍走同一套租约与阶段逻辑。 */
  requireRunnableReviewTask(taskId: string): void {
    const task = this.services.requireTask(taskId);
    if (task.status === "paused" && task.stage === "reconcile") throw Object.assign(new Error("请点击继续后重新核对写入"), {status:409});
    if ((JSON.parse(task.input_json) as TaskInput).reviewAgentId && !["queued", "interrupted"].includes(task.status)) {
      throw Object.assign(new Error("当前审核任务不可启动，请使用任务详情的审核操作"), {status:409});
    }
  }

  async runTaskNow(taskId: string): Promise<void> {
    this.requireRunnableReviewTask(taskId);
    if (this.active.has(taskId)) return;
    if (!this.store.tryAcquireLease(taskId)) throw new Error("任务已被其他 Worker 持有");
    const abort = new AbortController();
    const promise = this.runTask(taskId, abort.signal).finally(() => {
      this.active.delete(taskId);
      this.store.releaseLease(taskId);
    });
    this.active.set(taskId, { abort, promise });
    await promise;
  }

  private heartbeat(taskId: string): () => void {
    const timer = setInterval(() => {
      if (!this.store.heartbeatLease(taskId)) this.active.get(taskId)?.abort.abort();
    }, 2000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  private async runTask(taskId: string, signal: AbortSignal): Promise<void> {
    const heartbeatStop = this.heartbeat(taskId);
    const task = this.store.task(taskId);
    if (!task) {
      heartbeatStop();
      return;
    }
    const budget = JSON.parse(task.budget_json) as Budget;
    try {
      const started = transaction(this.store.db, () => {
        const current = this.store.task(taskId)!;
        const reviewed = Boolean((JSON.parse(current.input_json) as TaskInput).reviewAgentId);
        // 取消/等待审核可能发生在枚举候选与实际领取之间；已关闭的审核任务不能被旧 Worker 重新启动。
        if (current.status === "paused" && current.stage === "reconcile") return false;
        if (reviewed && (!["queued", "interrupted"].includes(current.status) || current.cancel_requested)) return false;
        this.store.updateTask(taskId, {
          status: "running",
          started_at: current.started_at ?? Date.now(),
          message: "任务开始执行",
          next_action: STAGE_LABEL.intake ?? "",
        });
        this.store.addEvent(taskId, "info", current.stage, "Worker 领取任务");
        return true;
      });
      if (!started) return;
      if (["intake", "extract-rules"].includes(task.stage)) {
        await this.planStage.stageUnderstand(taskId, signal, budget);
      }
      if (!this.stillRunning(taskId)) return;
      await this.planStage.stagePlan(taskId, signal, budget);
      if (!this.stillRunning(taskId)) return;
      if (!(await this.reviewGate.admit(taskId))) return;
      await this.executionStage.stageExecute(taskId, signal, budget);
      if (!this.stillRunning(taskId)) return;
      await stageCleanup(this, taskId);
      // 清理期间可能收到取消：此时出报告要把取消事实写进去，所以先落状态再出报告。
      if (!this.stillRunning(taskId)) return;
      // 必须先落最终状态再出报告：报告读取 tasks.status，若先出报告会把 running 写进结论。
      if (!this.finishTask(taskId)) return;
      await stageReport(this, taskId, signal);
    } catch (error) {
      await this.handleFailure(taskId, error);
    } finally {
      heartbeatStop();
      this.notify();
    }
  }

  /**
   * 阶段之间唯一的推进判据：只有任务仍处于 running 才允许进入下一阶段。
   * 等待人工、暂停、取消、预算停止都会在这里终止本次调度，避免把中间状态写成最终报告。
   */
  private stillRunning(taskId: string): boolean {
    const task = this.store.task(taskId);
    if (!task) return false;
    if (task.cancel_requested || task.pause_requested) return false;
    return task.status === "running";
  }


  // ---------- 控制 ----------

  async pauseTask(taskId: string): Promise<void> {
    const task = this.services.requireTask(taskId);
    if (["completed", "cancelled", "failed", "engine_error", "stopped_budget"].includes(task.status)) {
      throw new Error(`任务已结束（${task.status}），无法暂停`);
    }
    if (task.status === "waiting_review") throw Object.assign(new Error("等待审核的任务已经暂停执行"), {status:409});
    this.store.updateTask(taskId, { pause_requested: 1, message: "收到暂停请求，将在当前步骤结束后暂停" });
    this.store.addEvent(taskId, "info", "control", "收到暂停请求");
    this.notify();
  }

  async cancelTask(taskId: string): Promise<void> {
    const task = this.services.requireTask(taskId);
    if (["completed", "cancelled", "failed", "engine_error", "stopped_budget"].includes(task.status)) {
      throw new Error(`任务已结束（${task.status}），无法取消`);
    }
    transaction(this.store.db, () => {
      this.reviewGate.cancel(taskId);
      this.store.updateTask(taskId, { cancel_requested: 1, status: "cancelling", message: "收到取消请求，正在停止在途操作" });
      this.store.addEvent(taskId, "warn", "control", "收到取消请求");
    });
    this.notify();
    const entry = this.active.get(taskId);
    if (!entry) {
      // 没有在本实例运行（排队中/等待人工/暂停）：直接落最终状态，不让用户看到悬空的 cancelling。
      this.applyControl(taskId);
      this.store.releaseLease(taskId);
      return;
    }
    entry.abort.abort();
    // 在途执行会自行收尾；给它一个有限窗口，仍未收敛就强制落状态，避免 cancelling 悬挂。
    const settled = await Promise.race([
      entry.promise.then(() => true).catch(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        timer.unref?.();
      }),
    ]);
    if (!settled) {
      this.applyControl(taskId);
      this.store.releaseLease(taskId);
      this.store.addEvent(taskId, "warn", "control", "取消等待超时，已按最终状态收口");
    }
  }

  async resumeTask(taskId: string): Promise<void> {
    const task = this.services.requireTask(taskId);
    if (!["paused", "waiting_human", "interrupted", "stopped_budget", "cancelled"].includes(task.status)) {
      throw new Error(`当前状态（${task.status}）不需要恢复`);
    }
    const pending = this.store.pendingInteractions(taskId);
    if (task.status === "waiting_human" && pending.length) throw new Error("仍有未处理的人工交互，请先处理");
    this.store.updateTask(taskId, {
      status: "queued",
      pause_requested: 0,
      cancel_requested: 0,
      message: "等待 Worker 继续执行",
      next_action: "worker-pickup",
      stop_reason: "",
    });
    this.store.addEvent(taskId, "info", "control", "用户请求继续执行");
    this.notify();
  }

  async answerInteraction(interactionId: string, input: unknown): Promise<{ ok: boolean; message: string }> {
    const parsed = interactionAnswerSchema.parse(input);
    const row = this.store.interaction(interactionId);
    if (!row) throw new Error("人工交互不存在");
    const attempt = this.store.attempt(String(row.attempt_id));
    if (!attempt || !["running", "unknown", "waiting_human"].includes(attempt.status)) {
      // 过期交互必须拒绝：它绑定的是已结束的尝试，不能应用到新的执行上下文。
      this.store.expireInteractionsForAttempt(String(row.attempt_id));
      return { ok: false, message: "该交互绑定的执行已结束，请使用当前任务的待处理入口" };
    }
    if (Number(row.expires_at) <= Date.now()) return { ok: false, message: "该交互已过期" };
    const result = this.store.answerInteraction(interactionId, {
      answer: parsed.answer,
      approve: parsed.approve,
      note: parsed.note,
    });
    if (!result.ok) return { ok: false, message: result.reason ?? "交互无法接受" };
    const task = this.store.task(String(row.task_id))!;
    const remaining = this.store.pendingInteractions(task.id);
    // 人工处理完成后自动回到队列：单一入口的要求是「处理后继续执行」，不需要用户再点继续。
    // 若仍有其它待处理交互则维持等待；任务已被取消/结束时保持原状态。
    const terminal = ["cancelled", "completed", "failed", "engine_error", "stopped_budget"].includes(task.status);
    if (remaining.length || terminal) {
      this.store.updateTask(task.id, {
        status: remaining.length ? "waiting_human" : task.status,
        message: remaining.length ? "还有未处理的人工交互" : task.message,
        next_action: remaining.length ? "interaction" : task.next_action,
      });
    } else {
      this.store.updateTask(task.id, {
        status: "queued",
        message: "人工处理完成，等待 Worker 继续",
        next_action: "worker-pickup",
      });
    }
    // 同一用例同一变量只保留最新答案：恢复执行时直接复用，避免重复打扰。
    // 必须重读：上面的 row 是答复前的快照，answer_json 仍为空。
    const answeredRow = this.store.interaction(interactionId);
    const variable = String(answeredRow?.answer_variable ?? "");
    const parsedAnswer = JSON.parse(String(answeredRow?.answer_json ?? "{}")) as { answer?: string };
    const answerText = String(parsedAnswer.answer ?? "");
    if (variable && answerText) {
      this.store.saveHumanAnswer(task.id, String(attempt.case_key), variable, answerText, interactionId);
    }
    this.store.addEvent(task.id, "info", "execute", "收到人工处理结果", { interactionId });
    this.notify();
    return { ok: true, message: remaining.length ? "已记录，仍有待处理项" : "已记录，任务将继续执行" };
  }

  // ---------- 完成与失败 ----------

  private finishTask(taskId: string): boolean {
    const task = this.store.task(taskId);
    if (!task) return false;
    if (task.status === "cancelled" || task.status === "stopped_budget") {
      return false;
    }
    // 收尾闸门：只有「仍有待处理的人工交互」才阻止完成。attempt 停在 waiting_human 但交互
    // 已答复的情况表示「等待恢复」，Worker 会重新进入该用例，不应把任务永久钉在等待状态。
    const pending = this.store.pendingInteractions(taskId);
    if (pending.length) {
      this.store.updateTask(taskId, {
        status: "waiting_human",
        stage: "execute",
        message: "仍有等待人工处理的用例，任务未完成",
        next_action: "interaction",
      });
      this.store.addEvent(taskId, "warn", "execute", "任务拒绝收尾：存在人工等待");
      return false;
    }
    this.store.updateTask(taskId, {
      status: "completed",
      stage: "done",
      message: "任务完成",
      next_action: "report",
      finished_at: Date.now(),
      pause_requested: 0,
      cancel_requested: 0,
    });
    this.store.addEvent(taskId, "info", "done", "任务完成");
    this.notify();
    return true;
  }

  private async handleFailure(taskId: string, error: unknown): Promise<void> {
    if (error instanceof CancelledError) {
      this.applyControl(taskId);
      await stageCleanup(this, taskId).catch(() => {});
      return;
    }
    if (error instanceof BudgetStop) {
      // 预算停止是「正常终止」的一种：仍要清理已创建资源并出报告，
      // 让用户看到已执行的结论与未执行的范围，而不是只留一条错误消息。
      this.store.updateTask(taskId, {
        status: "stopped_budget",
        message: error.message,
        stop_reason: error.message,
      });
      this.store.addEvent(taskId, "warn", "budget", error.message);
      await stageCleanup(this, taskId).catch(() => {});
      await stageReport(this, taskId, new AbortController().signal).catch(() => {});
      this.store.updateTask(taskId, { finished_at: Date.now() });
      return;
    }
    // 引擎错误与阶段错误分开记录，但都保留当前尝试与部分证据。
    if (isStageError(error)) {
      this.store.updateTask(taskId, {
        status: "engine_error",
        stage: error.stage,
        message: error.message,
        stop_reason: error.message,
        finished_at: Date.now(),
      });
      this.store.addEvent(taskId, "error", error.stage, error.message);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    this.store.updateTask(taskId, {
      status: "engine_error",
      message,
      stop_reason: message,
      finished_at: Date.now(),
    });
    this.store.addEvent(taskId, "error", this.store.task(taskId)?.stage ?? "unknown", `引擎错误：${message}`);
  }
}

function isStageError(error: unknown): error is StageError {
  return Boolean(error && typeof error === "object" && "stage" in error && error instanceof Error);
}

// 供 HTTP 层复用的解析函数（环境与账号的输入校验在 runner-context 中实现）。
export { parseAccount, parseEnvironment, runnerPaths } from "./runner-context.js";
