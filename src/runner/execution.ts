/**
 * 执行阶段：用例调度、单次尝试、失败诊断与定位修复。
 *
 * 所有权：本文件只「按已授权范围执行并回报」。任务生命周期、暂停/取消、预算终止由控制器决定，
 * 证据与步骤写入通过 host.services 的 Store 完成，保证只有一条证据链。
 *
 * 可恢复性：每个用例单独建 attempt；写入未知时先对账再决定恢复点（见 cleanup.ts）。
 */
import { createHash } from "node:crypto";
import { EvidenceWriter } from "./evidence.js";
import { diagnoseFailure, proposeLocator } from "./planner.js";
import { AttemptExecutor } from "./execute.js";
import { CancelledError, HumanWait, type AssertionResult, type ExecutionContext } from "./exec-context.js";
import { resolveBrowserExecutable } from "./exec-ui.js";
import { createMobileController } from "./mobile-factory.js";
import { acquireDeviceLease, heartbeatDeviceLease, releaseDeviceLease } from "./mobile-lock.js";
import { formatPreflight, preflightMobileEnvironment } from "./mobile-preflight.js";
import type { MobileController } from "./mobile-types.js";
import { cleanupCase, reconcileOutbox, recoveredProgress, recordWrite, UnknownWrite, unobservedWriteAssertions } from "./cleanup.js";
import type { ModelCredentials } from "./model.js";
import type { RunnerHost } from "./runner-host.js";
import { assertAllowedTargets, BudgetStop, StageError } from "./runner-context.js";
import type { Budget, TaskInput, TestCase } from "./types.js";

/** 单用例自动重试上限：仅针对资产/环境类可重试失败，业务断言失败不重试。 */
const MAX_RETRIES_PER_CASE = 2;

export class ExecutionStage {
  constructor(readonly host: RunnerHost) {}

  async stageExecute(taskId: string, signal: AbortSignal, budget: Budget): Promise<void> {
    const task = this.host.store.task(taskId)!;
    const input = JSON.parse(task.input_json) as TaskInput;
    const snapshot = JSON.parse(task.snapshot_json) as {
      environment: {
        id: string;
        baseUrl: string;
        apiBaseUrl: string;
        auth: Record<string, unknown>;
        platform?: string;
        deviceId?: string;
        miniProgramName?: string;
        entryMode?: string;
      };
      account: { id: string; username: string; role: string } | null;
    };
    const settings = await this.host.services.readSettingsFile();
    const browserExecutable = (() => {
      if (!input.executors.includes("ui")) return "";
      try {
        return resolveBrowserExecutable(settings.browserExecutable);
      } catch (error) {
        throw new StageError("execute", error instanceof Error ? error.message : "浏览器不可用");
      }
    })();
    const account = snapshot.account
      ? {
          id: snapshot.account.id,
          username: snapshot.account.username,
          role: snapshot.account.role,
          password: this.host.secrets.accountPassword(snapshot.account.id),
        }
      : null;
    const environment = {
      id: snapshot.environment.id,
      baseUrl: snapshot.environment.baseUrl,
      apiBaseUrl: snapshot.environment.apiBaseUrl,
      platform: snapshot.environment.platform ?? "web",
      deviceId: snapshot.environment.deviceId ?? "",
      miniProgramName: snapshot.environment.miniProgramName ?? "",
      entryMode: snapshot.environment.entryMode ?? "manual",
      auth: snapshot.environment.auth as ExecutionContext["environment"]["auth"],
    };

    if (input.executors.includes("mobile")) {
      const preflight = await preflightMobileEnvironment();
      this.host.store.addEvent(taskId, "info", "execute", formatPreflight(preflight));
      const platform = environment.platform === "ios" ? "ios" : environment.platform === "android" ? "android" : "";
      if (!platform) {
        throw new StageError("execute", "手机任务的环境需要标明 platform 为 android 或 ios，并填写 deviceId");
      }
      const needed = platform === "android" ? ["adb"] : ["xcodebuild", "appium", "xcrun"];
      const missing = preflight.tools.filter((item) => needed.includes(item.name) && !item.ok);
      const devices = preflight.devices.filter((item) => item.platform === platform);
      const connected = devices.find((item) => item.deviceId === environment.deviceId && item.ready);
      if (missing.length || !connected) {
        const reasons = [
          ...missing.map((item) => `${item.name}：${item.detail}`),
          connected ? "" : environment.deviceId ? `未找到已连接设备 ${environment.deviceId}` : "环境未指定 deviceId，或本机没有已连接的对应真机",
        ].filter(Boolean);
        throw new StageError("execute", `真机环境未就绪，未安装缺失工具，也未开始验收。${reasons.join("；")}`);
      }
    }

    this.host.setStage(taskId, "execute", "正在执行用例", "execute");
    const run = this.host.store.createRun(taskId, this.host.store.listAttempts(taskId).length ? "resume" : "initial");
    const evidence = new EvidenceWriter(this.host.paths.evidenceRoot, taskId);
    const cases = this.host.store.listCases(taskId);
    try {
      await reconcileOutbox(this.host, taskId, environment, account, evidence);
      for (const testCase of cases) {
        if (signal.aborted) throw new CancelledError();
        const control = this.host.controlState(taskId);
        if (control.cancel || control.pause) {
          this.host.store.finishRun(run.id, control.cancel ? "cancelled" : "paused");
          this.host.applyControl(taskId);
          return;
        }
        const exceeded = this.host.budgetExceeded(taskId, budget);
        if (exceeded) throw new BudgetStop(exceeded);
        if (testCase.execability !== "executable") {
          this.host.store.addEvent(taskId, "warn", "execute", `用例 ${testCase.case_key} 阻塞：${testCase.blocked_reason}`);
          continue;
        }
        // 已结束的不重复执行；但「等待人工」与「结果未知」的用例必须重入，否则永远停在那里。
        const latest = this.host.store.latestAttemptForCase(taskId, testCase.case_key);
        const revisedFailure = input.reviewAgentId && latest?.status === "failed"
          && latest.asset_id !== this.host.store.latestAsset(taskId, testCase.case_key)?.id;
        if (latest && ["passed", "failed", "blocked", "cancelled"].includes(latest.status) && !revisedFailure) continue;
        // 资产/环境类失败允许有限重试：导航竞态、临时网络抖动等不应直接把用例判成失败。
        // 业务断言失败不重试（重试也只会得到同样结论，且会污染证据）。
        for (let retry = 0; ; retry++) {
          if (signal.aborted) throw new CancelledError();
          if (input.reviewAgentId && !(await this.host.reviewGate.admit(taskId))) {
            this.host.store.finishRun(run.id, "paused", "执行资产或任务授权已变化");
            return;
          }
          await this.runCase({
            taskId,
            runId: run.id,
            testCase,
            environment,
            account,
            browserExecutable,
            signal,
            budget,
            evidence,
          });
          if (this.host.store.task(taskId)?.cancel_requested) {
            this.host.store.finishRun(run.id, "cancelled");
            this.host.applyControl(taskId);
            return;
          }
          const latest = this.host.store.latestAttemptForCase(taskId, testCase.case_key);
          if (latest?.status === "unknown") {
            await reconcileOutbox(this.host, taskId, environment, account, evidence);
            const exceeded = this.host.budgetExceeded(taskId, budget);
            if (exceeded) throw new BudgetStop(exceeded);
            continue;
          }
          if (!latest || latest.conclusion !== "failed") break;
          const diagnosis = this.host.store
            .listDiagnoses(taskId)
            .filter((row) => row.attempt_id === latest.id)
            .at(-1);
          const retryable = diagnosis?.category === "asset" || diagnosis?.category === "environment";
          // 重试属于「执行次数」预算，不占用修复预算：修复预算留给资产修订与定位修复。
          const attemptsLeft = budget.maxAttempts - (this.host.store.task(taskId)?.attempt_count ?? 0);
          if (!retryable || retry >= MAX_RETRIES_PER_CASE || attemptsLeft <= 0) break;
          const priorWrite = this.host.store.listOutbox(taskId).some(row =>
            row.case_key === testCase.case_key && !["failed", "reconciled_not_applied"].includes(String(row.status)));
          if (priorWrite) break;
          this.host.store.addRepair({
            taskId,
            attemptId: latest.id,
            diagnosisId: diagnosis ? String(diagnosis.id) : null,
            kind: "retry",
            status: "applied",
            oldAssetId: latest.asset_id,
            newAssetId: null,
            detail: { category: diagnosis?.category, reason: "有限重试（不占修复预算）" },
            countAgainstBudget: false,
          });
          this.host.store.addEvent(taskId, "info", "execute", `用例 ${testCase.case_key} 按修复预算重试一次`, {
            category: diagnosis?.category,
          });
        }
      }
      // 有未答复的人工交互时不得继续收尾：任务保持 waiting_human，等答案到达后重入该用例。
      // 已答复但尚未恢复的尝试不算阻塞，Worker 下一次调度会重入它们。
      const pendingInteractions = this.host.store.pendingInteractions(taskId);
      const waiting = this.host.store
        .listAttempts(taskId)
        .filter(
          (attempt) =>
            attempt.status === "waiting_human" &&
            pendingInteractions.some((row) => row.attempt_id === attempt.id),
        );
      if (waiting.length) {
        this.host.store.finishRun(run.id, "paused", "等待人工处理");
        this.host.store.updateTask(taskId, {
          status: "waiting_human",
          stage: "execute",
          message: `等待人工处理（${waiting.length} 个用例）`,
          next_action: "interaction",
        });
        this.host.store.addEvent(taskId, "warn", "execute", "调度暂停：存在等待人工的用例");
        return;
      }
      // 所有用例结束后：核对未知写入，再进入清理与报告。
      await reconcileOutbox(this.host, taskId, environment, account, evidence);
      this.host.store.finishRun(run.id, "completed");
    } catch (error) {
      if (error instanceof UnknownWrite) {
        const control = this.host.controlState(taskId);
        this.host.store.finishRun(run.id, control.cancel ? "cancelled" : "paused", error.message);
        if (control.cancel) this.host.applyControl(taskId);
        else {
          this.host.store.updateTask(taskId, { status: "paused", stage: "reconcile", message: error.message, next_action: "resume" });
          this.host.store.addEvent(taskId, "warn", "reconcile", error.message);
        }
        return;
      }
      if (error instanceof BudgetStop) {
        // 只记录运行事实，然后向上抛出：清理与报告由控制器统一收口。
        // 若在此吞掉，任务会停在 stopped_budget 而没有报告，用户看不到已执行结论与剩余范围。
        this.host.store.finishRun(run.id, "stopped_budget", error.message);
        throw error;
      }
      if (error instanceof CancelledError) {
        this.host.store.finishRun(run.id, "cancelled");
        // 取消也要收口：清理按策略执行，报告记录「取消 + 在途结果」。
        this.host.applyControl(taskId);
        return;
      }
      this.host.store.finishRun(run.id, "failed", error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async runCase(input: {
    taskId: string;
    runId: string;
    testCase: { case_key: string; case_json: string; title: string };
    environment: ExecutionContext["environment"];
    account: ExecutionContext["account"];
    browserExecutable: string;
    signal: AbortSignal;
    budget: Budget;
    evidence: EvidenceWriter;
  }): Promise<void> {
    const task = this.host.store.task(input.taskId)!;
    const inputJson = JSON.parse(task.input_json) as TaskInput;
    const asset = this.host.store.latestAsset(input.taskId, input.testCase.case_key);
    if (!asset) {
      this.host.store.addEvent(input.taskId, "warn", "execute", `用例 ${input.testCase.case_key} 没有执行资产`);
      return;
    }
    this.host.store.incrementAssetRun(asset.id);
    const testCase = JSON.parse(asset.dsl_json) as TestCase;

    // 恢复分两种：
    // 1) 人工等待中：沿用同一尝试，从同一步骤继续（交互绑定不失效）。
    // 2) 上次结果未知（进程中断/写入超时）：先对账，再以新尝试从对账后的起点继续。
    const previous = this.host.store.latestAttemptForCase(input.taskId, input.testCase.case_key);
    const waiting = previous?.status === "waiting_human" ? previous : undefined;
    const interruptedUnknown = previous?.status === "unknown";
    const progress = interruptedUnknown ? recoveredProgress(this.host, previous, testCase, asset.id) : undefined;
    const resumeStepIndex = progress?.index ?? waiting?.resume_step_index ?? 0;
    const attemptId = waiting
      ? (this.host.store.resumeAttempt(waiting.id), waiting.id)
      : this.host.store.createAttempt({
          taskId: input.taskId,
          runId: input.runId,
          caseKey: input.testCase.case_key,
          assetId: asset.id,
          assetRevision: asset.revision,
          resumedFrom: interruptedUnknown ? previous?.id : null,
          resumeStepIndex,
          initialVars: progress?.vars,
        });

    // 用例 data 既是设计输入也是运行时变量来源：同时按原名与 data.* 注入，
    // 与资产编译阶段的校验口径保持一致（否则校验通过、执行时报「未定义」）。
    const dataVars: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(testCase.data ?? {})) {
      dataVars[key] = value;
      dataVars[`data.${key}`] = value;
    }
    const vars: Record<string, unknown> = {
      ...dataVars,
      "acct.username": input.account?.username ?? "",
      "acct.password": input.account?.password ?? "",
      "acct.role": input.account?.role ?? "",
      "env.baseUrl": input.environment.baseUrl,
      "env.apiBaseUrl": input.environment.apiBaseUrl,
      ...(progress?.vars ?? (previous ? JSON.parse(previous.vars_json) as Record<string, unknown> : {})),
    };

    const abort = new AbortController();
    const forwardAbort = () => abort.abort();
    input.signal.addEventListener("abort", forwardAbort, { once: true });

    const context: ExecutionContext = {
      taskId: input.taskId,
      attemptId,
      caseKey: input.testCase.case_key,
      environment: input.environment,
      account: input.account,
      vars,
      signal: abort.signal,
      evidence: input.evidence,
      recordEvidence: async (record) => {
        const evidenceId = this.host.store.addEvidence({
          taskId: input.taskId,
          attemptId,
          caseKey: input.testCase.case_key,
          stepIndex: record.stepIndex ?? null,
          kind: record.kind,
          path: record.path ?? null,
          summary: record.summary,
          content: record.content,
        });
        this.host.notify();
        return evidenceId;
      },
      onStep: (outcome) => {
        // 步骤事实落库：断言、证据 id、请求/响应摘要与错误都在这里固化。
        this.host.store.recordStep({
          taskId: input.taskId,
          attemptId,
          stepIndex: outcome.index,
          stepId: outcome.stepId,
          action: outcome.action,
          status: outcome.status,
          requestSummary: outcome.requestSummary,
          responseSummary: outcome.responseSummary,
          error: outcome.error,
          assertions: outcome.assertions,
          evidenceIds: outcome.evidenceIds,
          vars: outcome.vars,
        });
        this.host.notify();
      },
      requestHuman: async (request) => {
        // 人工接管后恢复：同一用例同一变量的答案已存在时直接复用（跨尝试、跨资产修订稳定），
        // 不再重复打扰用户，也不会因为步骤下标变化而取错答案。
        const variable = request.answerVariable;
        if (variable) {
          const saved = this.host.store.humanAnswer(input.taskId, input.testCase.case_key, variable);
          if (saved !== undefined) {
            context.vars[variable] = saved;
            return saved;
          }
        }
        const answered = this.host.store.takeAnsweredInteraction(attemptId, request.stepIndex);
        if (answered) {
          const payload = JSON.parse(answered.answer_json) as { answer?: string };
          return String(payload.answer ?? "");
        }
        const interactionId = this.host.store.createInteraction({
          taskId: input.taskId,
          attemptId,
          environmentId: input.environment.id,
          kind: request.kind,
          prompt: request.prompt,
          stepIndex: request.stepIndex,
          answerVariable: variable,
        });
        this.host.store.updateTask(input.taskId, {
          status: "waiting_human",
          stage: "execute",
          message: `等待人工处理：${request.prompt}`,
          next_action: "interaction",
        });
        this.host.store.addEvent(input.taskId, "warn", "execute", `等待人工处理（${request.kind}）`, { interactionId });
        this.host.notify();
        throw new HumanWait(interactionId, request.stepIndex, request.prompt);
      },
      onAssetCorrection: (info) => {
        // 资产纠偏必须留痕：报告里的修复记录与原失败证据一起证明结论可信。
        // 资产纠偏是确定性的取值位置修正，不占修复预算；改动仍完整留痕。
        this.host.store.addRepair({
          taskId: input.taskId,
          attemptId,
          diagnosisId: null,
          kind: info.kind,
          status: "applied",
          oldAssetId: asset.id,
          newAssetId: null,
          detail: info.detail,
          countAgainstBudget: false,
        });
        this.host.store.addEvent(input.taskId, "info", "execute", `资产纠偏：${info.kind}`, info.detail);
      },
      assertAllowedUrl: (url) => {
        assertAllowedTargets(url, inputJson.targetAllowlist, input.environment);
      },
      beginWrite: ({ step, stepIndex, method, url, intent, declaredKey }) => {
        if (!inputJson.allowedWrites) throw new Error("任务未授权业务写入");
        const idempotencyKey =
          declaredKey && declaredKey.trim()
            ? declaredKey.trim()
            : createHash("sha256")
                .update(`${input.taskId}:${input.testCase.case_key}:${step.id ?? stepIndex}:${url}`)
                .digest("hex")
                .slice(0, 32);
        this.host.store.createOutbox({
          taskId: input.taskId,
          attemptId,
          caseKey: input.testCase.case_key,
          stepIndex,
          stepId: step.id ?? `s${stepIndex + 1}`,
          intent,
          idempotencyKey,
          requestSummary: `${method} ${url}`,
          reconcile: (step as { write?: unknown }).write ?? {},
        });
        return { idempotencyKey };
      },
      finishWrite: ({ stepIndex, status, requestSummary, responseSummary, resourceId, note }) => {
        const open = this.host.store.openOutboxForStep(attemptId, stepIndex);
        if (!open) return;
        recordWrite(this.host, open, input.environment.id, status, requestSummary, responseSummary, resourceId, note ?? "", context.vars);
      },
    };

    let mobileController: MobileController | undefined;
    if (testCase.type === "mobile") {
      const platform = input.environment.platform === "ios" ? "ios" : "android";
      const deviceId = input.environment.deviceId ?? "";
      acquireDeviceLease(this.host.store, { platform, deviceId, taskId: input.taskId });
      heartbeatDeviceLease(this.host.store, platform, deviceId);
      mobileController = createMobileController({
        platform,
        deviceId,
        miniProgramName: input.environment.miniProgramName,
        entryMode: input.environment.entryMode === "auto" ? "auto" : "manual",
        evidenceDir: this.host.paths.evidenceRoot,
      });
    }

    const executor = new AttemptExecutor({
      store: this.host.store,
      context,
      testCase,
      resumeStepIndex,
      browserExecutable: input.browserExecutable,
      evidenceRoot: this.host.paths.evidenceRoot,
      mobileController,
      persistProgress: (stepIndex, currentVars) => {
        this.host.store.setAttemptResumePoint(attemptId, stepIndex, currentVars);
        if (testCase.type === "mobile" && input.environment.deviceId) {
          heartbeatDeviceLease(this.host.store, input.environment.platform === "ios" ? "ios" : "android", input.environment.deviceId);
        }
      },
      controlState: () => {
        const taskRow = this.host.store.task(input.taskId);
        return { pause: Boolean(taskRow?.pause_requested), cancel: Boolean(taskRow?.cancel_requested) };
      },
    });

    try {
      const result = await executor.run();
      if (result.status === "paused") {
        this.host.store.setAttemptResumePoint(attemptId, result.resumeStepIndex, result.vars);
        // 暂停是可恢复状态：尝试保持 running，等用户继续后从恢复点重入。
        this.host.store.updateTask(input.taskId, {
          status: "paused",
          stage: "execute",
          message: "已暂停，等待继续",
          next_action: "resume",
        });
        this.host.store.addEvent(input.taskId, "warn", "execute", `用例 ${input.testCase.case_key} 在步骤 ${result.resumeStepIndex} 前暂停`);
        this.host.notify();
        return;
      }
      const missing = result.status === "passed" ? unobservedWriteAssertions(this.host, attemptId, testCase) : [];
      if (missing.length) {
        result.conclusion = "unknown";
        result.failureReason = `续跑步骤已通过；原写入步骤 ${missing.join("、")} 的响应断言没有观测证据`;
      }
      this.host.store.finishAttempt(attemptId, result.status, result.conclusion, result.failureReason, result.vars);
      await this.afterAttempt({
        taskId: input.taskId,
        attemptId,
        testCase,
        conclusion: result.conclusion,
        failureReason: result.failureReason,
        evidence: input.evidence,
        environment: input.environment,
        account: input.account,
        signal: abort.signal,
        budget: input.budget,
        browserExecutable: input.browserExecutable,
      });
    } catch (error) {
      if (error instanceof HumanWait) {
        // 人工等待保留同一尝试：恢复后续跑同一步骤，交互绑定与步骤序号都不失效。
        this.host.store.markAttemptWaiting(attemptId, error.stepIndex, vars);
        this.host.store.updateTask(input.taskId, {
          status: "waiting_human",
          stage: "execute",
          message: `等待人工处理：${error.prompt}`,
          next_action: "interaction",
        });
        return;
      }
      if (error instanceof CancelledError) {
        this.host.store.finishAttempt(attemptId, "cancelled", "cancelled", "用户取消", vars);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.host.store.finishAttempt(attemptId, "failed", "failed", message, vars);
      this.host.store.addEvent(input.taskId, "error", "execute", `用例 ${input.testCase.case_key} 执行异常：${message}`);
    } finally {
      input.signal.removeEventListener("abort", forwardAbort);
      await executor.dispose({ downloadTrace: true });
      if (testCase.type === "mobile" && input.environment.deviceId) {
        const attempt = this.host.store.attempt(attemptId);
        // 人工等待或暂停时继续占用设备，避免被其他任务抢走；结束后再释放。
        const keep = attempt && ["running", "waiting_human"].includes(String(attempt.status));
        if (!keep) {
          releaseDeviceLease(
            this.host.store,
            input.environment.platform === "ios" ? "ios" : "android",
            input.environment.deviceId,
            input.taskId,
          );
        }
      }
      const stored = this.host.store.attempt(attemptId);
      if (stored && ["passed", "failed", "blocked", "cancelled"].includes(stored.status)) await cleanupCase(this.host, {
        taskId: input.taskId,
        attemptId,
        testCase,
        environment: input.environment,
        account: input.account,
        evidence: input.evidence,
        mode: inputJson.cleanupMode,
        conclusion: stored.conclusion,
      });
    }
  }

  async afterAttempt(input: {
    taskId: string;
    attemptId: string;
    testCase: { case_key: string; title: string };
    conclusion: string;
    failureReason: string;
    evidence: EvidenceWriter;
    environment: ExecutionContext["environment"];
    account: ExecutionContext["account"];
    signal: AbortSignal;
    budget: Budget;
    browserExecutable: string;
  }): Promise<void> {
    if (input.conclusion !== "failed") return;
    const store = this.host.store;
    const task = store.task(input.taskId)!;
    const steps = store.listSteps(input.attemptId);
    const failedStep = steps.find((step) => step.status === "failed");
    const assertions = failedStep
      ? (JSON.parse(String(failedStep.assertions_json ?? "[]")) as AssertionResult[])
      : [];
    const evidenceRows = store.listEvidence(input.taskId, input.attemptId);
    // 先做确定性分类：定位/等待类错误属于执行资产问题，与产品行为无关。
    // 不先交给模型判断，避免把「资产写错」误报成产品缺陷（这会直接污染报告结论）。
    const assetSignal = [
      /locator\.(waitFor|fill|click|selectOption|press)/i,
      /strict mode violation/i,
      /Element is not an? (input|select|textarea)/i,
      /Timeout \d+ms exceeded/i,
      /is interrupted by another navigation/i,
      /net::ERR_ABORTED/i,
      /未定义的执行变量/,
      /执行资产变量错误/,
      /响应提取失败/,
    ].find((pattern) => pattern.test(input.failureReason));
    const ruleTexts = store
      .listRules(input.taskId)
      .filter((rule) => rule.status === "confirmed")
      .map((rule) => `${rule.rule_key}: ${rule.text}`);
    const { credentials } = await this.host.services.credentials().catch(() => ({ credentials: null as unknown as ModelCredentials }));
    let diagnosisId: string | null = null;
    // 业务断言失败且带规则来源 → 结论确定：产品行为与规则不符，诊断为 product_defect。
    // 不再交给模型改判为 test_data：断言是需求的直接映射，改判会掩盖真实缺陷。
    const failedRuleAssertions = assertions.filter((item) => !item.passed && (item.rule_keys ?? []).length > 0);
    if (!assetSignal && failedRuleAssertions.length && failedRuleAssertions.every(item => item.ambiguousExtractAlias)) {
      diagnosisId = store.addDiagnosis({
        taskId: input.taskId, attemptId: input.attemptId, category: "undetermined", confidence: "low", undetermined: true,
        summary: "断言检查了响应中缺失的字段，该名称同时被用作其他字段的提取别名。请核对接口要求的字段路径。",
        evidence: failedRuleAssertions.map(item => item.ambiguousExtractAlias!),
      });
    }
    // 请求没走到目标场景（商品不存在等）时，断言失败反映的是测试数据问题，不是产品缺陷。
    // 只按「响应业务码 + 实际状态」判定，避免把真正的缺陷（如库存不足仍建单）改判掉。
    const responseSignals = store
      .listEvidence(input.taskId, input.attemptId)
      .map((row) => String(row.summary ?? ""))
      .join(" ");
    const reachedWrongScenario =
      /PRODUCT_NOT_FOUND/.test(JSON.stringify(store.listSteps(input.attemptId).map((step) => step.response_summary))) ||
      /PRODUCT_NOT_FOUND/.test(responseSignals);
    if (!diagnosisId && !assetSignal && reachedWrongScenario && failedRuleAssertions.length) {
      diagnosisId = store.addDiagnosis({
        taskId: input.taskId,
        attemptId: input.attemptId,
        category: "test_data",
        confidence: "medium",
        summary: `用例未进入目标业务场景（响应包含 PRODUCT_NOT_FOUND），断言结果不能作为产品结论：${input.failureReason.slice(0, 260)}`,
        evidence: ["响应业务码 PRODUCT_NOT_FOUND"],
        undetermined: false,
      });
      store.addEvent(input.taskId, "warn", "execute", "失败诊断：test_data（未进入目标场景）");
    }
    if (!diagnosisId && !assetSignal && failedRuleAssertions.length) {
      diagnosisId = store.addDiagnosis({
        taskId: input.taskId,
        attemptId: input.attemptId,
        category: "product_defect",
        confidence: "high",
        summary: `业务断言与规则不符（确定性判定）：${failedRuleAssertions
          .map((item) => `${item.name ?? item.target} 期望 ${JSON.stringify(item.expected)} 实际 ${JSON.stringify(item.actual)}`)
          .join("；")
          .slice(0, 400)}`,
        evidence: failedRuleAssertions.map((item) => `规则 ${item.rule_keys.join(",")} · ${item.detail ?? ""}`),
        undetermined: false,
      });
      store.addEvent(input.taskId, "warn", "execute", "失败诊断：product_defect（业务断言不符）", {
        assertions: failedRuleAssertions.length,
      });
    }
    if (!diagnosisId && assetSignal) {
      diagnosisId = store.addDiagnosis({
        taskId: input.taskId,
        attemptId: input.attemptId,
        category: "asset",
        confidence: "high",
        summary: `执行资产问题（确定性判定）：${input.failureReason.slice(0, 300)}`,
        evidence: [`匹配规则：${assetSignal.source}`],
        undetermined: false,
      });
      store.addEvent(input.taskId, "warn", "execute", "失败诊断：asset（确定性判定）", {
        pattern: assetSignal.source,
      });
    }
    if (assetSignal && task.repair_count < input.budget.maxRepairs) {
      await this.tryLocatorRepair({
        taskId: input.taskId,
        attemptId: input.attemptId,
        caseKey: input.testCase.case_key,
        diagnosisId,
        evidence: input.evidence,
        environment: input.environment,
        account: input.account,
        signal: input.signal,
        failedAssertions: assertions,
        browserExecutable: input.browserExecutable,
        budget: input.budget,
      });
      return;
    }
    if (!diagnosisId && credentials) {
      const deps = this.host.plannerDeps(input.taskId, credentials);
      const diagnosis = await diagnoseFailure(deps, {
        caseTitle: input.testCase.title,
        ruleTexts,
        failedSummary: input.failureReason || "断言失败",
        evidenceSummaries: evidenceRows.map((row) => `${row.kind}: ${row.summary}`),
        signal: input.signal,
      });
      if (diagnosis.ok) {
        diagnosisId = store.addDiagnosis({
          taskId: input.taskId,
          attemptId: input.attemptId,
          category: diagnosis.value.category,
          confidence: diagnosis.value.confidence,
          summary: diagnosis.value.summary,
          evidence: diagnosis.value.evidence,
          undetermined: diagnosis.value.undetermined,
        });
        store.addEvent(input.taskId, "warn", "execute", `失败诊断：${diagnosis.value.category}`, {
          summary: diagnosis.value.summary,
        });
        if (
          task.repair_count < input.budget.maxRepairs &&
          (diagnosis.value.repair_hint === "locator" || diagnosis.value.category === "asset")
        ) {
          await this.tryLocatorRepair({
            taskId: input.taskId,
            attemptId: input.attemptId,
            caseKey: input.testCase.case_key,
            diagnosisId,
            evidence: input.evidence,
            environment: input.environment,
            account: input.account,
            signal: input.signal,
            failedAssertions: assertions,
            browserExecutable: input.browserExecutable,
            budget: input.budget,
          });
        }
      } else {
        store.addDiagnosis({
          taskId: input.taskId,
          attemptId: input.attemptId,
          category: "undetermined",
          confidence: "low",
          summary: `诊断模型不可用：${diagnosis.error}`,
          evidence: evidenceRows.map((row) => String(row.summary)),
          undetermined: true,
        });
      }
    }
  }

  /** 定位修复：只替换失败步骤的定位器，生成新资产修订并复验；原失败与原证据保留。 */

  async tryLocatorRepair(input: {
    taskId: string;
    attemptId: string;
    caseKey: string;
    diagnosisId: string | null;
    evidence: EvidenceWriter;
    environment: ExecutionContext["environment"];
    account: ExecutionContext["account"];
    signal: AbortSignal;
    failedAssertions: AssertionResult[];
    browserExecutable: string;
    budget: Budget;
  }): Promise<void> {
    const store = this.host.store;
    const asset = store.latestAsset(input.taskId, input.caseKey);
    if (!asset) return;
    const testCase = JSON.parse(asset.dsl_json) as TestCase;
    const failedStepIndex = this.failedStepIndex(input.attemptId);
    if (failedStepIndex < 0) return;
    const failedStep = testCase.steps[failedStepIndex];
    if (!failedStep || !("locator" in failedStep) || !failedStep.locator) return;
    const pageSummary = String(store.listSteps(input.attemptId).at(-1)?.response_summary ?? "无页面摘要");
    const { credentials } = await this.host.services.credentials();
    const deps = this.host.plannerDeps(input.taskId, credentials);
    const proposal = await proposeLocator(deps, {
      stepSummary: JSON.stringify(failedStep).slice(0, 600),
      pageSummary: pageSummary.slice(0, 4000),
      signal: input.signal,
    });
    if (!proposal.ok || !proposal.value.locator) return;
    const repaired = structuredClone(testCase);
    const target = repaired.steps[failedStepIndex] as { locator?: unknown };
    target.locator = proposal.value.locator;
    // 资产修订号必须递增到「当前最大修订 + 1」：重试/二次修复可能带来并发或重复插入，
    // 直接用 asset.revision+1 会撞上唯一索引（task_id, case_key, revision）。
    const maxRevision = Number(
      (
        store.one<{ max: number }>(
          "SELECT coalesce(max(revision),0) AS max FROM assets WHERE task_id=? AND case_key=?",
          input.taskId,
          input.caseKey,
        ) ?? { max: 0 }
      ).max,
    );
    const revision = Math.max(asset.revision, maxRevision) + 1;
    let newAssetId: string;
    try {
      newAssetId = store.insertAsset({
        taskId: input.taskId,
        caseKey: input.caseKey,
        revision,
        dsl: repaired,
        source: "repair",
        note: `定位修复：${proposal.value.reason}`,
      });
    } catch (error) {
      // 极端并发下仍可能撞唯一索引：记录事件并放弃本次修复，不让整个任务变成引擎错误。
      store.addEvent(input.taskId, "warn", "execute", "资产修订写入冲突，跳过本次修复", {
        caseKey: input.caseKey,
        revision,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    store.supersedeAsset(asset.id, newAssetId);
    const repairId = store.addRepair({
      taskId: input.taskId,
      attemptId: input.attemptId,
      diagnosisId: input.diagnosisId,
      kind: "locator",
      status: "applied",
      oldAssetId: asset.id,
      newAssetId,
      detail: { oldLocator: failedStep.locator, newLocator: proposal.value.locator, reason: proposal.value.reason },
    });
    store.addEvent(input.taskId, "info", "execute", `定位修复生成资产 v${revision}`, {
      caseKey: input.caseKey,
      repairId,
    });
  }

  failedStepIndex(attemptId: string): number {
    const steps = this.host.store.listSteps(attemptId);
    const failed = steps.find((step) => step.status === "failed");
    return failed ? Number(failed.step_index) : -1;
  }

  // ---------- 对账 ----------
}
