/**
 * runner 端到端验收脚本（工程验证）。
 *
 * 覆盖：真实模型生成计划 → 真实 API 流程 → 真实浏览器流程 → 人工接管 → 已知缺陷与正常对照
 * → 资产复用 → 报告统计 → 数据清理。目标应用是本仓库 fixture（可重置），不是授权生产环境，
 * 结果只计为工程验证。
 *
 * 用法：
 *   RUNNER_MODEL_BASE_URL=... RUNNER_MODEL_ID=... RUNNER_MODEL_KEY=... \
 *     ../../node_modules/.bin/tsx test/runner-e2e.ts [--phase main|resume|all]
 */
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { RunnerController } from "../src/runner/controller.js";
import { verifyOrderReport } from "./support/verify-order-report.js";
import { startOrderApp, readAcceptanceAnswer, type OrderAppHandle } from "./fixtures/order-app/server.js";

const here = dirname(fileURLToPath(import.meta.url));
const requirementsPath = resolve(here, "fixtures/order-app/requirements.md");

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((yes, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", yes);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("端口分配失败");
  await new Promise<void>((yes) => server.close(() => yes()));
  return address.port;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

interface Harness {
  app: OrderAppHandle;
  controller: RunnerController;
  dataDir: string;
  evidenceDir: string;
}

async function createHarness(orderAppPort?: number): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), "runner-e2e-"));
  const port = orderAppPort ?? (await freePort());
  const app = await startOrderApp({ port });
  const controller = await RunnerController.open({ dataDir });
  return { app, controller, dataDir, evidenceDir: resolve(dataDir, "runner/evidence") };
}

async function configureModel(controller: RunnerController): Promise<void> {
  const baseUrl = env("RUNNER_MODEL_BASE_URL");
  const model = env("RUNNER_MODEL_ID");
  await controller.saveSettings({
    model: {
      baseUrl,
      model,
      apiBackend: "chat_completions",
      timeoutMs: 180000,
      maxOutputTokens: 24000,
    },
    apiKey: env("RUNNER_MODEL_KEY"),
  });
}

async function seedEnvironment(
  controller: RunnerController,
  app: OrderAppHandle,
): Promise<{ environmentId: string; buyerId: string; adminId: string }> {
  const environmentId = controller.createEnvironment({
    name: "order-app-fixture",
    baseUrl: app.url,
    apiBaseUrl: app.url,
    healthPath: "/healthz",
    appVersion: "1.4.0-order-app",
    // 目标环境的登录约定：执行、对账与清理都用它换取 Bearer token。
    auth: {
      type: "login",
      loginPath: "/login",
      usernameField: "username",
      passwordField: "password",
      tokenJsonPath: "token",
      headerName: "authorization",
      headerPrefix: "Bearer ",
    },
  });
  const buyer = controller.createAccount({
    environmentId,
    name: "buyer",
    username: "buyer",
    password: "buyer-pass",
    role: "user",
  });
  const admin = controller.createAccount({
    environmentId,
    name: "admin",
    username: "admin",
    password: "admin-pass",
    role: "admin",
  });
  await controller.saveAccountPassword(buyer.id, "buyer-pass");
  await controller.saveAccountPassword(admin.id, "admin-pass");
  return { environmentId, buyerId: buyer.id, adminId: admin.id };
}

/** 模拟同一入口里的人工处理：轮询待处理交互并按类型作答。 */
async function answerInteractions(
  controller: RunnerController,
  taskId: string,
  answerFor: (kind: string, prompt: string) => string | null,
  stopWhen?: () => boolean,
): Promise<Array<{ kind: string; answer: string; ok: boolean; message: string }>> {
  const handled: Array<{ kind: string; answer: string; ok: boolean; message: string }> = [];
  // 计划阶段可能很慢（真实模型 2–10 分钟），交互往往在之后才出现：
  // 用「进程级总超时」而不是固定起点，避免循环提前退出留下未处理的交互。
  const deadline = Date.now() + 45 * 60_000;
  while (Date.now() < deadline) {
    if (stopWhen?.()) break;
    const detail = controller.detail(taskId) as {
      task: { status: string };
      interactions: Array<{ id: string; kind: string; prompt: string }>;
    };
    for (const interaction of detail.interactions) {
      const answer = answerFor(interaction.kind, interaction.prompt);
      if (answer === null) continue;
      try {
        const result = await controller.answerInteraction(interaction.id, { answer });
        handled.push({ kind: interaction.kind, answer, ok: result.ok, message: result.message });
        console.log(`[acceptance] 人工处理 ${interaction.kind}/${interaction.id}: ${result.message}`);
        // 控制器在答复后自动把任务放回队列；这里只兜底处理「仍在等待」的情况。
        if (result.ok) await controller.resumeTask(taskId).catch(() => {});
      } catch (error) {
        // 单个交互失败不能中断整个作答循环：记录后继续处理其它待处理项。
        console.log(`[acceptance] 人工处理失败 ${interaction.id}: ${error instanceof Error ? error.message : error}`);
      }
    }
    // waiting_human 不是终态：只要还有待处理交互就继续轮询作答。
    if (["completed", "cancelled", "failed", "engine_error", "stopped_budget"].includes(detail.task.status)) break;
    await delay(500);
  }
  return handled;
}

async function waitForTask(controller: RunnerController, taskId: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  let stuckSince = Date.now();
  while (Date.now() < deadline) {
    const detail = controller.detail(taskId) as {
      task: { status: string };
      interactions: Array<{ id: string }>;
    };
    if (["completed", "cancelled", "failed", "engine_error", "stopped_budget"].includes(detail.task.status)) {
      return detail.task.status;
    }
    // 「等待人工但没有任何待处理交互」持续存在说明调度卡住，直接返回以便定位。
    if (detail.task.status === last) {
      if (Date.now() - stuckSince > 180_000 && detail.task.status === "waiting_human" && detail.interactions.length === 0) {
        return detail.task.status;
      }
    } else {
      last = detail.task.status;
      stuckSince = Date.now();
    }
    await delay(500);
  }
  return "timeout";
}

async function main(): Promise<void> {
  const phase = process.argv.includes("--phase") ? process.argv[process.argv.indexOf("--phase") + 1] : "main";
  const harness = await createHarness();
  const { app, controller, dataDir } = harness;
  const answer = (await readAcceptanceAnswer()) as {
    defects: Array<{ expectedCaseConclusion: string }>;
    controls: Array<{ expectedCaseConclusion: string }>;
    humanPoint: { code: string };
  };
  try {
    await configureModel(controller);
    const { environmentId, buyerId, adminId } = await seedEnvironment(controller, app);
    const detail0 = controller.detail;
    assert.equal(typeof detail0, "function");

    const { taskId } = await controller.createTask({
      title: "订单应用首版闭环",
      goal: "按需求验证订单应用的下单主流程、库存边界、权限与页面下单结果展示",
      mode: "generate",
      environmentId,
      accountId: buyerId,
      cleanupAccountId: adminId,
      materialPaths: [requirementsPath],
      executors: ["api", "ui"],
      allowedWrites: true,
      cleanupMode: "always",
      // 范围要点：必须覆盖库存不足（含部分库存）与页面下单结果展示。
      requiredTopics: ["库存不足", "result"],
      appVersion: "1.4.0-order-app",
      budget: { maxModelCalls: 30, maxAttempts: 30, maxRepairs: 3, maxWallClockMs: 25 * 60_000 },
    });
    console.log(`[acceptance] task=${taskId} dataDir=${dataDir}`);
    console.log(`[acceptance] 管理员账号 id=${adminId}（清理用）`);

    // 每个任务开始前重置目标应用：fixture 状态在用例间共享，库存会被成功下单扣减，
    // 不重置会让「低库存」用例在前序用例跑完后失去前置条件（这属于测试数据准备，不是产品缺陷）。
    app.reset();
    // 单入口：Worker 自动领取，人工处理在同一入口轮询作答。
    controller.startWorkerLoop(400);
    const answered = await answerInteractions(controller, taskId, (kind) => {
      if (kind === "captcha") return String(answer.humanPoint.code);
      if (kind === "approval") return "approve";
      return null;
    });
    const status = await waitForTask(controller, taskId, 15 * 60_000);
    const detail = controller.detail(taskId) as Record<string, unknown>;
    await writeFile(
      resolve(dataDir, "acceptance-detail.json"),
      JSON.stringify({ taskId, status, answered, detail }, null, 2),
    );
    console.log(`[acceptance] status=${status}`);
    if (status !== "completed") {
      const events = (detail.events as Array<{ severity: string; stage: string; message: string }>) ?? [];
      for (const event of events.slice(0, 12)) console.log(`[acceptance] event ${event.severity}/${event.stage}: ${event.message}`);
    }
    // 状态先落 completed 再出报告：这里给报告一个有限等待窗口，避免读到中间态。
    let report: { json: unknown; htmlPath: string | null } | null = null;
    const reviewTimeout = (await controller.getSettings()).model!.timeoutMs + 5000;
    const reportDeadline = Date.now() + reviewTimeout;
    while (Date.now() < reportDeadline && !report) {
      try {
        report = controller.report(taskId);
      } catch {
        await delay(500);
      }
    }
    if (!report) {
      console.error("[acceptance] 报告未生成，任务未走到报告阶段");
      process.exitCode = 1;
      await controller.stop();
      return;
    }
    const reportFile = resolve(dataDir, "runner/reports");
    const files = await readFile(resolve(reportFile, `${taskId}-v1.json`), "utf8").catch(() => "");
    await writeFile(
      resolve(dataDir, "acceptance-run.json"),
      JSON.stringify({ taskId, status, answered, report: report.json, reportFileBytes: files.length }, null, 2),
    );

    console.log(`[acceptance] interactions=${JSON.stringify(answered)}`);
    const summary = (report.json as { counts?: unknown; cases?: Array<{ case_key: string; conclusion: string }> }).counts;
    console.log(`[acceptance] counts=${JSON.stringify(summary)}`);
    const cases = (report.json as { cases: Array<{ case_key: string; conclusion: string; evidence_ids: string[] }> }).cases;
    for (const testCase of cases) {
      console.log(`[acceptance] ${testCase.case_key}: ${testCase.conclusion} (evidence ${testCase.evidence_ids.length})`);
    }
    const failed = cases.filter((item) => item.conclusion === "failed");
    const passed = cases.filter((item) => item.conclusion === "passed");
    assert.equal(status, "completed", `任务应完成，实际 ${status}`);
    assert.ok(passed.length >= 1, "至少应有正常对照用例通过");
    assert.ok(failed.length >= 1, "已知缺陷应产生失败");
    for (const testCase of cases) {
      assert.ok(testCase.evidence_ids.length > 0, `用例 ${testCase.case_key} 应有证据`);
    }
    // 预置缺陷必须被检出：至少一个失败用例的诊断类别是 product_defect。
    const diagnoses = (report.json as { diagnoses: Array<{ category: string }> }).diagnoses;
    assert.ok(
      diagnoses.some((item) => item.category === "product_defect"),
      `应诊断为产品缺陷，实际 ${JSON.stringify(diagnoses.map((item) => item.category))}`,
    );
    const cleanup = (report.json as { cleanup: { cleaned: number; failed: number } }).cleanup;
    console.log(`[acceptance] cleanup=${JSON.stringify(cleanup)}`);
    assert.equal(cleanup.failed, 0, "清理不应有失败");

    // 回归模式复用：同一环境再建一个任务，只用类似资产复核（这里验证资产复用计数）。
    if (phase === "all") {
      app.reset();
      const regression = await controller.createTask({
        title: "订单应用回归",
        goal: "复用既有资产回归下单主流程与库存边界",
        mode: "regression",
        environmentId,
        accountId: buyerId,
        cleanupAccountId: adminId,
        materialPaths: [requirementsPath],
        executors: ["api", "ui"],
        allowedWrites: true,
        cleanupMode: "always",
        appVersion: "1.4.0-order-app",
        // 复用首轮已验收的用例资产：只跑这些 case_key，不重新生成计划。
        reuseCaseKeys: cases.map((item) => item.case_key),
        reuseFromTaskId: taskId,
        budget: { maxModelCalls: 30, maxAttempts: 30, maxRepairs: 2, maxWallClockMs: 25 * 60_000 },
      });
      await answerInteractions(controller, regression.taskId, (kind) =>
        kind === "captcha" ? String(answer.humanPoint.code) : null,
      );
      const regressionStatus = await waitForTask(controller, regression.taskId, 15 * 60_000);
      // 回归任务同样在「先落状态后出报告」的顺序下运行：给报告留有限等待窗口。
      type RegressionReport = {
        counts: { planned: number; executed: number };
        cases: Array<{ case_key: string; conclusion: string }>;
      };
      let regressionReport: RegressionReport | null = null;
      const regressionReportDeadline = Date.now() + reviewTimeout;
      while (Date.now() < regressionReportDeadline && !regressionReport) {
        try {
          regressionReport = controller.report(regression.taskId).json as RegressionReport;
        } catch {
          await delay(500);
        }
      }
      assert.ok(regressionReport, "回归任务应生成报告");
      console.log(`[acceptance] regression status=${regressionStatus} task=${regression.taskId} counts=${JSON.stringify(regressionReport.counts)}`);
      assert.equal(regressionStatus, "completed", `回归任务应完成，实际 ${regressionStatus}`);
      assert.ok(regressionReport.counts.planned >= 1, "回归应复用既有用例");
      // 资产复用证据：regression 任务里这些资产的 run_count > 0，且来源标记为 reused。
      for (const item of cases) {
        const reused = controller.store.latestAsset(regression.taskId, item.case_key);
        assert.equal(reused?.source, "reused", item.case_key);
        assert.ok(Number(reused?.run_count) > 0, item.case_key);
        assert.deepEqual(JSON.parse(reused!.dsl_json), JSON.parse(controller.store.latestAsset(taskId, item.case_key)!.dsl_json));
      }
      console.log(`[acceptance] regression assets=${cases.length}`);
      verifyOrderReport(controller, regression.taskId);
    }
    verifyOrderReport(controller, taskId);
    await controller.stop();
  } finally {
    await controller.stop().catch(() => {});
    await app.close();
    controller.close();
  }
  console.log(`[acceptance] 证据目录：${harness.evidenceDir}`);
}

await main();
