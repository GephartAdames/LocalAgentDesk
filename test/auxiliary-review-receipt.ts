import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  AUXILIARY_REVIEW_SCHEMA_VERSION,
  checkAuxiliaryReviewReceipt,
} from "../src/auxiliaryReviewReceipt.js";

type Check = Parameters<typeof checkAuxiliaryReviewReceipt>[0];
type TurnEvent = Check["events"][number];
type Completion = Extract<TurnEvent, { kind: "completed" }>;

const expectedEcho = {
  reviewRunId: "synthetic-run",
  taskRevision: 7,
  snapshotId: "synthetic-snapshot",
  ruleVersion: "synthetic-rules",
  contextManifestHash: "synthetic-manifest",
  reviewerBinding: "synthetic-binding",
};
const decision = {
  decisionRequestId: "ff313567-efbc-4ae7-bfc8-c1d709260ce7",
  schemaVersion: AUXILIARY_REVIEW_SCHEMA_VERSION,
  echo: expectedEcho,
  decision: "request_changes",
  summary: "演示回执",
  findings: [
    {
      findingId: "synthetic-finding",
      severity: "minor",
      category: "demo",
      file: "fixture.txt",
      startLine: 1,
      endLine: 3,
      issue: "合成发现",
      evidenceRefs: ["synthetic-evidence"],
      ruleRefs: [],
      fixHint: "",
      previousFindingId: null,
    },
  ],
  coverage: { reviewedFiles: ["fixture.txt"], limitations: [] },
};
const anchor = { threadId: "synthetic-thread", turnId: "synthetic-turn" };
const messageSha256 = createHash("sha256").update("synthetic inline request payload").digest("hex");
const started = { ...anchor, kind: "started", trigger: "queue" } as const;
const delivered = { ...anchor, kind: "delivered", messageSha256 } as const;
const completed: Completion = {
  ...anchor,
  kind: "completed",
  endedAtMs: 2_000,
  finalText: JSON.stringify(decision),
};
const baseline: Check = {
  request: {
    decisionRequestId: decision.decisionRequestId,
    sensitivity: "test",
    packageMode: "inline",
    status: "pending",
    expectedEcho,
    deliveredMessageSha256: messageSha256,
    queuedAtMs: 1_000,
    expiresAtMs: 4_000,
    manifestFiles: ["fixture.txt"],
  },
  binding: { bindingId: expectedEcho.reviewerBinding, threadId: anchor.threadId, status: "active" },
  currentTaskRevision: expectedEcho.taskRevision,
  nowMs: 3_000,
  events: [completed, delivered, started, started],
};

const original = structuredClone(baseline);
const valid = checkAuxiliaryReviewReceipt(baseline);
assert.equal(valid.status, "validated");
assert.equal(valid.receipt.classification, "auxiliary");
assert.equal(valid.receipt.decision.decision, "request_changes");
assert.equal(valid.receipt.decision.findings[0].findingId, "synthetic-finding");
assert.deepEqual(baseline, original);

const replay: Check = {
  ...baseline,
  request: { ...baseline.request, status: "closed" },
  nowMs: 5_000,
  previousReceipt: valid.receipt,
};
assert.deepEqual(checkAuxiliaryReviewReceipt(replay), {
  status: "duplicate",
  receipt: valid.receipt,
});

function withCompletion(finalText: string): TurnEvent[] {
  return [started, delivered, { ...completed, finalText }];
}

const cases: Array<[label: string, override: Partial<Check>, expected: string]> = [
  ["缺少结束", { events: [started, delivered] }, "incomplete"],
  [
    "载荷指纹不匹配",
    { events: [started, { ...delivered, messageSha256: "other" }, completed] },
    "incomplete",
  ],
  [
    "回合归属错误",
    { events: [started, delivered, { ...completed, threadId: "another" }] },
    "incomplete",
  ],
  [
    "多个匹配回合",
    { events: [...baseline.events, { ...delivered, turnId: "another" }] },
    "conflict",
  ],
  ["人工回合", { events: [{ ...started, trigger: "user" }, delivered, completed] }, "conflict"],
  ["完成事件冲突", { events: [...baseline.events, { ...completed, finalText: "{}" }] }, "conflict"],
  ["绑定吊销", { binding: { ...baseline.binding, status: "revoked" } }, "conflict"],
  ["回复数据非 JSON", { events: withCompletion("文字") }, "invalid_schema"],
  [
    "版本不匹配",
    { events: withCompletion(JSON.stringify({ ...decision, schemaVersion: "other" })) },
    "invalid_schema",
  ],
  [
    "请求回显不匹配",
    { events: withCompletion(JSON.stringify({ ...decision, decisionRequestId: "other" })) },
    "invalid_echo",
  ],
  [
    "回显规则版本有误",
    {
      events: withCompletion(
        JSON.stringify({ ...decision, echo: { ...expectedEcho, ruleVersion: "other" } }),
      ),
    },
    "invalid_echo",
  ],
  [
    "文件不在清单",
    {
      events: withCompletion(
        JSON.stringify({
          ...decision,
          coverage: { reviewedFiles: ["other.txt"], limitations: [] },
        }),
      ),
    },
    "invalid_schema",
  ],
  [
    "位置无效",
    {
      events: withCompletion(
        JSON.stringify({ ...decision, findings: [{ ...decision.findings[0], startLine: 4 }] }),
      ),
    },
    "invalid_schema",
  ],
  ["请求到期", { nowMs: baseline.request.expiresAtMs }, "closed"],
  ["请求关闭", { request: { ...baseline.request, status: "closed" } }, "closed"],
  ["修订更新", { currentTaskRevision: 8 }, "stale"],
  ["拒绝真实包", { request: { ...baseline.request, sensitivity: "internal" } }, "unsupported"],
  ["拒绝外部文件引用", { request: { ...baseline.request, packageMode: "fileref" } }, "unsupported"],
  [
    "拒绝修改了内容的重放",
    {
      previousReceipt: valid.receipt,
      events: withCompletion(JSON.stringify({ ...decision, summary: "不同回执内容" })),
    },
    "conflict",
  ],
];

for (const [label, override, expected] of cases) {
  assert.equal(checkAuxiliaryReviewReceipt({ ...baseline, ...override }).status, expected, label);
}

console.log(`WP-08 auxiliary receipt: ${cases.length + 2}/${cases.length + 2} passed`);
