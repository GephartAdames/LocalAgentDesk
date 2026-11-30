import { createHash } from "node:crypto";

export const AUXILIARY_REVIEW_SCHEMA_VERSION = "wp08-decision-channel/0.2";

interface ReviewEcho {
  reviewRunId: string;
  taskRevision: number;
  snapshotId: string;
  ruleVersion: string;
  contextManifestHash: string;
  reviewerBinding: string;
}

interface AuxiliaryRequest {
  decisionRequestId: string;
  sensitivity: "test" | "shareable_summary" | "internal" | "confidential";
  packageMode: "inline" | "fileref";
  status: "pending" | "closed";
  deliveredMessageSha256: string;
  queuedAtMs: number;
  expiresAtMs: number;
  expectedEcho: ReviewEcho;
  manifestFiles: readonly string[];
}

interface ActiveBinding {
  bindingId: string;
  threadId: string;
  status: "active" | "revoked";
}

// threadId 在观测层按已绑定会话补齐。task_complete 自身不带这个字段。
type ObservedTurnEvent = Readonly<
  {
    threadId: string;
    turnId: string;
  } & (
    | { kind: "started"; trigger: string }
    | { kind: "delivered"; messageSha256: string }
    | { kind: "completed"; endedAtMs: number; finalText: string }
  )
>;

type Decision = "approve" | "request_changes" | "reject" | "blocked";
type Severity = "blocking" | "major" | "minor" | "info";

interface Finding {
  findingId: string;
  severity: Severity;
  category: string;
  file: string | null;
  startLine: number | null;
  endLine: number | null;
  issue: string;
  evidenceRefs: string[];
  ruleRefs: string[];
  fixHint: string;
  previousFindingId: string | null;
}

interface DecisionPayload {
  decisionRequestId: string;
  schemaVersion: typeof AUXILIARY_REVIEW_SCHEMA_VERSION;
  echo: ReviewEcho;
  decision: Decision;
  summary: string;
  findings: Finding[];
  coverage: { reviewedFiles: string[]; limitations: string[] };
}

interface AuxiliaryReceipt {
  classification: "auxiliary";
  decisionRequestId: string;
  reviewRunId: string;
  threadId: string;
  turnId: string;
  decisionSha256: string;
  decision: Pick<DecisionPayload, "decision" | "summary" | "findings" | "coverage">;
}

type ReceiptResult =
  | { status: "validated" | "duplicate"; receipt: AuxiliaryReceipt }
  | {
      status:
        | "unsupported"
        | "closed"
        | "conflict"
        | "incomplete"
        | "invalid_schema"
        | "invalid_echo"
        | "stale";
    };

interface ReceiptCheck {
  request: AuxiliaryRequest;
  binding: ActiveBinding;
  currentTaskRevision: number;
  nowMs: number;
  events: readonly ObservedTurnEvent[];
  previousReceipt?: AuxiliaryReceipt;
}

const decisions = new Set<unknown>(["approve", "request_changes", "reject", "blocked"]);
const severities = new Set<unknown>(["blocking", "major", "minor", "info"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function nonemptyText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function textList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonemptyText);
}

function positiveLine(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validFinding(finding: unknown): finding is Finding {
  if (
    !isRecord(finding) ||
    !hasKeys(finding, [
      "findingId",
      "severity",
      "category",
      "file",
      "startLine",
      "endLine",
      "issue",
      "evidenceRefs",
      "ruleRefs",
      "fixHint",
      "previousFindingId",
    ])
  ) {
    return false;
  }
  const { file, startLine, endLine } = finding;
  const hasFile = nonemptyText(file);
  const validLocation = file === null || hasFile;
  const validLines =
    (startLine === null && endLine === null) ||
    (hasFile && positiveLine(startLine) && positiveLine(endLine) && startLine <= endLine);
  return (
    validLocation &&
    validLines &&
    severities.has(finding.severity) &&
    nonemptyText(finding.findingId) &&
    nonemptyText(finding.category) &&
    nonemptyText(finding.issue) &&
    typeof finding.fixHint === "string" &&
    textList(finding.evidenceRefs) &&
    textList(finding.ruleRefs) &&
    (finding.previousFindingId === null || nonemptyText(finding.previousFindingId))
  );
}

function validEcho(echo: unknown): echo is ReviewEcho {
  return (
    isRecord(echo) &&
    hasKeys(echo, [
      "reviewRunId",
      "taskRevision",
      "snapshotId",
      "ruleVersion",
      "contextManifestHash",
      "reviewerBinding",
    ]) &&
    nonemptyText(echo.reviewRunId) &&
    Number.isSafeInteger(echo.taskRevision) &&
    nonemptyText(echo.snapshotId) &&
    nonemptyText(echo.ruleVersion) &&
    nonemptyText(echo.contextManifestHash) &&
    nonemptyText(echo.reviewerBinding)
  );
}

function parsePayload(text: string): DecisionPayload | null {
  if (Buffer.byteLength(text, "utf8") > 64 * 1024) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !hasKeys(value, [
      "decisionRequestId",
      "schemaVersion",
      "decision",
      "summary",
      "findings",
      "coverage",
      "echo",
    ]) ||
    value.schemaVersion !== AUXILIARY_REVIEW_SCHEMA_VERSION ||
    !nonemptyText(value.decisionRequestId) ||
    !decisions.has(value.decision) ||
    !nonemptyText(value.summary) ||
    !validEcho(value.echo) ||
    !Array.isArray(value.findings) ||
    !value.findings.every(validFinding) ||
    !isRecord(value.coverage) ||
    !hasKeys(value.coverage, ["reviewedFiles", "limitations"]) ||
    !textList(value.coverage.reviewedFiles) ||
    !textList(value.coverage.limitations)
  ) {
    return null;
  }
  if (new Set(value.findings.map((finding) => finding.findingId)).size !== value.findings.length)
    return null;
  return value as unknown as DecisionPayload;
}

function sameEcho(observed: ReviewEcho, expected: ReviewEcho): boolean {
  return (
    observed.reviewRunId === expected.reviewRunId &&
    observed.taskRevision === expected.taskRevision &&
    observed.snapshotId === expected.snapshotId &&
    observed.ruleVersion === expected.ruleVersion &&
    observed.contextManifestHash === expected.contextManifestHash &&
    observed.reviewerBinding === expected.reviewerBinding
  );
}

// 仅供内部验收。事件必须来自调用方已归属的只读观测，不能直接使用模型或 HTTP 提交的身份数据。
export function checkAuxiliaryReviewReceipt({
  request,
  binding,
  currentTaskRevision,
  nowMs,
  events,
  previousReceipt,
}: ReceiptCheck): ReceiptResult {
  if (
    (request.sensitivity !== "test" && request.sensitivity !== "shareable_summary") ||
    request.packageMode !== "inline"
  )
    return { status: "unsupported" };
  if (binding.status !== "active" || binding.bindingId !== request.expectedEcho.reviewerBinding) {
    return { status: "conflict" };
  }

  const threadEvents = events.filter((event) => event.threadId === binding.threadId);
  const matchingTurns = new Set(
    threadEvents.flatMap((event) =>
      event.kind === "delivered" && event.messageSha256 === request.deliveredMessageSha256
        ? [event.turnId]
        : [],
    ),
  );
  if (matchingTurns.size === 0) return { status: "incomplete" };
  if (matchingTurns.size !== 1) return { status: "conflict" };

  const [turnId] = matchingTurns;
  const turnEvents = threadEvents.filter((event) => event.turnId === turnId);
  const starts = turnEvents.filter((event) => event.kind === "started");
  const deliveries = turnEvents.filter((event) => event.kind === "delivered");
  const completions = turnEvents.filter((event) => event.kind === "completed");
  const [completed] = completions;
  if (starts.length === 0 || !completed) return { status: "incomplete" };
  if (
    starts.some((event) => event.trigger !== "queue") ||
    deliveries.some((event) => event.messageSha256 !== request.deliveredMessageSha256) ||
    completions.some(
      (event) => event.finalText !== completed.finalText || event.endedAtMs !== completed.endedAtMs,
    )
  ) {
    return { status: "conflict" };
  }

  const payload = parsePayload(completed.finalText);
  if (!payload) return { status: "invalid_schema" };
  if (
    payload.decisionRequestId !== request.decisionRequestId ||
    !sameEcho(payload.echo, request.expectedEcho)
  )
    return { status: "invalid_echo" };
  const files = new Set(request.manifestFiles);
  if (
    payload.coverage.reviewedFiles.some((file) => !files.has(file)) ||
    payload.findings.some((finding) => finding.file !== null && !files.has(finding.file))
  ) {
    return { status: "invalid_schema" };
  }

  const decisionSha256 = createHash("sha256").update(completed.finalText).digest("hex");
  if (previousReceipt) {
    const sameReceipt =
      previousReceipt.decisionRequestId === request.decisionRequestId &&
      previousReceipt.reviewRunId === request.expectedEcho.reviewRunId &&
      previousReceipt.threadId === binding.threadId &&
      previousReceipt.turnId === turnId &&
      previousReceipt.decisionSha256 === decisionSha256;
    return sameReceipt ? { status: "duplicate", receipt: previousReceipt } : { status: "conflict" };
  }
  if (
    ![nowMs, request.queuedAtMs, request.expiresAtMs, completed.endedAtMs].every(
      Number.isSafeInteger,
    ) ||
    request.status !== "pending" ||
    request.queuedAtMs > completed.endedAtMs ||
    completed.endedAtMs > nowMs ||
    nowMs >= request.expiresAtMs
  ) {
    return { status: "closed" };
  }
  if (currentTaskRevision !== request.expectedEcho.taskRevision) return { status: "stale" };

  const { decision, summary, findings, coverage } = payload;
  return {
    status: "validated",
    receipt: {
      classification: "auxiliary",
      reviewRunId: request.expectedEcho.reviewRunId,
      decisionRequestId: request.decisionRequestId,
      threadId: binding.threadId,
      turnId,
      decisionSha256,
      decision: { decision, summary, findings, coverage },
    },
  };
}
