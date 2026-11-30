import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { RunnerController } from "../src/runner/controller.js";
import type { AssertionResult } from "../src/runner/exec-context.js";
import type { ReportData } from "../src/runner/report.js";
import { startStubModelServer } from "./support/stub-model.js";

type Lookup = "found" | "unavailable" | "malformed" | "absent" | "unscoped-404" | "unscoped-200";

async function runInitialWorker(dataDir: string, target: string, model: string) {
  assert.equal(new URL(target).hostname, "127.0.0.1");
  assert.equal(new URL(model).hostname, "127.0.0.1");
  const runner = await RunnerController.open({ dataDir, workerId: "initial" });
  try {
    const environmentId = runner.createEnvironment({
      name: "isolated", baseUrl: target, apiBaseUrl: target, appVersion: "fixture-v1",
    });
    await runner.saveSettings({ model: { baseUrl: model, model: "stub" }, apiKey: "fixture-only" });
    const { taskId } = await runner.createTask({
      title: "中断恢复", goal: "登记订单并核对数量", environmentId,
      materialTexts: [{ name: "rule.md", content: "R1：下单必须成功并返回订单号。" }],
      executors: ["api"], allowedWrites: true, cleanupMode: "never",
    });
    await writeFile(join(dataDir, "task-id"), taskId);
    await runner.runTaskNow(taskId);
    throw new Error(`任务提前结束，尚未进入挂起的写请求，状态 ${runner.store.task(taskId)?.status}`);
  } finally {
    runner.close();
  }
}

function orderPlan(lookupPath: string) {
  return {
    goal_summary: "下单并检查结果",
    coverage: [{ id: "C1", statement: "下单必须成功", rule_keys: ["R1"] }],
    cases: [{
      case_key: "one_order", title: "一次下单", purpose: "恢复后验证唯一对象",
      rule_keys: ["R1"], type: "api", preconditions: [], data: {},
      steps: [
        {
          action: "http", id: "create", method: "POST", path: "/orders", json: { quantity: 1 }, extract: { orderId: "id" },
          write: { resourceType: "order", idPath: "id", reconcile: { method: "GET", path: lookupPath, jsonPath: "id" } },
          assert: [{ target: "status", expected: 200, rule_keys: ["R1"] }],
        },
        {
          action: "http", id: "verify", method: "GET", path: "/verify/${orderId}",
          assert: [{ target: "json", path: "count", expected: 1, rule_keys: ["R1"] }],
        },
      ],
      assertions: [], cleanup: [], human_points: [],
    }],
    open_questions: [],
  };
}

/** 真正终止独立 Worker，只丢失回执；独立 HTTP 计数器保留目标系统事实。 */
async function runScenario(condition: Lookup): Promise<string> {
  const dataDir = await mkdtemp(join(tmpdir(), "runner-write-recovery-"));
  const model = await startStubModelServer();
  const unscoped = condition === "unscoped-404" || condition === "unscoped-200";
  model.plan = orderPlan(unscoped ? "/static-order" : "/lookup?key=${idempotency.key}");
  const receivedWrite = Promise.withResolvers<void>();
  const writeKeys: string[] = [];
  const orders: Array<{ id: string; key: string }> = [];
  const otherOrder = { id: "pre-existing-order", key: "another-request" };
  const verifiedIds: string[] = [];
  const verifiedCounts: number[] = [];
  let lookup: Lookup = condition;
  let lookupCount = 0;
  const target = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const respond = (status: number, body: unknown) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "POST" && url.pathname === "/orders") {
      const key = String(req.headers["idempotency-key"] ?? "");
      writeKeys.push(key);
      if (condition !== "absent" || writeKeys.length > 1) {
        // 有些服务接受幂等头但不会去重；重复投递是否发生必须由客户端控制并可独立观察。
        orders.push({ id: "order-" + (orders.length + 1), key });
      }
      if (writeKeys.length === 1) {
        receivedWrite.resolve();
        return;
      }
      respond(200, { id: orders.at(-1)?.id });
      return;
    }
    if (url.pathname === "/lookup") {
      lookupCount++;
      if (lookup === "unavailable") respond(503, { error: "unavailable" });
      else if (lookup === "malformed") respond(200, { unexpected: "no order identifier" });
      else {
        const order = orders.find((item) => item.key === url.searchParams.get("key"));
        respond(order ? 200 : 404, order ? { id: order.id } : { error: "missing" });
      }
      return;
    }
    if (url.pathname === "/static-order") {
      if (condition === "unscoped-200") respond(200, { id: otherOrder.id });
      else respond(404, { error: "missing" });
      return;
    }
    if (url.pathname.startsWith("/verify/")) {
      verifiedCounts.push(orders.length);
      verifiedIds.push(url.pathname.slice("/verify/".length));
      const matches = [...orders, otherOrder].some((order) => url.pathname === "/verify/" + order.id);
      respond(matches ? 200 : 404, matches ? { count: orders.length } : { error: "missing" });
      return;
    }
    respond(200, { status: "ok" });
  });
  target.listen(0, "127.0.0.1");
  await once(target, "listening");
  const address = target.address();
  assert(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const worker = spawn(process.execPath, [
    ...process.execArgv, fileURLToPath(import.meta.url), "--worker", dataDir, origin, model.url,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = "";
  worker.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk).slice(-1500); });
  const exited = once(worker, "exit");
  let runner: RunnerController | undefined;
  try {
    const timeout = setTimeout(() => receivedWrite.reject(new Error("等待首次写入超时")), 30_000);
    try {
      await Promise.race([receivedWrite.promise, exited.then(() => { throw new Error(diagnostic); })]);
    } finally {
      clearTimeout(timeout);
    }
    assert.equal(writeKeys.length, 1);
    assert.equal(orders.length, condition === "absent" ? 0 : 1);
    worker.kill("SIGKILL");
    const [, signal] = await exited;
    assert.equal(signal, "SIGKILL");
    const taskId = await readFile(join(dataDir, "task-id"), "utf8");

    // 使用实际租约到期时间；不修改数据库，不伪造恢复状态。
    const reader = await RunnerController.open({ dataDir, workerId: "observer" });
    try {
      const lease = reader.store.leaseOwner(taskId);
      if (lease) await delay(Math.max(0, lease.expires_at - Date.now() + 20));
    } finally {
      reader.close();
    }
    runner = await RunnerController.open({ dataDir, workerId: "replacement" });
    assert.equal(runner.store.task(taskId)?.status, "interrupted");
    await runner.runTaskNow(taskId);
    if (unscoped) {
      const observe = () => ({
        posted: writeKeys.length, createdIds: orders.map(order => order.id),
        recordedIds: runner!.store.listResources(taskId).map(row => row.identifier), verifiedIds: [...verifiedIds],
        taskStatus: runner!.store.task(taskId)?.status, stage: runner!.store.task(taskId)?.stage,
        outbox: runner!.store.listOutbox(taskId).map(row => row.status),
      });
      const expected = { posted: 1, createdIds: ["order-1"], recordedIds: [], verifiedIds: [],
        taskStatus: "paused", stage: "reconcile", outbox: ["unknown"] };
      const first = observe();
      assert.deepEqual(first, expected, condition + " 首次恢复观测 " + JSON.stringify(first));
      await runner.resumeTask(taskId);
      await runner.runTaskNow(taskId);
      const retried = observe();
      assert.deepEqual(retried, expected, condition + " 再次恢复观测 " + JSON.stringify(retried));
      return condition + ": " + JSON.stringify({firstRecovery: first, explicitResume: retried});
    }
    const needsRecheck = condition === "unavailable" || condition === "malformed";
    if (needsRecheck) {
      assert.equal(writeKeys.length, 1, `${condition} 对账未给出结论，却再次投递写入`);
      assert.equal(orders.length, 1);
      assert.deepEqual(verifiedCounts, [], "未决时不能执行下游步骤");
      assert.equal(runner.store.task(taskId)?.status, "paused");
      assert.equal(runner.store.task(taskId)?.stage, "reconcile");
      assert.deepEqual(runner.store.listOutbox(taskId).map((row) => row.status), ["unknown"]);
      await runner.resumeTask(taskId);
      await runner.runTaskNow(taskId);
      assert.equal(runner.store.task(taskId)?.status, "paused");
      assert.equal(writeKeys.length, 1, "再次检查仍未知时也不能执行写入");
      assert.deepEqual(verifiedCounts, []);
      lookup = "found";
      await runner.resumeTask(taskId);
      await runner.runTaskNow(taskId);
    }
    assert.equal(runner.store.task(taskId)?.status, "completed");
    assert.equal(orders.length, 1);
    assert.equal(writeKeys.length, condition === "absent" ? 2 : 1);
    assert.ok(writeKeys[0], "所有外部写入都要带稳定的幂等键");
    assert.equal(new Set(writeKeys).size, 1);
    assert.deepEqual(verifiedCounts, [1]);
    const resumed = runner.store.listAttempts(taskId).at(-1);
    assert(resumed);
    assert.equal(resumed.status, "passed", "续跑的下游步骤应通过");
    const verified = runner.store.listSteps(resumed.id).find((step) => step.step_id === "verify");
    assert(verified);
    assert.equal(verified.status, "passed");
    const checks: AssertionResult[] = JSON.parse(String(verified.assertions_json));
    assert.deepEqual(checks.map(({ actual, expected, passed }) => ({ actual, expected, passed })),
      [{ actual: 1, expected: 1, passed: true }], "必须有下游订单数的真实断言证据");
    const resources = runner.store.listResources(taskId);
    assert.deepEqual(resources.map((row) => row.identifier), [orders[0]!.id]);
    assert.ok(lookupCount >= (needsRecheck ? 3 : 1));
    const result = runner.store.latestReport(taskId);
    assert(result);
    const report: ReportData = JSON.parse(result.json);
    const conclusion = condition === "absent" ? "passed" : "unknown";
    assert.deepEqual(report.cases.map((item) => item.conclusion), [conclusion],
      "原写请求声明了 HTTP 200 断言，查到已创建的订单仍无法验证当时的 HTTP 响应");
    assert.equal(report.counts.passed, conclusion === "passed" ? 1 : 0);
    assert.equal(report.counts.unknown, conclusion === "unknown" ? 1 : 0);
    return `${condition}: writes=${writeKeys.length} orders=${orders.length} verifies=${verifiedCounts.length} resources=${resources.length} report=${conclusion}`;
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill("SIGKILL");
      await exited;
    }
    runner?.close();
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    await model.close();
    await rm(dataDir, { recursive: true, force: true });
  }
}

export async function verifyWriteRecovery(): Promise<string> {
  const scenarios: Lookup[] = ["found", "unavailable", "malformed", "absent", "unscoped-404", "unscoped-200"];
  const outcomes = await Promise.allSettled(scenarios.map(runScenario));
  const failures = outcomes.flatMap((outcome, index) => outcome.status === "rejected"
    ? [scenarios[index] + ": " + String(outcome.reason)] : []);
  assert.deepEqual(failures, [], "对账恢复场景必须分别满足写入、续跑及资源约束");
  return outcomes.flatMap((outcome) => outcome.status === "fulfilled" ? [outcome.value] : []).join(" / ");
}

if (process.argv[2] === "--worker") {
  await runInitialWorker(process.argv[3]!, process.argv[4]!, process.argv[5]!);
} else if (process.argv[2] === "--verify-write-recovery") {
  console.log(await verifyWriteRecovery());
}
