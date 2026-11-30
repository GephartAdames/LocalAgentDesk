/**
 * runner 故障与恢复验证（工程验证）。
 *
 * 与 runner-regression.ts 的区别：这里不用替身，而是起真实 HTTP 目标服务、真实执行器、
 * 真实的控制器阶段推进，只把「模型」换成本地确定性规划（避免模型波动影响故障注入结论）。
 *
 * 覆盖：F01 进程中断识别 / F02 写入生效但响应丢失后对账 / F05 取消 / F07 预算耗尽 /
 * F09 阻塞、清理失败与未执行在报告中的呈现。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RunnerController } from "../src/runner/controller.js";
import { verifyWriteRecovery } from "./runner-write-recovery-e2e.js";
import { startStubModelServer } from "./support/stub-model.js";
import { startOrderApp } from "./fixtures/order-app/server.js";

const results: Array<{ id: string; name: string; ok: boolean; detail: string; evidence?: string }> = [];
async function check(id: string, name: string, operation: () => Promise<string | void>): Promise<void> {
  try {
    const evidence = await operation();
    results.push({ id, name, ok: true, detail: "", evidence: evidence ?? undefined });
    console.log(`  ok   ${id} ${name}${evidence ? ` → ${evidence}` : ""}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ id, name, ok: false, detail });
    console.log(`  FAIL ${id} ${name}: ${detail}`);
  }
}

const tempDirs: string[] = [];
async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `runner-fault-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

/** 规划模型：固定返回一份最小计划（登录 → 建单），确保故障注入聚焦在恢复语义上。 */
function planFor(caseKey: string, options: { orderPath?: string; quantity?: number; rules?: string[] } = {}): unknown {
  const ruleKeys = options.rules ?? ["R1"];
  return {
    goal_summary: "故障注入计划",
    coverage: [{ id: "C1", statement: "下单必须成功", rule_keys: ruleKeys }],
    cases: [
      {
        case_key: caseKey,
        title: "下单主流程",
        purpose: "为故障注入提供真实写操作",
        rule_keys: ruleKeys,
        type: "api",
        preconditions: [],
        data: {},
        steps: [
          {
            action: "http",
            id: "s1",
            name: "登录",
            method: "POST",
            path: "/login",
            json: { username: "${acct.username}", password: "${acct.password}" },
            extract: { token: "token" },
          },
          {
            action: "http",
            id: "products",
            name: "获取商品并提取 sku",
            method: "GET",
            path: "/api/products",
            headers: { Authorization: "Bearer ${token}" },
            extract: { sku: "data[stock>=1].sku" },
          },
          {
            action: "http",
            id: "s2",
            name: "发送验证码",
            method: "POST",
            path: "/api/captcha/send",
            headers: { Authorization: "Bearer ${token}" },
            extract: { hint: "hint" },
          },
          {
            action: "human",
            id: "s3",
            kind: "captcha",
            prompt: "读取 ${hint}",
            answerVar: "human.code",
          },
          {
            action: "http",
            id: "s4",
            name: "下单",
            method: "POST",
            path: options.orderPath ?? "/api/orders",
            headers: { Authorization: "Bearer ${token}" },
            json: { sku: "${sku}", quantity: options.quantity ?? 1, captcha: "${human.code}" },
            extract: { orderId: "data.id" },
            write: {
              resourceType: "order",
              idPath: "data.id",
              // 响应丢失时没有 orderId：按幂等键查询，验证「先查询核对」而不是重试写入。
              reconcile: { method: "GET", path: "/api/orders?key=${idempotency.key}", jsonPath: "data[0].id" },
              cleanup: { method: "DELETE", path: "/api/orders/${orderId}" },
            },
            assert: [
              { target: "status", expected: 200, rule_keys: ruleKeys },
              { target: "businessCode", path: "code", expected: "OK", rule_keys: ruleKeys },
            ],
          },
        ],
        assertions: [],
        cleanup: [],
        human_points: [],
      },
    ],
    open_questions: [],
  };
}

/** 手写用例：用于报告口径验证，不实际执行（计划阶段已完成，执行阶段会跳过已结束尝试）。 */
function manualCase(caseKey: string, ruleKeys: string[]): unknown {
  return {
    case_key: caseKey,
    title: caseKey,
    purpose: "报告口径",
    rule_keys: ruleKeys,
    type: "api",
    preconditions: [],
    data: {},
    steps: [{ action: "http", id: "s1", method: "GET", path: "/healthz" }],
    assertions: [],
    cleanup: [],
    human_points: [],
  };
}

async function main(): Promise<void> {
  const app = await startOrderApp({ port: 0 });
  const stub = await startStubModelServer();
  console.log(`目标应用 ${app.url} · 规划桩 ${stub.url}`);

  try {
    // F01：真实进程中断 —— 直接关闭一个正在执行任务的控制器实例，再让新实例接管。
    await check("F01", "执行中断后新进程识别为 interrupted 并可恢复", async () => {
      const dataDir = await tempDir("f01");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f01-a" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
      });
      const account = controller.createAccount({ environmentId: env, username: "buyer", password: "buyer-pass", role: "user" });
      await controller.saveAccountPassword(account.id, "buyer-pass");
      stub.plan = planFor("case_f01");
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      const { taskId } = await controller.createTask({
        title: "F01 中断",
        goal: "故障注入",
        environmentId: env,
        accountId: account.id,
        materialTexts: [{ name: "req.md", content: "- R1：下单必须成功" }],
        executors: ["api"],
      });
      // 只推进到「执行开始」：用 runTaskNow 的 promise 与人工等待制造在途状态。
      const running = controller.runTaskNow(taskId).catch(() => {});
      await delay(2500);
      const before = controller.detail(taskId) as { task: { status: string } };
      // 模拟进程猝死：不调用 stop()，直接关闭数据库连接并丢弃控制器。
      controller.close();
      await running.catch(() => {});
      const restarted = await RunnerController.open({ dataDir, workerId: "worker-f01-b" });
      try {
        const detail = restarted.detail(taskId) as {
          task: { status: string; stage: string };
          interactions: Array<{ id: string }>;
        };
        assert.ok(
          ["interrupted", "waiting_human", "running"].includes(detail.task.status),
          `新进程应识别中断或保持可恢复状态，实际 ${detail.task.status}（中断前 ${before.task.status}）`,
        );
        assert.equal(detail.task.stage, "execute");
        const attempts = restarted.store.listAttempts(taskId);
        assert.ok(attempts.every((attempt) => attempt.status !== "running"), "不应残留 running 尝试");
        // 恢复能力：重启后仍能把任务推进到完成（人工步骤由同一入口作答）。
        restarted.startWorkerLoop(300);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const current = restarted.detail(taskId) as {
            task: { status: string };
            interactions: Array<{ id: string }>;
          };
          for (const interaction of current.interactions) {
            await restarted.answerInteraction(interaction.id, { answer: "246810" });
          }
          if (["completed", "cancelled", "stopped_budget", "engine_error", "failed"].includes(current.task.status)) break;
          await delay(400);
        }
        await restarted.stop();
        const finalStatus = (restarted.detail(taskId) as { task: { status: string } }).task.status;
        assert.equal(finalStatus, "completed", `重启后应能完成，实际 ${finalStatus}`);
        return `status=${detail.task.status} → ${finalStatus} attempts=${attempts.map((a) => a.status).join(",")}`;
      } finally {
        await restarted.stop().catch(() => {});
        restarted.close();
      }
    });

    // F02：写入已生效但响应丢失 —— 目标服务建单成功后故意断开响应，恢复时必须先查询核对。
    await check("F02", "写入生效但响应丢失后先对账再续跑", async () => {
      const dataDir = await tempDir("f02");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f02" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
        auth: { type: "login", loginPath: "/login", tokenJsonPath: "token", headerName: "authorization", headerPrefix: "Bearer " },
      });
      const account = controller.createAccount({ environmentId: env, username: "buyer", password: "buyer-pass", role: "user" });
      await controller.saveAccountPassword(account.id, "buyer-pass");
      stub.plan = planFor("case_f02", { orderPath: "/__test/lose-response" });
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      const { taskId } = await controller.createTask({
        title: "F02 未知写入",
        goal: "故障注入",
        environmentId: env,
        accountId: account.id,
        materialTexts: [{ name: "req.md", content: "- R1：下单必须成功" }],
        executors: ["api"],
      });
      controller.startWorkerLoop(300);
      // 人工步骤由同一入口作答。
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const detail = controller.detail(taskId) as {
          task: { status: string };
          interactions: Array<{ id: string }>;
        };
        for (const interaction of detail.interactions) {
          await controller.answerInteraction(interaction.id, { answer: "246810" });
        }
        if (["completed", "interrupted", "stopped_budget", "engine_error", "failed"].includes(detail.task.status)) break;
        await delay(500);
      }
      const outbox = controller.store.listOutbox(taskId);
      assert.ok(outbox.length >= 1, "必须登记外部写入");
      const states = outbox.map((row) => String(row.status));
      assert.ok(
        states.includes("reconciled_applied"),
        `写入生效但响应丢失后必须对账确认已生效，实际 ${states.join(",")}`,
      );
      // 若对账可查询到已生效，必须记为 reconciled_applied 并保留资源标识，供清理使用。
      const reconciled = outbox.filter((row) => row.status === "reconciled_applied");
      if (reconciled.length) {
        assert.ok(reconciled.every((row) => String(row.response_summary).length > 0), "对账结果必须留证");
      }
      const events = (controller.detail(taskId) as { events: Array<{ stage: string; message: string }> }).events;
      const hasReconcileEvent = events.some((event) => event.stage === "reconcile" || event.message.includes("对账"));
      assert.ok(hasReconcileEvent || reconciled.length > 0, "恢复流程必须留下对账记录");
      // 对账确认生效的写入必须登记为可清理资源（否则成功写入会泄漏）。
      const resources = controller.store.listResources(taskId);
      assert.ok(resources.length >= 1, `对账生效的写入必须登记资源，实际 ${resources.length} 条`);
      await controller.stop();
      controller.close();
      return `outbox=${states} resources=${resources.length}`;
    });

    await check("F02c", "进程退出后按确认结果恢复写入", verifyWriteRecovery);

    // F05：取消 —— 在途任务收到取消后状态、尝试与运行记录一致。
    await check("F05", "取消后任务、尝试与运行记录一致", async () => {
      const dataDir = await tempDir("f05");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f05" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
      });
      const account = controller.createAccount({ environmentId: env, username: "buyer", password: "buyer-pass", role: "user" });
      await controller.saveAccountPassword(account.id, "buyer-pass");
      stub.plan = planFor("case_f05");
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      const { taskId } = await controller.createTask({
        title: "F05 取消",
        goal: "故障注入",
        environmentId: env,
        accountId: account.id,
        materialTexts: [{ name: "req.md", content: "- R1：下单必须成功" }],
        executors: ["api"],
      });
      const running = controller.runTaskNow(taskId).catch(() => {});
      await delay(1200);
      await controller.cancelTask(taskId);
      await running;
      const detail = controller.detail(taskId) as { task: { status: string } };
      assert.ok(
        ["cancelled", "interrupted", "waiting_human"].includes(detail.task.status),
        `取消后状态应确定，实际 ${detail.task.status}`,
      );
      const runningAttempts = controller.store.listAttempts(taskId).filter((attempt) => attempt.status === "running");
      assert.equal(runningAttempts.length, 0, "取消后不应残留 running 尝试");
      const state = detail.task.status;
      controller.close();
      return `status=${state}`;
    });

    // F07：预算耗尽 —— 模型预算为 0 时必须停在预算状态并保存进度。
    await check("F07", "预算耗尽后保存进度并标记 stopped_budget", async () => {
      const dataDir = await tempDir("f07");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f07" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
      });
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      const { taskId } = await controller.createTask({
        title: "F07 预算",
        goal: "故障注入",
        environmentId: env,
        materialTexts: [{ name: "req.md", content: "- R1：下单必须成功" }],
        executors: ["api"],
        budget: { maxModelCalls: 1, maxAttempts: 1, maxRepairs: 0, maxWallClockMs: 60_000 },
      });
      stub.plan = planFor("case_f07");
      await controller.runTaskNow(taskId).catch(() => {});
      const detail = controller.detail(taskId) as { task: { status: string; stopReason: string } };
      assert.equal(detail.task.status, "stopped_budget", `应停在预算状态，实际 ${detail.task.status}`);
      assert.match(detail.task.stopReason, /预算/);
      const attempts = controller.store.listAttempts(taskId);
      controller.close();
      return `status=${detail.task.status} attempts=${attempts.length}`;
    });

    // F09：阻塞 + 清理失败 + 未执行 —— 报告必须如实呈现三类结果。
    await check("F09", "阻塞、清理失败与未执行在报告中有准确计数", async () => {
      const dataDir = await tempDir("f09");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f09" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
      });
      const account = controller.createAccount({ environmentId: env, username: "buyer", password: "buyer-pass", role: "user" });
      await controller.saveAccountPassword(account.id, "buyer-pass");
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      const { taskId } = await controller.createTask({
        title: "F09 报告口径",
        goal: "故障注入",
        environmentId: env,
        accountId: account.id,
        materialTexts: [{ name: "req.md", content: "- R1：下单必须成功\n- R2：待确认规则" }],
        executors: ["api"],
        // 走「预算耗尽」这条真实路径，产生未执行用例。
        budget: { maxModelCalls: 5, maxAttempts: 0, maxRepairs: 0, maxWallClockMs: 60_000 },
      });
      // 手工构造：一条阻塞用例、一条未执行用例、一条清理失败的已执行用例。
      // 未执行由「执行次数预算耗尽」真实触发：maxAttempts=0 时执行阶段立即停止。
      const store = controller.store;
      store.replaceRules(taskId, [
        { key: "R1", text: "下单必须成功", category: "business", status: "confirmed", quote: "", origin: "stub" },
        { key: "R2", text: "尚待确认", category: "business", status: "pending", quote: "", origin: "stub" },
      ]);
      store.savePlan(
        taskId,
        1,
        { coverage: [{ id: "C1", statement: "s", rule_keys: ["R1"] }], cases: [], open_questions: [] },
        [{ id: "C1", statement: "s", ruleKeys: ["R1"] }],
        [
          { caseKey: "case_blocked", title: "阻塞", type: "api", ruleKeys: ["R2"], caseJson: manualCase("case_blocked", ["R2"]), execability: "blocked", blockedReason: "依赖未确认规则 R2" },
          { caseKey: "case_run", title: "已执行但清理失败", type: "api", ruleKeys: ["R1"], caseJson: manualCase("case_run", ["R1"]), execability: "executable", blockedReason: "" },
          { caseKey: "case_never", title: "未执行", type: "api", ruleKeys: ["R1"], caseJson: manualCase("case_never", ["R1"]), execability: "executable", blockedReason: "" },
        ],
        "fault-injection",
      );
      const run = store.createRun(taskId, "initial");
      const attemptId = store.createAttempt({ taskId, runId: run.id, caseKey: "case_run", assetId: null, assetRevision: null });
      store.finishAttempt(attemptId, "passed", "passed");
      store.addEvidence({ taskId, attemptId, caseKey: "case_run", kind: "api-response", summary: "证据" });
      const resourceId = store.addResource({
        taskId,
        environmentId: env,
        type: "order",
        identifier: "ORD-blocked",
        cleanup: { method: "DELETE", path: "/api/orders/${orderId}" },
        caseKey: "case_run",
      });
      store.markResource(resourceId, "cleanup_failed", "连接被拒绝");
      store.updateTask(taskId, { status: "completed", stage: "done" });
      // 通过控制器补出报告：直接复用 stageReport 的入口（runTaskNow 会重跑阶段，这里用内部入口）。
      const report = (controller as unknown as { services: { report: (id: string) => unknown } }).services;
      void report;
      // 控制器唯一入口：重新入队后由控制器推进到报告阶段（计划与尝试已存在，不会重复执行）。
      // 直接用 runTaskNow：状态 str>completed 不满足 resumeTask 的前置条件，改用「改回 queued」后推进。
      controller.store.updateTask(taskId, { status: "queued", stage: "report" });
      controller.store.addEvent(taskId, "info", "test", "F09 直接进入报告阶段");
      await controller.runTaskNow(taskId).catch((error: unknown) => {
        console.log("F09 runTaskNow 失败：", error instanceof Error ? error.message : error);
      });
      const reportDeadline = Date.now() + 60_000;
      while (Date.now() < reportDeadline) {
        const detail = controller.detail(taskId) as { task: { status: string } };
        if (detail.task.status === "completed") break;
        await delay(400);
      }
      const produced = controller.report(taskId).json as {
        counts: { planned: number; passed: number; blocked: number; not_run: number };
        cleanup: { failed: number };
        acceptanceNotes: string[];
      };
      assert.equal(produced.counts.planned, 3);
      assert.equal(produced.counts.blocked, 1, "阻塞用例必须计入 blocked");
      assert.equal(produced.counts.not_run, 1, "未执行用例必须计入 not_run");
      assert.equal(produced.counts.passed, 1);
      assert.equal(produced.cleanup.failed, 1, "清理失败必须单独计数");
      assert.ok(produced.acceptanceNotes.some((note) => note.includes("清理失败")));
      controller.close();
      return `counts=${JSON.stringify(produced.counts)} cleanupFailed=${produced.cleanup.failed}`;
    });

    // F08：定位失效 → 资产修订 → 复验；原失败与原证据保留。
    await check("F08", "定位修复产生新资产修订且原失败可查", async () => {
      const dataDir = await tempDir("f08");
      const controller = await RunnerController.open({ dataDir, workerId: "worker-f08" });
      const env = controller.createEnvironment({
        name: "order",
        baseUrl: app.url,
        apiBaseUrl: app.url,
        healthPath: "/healthz",
        appVersion: "1.4.0",
      });
      await controller.saveSettings({ model: { baseUrl: stub.url, model: "stub", apiBackend: "chat_completions", timeoutMs: 30000, maxOutputTokens: 4000 }, apiKey: "k" });
      // 计划里故意把登录按钮写成不存在的 testid：触发资产类失败与定位修复。
      stub.plan = {
        goal_summary: "定位修复",
        coverage: [{ id: "C1", statement: "登录页可提交", rule_keys: ["R1"] }],
        cases: [
          {
            case_key: "case_f08",
            title: "登录按钮定位失效",
            purpose: "F08",
            rule_keys: ["R1"],
            type: "ui",
            preconditions: [],
            data: {},
            steps: [
              { action: "goto", path: "/login" },
              { action: "fill", locator: { strategy: "testid", value: "username" }, value: "buyer" },
              { action: "fill", locator: { strategy: "testid", value: "password" }, value: "buyer-pass" },
              { action: "click", locator: { strategy: "testid", value: "login-submit-wrong" } },
              { action: "assert", assert: [{ target: "url", contains: "/orders", rule_keys: ["R1"] }] },
            ],
            assertions: [],
            cleanup: [],
            human_points: [],
          },
        ],
        open_questions: [],
      };
      const { taskId } = await controller.createTask({
        title: "F08 定位修复",
        goal: "故障注入",
        environmentId: env,
        materialTexts: [{ name: "req.md", content: "- R1：登录按钮可点击" }],
        executors: ["ui"],
      });
      await controller.runTaskNow(taskId).catch(() => {});
      const assets = controller.store.all<{ revision: number; status: string; source: string }>(
        "SELECT revision, status, source FROM assets WHERE task_id=? ORDER BY revision",
        taskId,
      );
      assert.ok(assets.length >= 2, `应产生新资产修订，实际 ${JSON.stringify(assets)}`);
      assert.ok(assets.some((asset) => asset.source === "repair"), "新修订来源应为 repair");
      const repairs = controller.store.listRepairs(taskId);
      assert.ok(repairs.some((repair) => repair.kind === "locator"), `应有定位修复记录，实际 ${JSON.stringify(repairs.map((r) => r.kind))}`);
      const attempts = controller.store.listAttempts(taskId);
      assert.ok(attempts.length >= 2, "复验应产生新尝试");
      assert.ok(attempts[0]!.status === "failed", "原尝试必须保留为失败");
      assert.ok(controller.store.listEvidence(taskId).length >= 1, "原失败证据必须保留");
      controller.close();
      return `assets=${assets.map((a) => `v${a.revision}:${a.source}`).join(",")} attempts=${attempts.length}`;
    });

    // 关闭响应注入端点：确认 F02 走的是真实断链，而非服务拒绝。
    await check("F02b", "响应丢失注入端点确实建单后断开连接", async () => {
      const before = app.state().orders.length;
      const controller = await RunnerController.open({ dataDir: await tempDir("f02b"), workerId: "worker-f02b" });
      try {
        const login = await fetch(`${app.url}/login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "buyer", password: "buyer-pass" }),
        });
        const session = (await login.json()) as { token: string };
        await fetch(`${app.url}/api/captcha/send`, {
          method: "POST",
          headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json" },
          body: "{}",
        });
        let threw = false;
        try {
          await fetch(`${app.url}/__test/lose-response`, {
            method: "POST",
            headers: { authorization: `Bearer ${session.token}`, "content-type": "application/json", "idempotency-key": "f02b-check" },
            body: JSON.stringify({ sku: "SKU-RICH", quantity: 1, captcha: "246810" }),
            signal: AbortSignal.timeout(5000),
          });
        } catch {
          threw = true;
        }
        assert.ok(threw, "注入端点必须让客户端收不到响应");
        const after = app.state().orders.length;
        assert.equal(after, before + 1, "服务端必须已经建单");
        return `orders ${before} → ${after}`;
      } finally {
        controller.close();
      }
    });
  } finally {
    await app.close();
    await stub.close();
    // 保留失败用例的数据目录以便定位；成功的目录也保留（体积小），由 .evidence 记录路径。
    void tempDirs;
  }

  const failed = results.filter((item) => !item.ok);
  const evidencePath = join(process.cwd(), "test", ".evidence", `faults-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(process.cwd(), "test", ".evidence"), { recursive: true });
  await writeFile(evidencePath, JSON.stringify({ at: new Date().toISOString(), app: "order-app-fixture", results }, null, 2));
  console.log(`\n故障验证：${results.length - failed.length}/${results.length} 通过（记录：${evidencePath}）`);
  if (failed.length) {
    for (const item of failed) console.log(`  - ${item.id} ${item.name}: ${item.detail}`);
    process.exitCode = 1;
  }
  const report = await readFile(evidencePath, "utf8");
  assert.ok(report.length > 0);
}

await main();
