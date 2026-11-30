/**
 * 执行器共享上下文：控制器提供，执行器只消费。
 *
 * 关键约束：执行器不写数据库、不决定任务状态；每一步的结果通过 onStep 交给控制器持久化，
 * 证据通过 recordEvidence 落盘并返回 id。这样恢复、取消和报告都只有一条写入路径。
 */
import type { Assertion, Step } from "./types.js";
import type { EvidenceWriter } from "./evidence.js";

export interface AssertionResult {
  index: number;
  name: string;
  target: string;
  expected: unknown;
  actual: unknown;
  passed: boolean;
  rule_keys: string[];
  detail: string;
  ambiguousExtractAlias?: string;
}

export interface StepOutcome {
  index: number;
  stepId: string;
  action: string;
  status: "passed" | "failed" | "blocked" | "skipped" | "unknown";
  requestSummary: string;
  responseSummary: string;
  error: string;
  assertions: AssertionResult[];
  evidenceIds: string[];
  vars: Record<string, unknown>;
  /** 该步骤是否是外部写入，以及写入状态；控制器据此写 outbox/resources。 */
  write?: { status: "applied" | "failed" | "unknown"; resourceId: string; intent: string };
}

export interface RunEnvironment {
  id: string;
  baseUrl: string;
  apiBaseUrl: string;
  platform?: "web" | "android" | "ios" | string;
  deviceId?: string;
  miniProgramName?: string;
  entryMode?: "manual" | "auto" | string;
  auth: {
    type?: "none" | "login" | "basic";
    loginPath?: string;
    usernameField?: string;
    passwordField?: string;
    tokenJsonPath?: string;
    headerName?: string;
    headerPrefix?: string;
    successJsonPath?: string;
    successValue?: unknown;
  };
}

export interface RunAccount {
  id: string;
  username: string;
  password: string;
  role: string;
}

export interface HumanRequest {
  kind: "captcha" | "login" | "approval" | "rule" | "unknown_write" | "config";
  prompt: string;
  stepIndex: number;
  /** 该人工输入的变量名（如 human.code）；用于跨尝试复用已答值。 */
  answerVariable?: string;
}

/** 人工等待：抛出后控制器把任务置为 waiting_human，并在答案到达后从该步骤继续。 */
export class HumanWait extends Error {
  constructor(
    readonly interactionId: string,
    readonly stepIndex: number,
    readonly prompt: string,
  ) {
    super(`等待人工处理：${prompt}`);
  }
}

export class StepFailure extends Error {
  constructor(
    readonly outcome: StepOutcome,
    message: string,
  ) {
    super(message);
  }
}

export class CancelledError extends Error {
  constructor() {
    super("任务已取消");
  }
}

export interface ExecutionContext {
  taskId: string;
  attemptId: string;
  caseKey: string;
  environment: RunEnvironment;
  account: RunAccount | null;
  vars: Record<string, unknown>;
  signal: AbortSignal;
  evidence: EvidenceWriter;
  recordEvidence(input: {
    kind: string;
    path?: string | null;
    summary: string;
    content?: unknown;
    stepIndex?: number;
  }): Promise<string>;
  onStep(outcome: StepOutcome): void;
  /** 请求人工处理；已有有效答案时直接返回答案文本，否则抛 HumanWait。 */
  requestHuman(request: HumanRequest): Promise<string>;
  /** 按任务允许的目标校验 URL，越界直接失败。 */
  assertAllowedUrl(url: string): void;
  /** 资产纠偏回调：执行器发现声明与实测不一致（如响应字段路径）时调用，由控制器登记修复。 */
  onAssetCorrection?(info: { kind: string; detail: Record<string, unknown> }): void;
  /** 开始写操作前登记意图（outbox），返回幂等键。 */
  beginWrite(input: {
    step: Step;
    stepIndex: number;
    method: string;
    url: string;
    body: unknown;
    intent: string;
    /** 用例显式声明的 Idempotency-Key；存在时以它为准，保证「同一键的重复请求」可被验证。 */
    declaredKey?: string;
  }): { idempotencyKey: string };
  finishWrite(input: {
    stepIndex: number;
    status: "applied" | "failed" | "unknown";
    requestSummary: string;
    responseSummary: string;
    resourceId: string;
    note?: string;
  }): void;
}

export function evaluateAssertionBasics(assertion: Assertion): { ruleKeys: string[]; label: string } {
  return {
    ruleKeys: assertion.rule_keys,
    label: assertion.name ?? `${assertion.target}${"path" in assertion && assertion.path ? `:${assertion.path}` : ""}`,
  };
}
