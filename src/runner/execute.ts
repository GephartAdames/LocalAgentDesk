/**
 * 单次尝试执行引擎：把资产 DSL 逐步执行并产出可持久化结果。
 *
 * 与控制器的分工：本层不知道任务阶段、预算与报告；只负责「按步骤执行、在边界检查暂停/取消、
 * 需要人工时交给控制器等待」，每步结束都回调 onStep 让控制器写库并推进恢复点。
 *
 * 恢复点语义：resume_step_index = 下一个待执行步骤下标。写入步骤的结果未知时，控制器先对账，
 * 再由本层从该写入步骤之后（对账成功）或该步骤本身（对账确认未生效）继续。
 */
import { isDeepStrictEqual } from "node:util";
import type { Store } from "./store.js";
import type { AssertionResult, ExecutionContext, StepOutcome } from "./exec-context.js";
import { CancelledError, HumanWait, StepFailure } from "./exec-context.js";
import { evaluateApiAssertions, executeApiStep, lastApiHttp } from "./exec-api.js";
import { interpolateValue } from "./vars.js";
import { closeUiSession, executeUiStep, openUiSession, type UiSession } from "./exec-ui.js";
import {
  closeMobileSession,
  evaluateMobileAssertions,
  executeMobileStep,
  openMobileSession,
  pagesSeemCompatible,
  type MobileSession,
} from "./exec-mobile.js";
import type { MobileController, MobilePageState } from "./mobile-types.js";
import type { Assertion, TestCase } from "./types.js";

export interface AttemptResult {
  status: "passed" | "failed" | "blocked" | "cancelled" | "unknown" | "paused";
  conclusion: "passed" | "failed" | "blocked" | "cancelled" | "unknown" | "not_run";
  failureReason: string;
  vars: Record<string, unknown>;
  resumeStepIndex: number;
  evidenceIds: string[];
}

/**
 * 人工步骤（与执行器无关）：先看同一步骤是否已有答复，否则发起等待并抛 HumanWait。
 * 放在这里而不是各执行器内，是为了让 API 用例也能使用人工接管。
 */
async function executeHumanStep(
  context: ExecutionContext,
  step: { action: "human"; kind: string; prompt: string; answerVar: string; id?: string },
  index: number,
): Promise<StepOutcome> {
  // 人工提示里的变量（如验证码 hint）允许缺失：缺失时保留原样，避免因为提示文案
  // 引用了一个还没产生的变量而让整个用例失败。
  const prompt = step.prompt.replace(/\$\{([a-zA-Z0-9_.-]+)\}/g, (match, name: string) => {
    try {
      const value = interpolateValue(`\${${name}}`, context.vars);
      return typeof value === "string" ? value : JSON.stringify(value);
    } catch {
      return match;
    }
  });
  const answer = await context.requestHuman({
    kind: step.kind as never,
    prompt,
    stepIndex: index,
    answerVariable: step.answerVar,
  });
  context.vars[step.answerVar] = answer;
  return {
    index,
    stepId: step.id ?? `s${index + 1}`,
    action: "human",
    status: "passed",
    requestSummary: `human ${step.kind}`,
    responseSummary: `已收到人工输入（${answer.length} 字符）`,
    error: "",
    assertions: [],
    evidenceIds: [],
    vars: { [step.answerVar]: answer },
  };
}

function assertionCondition({ rule_keys: _rules, name, ...condition }: Assertion) {
  return condition.target === "header" ? { ...condition, name } : condition;
}

export class AttemptExecutor {
  private session: UiSession | null = null;
  private mobile: MobileSession | null = null;

  constructor(
    private readonly options: {
      store: Store;
      context: ExecutionContext;
      testCase: TestCase;
      resumeStepIndex: number;
      browserExecutable: string;
      evidenceRoot: string;
      mobileController?: MobileController;
      /** 每一步完成后回调：写库、推进恢复点。 */
      persistProgress(stepIndex: number, vars: Record<string, unknown>): void;
      /** 返回 true 表示已暂停或取消，需要停止调度。 */
      controlState(): { pause: boolean; cancel: boolean };
    },
  ) {}

  private get context(): ExecutionContext {
    return this.options.context;
  }

  private priorStaticAssertions(): Assertion[] {
    const { store, testCase, resumeStepIndex } = this.options;
    const checked: Assertion[] = [];
    if (!resumeStepIndex) return checked;
    const current = store.attempt(this.context.attemptId);
    for (let attempt = current; attempt && attempt.asset_id === current?.asset_id; attempt = attempt.resumed_from_attempt_id ? store.attempt(attempt.resumed_from_attempt_id) : undefined) {
      for (const row of store.listSteps(attempt.id)) {
        const index = Number(row.step_index);
        const step = testCase.steps[index];
        if (index >= resumeStepIndex || row.status !== "passed" || !step || !("assert" in step) || !step.assert?.length) continue;
        const results = JSON.parse(String(row.assertions_json)) as AssertionResult[];
        if (results.length === step.assert.length && results.every(item => item.passed)) {
          checked.push(...step.assert.filter(item => !JSON.stringify(item).includes("${")));
        }
      }
    }
    return checked;
  }

  private async ensureUiSession(): Promise<UiSession> {
    if (this.session) return this.session;
    this.session = await openUiSession({
      executable: this.options.browserExecutable,
      baseUrl: this.context.environment.baseUrl,
      evidenceRoot: this.options.evidenceRoot,
      taskId: this.context.taskId,
      attemptId: this.context.attemptId,
      context: this.context,
    });
    return this.session;
  }

  private async ensureMobileSession(): Promise<MobileSession> {
    if (this.mobile) return this.mobile;
    const controller = this.options.mobileController;
    if (!controller) throw new Error("手机执行器未注入控制器，无法操作真机");
    this.mobile = openMobileSession(controller);
    if (this.options.resumeStepIndex > 0) {
      const observation = await controller.observe();
      this.mobile.lastObservation = observation;
      const previous = this.context.vars["mobile.pageState"] as MobilePageState | undefined;
      const accountHint = this.context.account?.username;
      if (!pagesSeemCompatible(previous, observation, accountHint)) {
        await this.context.requestHuman({
          kind: "login",
          prompt: "设备重连后当前页面或账号与中断前不一致，请确认已回到预期页面和登录态后再继续",
          stepIndex: this.options.resumeStepIndex,
          answerVariable: "human.reconnect",
        });
      }
    }
    return this.mobile;
  }

  async run(): Promise<AttemptResult> {
    const { testCase, resumeStepIndex } = this.options;
    const checked = this.priorStaticAssertions();
    const evidenceIds: string[] = [];
    let lastOutcome: StepOutcome | null = null;
    const isUi = testCase.type === "ui";
    const isMobile = testCase.type === "mobile";

    try {
      if (isUi && resumeStepIndex < testCase.steps.length && testCase.steps[resumeStepIndex]?.action !== "http") {
        await this.ensureUiSession();
      }
      if (isMobile && resumeStepIndex < testCase.steps.length) {
        await this.ensureMobileSession();
      }
      for (let index = resumeStepIndex; index < testCase.steps.length; index++) {
        const control = this.options.controlState();
        if (control.cancel) throw new CancelledError();
        if (control.pause) {
          return {
            status: "paused",
            conclusion: "not_run",
            failureReason: "已暂停",
            vars: this.context.vars,
            resumeStepIndex: index,
            evidenceIds,
          };
        }
        const step = testCase.steps[index]!;
        // UI 用例允许混入 API 步骤（例如先用 API 登录拿 token，再验证页面）；API 用例也允许
        // human 步骤（验证码、审批）。两者共享变量与凭据，仍由同一次尝试、同一条证据链记录。
        const useApiStep = step.action === "http" || step.action === "human";
        let outcome: StepOutcome;
        try {
          outcome =
            step.action === "human"
              ? await executeHumanStep(this.context, step, index)
              : step.action === "http"
                ? await executeApiStep(this.context, step as never, index)
                : isMobile
                  ? await executeMobileStep(await this.ensureMobileSession(), this.context, step as never, index)
                  : isUi
                    ? await executeUiStep(await this.ensureUiSession(), this.context, step as never, index)
                    : await executeApiStep(this.context, step as never, index);
          // 页面自身可能在 goto 后继续跳转（例如 /orders → /login）：等待稳定，避免下一次
          // goto 与浏览器内部导航互相打断（真实观测到的 "interrupted by another navigation"）。
          if (isUi && !useApiStep && step.action === "click") {
            await this.session?.page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
          }
        } catch (error) {
          if (error instanceof StepFailure) {
            evidenceIds.push(...error.outcome.evidenceIds);
            // 失败步骤也要落库：报告与界面都按 steps 表展示断言与错误。
            this.context.onStep(error.outcome);
            const status = error.outcome.status === "unknown" ? "unknown" : "failed";
            const nextIndex = status === "unknown" ? index : index + 1;
            this.options.persistProgress(nextIndex, this.context.vars);
            return {
              status,
              conclusion: status,
              failureReason: error.message,
              vars: this.context.vars,
              resumeStepIndex: nextIndex,
              evidenceIds,
            };
          }
          throw error;
        }
        lastOutcome = outcome;
        if ("assert" in step && step.assert?.length === outcome.assertions.length && outcome.assertions.every(item => item.passed)) {
          checked.push(...interpolateValue(step.assert, this.context.vars) as Assertion[]);
        }
        evidenceIds.push(...outcome.evidenceIds);
        this.context.onStep(outcome);
        this.options.persistProgress(outcome.status === "unknown" ? index : index + 1, this.context.vars);
        if (outcome.status === "failed") {
          return {
            status: "failed",
            conclusion: "failed",
            failureReason: outcome.error,
            vars: this.context.vars,
            resumeStepIndex: index + 1,
            evidenceIds,
          };
        }
        if (outcome.status === "unknown") {
          return {
            status: "unknown",
            conclusion: "unknown",
            failureReason: outcome.error || "写入结果未知，等待对账",
            vars: this.context.vars,
            resumeStepIndex: index,
            evidenceIds,
          };
        }
      }
      // 用例级断言（不绑定具体步骤的）在这里统一核对：已在上面的步骤断言中覆盖的不重复。
      const resolved = interpolateValue(testCase.assertions, this.context.vars) as Assertion[];
      const leftover = resolved.filter(assertion => !checked.some(previous =>
        assertion.rule_keys.every(rule => previous.rule_keys.includes(rule)) &&
        isDeepStrictEqual(assertionCondition(previous), assertionCondition(assertion)),
      ));
      if (leftover.length) {
        const caseResults = await this.evaluateCaseAssertions(leftover);
        const failed = caseResults.filter((item) => !item.passed);
        const failureReason = failed.map((item) => item.detail || `${item.target} 未通过`).join("；");
        this.context.onStep({
          index: testCase.steps.length, stepId: "case-assertions", action: "assert",
          status: failed.length ? "failed" : "passed", assertions: caseResults,
          requestSummary: "用例级断言", responseSummary: `${caseResults.length - failed.length}/${caseResults.length} 通过`,
          error: failureReason, evidenceIds: [], vars: {},
        });
        if (failed.length) {
          return {
            status: "failed",
            conclusion: "failed",
            failureReason: `用例级断言失败：${failureReason}`,
            vars: this.context.vars,
            resumeStepIndex: testCase.steps.length,
            evidenceIds,
          };
        }
      }
      const result: AttemptResult = {
        status: "passed",
        conclusion: "passed",
        failureReason: "",
        vars: this.context.vars,
        resumeStepIndex: testCase.steps.length,
        evidenceIds,
      };
      if (lastOutcome && lastOutcome.status === "blocked") {
        return { ...result, status: "blocked", conclusion: "blocked", failureReason: lastOutcome.error };
      }
      return result;
    } catch (error) {
      if (error instanceof HumanWait) throw error;
      if (error instanceof CancelledError) {
        return {
          status: "cancelled",
          conclusion: "cancelled",
          failureReason: "用户取消",
          vars: this.context.vars,
          resumeStepIndex: resumeStepIndex,
          evidenceIds,
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: "failed",
        conclusion: "failed",
        failureReason: `执行器异常：${message}`,
        vars: this.context.vars,
        resumeStepIndex: resumeStepIndex,
        evidenceIds,
      };
    }
  }

  async dispose(options: { downloadTrace: boolean }): Promise<void> {
    if (this.mobile) {
      const mobile = this.mobile;
      this.mobile = null;
      await closeMobileSession(mobile);
    }
    if (!this.session) return;
    const session = this.session;
    this.session = null;
    await closeUiSession(session, this.context, options);
  }

  private async evaluateCaseAssertions(assertions: Assertion[]): Promise<AssertionResult[]> {
    const { testCase } = this.options;
    if (testCase.type === "mobile") {
      const session = await this.ensureMobileSession();
      const observation = session.lastObservation ?? (await session.controller.observe());
      session.lastObservation = observation;
      return evaluateMobileAssertions(observation, assertions);
    }
    if (testCase.type === "ui") {
      if (!this.session) throw new Error("用例级 UI 断言缺少页面会话");
      const { evaluatePageAssertions } = await import("./exec-ui.js");
      return evaluatePageAssertions(this.session.page, assertions);
    }
    const snapshot = lastApiHttp(this.context);
    if (!snapshot) {
      return assertions.map((assertion, index) => ({
        index,
        name: assertion.name ?? assertion.target,
        target: assertion.target,
        expected: "expected" in assertion ? assertion.expected : "contains" in assertion ? assertion.contains : null,
        actual: null,
        passed: false,
        rule_keys: assertion.rule_keys,
        detail: "用例级断言缺少最近一次 HTTP 响应",
      }));
    }
    return evaluateApiAssertions(assertions, snapshot);
  }
}

/** 清理步骤复用 API 执行语义，但不参与用例结论判定。 */
export async function runCleanupSteps(
  context: ExecutionContext,
  cleanupSteps: TestCase["cleanup"],
  startIndex: number,
): Promise<Array<{ index: number; ok: boolean; error: string }>> {
  const results: Array<{ index: number; ok: boolean; error: string }> = [];
  for (const [offset, step] of cleanupSteps.entries()) {
    try {
      const outcome = await executeApiStep(context, step, startIndex + offset);
      results.push({ index: offset, ok: outcome.status === "passed" || outcome.status === "unknown", error: outcome.error });
    } catch (error) {
      if (error instanceof StepFailure) {
        results.push({ index: offset, ok: error.outcome.status === "unknown", error: error.message });
      } else {
        results.push({ index: offset, ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return results;
}
