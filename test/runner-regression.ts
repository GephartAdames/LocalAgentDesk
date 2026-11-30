/**
 * runner 工程回归：不依赖真实模型，验证状态机、租约、对账、编译与报告口径。
 *
 * 覆盖验收里可程序化判定的部分（F02–F06、F09 的核心语义），真实模型与真实浏览器由
 * runner-e2e.ts 单独验证；本文件结果只计为工程验证。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { openRunnerDatabase } from "../src/runner/db.js";
import { Store } from "../src/runner/store.js";
import { compileCase } from "../src/runner/compile.js";
import { validatePlan } from "../src/runner/validate.js";
import { queryReconcile } from "../src/runner/cleanup.js";
import { buildReport } from "../src/runner/report.js";
import { stageReport } from "../src/runner/reporting.js";
import { startStubModelServer } from "./support/stub-model.js";
import { RunnerController } from "../src/runner/controller.js";
import { taskInputSchema, type TestCase } from "../src/runner/types.js";

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
async function check(name: string, operation: () => Promise<void> | void): Promise<void> {
  try {
    await operation();
    results.push({ name, ok: true, detail: "" });
    console.log(`  ok  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
    console.log(`  FAIL ${name}: ${results.at(-1)!.detail}`);
  }
}

/** 构造最小可用任务数据：环境、账号、任务、材料。 */
function seedTask(store: Store): { taskId: string; environmentId: string } {
  const environmentId = store.createEnvironment({
    name: "regression-env",
    baseUrl: "http://127.0.0.1:9",
    apiBaseUrl: "http://127.0.0.1:9",
    healthPath: "/healthz",
    appVersion: "1.0.0",
    browser: "none",
  });
  const accountId = store.createAccount({ environmentId, name: "u", username: "u", password: "", role: "user" });
  const input = taskInputSchema.parse({
    title: "回归任务",
    goal: "验证状态机",
    environmentId,
    accountId,
    materialTexts: [{ name: "req.md", content: "- R1：必须返回 200" }],
    executors: ["api"],
  });
  const taskId = store.createTask({
    taskInput: input,
    snapshot: {
      version: 1,
      task: { appVersion: "1.0.0", codeCommit: "" },
      environment: { id: environmentId, name: "regression-env", baseUrl: "http://127.0.0.1:9", appVersion: "1.0.0" },
      account: { id: accountId, username: "u", role: "user" },
      materials: [],
    },
    snapshotHash: "hash",
    budget: input.budget,
  });
  return { taskId, environmentId };
}

const TEMP_ROOTS: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "runner-regression-"));
  TEMP_ROOTS.push(dir);
  return dir;
}

async function main(): Promise<void> {
  // F03：两个 Store（模拟两个 Worker）争抢同一任务，只有一方拿到租约。
  const root = await tempRoot();
  const db = await openRunnerDatabase(join(root, "runner.db"));
  const workerA = new Store(db, "worker-A");
  const workerB = new Store(db, "worker-B");
  const { taskId } = seedTask(workerA);
  await check("HTTP 证据去除结构化凭据并保留完整业务数组", () => {
    const entries = Array.from({ length: 240 }, (_, i) => i);
    const id = workerA.addEvidence({ taskId, kind: "api-response", content: {
      request: { url: "http://example.test/items?q=items&access_token=fixture-credential",
        headers: { Authorization: "fixture-credential" }, body: { password: "fixture-credential", captcha: "fixture-credential" } },
      response: { headers: { "set-cookie": "fixture-credential" }, body: { accessToken: "fixture-credential", entries } },
    } });
    const json = String(workerA.evidence(id)!.content_json);
    assert.ok(!json.includes("fixture-credential"));
    const payload = JSON.parse(json);
    assert.deepEqual(payload.response.body.entries, entries);
    assert.equal(new URL(payload.request.url).searchParams.get("q"), "items");
  });
  await check("F03 租约互斥：同一任务只有一个有效所有者", () => {
    assert.equal(workerA.tryAcquireLease(taskId), true, "A 应拿到租约");
    assert.equal(workerB.tryAcquireLease(taskId), false, "B 不应拿到租约");
    assert.equal(workerB.leaseOwner(taskId)?.worker_id, "worker-A");
    workerA.releaseLease(taskId);
    assert.equal(workerB.tryAcquireLease(taskId), true, "释放后 B 可接管");
    workerB.releaseLease(taskId);
  });

  // F04：已结束的尝试不接受迟到结果，原结论不被覆盖。
  await check("F04 迟到结果写入 late_results，不覆盖原尝试", () => {
    const run = workerA.createRun(taskId, "initial");
    const attemptId = workerA.createAttempt({
      taskId,
      runId: run.id,
      caseKey: "case_a",
      assetId: null,
      assetRevision: null,
    });
    assert.equal(workerA.finishAttempt(attemptId, "passed", "passed"), true);
    assert.equal(workerA.finishAttempt(attemptId, "failed", "failed", "迟到失败"), false);
    const fresh = workerA.attempt(attemptId);
    assert.equal(fresh?.conclusion, "passed", "原结论必须保留");
    const late = workerA.all<{ applied: number }>("SELECT applied FROM late_results WHERE attempt_id=?", attemptId);
    assert.equal(late.length, 1, "迟到结果必须留痕");
    assert.equal(Number(late[0]!.applied), 0);
  });

  // F06：绑定已结束尝试的人工交互必须被拒绝。
  await check("F06 过期交互拒绝应用到新执行上下文", async () => {
    // 用控制器自己的库建任务：交互拒绝逻辑在控制器里，必须与它读同一个数据库。
    const controller = await RunnerController.open({ dataDir: await tempRoot(), workerId: "worker-F06" });
    try {
      const seeded = seedTask(controller.store);
      const run = controller.store.createRun(seeded.taskId, "initial");
      const attemptId = controller.store.createAttempt({
        taskId: seeded.taskId,
        runId: run.id,
        caseKey: "case_b",
        assetId: null,
        assetRevision: null,
      });
      const interactionId = controller.store.createInteraction({
        taskId: seeded.taskId,
        attemptId,
        environmentId: seeded.environmentId,
        kind: "captcha",
        prompt: "验证码",
        stepIndex: 2,
      });
      // 执行已结束（尝试失败），交互尚未被消费。
      controller.store.finishAttempt(attemptId, "failed", "failed", "结束");
      const rejected = await controller.answerInteraction(interactionId, { answer: "123456" });
      assert.equal(rejected.ok, false, "执行已结束的交互必须被拒绝");
      const state = controller.store.one<{ status: string }>("SELECT status FROM interactions WHERE id=?", interactionId);
      assert.equal(state?.status, "expired", "被拒绝的交互应标记过期");
    } finally {
      controller.close();
    }
  });

  // 暂停/取消的最终状态语义（控制器只依赖数据库标志）。
  await check("F05 取消后状态与记录一致", async () => {
    const controller = await RunnerController.open({ dataDir: await tempRoot(), workerId: "worker-C" });
    try {
      const seeded = seedTask(controller.store);
      await controller.cancelTask(seeded.taskId);
      controller.applyControl(seeded.taskId);
      const task = controller.store.task(seeded.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.stop_reason, "用户取消");
    } finally {
      controller.close();
    }
  });

  // 预算停止不写成引擎错误。
  await check("F07 预算耗尽状态为 stopped_budget", async () => {
    const controller = await RunnerController.open({ dataDir: await tempRoot(), workerId: "worker-D" });
    try {
      const seeded = seedTask(controller.store);
      const budget = { maxModelCalls: 0, maxAttempts: 0, maxRepairs: 0, maxWallClockMs: 1000 };
      controller.store.updateTask(seeded.taskId, { status: "running", started_at: Date.now() });
      assert.match(controller.budgetExceeded(seeded.taskId, budget as never), /预算耗尽/);
    } finally {
      controller.close();
    }
  });

  // F02：写入结果未知时，queryReconcile 三态必须区分「命中/未命中/查询失败」。
  await check("F02 对账三态：命中 / 未命中 / 查询失败", async () => {
    let mode: "hit" | "miss" | "boom" = "hit";
    let payload: unknown = { data: { id: "ORD-1" } };
    let requests = 0;
    let lastTarget = "";
    const server = createServer((req, res) => {
      requests++;
      lastTarget = req.url ?? "";
      if (mode === "boom") {
        req.socket.destroy();
        return;
      }
      res.writeHead(mode === "hit" ? 200 : 404, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("端口异常");
    const environment = {
      id: "env",
      baseUrl: `http://127.0.0.1:${address.port}`,
      apiBaseUrl: `http://127.0.0.1:${address.port}`,
      auth: {},
    };
    try {
      const hit = await queryReconcile({ path: "/api/orders/ORD-1", jsonPath: "data.id" }, environment, null);
      assert.equal(hit, "ORD-1");
      const key = "ORD&+/?x=%24#A";
      const component = "${idempotency.key}";
      const bound = (path: string, query?: Record<string, string>) => queryReconcile(
        { path, query, jsonPath: "data.id" }, environment, null, key, [], true,
      );
      const beforeUnbound = requests;
      for (const path of [
        "/orders/other", "/orders#" + component, "/orders?" + component + "=value",
        "/orders?key=prefix-" + component, "/orders?key=" + component + "&key=other",
        "/orders/" + component + "/../other",
        "http://user:" + component + "@127.0.0.1:" + address.port + "/orders",
      ]) assert.equal(await bound(path), null, path);
      assert.equal(await bound("/orders?key=" + component, { key: "other" }), null);
      assert.equal(requests, beforeUnbound, "未绑定的查单不得请求错误的目标对象");
      for (const [path, query] of [
        ["/orders?key=" + component, undefined], ["/orders", { key: component }],
      ] as const) {
        assert.equal(await bound(path, query), "ORD-1");
        const url = new URL(lastTarget, environment.baseUrl);
        assert.deepEqual([...url.searchParams], [["key", key]], "特殊字符必须完整抵达单个查询值");
      }
      assert.equal(await bound("/orders/" + component), "ORD-1");
      assert.equal(lastTarget, "/orders/" + encodeURIComponent(key));
      const byKey = { path: "/api/orders", query: { key: "${idempotency.key}" }, jsonPath: "data[0].id" };
      for (const malformed of [{}, { data: null }, { data: [{}] }, { data: [{ id: "X" }, { id: "Y" }] }]) {
        payload = malformed;
        assert.equal(await queryReconcile(byKey, environment, null, "case-key"), null);
      }
      payload = { data: [] };
      assert.equal(await queryReconcile(byKey, environment, null, "case-key"), undefined);
      assert.equal(await queryReconcile({ ...byKey, query: {} }, environment, null, "case-key"), null);
      payload = { data: [{ id: "ORD-1" }] };
      assert.equal(await queryReconcile(byKey, environment, null, "case-key"), "ORD-1");
      const before = requests;
      assert.equal(await queryReconcile({ ...byKey, method: "POST" }, environment, null, "case-key"), null);
      assert.equal(requests, before);
      mode = "miss";
      assert.equal(await queryReconcile({ path: "/api/orders/ORD-2" }, environment, null), undefined);
      mode = "boom";
      assert.equal(await queryReconcile({ path: "/api/orders/ORD-3" }, environment, null), null);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((yes) => server.close(() => yes()));
    }
  });

  // 清理失败必须留痕，而不是被静默跳过。
  await check("F09 清理失败单独记录", async () => {
    const controller = await RunnerController.open({ dataDir: await tempRoot(), workerId: "worker-E" });
    try {
      const seeded = seedTask(controller.store);
      controller.store.updateTask(seeded.taskId, { stage: "cleanup" });
      controller.store.addResource({
        taskId: seeded.taskId,
        environmentId: seeded.environmentId,
        type: "order",
        identifier: "ORD-x",
        cleanup: { method: "DELETE", path: "/api/orders/${resource.id}" },
      });
      // 环境指向不可达端口：清理请求必然失败。
      controller.store.addEvent(seeded.taskId, "info", "cleanup", "准备清理");
      const resources = controller.store.listResources(seeded.taskId, "created");
      assert.equal(resources.length, 1);
      controller.store.markResource(String(resources[0]!.id), "cleanup_failed", "连接失败");
      assert.equal(controller.store.listResources(seeded.taskId, "cleanup_failed").length, 1);
      const report = buildReport(controller.store, seeded.taskId, {
        evidenceRoot: "/tmp",
        model: { baseUrl: "x", model: "m", apiBackend: "chat_completions" },
        environment: { id: "e", name: "n", baseUrl: "http://x", appVersion: "1" },
      });
      assert.equal(report.cleanup.failed, 1);
      assert.ok(report.acceptanceNotes.some((note) => note.includes("清理失败")));
    } finally {
      controller.close();
    }
  });

  // 编译：human.* 自动补步骤；未知业务变量保持未闭合。
  await check("资产编译：human.* 自动补步骤，未知变量报错", () => {
    const testCase: TestCase = {
      case_key: "case_compile",
      title: "编译",
      purpose: "",
      rule_keys: ["R1"],
      type: "api",
      preconditions: [],
      data: { sku: "SKU-RICH" },
      steps: [
        { action: "http", method: "POST", path: "/api/orders", json: { sku: "${data.sku}", captcha: "${human.code}" } },
        { action: "http", method: "GET", path: "/api/x", query: { q: "${data.missing}" } },
      ],
      assertions: [],
      cleanup: [],
      human_points: [],
    };
    const compiled = compileCase(testCase);
    assert.equal(compiled.insertedHumanSteps.length, 1, "应插入 1 个人工步骤");
    assert.equal(compiled.testCase.steps[0]!.action, "human");
    assert.deepEqual(
      compiled.unresolved.map((item) => item.variable),
      ["data.missing"],
      "只报告真正未定义的变量",
    );
  });

  // 计划校验：规则溯源、重复 key、执行器授权。
  await check("计划校验：规则溯源与执行器授权", () => {
    const plan = {
      goal_summary: "",
      coverage: [{ id: "C1", statement: "库存不足必须拒单", rule_keys: ["R1"] }],
      cases: [
        {
          case_key: "case_dup",
          title: "a",
          rule_keys: ["R1"],
          type: "ui",
          steps: [{ action: "goto", path: "/" }],
          assertions: [],
          cleanup: [],
        },
        {
          case_key: "case_dup",
          title: "b",
          rule_keys: ["R9"],
          type: "api",
          steps: [{ action: "http", method: "GET", path: "/api/x", assert: [{ target: "status", expected: 200, rule_keys: ["R9"] }] }],
          assertions: [],
          cleanup: [],
        },
      ],
      open_questions: [],
    };
    const result = validatePlan(plan, [{ rule_key: "R1", status: "confirmed" }], { executors: ["api"], allowedWrites: false });
    assert.equal(result.ok, false);
    const areas = result.issues.map((issue) => issue.area);
    assert.ok(areas.includes("case"), "重复 case_key 应报错");
    assert.ok(result.issues.some((issue) => issue.issue.includes("执行器")), "未授权执行器应报错");
    assert.ok(result.issues.some((issue) => issue.issue.includes("R9")), "不存在的规则应报错");
  });

  // 报告口径：结论汇总等于计划数，失败必须有证据索引。
  await check("报告口径：计数自洽", async () => {
    const store = new Store(await openRunnerDatabase(join(await tempRoot(), "r.db")), "worker-F");
    const seeded = seedTask(store);
    store.replaceRules(seeded.taskId, [{ key: "R1", text: "必须 200", category: "business", status: "confirmed", quote: "", origin: "model" }]);
    store.savePlan(
      seeded.taskId,
      1,
      { coverage: [{ id: "C1", statement: "s", rule_keys: ["R1"] }], cases: [], open_questions: [] },
      [{ id: "C1", statement: "s", ruleKeys: ["R1"] }],
      [
        { caseKey: "case_ok", title: "ok", type: "api", ruleKeys: ["R1"], caseJson: {}, execability: "executable", blockedReason: "" },
        { caseKey: "case_bad", title: "bad", type: "api", ruleKeys: ["R1"], caseJson: {}, execability: "executable", blockedReason: "" },
      ],
      "test",
    );
    const run = store.createRun(seeded.taskId, "initial");
    const ok = store.createAttempt({ taskId: seeded.taskId, runId: run.id, caseKey: "case_ok", assetId: null, assetRevision: null });
    store.finishAttempt(ok, "passed", "passed");
    const bad = store.createAttempt({ taskId: seeded.taskId, runId: run.id, caseKey: "case_bad", assetId: null, assetRevision: null });
    store.finishAttempt(bad, "failed", "failed", "断言失败");
    store.addEvidence({ taskId: seeded.taskId, attemptId: bad, caseKey: "case_bad", kind: "api-response", summary: "证据" });
    const report = buildReport(store, seeded.taskId, {
      evidenceRoot: "/tmp",
      model: { baseUrl: "x", model: "m", apiBackend: "chat_completions" },
      environment: { id: "e", name: "n", baseUrl: "http://x", appVersion: "1" },
    });
    assert.equal(report.counts.planned, 2);
    assert.equal(report.counts.passed, 1);
    assert.equal(report.counts.failed, 1);
    const total = report.counts.passed + report.counts.failed + report.counts.blocked + report.counts.not_run + report.counts.cancelled + report.counts.unknown;
    assert.equal(total, report.counts.planned);
    assert.ok(report.cases.find((item) => item.case_key === "case_bad")!.evidence_ids.length > 0);
    store.close();
  });

  await check("用例级断言解析提取值并独立核对不同字段", async () => {
    const controller = await RunnerController.open({ dataDir: await tempRoot() });
    const model = await startStubModelServer();
    const target = createServer((req, res) => {
      const body = req.url === "/empty" ? {} : { price: req.url === "/repriced" ? 200 : 100, total: 100, discount: 0 };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    try {
      const address = target.address();
      assert.ok(address && typeof address === "object");
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const environmentId = controller.createEnvironment({ name: "receipt", baseUrl, apiBaseUrl: baseUrl, appVersion: "fixture" });
      await controller.saveSettings({ model: { baseUrl: model.url, model: "stub" } });
      const assertion = (path: string, expected: string | number) => ({ target: "json", path, expected, rule_keys: ["R1"] });
      model.rules = { rules: ["R1", "R2"].map(key => ({ key, text: "下单必须成功", category: "business", status: "confirmed", source_quote: "下单必须成功" })), open_questions: [] };
      model.reportReviewDelayMs = 2200;
      model.plan = {
        coverage: [{ id: "C1", statement: "金额核对", rule_keys: ["R1"] }],
        cases: [
          { case_key: "extracted_value", assertions: [assertion("total", "${price}")] },
          { case_key: "different_field", assertions: [assertion("discount", 100)] },
          { case_key: "alias_as_path", assertions: [], stepAssertions: [assertion("extracted", "non-empty")] },
          {
            case_key: "covered_rule", assertions: [assertion("price", 100)],
            stepAssertions: [{ ...assertion("price", 100), rule_keys: ["R1", "R2"] }],
            extraSteps: [
              { action: "human", kind: "approval", prompt: "核对金额", answerVar: "human.confirm" },
              { action: "http", method: "GET", path: "/empty" },
            ],
          },
          {
            case_key: "repriced", assertions: [assertion("total", "${price}")],
            stepAssertions: [assertion("total", "${price}")],
            extraSteps: [{ action: "http", method: "GET", path: "/repriced", extract: { price: "price" } }],
          },
        ].map(spec => ({
          ...spec, title: spec.case_key, type: "api", rule_keys: ["R1"],
          steps: [
            { action: "http", method: "GET", path: "/receipt", extract: { price: "price", extracted: "price" }, assert: spec.stepAssertions ?? [assertion("price", 100)] },
            ...(spec.extraSteps ?? []),
          ],
        })),
      };
      const { taskId } = await controller.createTask({
        title: "账单", goal: "核对账单金额", environmentId, materialTexts: [{ name: "rules", content: "下单必须成功" }],
        executors: ["api"], allowedWrites: false,
      });
      await controller.runTaskNow(taskId);
      const interactions = controller.store.pendingInteractions(taskId);
      assert.equal(interactions.length, 1);
      await controller.answerInteraction(String(interactions[0]!.id), { answer: "确认" });
      await controller.runTaskNow(taskId);
      const report = controller.report(taskId).json as ReturnType<typeof buildReport>;
      const observed = Object.fromEntries(report.cases.map(item => [item.case_key, [item.conclusion, item.assertion_passed, item.assertion_total]]));
      assert.equal(controller.store.listReviews(taskId, "report").length, 1, "超过一次租约心跳的报告复核也必须完成");
      assert.deepEqual(observed, {
        extracted_value: ["passed", 2, 2], different_field: ["failed", 1, 2], alias_as_path: ["failed", 0, 1],
        covered_rule: ["passed", 1, 1], repriced: ["failed", 1, 2],
      });
      assert.deepEqual(report.defects.map(item => item.case_key).sort(), ["different_field", "repriced"]);
      assert.deepEqual(report.candidateIssues.map(item => item.case_key), ["alias_as_path"]);
    } finally {
      target.closeAllConnections();
      await new Promise<void>(resolve => target.close(() => resolve()));
      await model.close();
      controller.close();
    }
  });

  await check("报告用量包含本次最终复核且各版独立", async () => {
    const controller = await RunnerController.open({ dataDir: await tempRoot() });
    const model = await startStubModelServer();
    try {
      await controller.saveSettings({ model: { baseUrl: model.url, model: "stub" } });
      const { taskId } = seedTask(controller.store);
      const jsonFile = (revision: number) => join(controller.paths.reportsRoot, `${taskId}-v${revision}.json`);
      for (const revision of [1, 2]) {
        await stageReport(controller, taskId, new AbortController().signal);
        const { calls, promptTokens, completionTokens } = controller.store.modelUsage(taskId);
        assert.equal(calls, revision);
        assert.equal(model.calls, revision);
        const expected = { modelCalls: calls, promptTokens, completionTokens };
        const { json, htmlPath } = controller.report(taskId);
        assert.deepEqual((json as ReturnType<typeof buildReport>).usage, expected);
        assert.deepEqual(JSON.parse(await readFile(jsonFile(revision), "utf8")).usage, expected);
        assert.ok((await readFile(htmlPath!, "utf8")).includes(`${calls} 次调用 · ${promptTokens} 输入 / ${completionTokens} 输出 tokens`));
      }
      assert.equal(JSON.parse(await readFile(jsonFile(1), "utf8")).usage.modelCalls, 1);
    } finally {
      await model.close();
      controller.close();
    }
  });

  // 中断识别：无租约的 running 任务在启动时转 interrupted。
  await check("F01 启动时识别中断任务", async () => {
    const rootDir = await tempRoot();
    const first = await RunnerController.open({ dataDir: rootDir, workerId: "worker-G" });
    const seeded = seedTask(first.store);
    first.store.updateTask(seeded.taskId, { status: "running", stage: "execute" });
    const run = first.store.createRun(seeded.taskId, "initial");
    first.store.createAttempt({ taskId: seeded.taskId, runId: run.id, caseKey: "case_x", assetId: null, assetRevision: null });
    first.close();
    const second = await RunnerController.open({ dataDir: rootDir, workerId: "worker-H" });
    try {
      const task = second.store.task(seeded.taskId);
      assert.equal(task?.status, "interrupted");
      const attempts = second.store.listAttempts(seeded.taskId);
      assert.equal(attempts[0]?.status, "unknown", "中断的尝试必须标为 unknown");
    } finally {
      second.close();
    }
    await delay(10);
  });

  await Promise.all(TEMP_ROOTS.map((dir) => rm(dir, { recursive: true, force: true })));
  const failed = results.filter((item) => !item.ok);
  console.log(`\n工程回归：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) {
    for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
    process.exitCode = 1;
  }
}

await main();
