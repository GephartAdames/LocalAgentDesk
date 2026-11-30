/**
 * runner 对外与内部共用的类型与校验。
 *
 * 设计边界：本模块只描述测试任务自身的事实（计划、用例、资产、断言），不描述 ZCode 会话；
 * 模型输出一律先过 zod，再经程序校验，避免把模型自述当作事实。
 */
import { z } from "zod";

export const TASK_STATUSES = [
  "queued",
  "running",
  "waiting_human",
  "waiting_review",
  "paused",
  "cancelling",
  "cancelled",
  "interrupted",
  "completed",
  "stopped_budget",
  "engine_error",
  "failed",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const CONCLUSION_STATUSES = ["passed", "failed", "blocked", "unknown", "not_run", "cancelled"] as const;
export type ConclusionStatus = (typeof CONCLUSION_STATUSES)[number];

export const locatorSchema = z.object({
  strategy: z.enum([
    "testid",
    "label",
    "role",
    "placeholder",
    "text",
    "css",
    "desc",
    "resourceId",
    "accessibilityId",
    "class",
    "xpath",
    "point",
  ]),
  value: z.string().min(1),
  name: z.string().optional(),
  exact: z.boolean().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});
export type Locator = z.infer<typeof locatorSchema>;

const assertionBase = {
  id: z.string().optional(),
  name: z.string().optional(),
  rule_keys: z.array(z.string().min(1)).min(1),
};

export const assertionSchema = z.discriminatedUnion("target", [
  z.object({ ...assertionBase, target: z.literal("status"), expected: z.number().int() }),
  z.object({ ...assertionBase, target: z.literal("json"), path: z.string().min(1), expected: z.unknown() }),
  z.object({ ...assertionBase, target: z.literal("businessCode"), path: z.string().min(1).default("code"), expected: z.string() }),
  z.object({ ...assertionBase, target: z.literal("header"), name: z.string().min(1), expected: z.string() }),
  z.object({ ...assertionBase, target: z.literal("bodyText"), contains: z.string().min(1) }),
  z.object({ ...assertionBase, target: z.literal("url"), contains: z.string().min(1) }),
  z.object({ ...assertionBase, target: z.literal("text"), locator: locatorSchema, contains: z.string().min(1) }),
  z.object({ ...assertionBase, target: z.literal("visible"), locator: locatorSchema }),
  z.object({ ...assertionBase, target: z.literal("screenText"), contains: z.string().min(1) }),
  z.object({ ...assertionBase, target: z.literal("pageState"), path: z.string().min(1), expected: z.unknown() }),
]);
export type Assertion = z.infer<typeof assertionSchema>;

export const writeSpecSchema = z.object({
  resourceType: z.string().min(1),
  idPath: z.string().optional(),
  reconcile: z
    .object({
      method: z.string().optional(),
      path: z.string().min(1),
      query: z.record(z.string(), z.string()).optional(),
      jsonPath: z.string().min(1),
    })
    .optional(),
  cleanup: z.object({ method: z.string().optional(), path: z.string().min(1) }).optional(),
});

export const apiStepSchema = z.object({
  action: z.literal("http"),
  id: z.string().optional(),
  name: z.string().optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().min(1),
  query: z.record(z.string(), z.string()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  json: z.unknown().optional(),
  form: z.record(z.string(), z.string()).optional(),
  saveAs: z.string().optional(),
  // 显式响应提取：变量名 → JSON path。用于 token、订单号等单个值，
  // 避免「saveAs 存整个响应体」与「引用单个字段」混淆。
  extract: z.record(z.string().min(1), z.string().min(1)).optional(),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
  write: writeSpecSchema.optional(),
  assert: z.array(assertionSchema).optional(),
});

const uiBase = { id: z.string().optional(), name: z.string().optional() };
export const uiStepSchema = z.union([
  z.object({
    ...uiBase,
    action: z.literal("goto"),
    path: z.string().min(1),
    assert: z.array(assertionSchema).optional(),
  }),
  z.object({ ...uiBase, action: z.literal("fill"), locator: locatorSchema, value: z.string() }),
  z.object({ ...uiBase, action: z.literal("click"), locator: locatorSchema }),
  z.object({ ...uiBase, action: z.literal("select"), locator: locatorSchema, value: z.string() }),
  z.object({ ...uiBase, action: z.literal("press"), locator: locatorSchema.optional(), key: z.string().min(1) }),
  z.object({
    ...uiBase,
    action: z.literal("waitFor"),
    locator: locatorSchema.optional(),
    ms: z.number().int().positive().max(60_000).optional(),
    assert: z.array(assertionSchema).optional(),
  }),
  z.object({ ...uiBase, action: z.literal("screenshot"), label: z.string().optional() }),
  z.object({ ...uiBase, action: z.literal("wait"), ms: z.number().int().positive().max(60_000) }),
  z.object({
    ...uiBase,
    action: z.literal("human"),
    kind: z.enum(["captcha", "login", "approval", "rule", "unknown_write", "config"]),
    prompt: z.string().min(1),
    answerVar: z.string().min(1).default("human.answer"),
  }),
  z.object({ ...uiBase, action: z.literal("assert"), assert: z.array(assertionSchema).min(1) }),
]);
export type UiStep = z.infer<typeof uiStepSchema>;

const mobileBase = { id: z.string().optional(), name: z.string().optional() };
export const mobileStepSchema = z.union([
  z.object({ ...mobileBase, action: z.literal("observe") }),
  z.object({ ...mobileBase, action: z.literal("tap"), locator: locatorSchema }),
  z.object({
    ...mobileBase,
    action: z.literal("type"),
    text: z.string(),
    locator: locatorSchema.optional(),
  }),
  z.object({
    ...mobileBase,
    action: z.literal("swipe"),
    from: z.object({ x: z.number(), y: z.number() }),
    to: z.object({ x: z.number(), y: z.number() }),
    durationMs: z.number().int().positive().max(10_000).optional(),
  }),
  z.object({ ...mobileBase, action: z.literal("back") }),
]);
export type MobileStep = z.infer<typeof mobileStepSchema>;

export const stepSchema = z.union([apiStepSchema, uiStepSchema, mobileStepSchema]);
export type Step = z.infer<typeof stepSchema>;

export const caseSchema = z.object({
  case_key: z.string().min(1).max(80),
  title: z.string().min(1).max(200),
  purpose: z.string().default(""),
  rule_keys: z.array(z.string().min(1)).min(1),
  type: z.enum(["api", "ui", "mobile"]),
  preconditions: z.array(z.string()).default([]),
  data: z.record(z.string(), z.unknown()).default({}),
  steps: z.array(stepSchema).min(1).max(24),
  assertions: z.array(assertionSchema).default([]),
  cleanup: z.array(apiStepSchema).max(12).default([]),
  human_points: z.array(z.string()).default([]),
});
export type TestCase = z.infer<typeof caseSchema>;

export const planSchema = z.object({
  goal_summary: z.string().default(""),
  coverage: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        statement: z.string().min(1),
        rule_keys: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(1)
    .max(40),
  cases: z.array(caseSchema).min(1).max(16),
  open_questions: z
    .array(z.object({ question: z.string().min(1), impact: z.string().default(""), rule_keys: z.array(z.string()).default([]) }))
    .default([]),
});
export type TestPlan = z.infer<typeof planSchema>;

export const rulesSchema = z.object({
  rules: z
    .array(
      z.object({
        key: z.string().min(1).max(40),
        text: z.string().min(1),
        category: z.string().default("business"),
        status: z.enum(["confirmed", "pending"]).default("confirmed"),
        source_quote: z.string().default(""),
      }),
    )
    .max(60),
  open_questions: z
    .array(z.object({ question: z.string().min(1), impact: z.string().default("") }))
    .default([]),
});
export type ExtractedRules = z.infer<typeof rulesSchema>;

export const designReviewSchema = z.object({
  issues: z
    .array(
      z.object({
        severity: z.enum(["high", "medium", "low"]),
        area: z.string().default(""),
        case_key: z.string().optional(),
        rule_key: z.string().optional(),
        issue: z.string().min(1),
        suggestion: z.string().default(""),
      }),
    )
    .max(40),
});
export type DesignReview = z.infer<typeof designReviewSchema>;

export const reportReviewSchema = z.object({
  issues: z
    .array(
      z.object({
        severity: z.enum(["high", "medium", "low"]),
        area: z.string().default(""),
        issue: z.string().min(1),
      }),
    )
    .max(30),
});
export type ReportReview = z.infer<typeof reportReviewSchema>;

export const budgetSchema = z.object({
  maxModelCalls: z.number().int().positive().max(500).default(24),
  // 0 表示「不允许执行用例」：用于只做材料理解与计划的场景，也应给出准确报告。
  maxAttempts: z.number().int().min(0).max(200).default(24),
  maxRepairs: z.number().int().min(0).max(20).default(3),
  maxWallClockMs: z.number().int().positive().max(6 * 3600_000).default(30 * 60_000),
});
export type Budget = z.infer<typeof budgetSchema>;

export const environmentInputSchema = z.object({
  name: z.string().min(1),
  baseUrl: z.string().default(""),
  apiBaseUrl: z.string().default(""),
  healthPath: z.string().default("/healthz"),
  appVersion: z.string().default(""),
  browser: z.enum(["auto", "none"]).default("auto"),
  platform: z.enum(["web", "android", "ios"]).default("web"),
  deviceId: z.string().default(""),
  miniProgramName: z.string().default(""),
  entryMode: z.enum(["manual", "auto"]).default("manual"),
});
export type EnvironmentInput = z.infer<typeof environmentInputSchema>;

export const accountInputSchema = z.object({
  environmentId: z.string().min(1),
  name: z.string().min(1),
  username: z.string().min(1),
  password: z.string().default(""),
  role: z.string().default("user"),
});
export type AccountInput = z.infer<typeof accountInputSchema>;

export const modelSettingsSchema = z.object({
  baseUrl: z.string().url(),
  model: z.string().min(1).max(200),
  apiBackend: z.enum(["chat_completions", "anthropic_messages"]).default("chat_completions"),
  timeoutMs: z.number().int().positive().max(600_000).default(120_000),
  // 推理型模型的 reasoning token 计入 max_tokens，输出预算过小会截断 JSON；默认留足余量。
  maxOutputTokens: z.number().int().positive().max(64_000).default(20_000),
});
export type ModelSettings = z.infer<typeof modelSettingsSchema>;

export const taskInputSchema = z.object({
  title: z.string().min(1).max(200),
  reviewAgentId: z.string().trim().min(1).max(100).optional(),
  goal: z.string().min(1).max(4000),
  mode: z.enum(["generate", "regression"]).default("generate"),
  environmentId: z.string().min(1),
  accountId: z.string().optional(),
  materialPaths: z.array(z.string().min(1)).default([]),
  materialTexts: z.array(z.object({ name: z.string().min(1), content: z.string().min(1) })).default([]),
  executors: z.array(z.enum(["api", "ui", "mobile"])).min(1).default(["api"]),
  allowedWrites: z.boolean().default(true),
  cleanupMode: z.enum(["always", "success", "never"]).default("always"),
  // Zod 4 的 default() 要求完整输出；prefault() 才能按字段默认值补全空对象输入。
  budget: budgetSchema.prefault({}),
  reuseCaseKeys: z.array(z.string()).default([]),
  /**
   * 必须覆盖的范围要点（用户指定测试范围）。每条要点按子串匹配已抽取的规则文本，
   * 匹配到的规则必须出现在计划用例里；匹配不到要点时，任务记录待确认项并继续。
   */
  requiredTopics: z.array(z.string().min(2)).max(10).default([]),
  /**
   * 清理账号：用于删除测试资源。测试账号通常无权删除（权限规则本身也是被测对象），
   * 因此清理必须能指定一个有权限的账号，否则清理必然失败。
   */
  cleanupAccountId: z.string().optional(),
  /**
   * 回归模式的资产来源任务：直接复制该任务已验收的资产修订，不再让模型重新生成计划。
   * 缺少这个字段时回归模式只能要求模型保留同名 case_key，实际并不可靠。
   */
  reuseFromTaskId: z.string().optional(),
  appVersion: z.string().default(""),
  codeCommit: z.string().default(""),
  targetAllowlist: z.array(z.string()).default([]),
});
export type TaskInput = z.infer<typeof taskInputSchema>;

export const interactionAnswerSchema = z.object({
  answer: z.string().default(""),
  approve: z.boolean().optional(),
  note: z.string().default(""),
});

export interface EvidenceRef {
  id: string;
  kind: string;
  path: string | null;
  summary: string;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  calls: number;
}
