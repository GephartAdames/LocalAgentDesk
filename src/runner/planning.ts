/**
 * 计划阶段：规则理解、计划生成与程序校验、独立设计复核、执行资产编译。
 *
 * 依据链：规则来自材料（模型归纳 + 材料原文引用）；计划必须引用已存在规则；
 * 分母由程序统计而不是模型自述。规则不足时对应用例阻塞，其余继续。
 */
import type { LoadedMaterial } from "./materials.js";
import { designReview, extractRules, generatePlan } from "./planner.js";
import { probeEntryPage } from "./probe.js";
import { formatPreflight, preflightMobileEnvironment } from "./mobile-preflight.js";
import { createMobileController } from "./mobile-factory.js";
import { observationText } from "./mobile-types.js";
import { compileCase } from "./compile.js";
import { caseExecability, validatePlan } from "./validate.js";
import { BudgetStop, StageError } from "./runner-context.js";
import { CancelledError } from "./exec-context.js";
import type { RunnerHost } from "./runner-host.js";
import type { Budget, TaskInput, TestCase, TestPlan } from "./types.js";

export class PlanStage {
  constructor(readonly host: RunnerHost) {}

  async stageUnderstand(taskId: string, signal: AbortSignal, budget: Budget): Promise<void> {
    const task = this.host.store.task(taskId)!;
    if (task.stage === "extract-rules" && this.host.store.listRules(taskId).length) return;
    this.host.setStage(taskId, "extract-rules", "正在从材料中抽取业务规则", "extract-rules");
    const exceeded = this.host.budgetExceeded(taskId, budget);
    if (exceeded) throw new BudgetStop(exceeded);
    const { credentials } = await this.host.services.credentials();
    const materials = this.loadStoredMaterials(taskId);
    const deps = this.host.plannerDeps(taskId, credentials);
    const result = await extractRules(deps, { materials, goal: task.goal, signal });
    if (!result.ok) {
      if (signal.aborted) throw new CancelledError();
      throw new StageError("extract-rules", result.error);
    }
    const rules = result.value.rules.map((rule) => ({
      key: rule.key,
      text: rule.text,
      category: rule.category,
      status: rule.status,
      quote: rule.source_quote,
      origin: "model",
    }));
    this.host.store.replaceRules(taskId, rules);
    const pending = rules.filter((rule) => rule.status !== "confirmed");
    this.host.store.addEvent(taskId, "info", "extract-rules", `抽取到 ${rules.length} 条规则`, {
      pending: pending.map((rule) => rule.key),
      questions: result.value.open_questions,
    });
    for (const question of result.value.open_questions) {
      this.host.store.addEvent(taskId, "warn", "extract-rules", `待确认：${question.question}`, question);
    }
    this.host.store.addRevision(taskId, "rules", "首次规则抽取", {
      rule_keys: rules.map((rule) => rule.key),
      open_questions: result.value.open_questions,
    });
  }

  loadStoredMaterials(taskId: string): LoadedMaterial[] {
    return this.host.store.listMaterials(taskId).map((row) => ({
      name: String(row.name),
      kind: String(row.kind) as LoadedMaterial["kind"],
      hash: String(row.hash),
      contentText: String(row.content_text),
      sourcePath: row.source_path ? String(row.source_path) : null,
    }));
  }

  // ---------- 阶段 2：计划 + 复核 + 资产 ----------

  async stagePlan(taskId: string, signal: AbortSignal, budget: Budget): Promise<void> {
    const task = this.host.store.task(taskId)!;
    const input = JSON.parse(task.input_json) as TaskInput;
    // 回归模式：直接从来源任务复制已验收资产与用例，跳过模型生成计划。
    // 这样「复用既有资产」是事实（同一 dsl、同一修订号），而不是让模型重新写一遍同名用例。
    if (input.mode === "regression" && input.reuseFromTaskId) {
      // 审核放行和人工恢复会重新进入本阶段；已导入的本任务版本必须固定。
      if (!this.host.store.latestPlan(taskId)) this.importReusedPlan(taskId, input);
      this.host.setStage(taskId, "review", "复用既有资产，跳过计划生成", "review");
      return;
    }
    const rules = this.host.store.listRules(taskId);
    const environment = JSON.parse(task.snapshot_json) as {
      environment: { baseUrl: string; platform?: string; deviceId?: string; miniProgramName?: string };
      account: { username: string; role: string } | null;
    };

    if (task.stage === "plan" || task.stage === "intake" || task.stage === "extract-rules") {
      const existing = this.host.store.latestPlan(taskId);
      if (!existing) {
        this.host.setStage(taskId, "plan", "正在生成测试计划与用例", "plan");
        const exceeded = this.host.budgetExceeded(taskId, budget);
        if (exceeded) throw new BudgetStop(exceeded);
        const { credentials } = await this.host.services.credentials();
        const deps = this.host.plannerDeps(taskId, credentials);
        const materials = this.loadStoredMaterials(taskId);
        let feedback = "";
        let stored = false;
        // UI 执行器需要真实定位：先只读探测入口页，避免模型编造选择器。
        // 手机任务不探 HTTP 入口；有真机时观察当前屏，否则明确告诉模型不要编造控件。
        const canProbeWeb = input.executors.includes("ui") && /^https?:/i.test(environment.environment.baseUrl ?? "");
        const pageControls = canProbeWeb ? await probeEntryPage(environment.environment.baseUrl, "/") : "";
        let mobileContext = "";
        const images: Array<{ mimeType?: string; base64: string }> = [];
        if (input.executors.includes("mobile")) {
          const preflight = await preflightMobileEnvironment();
          mobileContext = formatPreflight(preflight);
          if (environment.environment.miniProgramName) {
            mobileContext += `\n目标小程序：${environment.environment.miniProgramName}`;
          }
          const platform = environment.environment.platform;
          const deviceId = environment.environment.deviceId ?? "";
          if ((platform === "android" || platform === "ios") && deviceId) {
            try {
              const controller = createMobileController({ platform, deviceId });
              const observation = await controller.observe();
              await controller.close?.();
              const nodes = observation.nodes
                .slice(0, 80)
                .map((node) => `- ${node.type} text=${node.text} desc=${node.desc}`.trim())
                .join("\n");
              mobileContext += `\n当前屏幕文本与控件：\n${observationText(observation).slice(0, 4000)}\n${nodes}`;
              if (observation.screenshotBase64) images.push({ mimeType: "image/png", base64: observation.screenshotBase64 });
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              mobileContext += `\n未能观察真机（${message}）。没有实测时不要编造控件 ID，查询用例应先安排人工打开小程序。`;
            }
          } else {
            mobileContext += "\n当前没有可用的真机观察结果，不要编造控件 ID。";
          }
        }
        for (let round = 0; round < 3 && !stored; round++) {
          const generated = await generatePlan(deps, {
            goal: task.goal,
            materials,
            rules,
            executors: input.executors,
            allowedWrites: input.allowedWrites,
            baseUrl: environment.environment.baseUrl,
            account: environment.account,
            pageControls,
            mobileContext,
            images,
            feedback,
            signal,
          });
          if (!generated.ok) {
            if (signal.aborted) throw new CancelledError();
            feedback = generated.error;
            continue;
          }
          // 范围要点匹配「材料原句 + 规则文本」：模型常把材料原句改写成规则措辞，
          // 只匹配规则文本会让要点落空。材料里存在该要点但规则未覆盖时，要求模型补规则与用例。
          const requiredRuleKeys: string[] = [];
          const materialText = materials.map((material) => material.contentText).join("\n");
          for (const topic of input.requiredTopics ?? []) {
            const matched = rules.filter((rule) => rule.text.includes(topic));
            if (matched.length) {
              requiredRuleKeys.push(...matched.map((rule) => rule.rule_key));
              continue;
            }
            if (materialText.includes(topic)) {
              this.host.store.addEvent(taskId, "warn", "plan", `范围要点在材料中存在但规则未覆盖：${topic}`, { topic });
              feedback = `材料要求覆盖「${topic}」，但你的规则没有体现；请补充覆盖该要点的规则与用例后重新输出完整计划`;
            } else {
              this.host.store.addEvent(taskId, "warn", "plan", `范围要点未在材料中找到：${topic}`, { topic });
            }
          }
          const validation = validatePlan(generated.value, rules, {
            executors: input.executors,
            allowedWrites: input.allowedWrites,
            requiredRuleKeys: [...new Set(requiredRuleKeys)],
          });
          if (!validation.ok || !validation.plan) {
            feedback = validation.issues
              .filter((issue) => issue.severity === "high")
              .map((issue) => `${issue.area} ${issue.case_key ?? ""} ${issue.rule_key ?? ""}: ${issue.issue}`)
              .join("\n");
            this.host.store.addEvent(taskId, "warn", "plan", "计划未通过程序校验，准备重试", {
              issues: validation.issues.slice(0, 12),
            });
            continue;
          }
          // 回归模式：只要复用清单里的用例，其余用例不进入执行计划（分母随之变化并留痕）。
          const reuse = new Set(input.reuseCaseKeys);
          const filtered =
            input.mode === "regression" && reuse.size
              ? { ...validation.plan, cases: validation.plan.cases.filter((item) => reuse.has(item.case_key)) }
              : validation.plan;
          if (input.mode === "regression" && reuse.size && filtered.cases.length === 0) {
            feedback = `复用清单 ${[...reuse].join(",")} 与本次计划用例不匹配；请保留这些 case_key 的用例`;
            this.host.store.addEvent(taskId, "warn", "plan", "回归模式：复用清单未命中任何用例，要求模型保留原 case_key");
            continue;
          }
          this.persistPlan(taskId, filtered, validation.issues, input.mode === "regression" ? "regression-reuse" : "model");
          stored = true;
        }
        if (!stored) throw new StageError("plan", "模型计划生成未通过程序校验（已重试 3 次）");
      }
    }

    // 设计复核：独立上下文的一次调用，结果只记录问题，不改变分母。
    if (this.host.store.listReviews(taskId, "design").length === 0) {
      this.host.setStage(taskId, "review", "正在独立复核设计", "review");
      const plan = this.host.store.latestPlan(taskId)!;
      const planJson = JSON.parse(plan.plan_json) as TestPlan;
      const { credentials, settings } = await this.host.services.credentials();
      const deps = this.host.plannerDeps(taskId, credentials);
      const review = await designReview(deps, {
        rules,
        plan: planJson,
        programIssues: [],
        signal,
      });
      if (review.ok) {
        this.host.store.saveReview(taskId, "design", settings.model, review.value);
        const high = review.value.issues.filter((issue) => issue.severity === "high").length;
        this.host.store.addEvent(taskId, high ? "warn" : "info", "review", `设计复核完成：${review.value.issues.length} 条意见`, {
          issues: review.value.issues.slice(0, 10),
        });
      } else {
        this.host.store.addEvent(taskId, "warn", "review", `设计复核未完成：${review.error}`);
      }
    }

    this.host.setStage(taskId, "assets", "正在准备执行资产", "assets");
    this.ensureAssets(taskId);
  }

  persistPlan(
    taskId: string,
    plan: TestPlan,
    programIssues: Array<{ severity: string; area: string; case_key?: string; issue: string }>,
    note: string,
  ): void {
    const revision = this.host.store.planCount(taskId) + 1;
    const cases = plan.cases.map((testCase) => {
      const setup = caseExecability(testCase, this.host.store.listRules(taskId));
      return {
        caseKey: testCase.case_key,
        title: testCase.title,
        type: testCase.type,
        ruleKeys: testCase.rule_keys,
        caseJson: testCase,
        execability: setup.execability,
        blockedReason: setup.reason,
      };
    });
    this.host.store.savePlan(
      taskId,
      revision,
      plan,
      plan.coverage.map((item) => ({ id: item.id, statement: item.statement, ruleKeys: item.rule_keys })),
      cases,
      note,
    );
    this.host.store.addRevision(taskId, "plan", note, {
      revision,
      coverage: plan.coverage.map((item) => item.id),
      cases: cases.map((item) => item.caseKey),
      program_issues: programIssues,
    });
    this.host.store.addEvent(taskId, "info", "plan", `计划 v${revision}：${cases.length} 条用例`, {
      blocked: cases.filter((item) => item.execability === "blocked").map((item) => item.caseKey),
    });
  }

  /** 为每条可执行用例编译资产；回归模式优先复用指定 case 的既有资产。 */

  /** 把来源任务的计划、用例与最新资产修订复制到当前任务（回归模式）。 */
  private importReusedPlan(taskId: string, input: TaskInput): void {
    const sourceId = String(input.reuseFromTaskId);
    const sourcePlan = this.host.store.latestPlan(sourceId);
    if (!sourcePlan) throw new StageError("plan", `来源任务 ${sourceId} 没有可复用的计划`);
    const sourceCases = this.host.store.listCases(sourceId, sourcePlan.id);
    const wanted = new Set(input.reuseCaseKeys);
    const selected = wanted.size ? sourceCases.filter((item) => wanted.has(item.case_key)) : sourceCases;
    if (!selected.length) {
      throw new StageError("plan", `来源任务 ${sourceId} 没有匹配复用清单的用例（${[...wanted].join(",")}）`);
    }
    const planJson = JSON.parse(sourcePlan.plan_json) as TestPlan;
    const reusedCases = planJson.cases.filter((item) => selected.some((row) => row.case_key === item.case_key));
    const revision = this.host.store.planCount(taskId) + 1;
    this.host.store.savePlan(
      taskId,
      revision,
      { ...planJson, cases: reusedCases },
      planJson.coverage.map((item) => ({ id: item.id, statement: item.statement, ruleKeys: item.rule_keys })),
      selected.map((row) => ({
        caseKey: row.case_key,
        title: row.title,
        type: row.type,
        ruleKeys: JSON.parse(row.rule_keys_json) as string[],
        caseJson: JSON.parse(row.case_json) as unknown,
        execability: row.execability,
        blockedReason: row.blocked_reason,
      })),
      `regression-reuse:${sourceId}`,
      selected.flatMap(row => {
        const asset = this.host.store.latestAsset(sourceId, row.case_key);
        if (!asset) return [];
        return [{caseKey:row.case_key, revision:asset.revision, dsl:JSON.parse(asset.dsl_json) as unknown,
          note:`复用 ${sourceId} 的资产 v${asset.revision}`}];
      }),
    );
    this.host.store.addEvent(taskId, "info", "plan", `回归模式复用 ${selected.length} 条用例资产`, {
      sourceTaskId: sourceId,
      cases: selected.map((row) => row.case_key),
    });
  }

  ensureAssets(taskId: string): void {
    const task = this.host.store.task(taskId)!;
    const input = JSON.parse(task.input_json) as TaskInput;
    const cases = this.host.store.listCases(taskId);
    for (const testCase of cases) {
      if (testCase.execability !== "executable") continue;
      // 防呆：用例 JSON 必须含 steps。损坏或人工构造的用例不应让整阶段崩成 engine_error，
      // 而是记录事件并跳过（该用例在报告中呈现为未执行）。
      const parsedCase = JSON.parse(testCase.case_json) as Partial<TestCase>;
      if (!Array.isArray(parsedCase.steps)) {
        this.host.store.addEvent(taskId, "warn", "assets", `用例 ${testCase.case_key} 缺少 steps，跳过资产编译`);
        continue;
      }
      const existing = this.host.store.latestAsset(taskId, testCase.case_key);
      if (existing) continue;
      const caseJson = parsedCase as TestCase;
      // 编译：注入用例 data、为 human.* 引用补齐等待步骤，产出变量闭合的资产。
      const compiled = compileCase(caseJson);
      if (compiled.unresolved.length) {
        this.host.store.addEvent(taskId, "warn", "assets", `用例 ${testCase.case_key} 变量仍未闭合，按阻塞处理`, {
          unresolved: compiled.unresolved,
        });
        continue;
      }
      const note = [
        input.mode === "regression" ? "回归模式：按既有用例编译" : "首次编译",
        compiled.insertedHumanSteps.length
          ? `自动插入人工步骤：${compiled.insertedHumanSteps.map((item) => item.variable).join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("；");
      this.host.store.insertAsset({
        taskId,
        caseKey: testCase.case_key,
        revision: 1,
        dsl: compiled.testCase,
        source: input.mode === "regression" ? "reused" : "model",
        note,
      });
    }
  }

}
