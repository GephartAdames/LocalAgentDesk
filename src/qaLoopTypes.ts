import type { ReviewedBrowserPlan } from "./qaReviewedBrowserPlan.js";
import type { ReviewedApiPlan } from "./qaReviewedApiPlan.js";

export type QaActivity = "session_ready" | "turn_accepted" | "retrying";
export interface QaAgentInput {
  workspace: string;
  prompt: string;
  onText: (text: string) => void;
  onActivity?: (activity: QaActivity, retry?: {attempt: number; maxAttempts: number}) => void;
  onIdentity?: (identity: { threadId: string; turnId: string; model: string }) => void;
  signal: AbortSignal;
}
export type QaAgent = (params: QaAgentInput) => Promise<string>;
export interface QaDesignCase {
  id: string;
  title: string;
  preconditions?: string;
  steps: string[];
  expected: string;
  ruleIds: number[];
  rule: string;
  apiPlan?: ReviewedApiPlan;
  browserPlan?: ReviewedBrowserPlan;
}
export type Lane = "executor" | "codex" | "system";
export type Stage =
  | "task_routing"
  | "task_checkpoint"
  | "task_guidance"
  | "task_execution"
  | "task_review"
  | "task_revision"
  | "task_run"
  | "design_outline"
  | "direction_review"
  | "design"
  | "plan_review"
  | "baseline"
  | "triage"
  | "repair"
  | "verify"
  | "final_review"
  | "finished";
export interface QaCase {
  id: string;
  input: number;
  expected: number;
  rule: string;
}
export interface QaResult {
  id: string;
  input: number;
  expected: number;
  actual: number;
  passed: boolean;
}
export type QaExecutorRuntime = "langgraph" | "zcode";
export const qaExecutorName = (run: Pick<QaRun, "executorRuntime">) => run.executorRuntime === "langgraph" ? "LocalAgent" : "旧版执行器";
export interface QaRun {
  executorRuntime?: QaExecutorRuntime;
  id: string;
  title: string;
  /** 此字段仅存在于旧版已归档的任务。 */
  mode?: "requirements" | "shipping-demo";
  taskKind?: "pending" | "general" | "test_cases";
  instruction?: string;
  deliverable?: string;
  taskExecution?: { revision: number; command: string; stdout: string; stderr: string; exitCode: number };
  requirement: string;
  document?: { name: string; size: number; sha256: string };
  createdAt: number;
  status: "running" | "blocked" | "passed" | "reviewed";
  stage: Stage;
  attempts: number;
  error?: string;
  cases: QaCase[];
  designCases?: QaDesignCase[];
  reviewedCaseHash?: string;
  guidance?: string;
  bugs: Array<{ id: string; title: string; caseId: string; status: "open" | "closed" }>;
  evidence: Array<{ label: string; caseHash: string; codeHash: string; results: QaResult[] }>;
}
export interface QaEvent {
  seq: number;
  at: number;
  lane: Lane;
  text: string;
  streamId?: string;
  activity?: QaActivity;
}
export type QaView = QaRun & { events: QaEvent[] };
