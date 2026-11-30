// 用归档用例驱动真实页面、HTTP 路由及临时 SQLite。实测结果为测试人员登记的样本。
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import type { QaRun } from "../src/qaLoopTypes.js";
import { QaLoops } from "../src/qaLoops.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const root = await mkdtemp(join(tmpdir(), "qa-case-browser-"));
const noModel = async () => { throw new Error("登记已有实测不应调用模型"); };
const loops = new QaLoops(root, { executor: noModel, codex: noModel });
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
function seed(title: string, taskKind: QaRun["taskKind"]) {
  const run: QaRun = {
    id: randomUUID(), title, taskKind, requirement: "到截止时刻仍可提交。", createdAt: Date.now(),
    stage: "finished", status: "reviewed", attempts: 0, cases: [], bugs: [], evidence: [],
    ...(taskKind === "general" ? { deliverable: "交付完成" } : { designCases: [
      { id: "at", title: "截止时刻", steps: ["在 10:00 提交"], expected: "可提交", ruleIds: [1], rule: "到点可提交" },
      { id: "after", title: "超过截止时刻", steps: ["在 10:01 提交"], expected: "已逾期", ruleIds: [1], rule: "超时不可提交" },
    ] }),
  };
  if (taskKind === "test_cases") run.reviewedCaseHash = createHash("sha256").update(JSON.stringify(run.designCases, null, 2)).digest("hex");
  db.prepare("INSERT INTO qa_runs (id,request,owner,status,body) VALUES (?,?,?,?,?)")
    .run(run.id, randomUUID(), process.pid, run.status, JSON.stringify(run));
  return run;
}
const first = seed("验收一", "test_cases");
const second = seed("验收二", "test_cases");
const general = seed("普通任务", "general");
const legacy = seed("早期设计", undefined);
const unbound = seed("缺少终审原件", undefined);
const dir = join(root, "qa-loops", legacy.id);
await mkdir(dir, {recursive: true});
const frozenCases = JSON.stringify(legacy.designCases, null, 2);
await writeFile(join(dir, "design-cases-r1.json"), frozenCases);
await writeFile(join(dir, "design-review-r1.json"), JSON.stringify({
  revision: 1, caseHash: createHash("sha256").update(frozenCases).digest("hex"), decision: "approve", reason: "已核对",
}));
const server = await startFrontendServer({
  backend: { subscribe: () => () => {}, getState: () => ({ settings: { theme: "system" } }) } as unknown as LocalAgentBackend,
  qaLoops: loops, port: 0, publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const pageErrors: string[] = [];
  page.on("pageerror", e => pageErrors.push(e.message));
  const path = (run: QaRun) => "/api/qa-loops/" + run.id + "/case-execution";
  const asked: string[] = [];
  page.on("request", req => { if (req.url().endsWith("/case-execution")) asked.push(req.url()); });
  await page.route("**" + path(first), route => route.fulfill({
    status: 503, contentType: "application/json", body: JSON.stringify({ error: "实测服务暂不可用" }),
  }), { times: 1 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(server.url + "/qa-loop.html#" + first.id);
  const card = page.locator(".design-case").filter({ has: page.getByRole("heading", { name: "截止时刻", exact: true }) });
  const untouched = page.locator(".design-case").filter({ hasText: "超过截止时刻" });
  const dialog = page.getByRole("dialog");
  const fill = async (outcome: string, build: string, actual: string, evidence: string) => {
    await dialog.getByLabel("环境").fill("qa-local");
    await dialog.getByLabel("构建版本").fill(build);
    await dialog.getByLabel("实测结论").selectOption(outcome);
    await dialog.getByLabel("实际结果").fill(actual);
    await dialog.getByLabel("证据").fill(evidence);
  };
  const submit = () => dialog.getByRole("button", { name: "保存记录" }).click();
  await card.getByText("实测服务暂不可用", { exact: false }).waitFor();
  assert.equal(await card.getByRole("button", { name: "登记实测" }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "导出报告" }).count(), 0);
  await card.getByRole("button", { name: "重试读取" }).click();
  await card.getByRole("button", { name: "登记实测" }).click();
  assert.ok(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth),
    "窄窗口中的登记表单应能完整阅读");
  await fill("failed", "1.0", "10:00 被拒绝", "log-01");
  // 首次提交已在真实服务持久化，丢弃返回并用同份草稿重试，应仍只有一条记录。
  await page.route("**" + path(first), async route => {
    const saved = await route.fetch();
    assert.ok(saved.ok());
    await route.abort("failed");
  }, { times: 1 });
  await submit();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("证据").inputValue(), "log-01");
  await submit();
  await card.getByText("缺陷草稿", { exact: true }).waitFor();
  await untouched.getByText("未执行", { exact: true }).waitFor();
  await page.setViewportSize({ width: 1180, height: 800 });
  await card.getByRole("button", { name: "登记复验" }).click();
  await fill("passed", "1.1", "10:00 提交成功", "log-02");
  await submit();
  await card.getByText("同例回归通过", { exact: true }).waitFor();
  await page.reload();
  await card.getByText("同例回归通过", { exact: true }).waitFor();
  await card.locator("details > summary").click();
  for (const evidence of ["log-01", "log-02"]) await card.getByText(evidence, { exact: true }).waitFor();
  const persisted = await (await fetch(server.url + path(first))).json();
  assert.equal(persisted.records.length, 2);
  assert.equal(persisted.records[1].previousId, persisted.records[0].id);
  assert.equal(persisted.defects.length, 1);
  assert.equal(persisted.defects[0].status, "regression_passed");
  const downloadEvent = page.waitForEvent("download");
  await page.getByRole("link", { name: "导出报告" }).click();
  const download = await downloadEvent;
  assert.equal(await download.failure(), null);
  const report = await readFile((await download.path())!, "utf8");
  for (const text of [first.title, "截止时刻", "log-01", "log-02"]) assert.ok(report.includes(text), text);
  assert.ok(!report.includes(second.title));

  // 陈旧基线：第二个窗口先登记同一环境。本窗口必须保留草稿，能看见竞争记录并主动重提。
  await card.getByRole("button", { name: "登记复验" }).click();
  await fill("blocked", "1.2", "服务暂不可用", "log-03");
  const other = await fetch(server.url + path(first), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      runId: first.id, requestId: randomUUID(), caseHash: persisted.caseHash, caseId: "at",
      expectedPreviousId: persisted.records[1].id, outcome: "passed", environment: "qa-local",
      build: "1.1.1", actual: "另一位实测者提交成功", evidence: "log-concurrent",
    }),
  });
  assert.ok(other.ok);
  await submit();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await dialog.getByLabel("实际结果").inputValue(), "服务暂不可用");
  await dialog.getByText("另一位实测者提交成功", { exact: false }).waitFor();
  await submit();
  await dialog.waitFor({ state: "hidden" });
  const revised = await (await fetch(server.url + path(first))).json();
  assert.equal(revised.records.length, 4);
  assert.equal(revised.records[3].previousId, revised.records[2].id);
  assert.equal(revised.records[3].outcome, "blocked");
  await card.locator(".case-outcome").getByText("qa-local · 1.2 · 受阻", { exact: true }).waitFor();
  await card.getByText("上次回归通过 · 1.1.1", { exact: true }).waitFor({ timeout: 2000 });
  assert.equal(await card.getByText("同例回归通过", { exact: true }).count(), 0);

  // 旧任务的写响应在切到第二个任务且已经打开新编辑器后返回。
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**" + path(first), async route => {
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await card.getByRole("button", { name: "登记复验" }).click();
  await fill("passed", "1.3", "首次任务迟到响应", "log-held");
  await submit();
  await held.promise;
  await page.evaluate(id => { location.hash = id; }, second.id);
  await card.getByRole("button", { name: "登记实测" }).click();
  await dialog.getByLabel("实际结果").fill("新任务草稿");
  const delivered = page.waitForResponse(response => response.url().endsWith(path(first)));
  release.resolve();
  await delivered;
  assert.equal(await dialog.getByLabel("实际结果").inputValue(), "新任务草稿");
  assert.ok(!await page.getByText("首次任务迟到响应", { exact: true }).count());
  await dialog.getByRole("button", { name: "取消" }).click();
  await page.locator("#runs").selectOption(general.id);
  await page.getByText("交付完成", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /登记实测|登记复验/ }).count(), 0);
  assert.ok(asked.every(url => !url.endsWith(path(general))));
  assert.equal(await page.getByRole("link", { name: "导出报告" }).count(), 0);

  const loaded = Promise.withResolvers<void>();
  const forward = Promise.withResolvers<void>();
  await page.route("**" + path(first), async route => {
    const response = await route.fetch();
    loaded.resolve();
    await forward.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.locator("#runs").selectOption(first.id);
  await loaded.promise;
  await page.locator("#runs").selectOption(second.id);
  await card.getByRole("button", { name: "登记实测" }).click();
  await dialog.getByLabel("实际结果").fill("第二个任务的新草稿");
  const lateGet = page.waitForResponse(response => response.url().endsWith(path(first)));
  forward.resolve();
  await lateGet;
  assert.equal(await dialog.getByLabel("实际结果").inputValue(), "第二个任务的新草稿");
  assert.equal(await card.getByText("同例回归通过", { exact: true }).count(), 0);
  assert.equal(await page.locator("#case-export").getAttribute("href"), path(second) + "/report");
  await dialog.getByRole("button", { name: "取消" }).click();
  await page.locator("#runs").selectOption(legacy.id);
  await card.getByRole("button", { name: "登记实测" }).waitFor();
  await page.locator("#runs").selectOption(unbound.id);
  await page.locator("#case-readonly").waitFor();
  assert.ok((await page.locator("#case-readonly").innerText()).trim());
  assert.equal(await card.getByRole("button", { name: /登记实测|登记复验/ }).count(), 0);
  assert.equal(await page.getByRole("link", { name: "导出报告" }).count(), 0);
  assert.deepEqual(pageErrors, []);
  console.log("PASS 浏览器逐例实测、缺陷草稿、同例回归、离线报告下载、历史原件与只读降级、丢包重试、并发草稿、切换任务隔离、窄屏表单");
} finally {
  await browser.close();
  await server.close();
  db.close();
  await loops.close();
  await rm(root, { recursive: true, force: true });
}
