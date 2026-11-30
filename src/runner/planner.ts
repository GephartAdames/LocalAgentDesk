/**
 * 模型规划层：规则提取、计划生成、设计复核、失败诊断、定位修复、报告复核。
 *
 * 边界：
 * - 一个 purpose 一次独立调用，不复用其他用途上下文；设计复核与报告复核必须独立成调用。
 * - 提示词只放材料、规则与已授权范围；不放验收答案、不放凭据、不放别的任务结论。
 * - 输出全部经 zod；失败返回结构化错误，由控制器决定重试、阻塞或继续。
 */
import { z } from "zod";
import { callModelJson, type ModelCallResult, type ModelCredentials } from "./model.js";
import { clipMaterials, candidateRuleLines, type LoadedMaterial } from "./materials.js";
import { designReviewSchema, locatorSchema, planSchema, reportReviewSchema, rulesSchema } from "./types.js";
import type { DesignReview, ReportReview, TestPlan } from "./types.js";

export interface PlannerDeps {
  credentials: ModelCredentials;
  recordCall(input: {
    purpose: string;
    status: string;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
    error?: string;
  }): void;
}

export type PlannedOutcome<T> =
  | { ok: true; value: T; usage: { promptTokens: number; completionTokens: number } }
  | { ok: false; error: string; usage: { promptTokens: number; completionTokens: number } };

interface SchemaLike<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };
}

function finish<T>(
  deps: PlannerDeps,
  purpose: string,
  result: ModelCallResult<unknown>,
  schema: SchemaLike<T>,
): PlannedOutcome<T> {
  const usage = { promptTokens: result.usage.promptTokens, completionTokens: result.usage.completionTokens };
  if (!result.ok) {
    deps.recordCall({ purpose, status: "error", ...usage, durationMs: result.durationMs, error: result.error });
    return { ok: false, error: result.error, usage };
  }
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 6)
      .map((issue) => `${issue.path.map(String).join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    deps.recordCall({ purpose, status: "invalid", ...usage, durationMs: result.durationMs, error: detail });
    return { ok: false, error: `模型输出结构不符合约定：${detail}`, usage };
  }
  deps.recordCall({ purpose, status: "ok", ...usage, durationMs: result.durationMs });
  return { ok: true, value: parsed.data, usage };
}

const SYSTEM_RULES = `你是测试规则抽取器。只做两件事：
1. 把材料里能确定的业务规则改写成「必须/不得/返回/限制」形式的可判定语句。
2. 指出材料缺失或冲突的地方，作为 open_questions。
输出严格 JSON：{"rules":[{"key":"R1","text":"...","category":"business|validation|state|permission|data","status":"confirmed|pending","source_quote":"原文片段"}],"open_questions":[{"question":"...","impact":"..."}]}
要求：key 用 R1、R2…稳定编号；source_quote 必须是材料中的原文片段（少于 60 字）；材料没写的规则一律 pending 或放进 open_questions，不得编造。`;

const SYSTEM_PLAN = `你是 API/UI/手机测试计划生成器。基于给定规则生成可执行计划。
输出严格 JSON：
{"goal_summary":"...","coverage":[{"id":"C1","statement":"...","rule_keys":["R1"]}],
 "cases":[{"case_key":"case_xxx","title":"...","purpose":"...","rule_keys":["R1"],"type":"api|ui|mobile",
   "preconditions":["..."],"data":{},"steps":[Step...],"assertions":[Assertion...],"cleanup":[ApiStep...],"human_points":[]}],
 "open_questions":[{"question":"...","impact":"...","rule_keys":[]}]}

API Step：{"action":"http","id":"s1","name":"...","method":"GET|POST|PUT|PATCH|DELETE","path":"/api/...","query":{},"headers":{},"json":{},
  "extract":{"token":"data.token"},"timeoutMs":20000,
  "write":{"resourceType":"order","idPath":"data.id","reconcile":{"method":"GET","path":"/api/orders/\${data.orderId}","jsonPath":"data.id"},"cleanup":{"method":"DELETE","path":"/api/orders/\${data.orderId}"}},
  "assert":[Assertion...]}
UI Step：{"action":"goto","path":"/orders","assert":[...]}、{"action":"fill","locator":{"strategy":"testid","value":"username"},"value":"\${acct.username}"}、
  {"action":"click","locator":{"strategy":"text","value":"提交"}}、{"action":"human","kind":"captcha","prompt":"...","answerVar":"human.code"}、screenshot/waitFor/wait/assert
Mobile Step：{"action":"human","kind":"login","prompt":"请打开小程序「名称」","answerVar":"human.ready"}、
  {"action":"observe"}、{"action":"tap","locator":{"strategy":"text","value":"搜索"}}、
  {"action":"type","text":"关键词","locator":{"strategy":"text","value":"搜索"}}、
  {"action":"swipe","from":{"x":100,"y":800},"to":{"x":100,"y":200}}、{"action":"back"}、screenshot/wait/assert
  手机定位 strategy 可用 text/desc/resourceId/accessibilityId/class/xpath/point。不要编造未在「当前屏幕实测」中出现的控件。

Assertion（每条必须带 rule_keys）：
{"target":"status","expected":200,"rule_keys":["R1"]}
{"target":"json","path":"data.available","expected":false,"rule_keys":["R2"]}
{"target":"businessCode","path":"code","expected":"INSUFFICIENT_STOCK","rule_keys":["R2"]}
{"target":"text","locator":{"strategy":"testid","value":"error"},"contains":"库存不足","rule_keys":["R2"]}
{"target":"visible","locator":{...},"rule_keys":["R3"]}、{"target":"url","contains":"/orders","rule_keys":["R4"]}
{"target":"screenText","contains":"预期文案","rule_keys":["R5"]}、{"target":"pageState","path":"app","expected":"...","rule_keys":["R5"]}
存在性断言用固定哨兵值：expected 写 "non-empty"（必须非空）、"absent"（必须不存在/为空）、null（同 absent）；不要写自然语言。

硬性要求：
1. 断言必须来自规则；不确定的期望不要写。
2. 写请求若需要清理，必须带 write.cleanup，并在 cleanup 里给出删除步骤。
3. 变量用 \${name} 引用；可用 \${acct.username} \${acct.password} \${env.baseUrl} \${env.token}。
   需要后续步骤使用某个响应字段时，在该步骤写 extract，例如 {"extract":{"token":"data.token","orderId":"data.id"}}，后续直接写 \${token} / \${orderId}。不要凭空虚构变量。
   json 断言的 path 是当前响应的真实字段路径。上例应断言 data.id。orderId 是变量别名，只能作为后续输入或断言的预期值。
3.1 验证码等只能人工提供的值写成 human 步骤：{"action":"human","kind":"captcha","prompt":"...","answerVar":"human.code"}，后续用 \${human.code}。
4. case_key 用小写字母数字下划线，唯一。
5. 只生成给定规则能支撑的用例；规则不足不要硬造。用例总数最多 6 条，优先覆盖高风险规则。
6. UI 定位必须使用上面「入口页面实测控件」里出现的 testid / id / label / name / 文案；没有实测控件时不要编造 testid。
6.1 手机用例必须使用「当前屏幕实测」里出现的文案或控件；没有实测时先写 human 打开小程序，再 observe，不要编造控件 ID。
6.2 手机任务优先写查询路径（搜索 → 打开详情 → 核验文案 → 截图）。下单或提交类步骤在结果不明确时不得自动重试，应先查业务记录或转人工。
7. 可以对不同规则分别给 API、UI 与 mobile 用例；同一流程不必重复覆盖同一规则。
8. 任何下单步骤之前必须先 GET /api/products，用区间条件 extract 出目标 sku：
   有库存用 {"sku":"data[stock>=1].sku"}，零库存用 {"sku":"data[stock<=0].sku"}。
   库存会被前序用例消耗，因此禁止用 stock=50 这类精确相等筛选。
   下单 json 里写 \${sku}。直接用字面量 sku 或未提取的变量会被程序校验拒绝。`;

const SYSTEM_REVIEW = `你是独立的测试设计评审员。只评审，不重写计划。
检查：规则来源是否存在、断言是否有依据、是否遗漏已确认规则、是否有重复用例、步骤是否可执行、清理是否完整。
输出严格 JSON：{"issues":[{"severity":"high|medium|low","area":"coverage|assertion|step|cleanup|case","case_key":"...","rule_key":"...","issue":"...","suggestion":"..."}]}
没有问题返回 {"issues":[]}。不要编造不存在的用例编号。`;

const SYSTEM_DIAGNOSE = `你是失败诊断员。根据失败步骤、断言与证据摘要判断失败类别并给出依据。
类别只能是：product_defect（被测系统违反规则）、environment（目标不可用/网络）、account_permission（账号或权限）、test_data（测试数据不足或不合法）、asset（执行资产错误，如定位失效）、model_service（模型服务故障）、undetermined（证据不足）。
输出严格 JSON：{"category":"...","confidence":"high|medium|low","summary":"...","evidence":["证据点"],"undetermined":false,"repair_hint":"none|retry|relogin|locator|data"}`;

const diagnosisSchema = z.object({
  category: z.enum(["product_defect", "environment", "account_permission", "test_data", "asset", "model_service", "undetermined"]),
  confidence: z.enum(["high", "medium", "low"]).default("medium"),
  summary: z.string().min(1),
  evidence: z.array(z.string()).default([]),
  undetermined: z.boolean().default(false),
  repair_hint: z.enum(["none", "retry", "relogin", "locator", "data"]).default("none"),
});
export type Diagnosis = z.infer<typeof diagnosisSchema>;

const SYSTEM_LOCATOR = `你是 UI 定位修复助手。步骤因定位器失效而失败，请根据页面摘要提出新定位器。
策略只能是 testid / label / role / placeholder / text / css。
输出严格 JSON：{"locator":{"strategy":"...","value":"...","name":"..."},"reason":"...","confidence":"high|medium|low"}
页面摘要中找不到能唯一标识目标的元素时返回 {"locator":null,"reason":"...","confidence":"low"}。`;

const locatorOut = z.object({
  locator: locatorSchema.nullable(),
  reason: z.string().default(""),
  confidence: z.enum(["high", "medium", "low"]).default("low"),
});
export type LocatorProposal = z.infer<typeof locatorOut>;

const SYSTEM_REPORT_REVIEW = `你是报告复核员。检查报告内部一致性：计数是否与用例列表相符、失败是否有证据、断言是否都有规则来源、结论是否夸大。
输出严格 JSON：{"issues":[{"severity":"high|medium|low","area":"counts|evidence|traceability|wording","issue":"..."}]}
没有问题返回 {"issues":[]}。`;

export async function extractRules(
  deps: PlannerDeps,
  input: { materials: LoadedMaterial[]; goal: string; signal: AbortSignal },
): Promise<PlannedOutcome<z.infer<typeof rulesSchema>>> {
  const candidates = candidateRuleLines(input.materials).join("\n");
  const user = [
    `任务目标：${input.goal}`,
    candidates ? `\n材料中的候选规则行（可能不完整，需你判断）：\n${candidates}` : "",
    `\n材料全文：${clipMaterials(input.materials)}`,
  ].join("\n");
  const result = await callModelJson(deps.credentials, { system: SYSTEM_RULES, user, signal: input.signal, retries: 1 });
  return finish(deps, "extract-rules", result, rulesSchema);
}

export async function generatePlan(
  deps: PlannerDeps,
  input: {
    goal: string;
    materials: LoadedMaterial[];
    rules: Array<{ rule_key: string; text: string; status: string }>;
    executors: string[];
    allowedWrites: boolean;
    baseUrl: string;
    account: { username: string; role: string } | null;
    pageControls?: string;
    mobileContext?: string;
    images?: Array<{ mimeType?: string; base64: string }>;
    feedback?: string;
    signal: AbortSignal;
  },
): Promise<PlannedOutcome<TestPlan>> {
  const user = [
    `任务目标：${input.goal}`,
    `目标环境：${input.baseUrl || "（手机任务可无 HTTP 地址）"}`,
    `可用执行器：${input.executors.join(", ")}；允许业务写入：${input.allowedWrites ? "是" : "否"}`,
    input.account ? `测试账号：用户名 ${input.account.username}，角色 ${input.account.role}` : "无预置账号",
    `\n已抽取规则：\n${input.rules.map((rule) => `- ${rule.rule_key} [${rule.status}] ${rule.text}`).join("\n")}`,
    input.pageControls ? `\n入口页面实测控件（只读探测，优先使用这些定位）：\n${input.pageControls}` : "",
    input.mobileContext ? `\n当前屏幕实测（手机，没有实测时不要编造控件 ID）：\n${input.mobileContext}` : "",
    `\n材料摘要：${clipMaterials(input.materials, 12_000)}`,
    input.feedback ? `\n上一版计划未通过程序校验，原因：\n${input.feedback}\n请修正后重新输出完整 JSON。` : "",
  ].join("\n");
  const result = await callModelJson(deps.credentials, { system: SYSTEM_PLAN, user, images: input.images, signal: input.signal, retries: 1 });
  return finish(deps, "generate-plan", result, planSchema);
}

export async function designReview(
  deps: PlannerDeps,
  input: {
    rules: Array<{ rule_key: string; text: string; status: string }>;
    plan: TestPlan;
    programIssues: Array<{ severity: string; area: string; case_key?: string; issue: string }>;
    signal: AbortSignal;
  },
): Promise<PlannedOutcome<DesignReview>> {
  const user = [
    `规则：\n${input.rules.map((rule) => `- ${rule.rule_key} [${rule.status}] ${rule.text}`).join("\n")}`,
    `\n计划用例概况：\n${JSON.stringify(
      input.plan.cases.map((testCase) => ({
        case_key: testCase.case_key,
        title: testCase.title,
        type: testCase.type,
        rule_keys: testCase.rule_keys,
        steps: testCase.steps.map((step) => step.action),
        assertion_count: testCase.assertions.length,
        cleanup_count: testCase.cleanup.length,
      })),
    )}`,
    input.programIssues.length
      ? `\n程序校验已发现的问题：\n${input.programIssues.map((issue) => `- [${issue.severity}] ${issue.area} ${issue.case_key ?? ""}: ${issue.issue}`).join("\n")}`
      : "\n程序校验：无问题。",
  ].join("\n");
  const result = await callModelJson(deps.credentials, { system: SYSTEM_REVIEW, user, signal: input.signal, retries: 0 });
  return finish(deps, "design-review", result, designReviewSchema);
}

export async function diagnoseFailure(
  deps: PlannerDeps,
  input: {
    caseTitle: string;
    ruleTexts: string[];
    failedSummary: string;
    evidenceSummaries: string[];
    signal: AbortSignal;
  },
): Promise<PlannedOutcome<Diagnosis>> {
  const user = [
    `用例：${input.caseTitle}`,
    `对应规则：\n${input.ruleTexts.map((text) => `- ${text}`).join("\n")}`,
    `失败摘要：${input.failedSummary}`,
    `证据摘要：\n${input.evidenceSummaries.map((text) => `- ${text}`).join("\n")}`,
  ].join("\n");
  const result = await callModelJson(deps.credentials, { system: SYSTEM_DIAGNOSE, user, signal: input.signal, retries: 0 });
  return finish(deps, "diagnose", result, diagnosisSchema);
}

export async function proposeLocator(
  deps: PlannerDeps,
  input: { stepSummary: string; pageSummary: string; signal: AbortSignal },
): Promise<PlannedOutcome<LocatorProposal>> {
  const user = `失败步骤：${input.stepSummary}\n页面摘要：\n${input.pageSummary}`;
  const result = await callModelJson(deps.credentials, { system: SYSTEM_LOCATOR, user, signal: input.signal, retries: 0 });
  return finish(deps, "repair-locator", result, locatorOut);
}

export async function reviewReport(
  deps: PlannerDeps,
  input: { reportDigest: string; signal: AbortSignal },
): Promise<PlannedOutcome<ReportReview>> {
  const result = await callModelJson(deps.credentials, {
    system: SYSTEM_REPORT_REVIEW,
    user: input.reportDigest,
    signal: input.signal,
    retries: 0,
  });
  return finish(deps, "report-review", result, reportReviewSchema);
}
