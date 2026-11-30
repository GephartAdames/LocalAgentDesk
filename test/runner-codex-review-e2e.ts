import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerController } from "../src/runner/controller.js";
import { handleRunnerRequest } from "../src/runner/http.js";
import { startStubModelServer } from "./support/stub-model.js";

const dataDir = await mkdtemp(join(tmpdir(), "runner-review-"));
const model = await startStubModelServer();
let hits = 0;
const target = createServer((req, res) => {
  if (req.url === "/probe") hits++;
  res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
});
await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
const address = target.address();
assert(address && typeof address === "object");
const url = `http://127.0.0.1:${address.port}`;
const agentId = randomUUID();
const threadId = randomUUID();
let bound = true;
const options = {
  dataDir,
  resolveReviewAgent: async (id: string) => {
    if (id !== agentId || !bound)
      throw Object.assign(new Error("binding inactive"), { status: 409 });
    return { threadId, configRevision: 1 };
  },
};
let controller = await RunnerController.open(options);
const api = createServer((req, res) => {
  void handleRunnerRequest(controller, req, res, req.url ?? "/");
});
await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
const apiAddress = api.address();
assert(apiAddress && typeof apiAddress === "object");
const post = (path: string, data: unknown) =>
  fetch(`http://127.0.0.1:${apiAddress.port}/api/runner/tasks${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
try {
  const env = controller.createEnvironment({
    name: "fixture",
    baseUrl: url,
    apiBaseUrl: url,
    appVersion: "fixture",
  });
  await controller.saveSettings({
    model: { baseUrl: model.url, model: "stub", apiBackend: "chat_completions" },
    apiKey: "fixture",
  });
  const step = {
    action: "http",
    id: "s1",
    name: "test",
    method: "GET",
    path: "/probe",
    assert: [{ target: "status", expected: 200, rule_keys: ["R1"] }],
  };
  model.plan = {
    goal_summary: "fixture",
    coverage: [{ id: "C1", statement: "下单必须成功", rule_keys: ["R1"] }],
    cases: [
      {
        case_key: "probe",
        title: "fixture",
        purpose: "核对请求",
        rule_keys: ["R1"],
        type: "api",
        preconditions: [],
        data: {},
        steps: [step],
        assertions: [],
        cleanup: [],
        human_points: [],
      },
    ],
    open_questions: [],
  };
  const input = {
    title: "审核",
    goal: "核对",
    environmentId: env,
    materialTexts: [{ name: "fixture", content: "下单必须成功" }],
    executors: ["api"],
    allowedWrites: false,
    reviewAgentId: agentId,
  };
  const created = await post("", input);
  assert.equal(created.status, 200);
  const { taskId } = (await created.json()) as { taskId: string };
  await controller.runTaskNow(taskId);
  assert.equal(hits, 0, "等待审核前不能请求测试目标");
  assert.equal(controller.store.task(taskId)?.status, "waiting_review");
  const review = controller.reviewGate.current(taskId)!;
  assert.equal(review.status, "pending");
  const expected = { requestId: review.requestId, planHash: review.planHash };
  assert.equal((await post(`/${taskId}/confirm-review`, expected)).status, 409);
  assert.equal((await post(`/${taskId}/run`, {})).status, 409);
  const receipt = {
    ...expected,
    taskId,
    threadId,
    snapshotHash: review.snapshotHash,
    planRevision: review.planRevision,
    turnId: randomUUID(),
    decision: "approve" as const,
    summary: "范围准确",
  };
  assert.equal((await post(`/${taskId}/decision`, receipt)).status, 404);
  assert.equal(controller.reviewGate.current(taskId)?.status, "pending");
  await assert.rejects(controller.recordCodexReview({ ...receipt, threadId: randomUUID() }));
  await assert.rejects(controller.recordCodexReview({ ...receipt, planHash: "stale" }));
  await controller.recordCodexReview(receipt);
  await controller.recordCodexReview(receipt);
  await assert.rejects(controller.resumeTask(taskId));
  assert.equal(hits, 0);
  controller.close();
  controller = await RunnerController.open(options);
  assert.equal(controller.reviewGate.current(taskId)?.status, "approved");
  bound = false;
  await assert.rejects(controller.confirmCodexReview(taskId, expected));
  bound = true;
  assert.equal((await post(`/${taskId}/confirm-review`, expected)).status, 200);
  await controller.runTaskNow(taskId);
  assert.equal(hits, 1);
  assert.equal(controller.store.task(taskId)?.status, "completed");
  await controller.recordCodexReview(receipt);
  assert.equal(hits, 1);
  console.log("PASS 生成任务、冻结内容绑定、可信回执、重启、人审、目标真实执行");
  const regression = await controller.createTask({
    ...input,
    mode: "regression",
    reuseFromTaskId: taskId,
  });
  await controller.runTaskNow(regression.taskId);
  const second = controller.reviewGate.current(regression.taskId)!;
  assert.equal(second.status, "pending");
  const secondReceipt = {
    ...receipt,
    taskId: regression.taskId,
    requestId: second.requestId,
    planHash: second.planHash,
    snapshotHash: second.snapshotHash,
    planRevision: second.planRevision,
    turnId: randomUUID(),
  };
  await controller.recordCodexReview({ ...secondReceipt, decision: "reject" });
  await assert.rejects(controller.confirmCodexReview(regression.taskId, second));
  await assert.rejects(controller.runTaskNow(regression.taskId));
  assert.equal(hits, 1);
  await controller.cancelTask(regression.taskId);
  await assert.rejects(controller.recordCodexReview(secondReceipt));
  console.log("PASS 回归任务、拒绝、直接推进与取消后的迟到回执均保持阻断");
  const guarded = await controller.createTask({
    ...input,
    mode: "regression",
    reuseFromTaskId: taskId,
  });
  await controller.runTaskNow(guarded.taskId);
  const original = controller.reviewGate.current(guarded.taskId)!;
  controller.store.run(
    "UPDATE codex_plan_reviews SET expiresAt=? WHERE requestId=?",
    Date.now() - 1,
    original.requestId,
  );
  const originalReceipt = {
    ...receipt,
    taskId: guarded.taskId,
    requestId: original.requestId,
    planHash: original.planHash,
    snapshotHash: original.snapshotHash,
    planRevision: original.planRevision,
    turnId: randomUUID(),
  };
  await assert.rejects(controller.recordCodexReview(originalReceipt));
  assert.equal(controller.reviewGate.current(guarded.taskId)?.status, "expired");
  await controller.renewCodexReview(guarded.taskId, original);
  const renewed = controller.reviewGate.current(guarded.taskId)!;
  assert.notEqual(renewed.requestId, original.requestId);
  assert.equal(renewed.planRevision, original.planRevision);
  const recommendation = { ...originalReceipt, requestId: renewed.requestId, turnId: randomUUID() };
  await controller.recordCodexReview(recommendation);
  const asset = controller.store.latestAsset(guarded.taskId, "probe")!;
  const revised = JSON.parse(asset.dsl_json);
  revised.title = "修订测试资产";
  controller.store.insertAsset({
    taskId: guarded.taskId,
    caseKey: "probe",
    revision: 2,
    dsl: revised,
    source: "repair",
    note: "fixture",
  });
  await assert.rejects(controller.confirmCodexReview(guarded.taskId, renewed));
  assert.equal(controller.reviewGate.current(guarded.taskId)?.status, "superseded");
  await controller.renewCodexReview(guarded.taskId, renewed);
  const third = controller.reviewGate.current(guarded.taskId)!;
  assert.notEqual(third.planHash, renewed.planHash);
  assert.equal(
    controller.reviewGate.packageFor(guarded.taskId, third.requestId).assets[0]?.revision,
    2,
  );
  await assert.rejects(controller.recordCodexReview(recommendation));
  const nextReceipt = {
    ...recommendation,
    requestId: third.requestId,
    planHash: third.planHash,
    turnId: randomUUID(),
  };
  const entries = await Promise.allSettled([
    controller.recordCodexReview(nextReceipt),
    controller.recordCodexReview({ ...nextReceipt, turnId: randomUUID(), decision: "reject" }),
  ]);
  assert.equal(entries.filter((item) => item.status === "fulfilled").length, 1);
  assert.equal(hits, 1);
  await controller.cancelTask(guarded.taskId);
  const legacy = await controller.createTask({
    ...input,
    reviewAgentId: undefined,
    mode: "regression",
    reuseFromTaskId: taskId,
  });
  await controller.runTaskNow(legacy.taskId);
  assert.equal(hits, 2);
  assert.equal(controller.reviewGate.current(legacy.taskId), null);
  console.log("PASS 过期、重审、资产修订、并发冲突及未配置任务的正常对照");
} finally {
  controller.close();
  await Promise.all([
    model.close(),
    new Promise<void>((done) => target.close(() => done())),
    new Promise<void>((done) => api.close(() => done())),
  ]);
  await rm(dataDir, { recursive: true, force: true });
}
