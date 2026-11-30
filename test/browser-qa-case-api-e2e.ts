// 浏览器交互回归；刻意控制网络乱序及回执丢失，实际订单运行另由集成验收覆盖。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { QaLoops } from "../src/qaLoops.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const root = await mkdtemp(join(tmpdir(), "qa-case-api-browser-"));
const noModel = async () => {
  throw new Error("复跑冻结步骤无需模型");
};
const loops = new QaLoops(root, { executor: noModel, codex: noModel });
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
const approved = {
  id: "stock",
  title: "订单数量",
  steps: ["查看订单详情"],
  ruleIds: [1],
  rule: "订单数量为 1。",
  expected: "数量为 1",
  apiPlan: {
    steps: [
      {
        method: "GET",
        path: "/api/orders/fixture",
        assertions: [
          { target: "status", expected: 200 },
          { target: "json", path: "quantity", expected: 1 },
        ],
      },
    ],
  },
};
function seed(title: string, extras: string[] = []) {
  const cases = [
    approved,
    {
      ...approved,
      id: "ranking",
      title: "省内企业排行",
      apiPlan: undefined,
      browserPlan: {
        path: "/ranking",
        tableName: "企业排行表",
        role: "省级测试",
        columns: { name: "企业", province: "省份", count: "数量" },
        expectedRows: [{ name: "样本一", province: "测试省", count: 11 }],
      },
    },
    { ...approved, id: "manual", title: "阅读页面", apiPlan: undefined },
    { ...approved, id: "none", title: "零数量订单" },
    { ...approved, id: "other", title: "另一环境的对照" },
    ...extras.map((id) => ({ ...approved, id, title: "对照 " + id })),
  ];
  const hash = createHash("sha256")
    .update(JSON.stringify(cases, null, 2))
    .digest("hex");
  const run = {
    id: randomUUID(),
    title,
    taskKind: "test_cases",
    status: "reviewed",
    stage: "finished",
    requirement: "核对订单数量。",
    createdAt: Date.now(),
    designCases: cases,
    cases: [],
    bugs: [],
    evidence: [],
    attempts: 0,
    reviewedCaseHash: hash,
  };
  db.prepare("INSERT INTO qa_runs (id,request,owner,status,body) VALUES (?,?,?,?,?)").run(
    run.id,
    randomUUID(),
    process.pid,
    run.status,
    JSON.stringify(run),
  );
  return run;
}
const one = seed("订单 A"),
  two = seed("订单 B"),
  archived = seed("待恢复历史"),
  working = seed("执行中"),
  many = seed(
    "批次上限",
    Array.from({ length: 8 }, (_, i) => "extra-" + i),
  );
const server = await startFrontendServer({
  backend: {
    subscribe: () => () => {},
    getState: () => ({ settings: { theme: "system" } }),
  } as unknown as LocalAgentBackend,
  qaLoops: loops,
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(2500);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const path = (id: string) => "/api/qa-loops/" + id + "/case-execution";
  const initial = {
    runId: one.id,
    caseHash: one.reviewedCaseHash,
    records: [
      {
        id: randomUUID(),
        caseId: "stock",
        environment: "同名环境",
        build: "人工基线",
        actual: "人工观测",
        evidence: "人工记录",
        outcome: "failed",
        previousId: null,
        createdAt: Date.now(),
        source: "manual",
        environmentId: "",
      },
    ],
    defects: [] as Array<Record<string, string>>,
  };
  const envA = randomUUID(),
    envB = randomUUID();
  const environments = {
    environments: [
      { id: envA, name: "同名环境", appVersion: "1.0", baseUrl: "http://127.0.0.1:12201" },
      { id: envB, name: "同名环境", appVersion: "1.1", baseUrl: "http://127.0.0.1:12202" },
    ],
  };
  let opts = { environments: [] as typeof environments.environments };
  let view = structuredClone(initial);
  const control = {
    ...initial.records[0],
    id: randomUUID(),
    caseId: "none",
    source: "api",
    environmentId: envA,
    build: "对照基线",
    outcome: "passed",
  };
  view.records.push(control, {
    ...control,
    id: randomUUID(),
    caseId: "other",
    environmentId: envB,
  });
  await page.route("**" + path(one.id), (r) => r.fulfill({ json: view }));
  await page.route("**" + path(archived.id), (r) =>
    r.fulfill({ json: { ...initial, runId: archived.id, readOnlyReason: "缺少审定原件" } }),
  );
  await page.route("**/case-execution/environments", (r) => r.fulfill({ json: opts }));
  const posted: Array<Record<string, string | null>> = [];
  const seen = new Set<string>();
  let loseFirst = true;
  let delayNext = false;
  const delayed = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  await page.route("**" + path(one.id) + "/run", async (route) => {
    const body = route.request().postDataJSON();
    posted.push(body);
    if (!seen.has(body.requestId)) {
      seen.add(body.requestId);
      const record = {
        id: randomUUID(),
        caseId: body.caseId,
        environmentId: body.environmentId,
        environment: "同名环境",
        build: body.build,
        actual: body.build === "1.0" ? "quantity 实际为 2" : "quantity 实际为 1",
        evidence: "GET 200 · " + body.build,
        outcome: body.build === "1.0" ? "failed" : "passed",
        previousId: body.expectedPreviousId,
        createdAt: Date.now(),
        source: "api",
      };
      view.records.push(record);
      if (body.environmentId === envA)
        view.defects = [
          {
            id: "D-api",
            environmentId: envA,
            environment: "同名环境",
            caseId: "stock",
            firstFailureId: view.defects[0]?.firstFailureId || record.id,
            lastRecordId: record.id,
            status: record.outcome === "failed" ? "draft" : "regression_passed",
          },
        ];
    }
    if (loseFirst) {
      loseFirst = false;
      await route.abort("failed");
      return;
    }
    if (delayNext) {
      delayed.resolve();
      await release.promise;
    }
    await route.fulfill({ json: view });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(server.url + "/qa-loop.html#" + one.id);
  const card = page
    .locator(".design-case")
    .filter({ has: page.getByRole("heading", { name: "订单数量", exact: true }) });
  const manual = page
    .locator(".design-case")
    .filter({ has: page.getByRole("heading", { name: "阅读页面", exact: true }) });
  const dialog = page.locator("#case-api-editor");
  await card.getByRole("button", { name: "运行 API", exact: true }).click();
  assert.equal(await manual.getByRole("button", { name: /运行 API|回归 API/ }).count(), 0);
  await dialog.getByRole("link", { name: "配置测试环境" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "开始运行" }).isDisabled(), true);
  const configUrl = await dialog.getByRole("link", { name: "配置测试环境" }).getAttribute("href");
  await dialog.getByRole("button", { name: "取消" }).click();
  opts = environments;
  await card.getByRole("button", { name: "运行 API", exact: true }).click();
  await dialog.getByLabel("测试环境", { exact: true }).selectOption(envA);
  assert.equal(await dialog.getByLabel("构建版本", { exact: true }).inputValue(), "1.0");
  assert.ok(
    (await dialog.innerText()).includes("/api/orders/fixture") &&
      (await dialog.innerText()).includes("quantity"),
  );
  assert.equal(await dialog.getByLabel("实际结果").count(), 0);
  assert.equal(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth), true);
  await dialog.getByRole("button", { name: "开始运行" }).click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByRole("button", { name: "开始运行" }).click();
  await card.getByText("缺陷草稿", { exact: true }).waitFor();
  assert.equal(posted[0]!.requestId, posted[1]!.requestId);
  assert.equal(posted[0]!.expectedPreviousId, null);
  assert.deepEqual(
    Object.keys(posted[0]!).sort(),
    [
      "runId",
      "requestId",
      "caseId",
      "caseHash",
      "build",
      "environmentId",
      "expectedPreviousId",
    ].sort(),
  );
  assert.equal(posted[0]!.caseHash, one.reviewedCaseHash);
  const failedId = view.records.at(-1)!.id;
  await card.getByRole("button", { name: "回归 API", exact: true }).click();
  await dialog.getByRole("button", { name: "开始回归" }).waitFor();
  assert.equal(await dialog.getByLabel("测试环境").inputValue(), envA);
  await dialog.getByLabel("测试环境").selectOption(envB);
  await dialog.getByRole("button", { name: "开始运行" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(posted.at(-1)!.expectedPreviousId, null);
  assert.equal(await card.locator(".case-outcome").count(), 3);
  await card.getByRole("button", { name: "回归 API", exact: true }).click();
  await dialog.getByLabel("测试环境").selectOption(envA);
  await dialog.getByLabel("构建版本").fill("2.0");
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await card.getByText("同例回归通过", { exact: true }).waitFor();
  assert.equal(posted.at(-1)!.expectedPreviousId, failedId);
  await card.locator(".case-ledger summary").click();
  await card.locator(".case-entry").filter({ hasText: "API 自动执行" }).first().waitFor();
  assert.equal(await card.locator(".case-entry").filter({ hasText: "人工登记" }).count(), 1);
  await card.getByRole("button", { name: "登记复验", exact: true }).click();
  await page.locator("#case-editor").getByText("人工观测", { exact: false }).waitFor();
  await page.locator("#case-cancel").click();

  // 只选本环境有自动基线的对照。并发冲突保留勾选，丢回执重试复用同一份批量请求。
  type Batch = {
    cases: Array<{ caseId: string; expectedPreviousId: string }>;
    requestId: string;
    build: string;
    environmentId: string;
    caseHash: string;
  };
  const batches: Batch[] = [];
  const competing = { ...control, id: randomUUID(), build: "并发对照新版" };
  const prior = view.records.findLast(
    (row) => row.caseId === "stock" && row.source === "api" && row.environmentId === envA,
  )!;
  const partial = { ...prior, id: randomUUID(), build: "批量 2.1" };
  await page.route("**" + path(one.id) + "/regression", async (route) => {
    const batch = route.request().postDataJSON() as Batch;
    batches.push(batch);
    if (batches.length === 1) {
      view.records.push(competing);
      await route.fulfill({ status: 409, json: { error: "对照用例基线已更新，请核对。" } });
    } else if (batches.length === 2) {
      await route.abort("failed");
    } else if (batches.length === 3) {
      view.records.push(partial);
      await route.fulfill({
        status: 409,
        json: { code: "API_REQUEST_IN_PROGRESS", error: "同一批次正在执行，请稍后重试。" },
      });
    } else {
      await route.fulfill({ json: view });
    }
  });
  await card.getByRole("button", { name: "回归 API", exact: true }).click();
  const group = dialog.getByRole("group", { name: "同时回归" });
  const checkbox = group.getByRole("checkbox", { name: /零数量订单/ });
  await checkbox.waitFor();
  assert.equal(await checkbox.isChecked(), false);
  assert.equal(await group.getByRole("checkbox", { name: /另一环境的对照/ }).count(), 0);
  await checkbox.check();
  await dialog.getByLabel("测试环境").selectOption(envB);
  await group.getByRole("checkbox", { name: /另一环境的对照/ }).waitFor();
  assert.equal(await group.getByRole("checkbox", { name: /零数量订单/ }).count(), 0);
  await dialog.getByLabel("测试环境").selectOption(envA);
  assert.equal(await checkbox.isChecked(), false);
  await checkbox.check();
  await dialog.getByLabel("构建版本").fill("批量 2.1");
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await group.getByText(/并发对照新版/).waitFor();
  assert.equal(await checkbox.isChecked(), true);
  assert.equal(await dialog.getByLabel("构建版本").inputValue(), "批量 2.1");
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await dialog
    .getByRole("alert")
    .filter({ hasText: /同一批次正在执行/ })
    .waitFor();
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(batches[0]!.cases, [
    { caseId: "stock", expectedPreviousId: prior.id },
    { caseId: "none", expectedPreviousId: control.id },
  ]);
  assert.deepEqual(batches[1]!.cases, [
    { caseId: "stock", expectedPreviousId: prior.id },
    { caseId: "none", expectedPreviousId: competing.id },
  ]);
  assert.notEqual(batches[1]!.requestId, batches[0]!.requestId);
  assert.deepEqual(batches[1], batches[2]);
  assert.deepEqual(
    batches[2],
    batches[3],
    "已受理批次部分完成，重试仍须沿用原始基线和同一请求标识",
  );
  assert.equal(batches[2]!.environmentId, envA);
  assert.equal(batches[2]!.caseHash, one.reviewedCaseHash);

  // 任务切换期间返回的旧回执不能清空新环境或改写新任务。
  await card.getByRole("button", { name: "回归 API", exact: true }).click();
  delayNext = true;
  await dialog.getByRole("button", { name: "开始回归" }).click();
  await delayed.promise;
  await page.evaluate((id) => {
    location.hash = id;
  }, two.id);
  await card.getByRole("button", { name: "运行 API", exact: true }).click();
  await dialog.getByLabel("测试环境").selectOption(envB);
  await dialog.getByLabel("构建版本").fill("新任务草稿");
  const sent = page.waitForResponse((r) => r.url().endsWith(path(one.id) + "/run"));
  release.resolve();
  await sent;
  assert.equal(await dialog.getByLabel("构建版本").inputValue(), "新任务草稿");
  await dialog.getByRole("button", { name: "取消" }).click();
  // 刷新后从服务端读取未完成的动作，结束时回填真实结论并恢复报告入口。
  let reads = 0;
  await page.route("**" + path(working.id), (route) => {
    reads++;
    const response =
      reads === 1
        ? {
            runId: working.id,
            caseHash: working.reviewedCaseHash,
            records: [],
            defects: [],
            activeApiRuns: [
              { caseId: "stock", environmentId: envA, environment: "环境 A", build: "v3" },
            ],
          }
        : {
            runId: working.id,
            caseHash: working.reviewedCaseHash,
            records: [
              {
                ...initial.records[0],
                source: "api",
                environmentId: envA,
                environment: "环境 A",
                build: "v3",
                outcome: "passed",
                actual: "quantity 为 1",
              },
            ],
            defects: [],
          };
    return route.fulfill({ json: response });
  });
  await page.locator("#runs").selectOption(working.id);
  await card.getByText("环境 A · v3 · 执行中", { exact: true }).waitFor();
  assert.equal(await card.getByText("未执行", { exact: true }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "导出报告" }).count(), 0);
  await card
    .locator(".case-outcome")
    .getByText("环境 A · v3 · 通过", { exact: true })
    .waitFor({ timeout: 5000 });
  await page.getByRole("link", { name: "导出报告" }).waitFor();
  assert.ok(reads >= 2);
  // 达上限后才限制剩余勾选，取消一项立即可选其他项。
  await page.route("**" + path(many.id), (route) =>
    route.fulfill({
      json: {
        runId: many.id,
        caseHash: many.reviewedCaseHash,
        defects: [],
        records: many.designCases
          .filter((c) => c.id === "stock" || c.id.startsWith("extra-"))
          .map((c) => ({ ...control, id: randomUUID(), caseId: c.id })),
      },
    }),
  );
  await page.locator("#runs").selectOption(many.id);
  await card.getByRole("button", { name: "回归 API", exact: true }).click();
  const limitOptions = dialog.getByRole("group", { name: "同时回归" }).getByRole("checkbox");
  await limitOptions.first().waitFor();
  assert.equal(await limitOptions.count(), 8);
  for (let i = 0; i < 7; i++) await limitOptions.nth(i).check();
  assert.equal(await limitOptions.nth(7).isDisabled(), true);
  await dialog.getByText("最多可另选 7 条用例").waitFor();
  await limitOptions.nth(0).uncheck();
  assert.equal(await limitOptions.nth(7).isEnabled(), true);
  await dialog.getByRole("button", { name: "取消" }).click();
  await page.locator("#runs").selectOption(archived.id);
  await page.locator("#case-readonly").waitFor();
  assert.equal(await card.getByRole("button", { name: /运行 API|回归 API/ }).count(), 0);
  await page.goto(server.url + configUrl);
  assert.equal(await page.getByRole("tab", { name: "配置" }).getAttribute("aria-selected"), "true");
  // 同一页面、环境和构建下，只能沿用所选测试账号的原记录。
  const webPath = path(two.id);
  const role = "省级测试";
  const webAccounts = [
    { id: "acct-a", name: "测试员甲", role },
    { id: "acct-b", name: "测试员乙", role },
    { id: "acct-x", name: "其他角色", role: "全国测试" },
  ];
  const sample = {
    ...control,
    id: randomUUID(),
    caseId: "ranking",
    source: "browser",
    accountId: "acct-a",
    accountName: "测试员甲",
    role,
    hasScreenshot: true,
    outcome: "failed",
    build: "初版",
  };
  const webRecords = [sample];
  let otherAccountRunning = true;
  const webView = () => ({
    runId: two.id,
    caseHash: two.reviewedCaseHash,
    defects: [],
    records: webRecords,
    ...(otherAccountRunning && {
      activeApiRuns: [
        {
          caseId: "ranking",
          source: "browser",
          environmentId: envA,
          environment: "同名环境",
          accountId: "acct-a",
          accountName: "测试员甲",
          role,
          build: "中途复验",
        },
      ],
    }),
  });
  const webPosts: Array<Record<string, string | null>> = [];
  await page.route("**" + webPath, (r) => r.fulfill({ json: webView() }));
  await page.route("**" + webPath + "/browser-environments", (r) =>
    r.fulfill({
      json: {
        environments: [
          { ...environments.environments[0], accounts: webAccounts },
          { ...environments.environments[1], accounts: [] },
        ],
      },
    }),
  );
  await page.route("**" + webPath + "/browser", async (r) => {
    const body = r.request().postDataJSON();
    webPosts.push(body);
    if (webPosts.length === 1) {
      await r.abort("failed");
      return;
    }
    otherAccountRunning = false;
    webRecords.push({
      ...sample,
      id: randomUUID(),
      accountId: body.accountId,
      accountName: "测试员乙",
      outcome: "passed",
      build: body.build,
    });
    await r.fulfill({ json: webView() });
  });
  const imagePath = webPath + "/screenshots/" + sample.id;
  await page.route("**" + imagePath, (r) =>
    r.fulfill({
      contentType: "image/png",
      body: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X+ZkAAAAASUVORK5CYII=",
        "base64",
      ),
    }),
  );
  await page.goto(server.url + "/qa-loop.html#" + two.id);
  const ranking = page
    .locator(".design-case")
    .filter({ has: page.getByRole("heading", { name: "省内企业排行", exact: true }) });
  await ranking.getByRole("button", { name: "回归网页", exact: true }).click();
  await dialog.getByText("/ranking", { exact: true }).waitFor();
  await dialog.getByText(/预期顺序/).click();
  await dialog.getByText("样本一", { exact: true }).waitFor();
  const account = dialog.getByLabel("测试账号", { exact: true });
  await page.waitForFunction(
    () => document.querySelector<HTMLSelectElement>('[name="accountId"]')?.value === "acct-a",
  );
  assert.equal(await account.locator('option[value="acct-x"]').count(), 0);
  assert.equal(await dialog.getByRole("button", { name: "开始回归" }).isDisabled(), true);
  assert.equal(await dialog.getByRole("group", { name: "同时回归" }).count(), 0);
  assert.equal(
    await ranking.getByRole("button", { name: "登记复验", includeHidden: true }).count(),
    0,
  );
  await dialog.getByLabel("测试环境").selectOption(envB);
  await dialog.getByRole("link", { name: "配置测试账号" }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "开始运行" }).isDisabled(), true);
  await dialog.getByLabel("测试环境").selectOption(envA);
  await account.selectOption("acct-b");
  await dialog.getByLabel("构建版本").fill("第二版");
  await dialog.getByRole("button", { name: "开始运行" }).click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByRole("button", { name: "开始运行" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(webPosts[0], webPosts[1]);
  assert.equal(webPosts[1]?.expectedPreviousId, null);
  assert.equal(webPosts[1]?.accountId, "acct-b");
  assert.deepEqual(
    Object.keys(webPosts[1]!).sort(),
    [
      "requestId",
      "runId",
      "caseId",
      "caseHash",
      "environmentId",
      "build",
      "expectedPreviousId",
      "accountId",
    ].sort(),
  );
  const summaries = ranking.locator(".case-outcome");
  assert.equal(await summaries.count(), 2);
  await page.getByRole("link", { name: "导出报告" }).waitFor();
  const firstImage = summaries
    .filter({ hasText: "测试员甲" })
    .getByRole("link", { name: "查看截图" });
  assert.equal(await firstImage.getAttribute("href"), imagePath);
  await firstImage.click();
  const preview = page.getByRole("dialog", { name: "实测截图" });
  await preview.getByRole("img").waitFor();
  await page.waitForFunction(
    () => document.querySelector<HTMLImageElement>("dialog[open] img")?.naturalWidth === 1,
  );
  await page.keyboard.press("Escape");
  await preview.waitFor({ state: "hidden" });
  assert.ok(page.url().endsWith("/qa-loop.html#" + two.id));
  await ranking.getByRole("button", { name: "登记实测" }).click();
  assert.equal(await page.locator("#case-editor [name=environment]").inputValue(), "");
  await page.locator("#case-cancel").click();
  assert.deepEqual(errors, []);
  console.log(
    "PASS API 预览与批量回归、冲突及重试、历史与任务隔离；网页角色账号选择、跨账号基线、回执重试与工作台内截图",
  );
} finally {
  await browser.close();
  await server.close();
  db.close();
  await loops.close();
  await rm(root, { recursive: true, force: true });
}
