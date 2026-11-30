import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { QaCaseExecution } from "../src/qaCaseExecution.js";
import { renderQaCaseExecutionReport } from "../src/qaCaseExecutionReport.js";
import type { QaRun } from "../src/qaLoopTypes.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE qa_runs(id TEXT PRIMARY KEY, body TEXT NOT NULL)");
const dataDir = await mkdtemp(join(tmpdir(), "qa-case-report-"));
const store = new QaCaseExecution(db, dataDir);
const raw = '<em data-probe="yes">A & B</em>';
const run: QaRun = {
  id: randomUUID(), title: "边界 " + raw, taskKind: "test_cases",
  requirement: "截止时刻仍可提交。", createdAt: 1, status: "reviewed", stage: "finished",
  document: { name: raw + ".docx", sha256: "a".repeat(64), size: 8 },
  attempts: 0, cases: [], bugs: [], evidence: [],
  designCases: [
    { id: "TC-01", title: raw, ruleIds: [3], rule: "原文 " + raw, preconditions: "准备 " + raw,
      steps: ["第一步 " + raw, "第二步提交"], expected: "允许提交 " + raw },
    { id: "TC-02", title: "超时", ruleIds: [4], rule: "超时应拒绝", steps: ["超时提交"], expected: "拒绝" },
  ],
};
run.reviewedCaseHash = createHash("sha256").update(JSON.stringify(run.designCases, null, 2)).digest("hex");
db.prepare("INSERT INTO qa_runs VALUES (?,?)").run(run.id, JSON.stringify(run));
const empty = await store.get(run.id);
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const context = await browser.newContext({ offline: true, javaScriptEnabled: false });
  const page = await context.newPage();
  const external: string[] = [];
  page.on("request", request => external.push(request.url()));
  await page.setContent(renderQaCaseExecutionReport(run, empty));
  assert.equal(await page.getByText("未执行", { exact: true }).count(), 2);
  const post = (outcome: "failed" | "passed" | "blocked", env: string, build: string, actual: string, previous: string | null) =>
    store.append(run.id, { runId: run.id, requestId: randomUUID(), caseHash: empty.caseHash, caseId: "TC-01",
      expectedPreviousId: previous, outcome, environment: env, build, actual, evidence: "证据 " + build + " " + raw });
  const env = "测试环境 " + raw;
  const first = (await post("failed", env, "v1", "原始失败 " + raw, null)).records.at(-1)!;
  await post("passed", "对照环境", "v1", "别的环境通过", null);
  const held = (await post("blocked", env, "v2", "当前不可访问", first.id)).records.at(-1)!;
  await page.setContent(renderQaCaseExecutionReport(run, await store.get(run.id)));
  const draft = page.locator(".environment").filter({ has: page.getByRole("heading", { name: env, exact: true }) });
  assert.match(await draft.innerText(), /缺陷草稿/);
  assert.equal(await draft.getByText("同环境回归通过", { exact: true }).count(), 0);
  assert.equal(await draft.locator(".defect strong").innerText(), "本次受阻 · v2，上次失败 · v1");
  const blockedDiff = draft.getByRole("table",{name:"首次失败与最近复验"});
  assert.equal(await blockedDiff.count(),1,"失败与受阻的同环境记录应可直接对照");
  assert.match(await blockedDiff.innerText(),/阻塞/);
  const fixed = await post("passed", env, "v3", "修复后留在原页", held.id);
  await page.setContent(renderQaCaseExecutionReport(run, fixed));
  assert.equal(await page.title(), run.title + " · 测试执行报告");
  assert.equal(await page.getByText("未执行", { exact: true }).count(), 1);
  const htmlText = await page.locator("body").textContent();
  for (const value of [run.id, empty.caseHash, run.document!.name, "原文 " + raw, "准备 " + raw,
    "第一步 " + raw, "第二步提交", "允许提交 " + raw, fixed.defects[0]!.id]) assert.ok(htmlText?.includes(value), value);
  const observations = draft.locator(".observation");
  assert.equal(await observations.count(), 3);
  const diff = draft.getByRole("table",{name:"首次失败与最近复验"});
  assert.match(await diff.innerText(),/首次失败/);
  assert.match(await diff.innerText(),/最近复验/);
  assert.ok((await diff.innerText()).includes("证据 v1 " + raw));
  assert.ok((await diff.innerText()).includes("证据 v3 " + raw));
  for (const [index, data] of [[0, ["v1", "原始失败 " + raw]], [1, ["v2", "当前不可访问"]],
    [2, ["v3", "修复后留在原页"]]] as const) {
    const text = await observations.nth(index).innerText();
    for (const expected of [data[0], data[1], "证据 " + data[0] + " " + raw, "人工登记"]) assert.ok(text.includes(expected));
  }
  assert.equal(await draft.getByText("同环境回归通过", { exact: true }).count(), 1);
  const comparison = page.locator(".environment").filter({ has: page.getByRole("heading", { name: "对照环境", exact: true }) });
  assert.equal(await comparison.locator(".observation").count(), 1);
  assert.equal(await comparison.getByText("同环境回归通过", { exact: true }).count(), 0);
  assert.equal(await draft.getByRole("link", {name:"首次失败记录"}).getAttribute("href"), "#record-" + first.id);
  assert.equal(await draft.getByRole("link", {name:"最近判定记录"}).getAttribute("href"), "#record-" + fixed.records.at(-1)!.id);
  for (const href of await page.locator("a").evaluateAll(nodes => nodes.map(a => a.getAttribute("href")!))) {
    assert.ok(href.startsWith("#record-"));
    assert.equal(await page.locator(href).count(), 1);
  }
  assert.equal(await page.locator("[data-probe],script,img,iframe").count(), 0);
  assert.deepEqual(external, []);
  // 上次通过之后又遇到断线，本次构建没有可供放行的结果。
  const lastPassed = fixed.records.at(-1)!;
  const blockedBuild = "v4 " + raw;
  const interrupted = await post("blocked", env, blockedBuild, "连接断开", lastPassed.id);
  await page.setContent(renderQaCaseExecutionReport(run, interrupted));
  assert.equal(await draft.locator(".defect strong").innerText(), "本次受阻 · " + blockedBuild + "，上次回归通过 · v3");
  assert.equal(await draft.getByRole("link", {name:"首次失败记录"}).getAttribute("href"), "#record-" + first.id);
  assert.equal(await draft.getByRole("link", {name:"最近判定记录"}).getAttribute("href"), "#record-" + lastPassed.id);
  assert.match(await diff.innerText(), /最近复验 · v4/);
  assert.match(await diff.innerText(), /连接断开/);
  assert.equal(await draft.locator(".observation").count(), 4);
  assert.equal(await page.locator("[data-probe]").count(), 0);
  assert.throws(() => renderQaCaseExecutionReport({ ...run, id: randomUUID() }, fixed));
  assert.throws(() => renderQaCaseExecutionReport({ ...run, reviewedCaseHash: "0".repeat(64) }, fixed));
  const legacy = { ...run, reviewedCaseHash: undefined };
  db.prepare("UPDATE qa_runs SET body=? WHERE id=?").run(JSON.stringify(legacy), run.id);
  const unverified = await store.get(run.id);
  assert.ok(unverified.readOnlyReason);
  assert.equal(unverified.records.length, interrupted.records.length);
  assert.throws(() => renderQaCaseExecutionReport(legacy, unverified));
  const archive = join(dataDir, "qa-loops", run.id);
  await mkdir(archive, { recursive: true });
  await Promise.all([
    writeFile(join(archive, "design-cases-r1.json"), JSON.stringify(run.designCases, null, 2)),
    writeFile(join(archive, "design-review-r1.json"), JSON.stringify({
      decision: "approve", revision: 1, caseHash: run.reviewedCaseHash,
    })),
  ]);
  assert.equal(renderQaCaseExecutionReport(legacy, await store.get(run.id)), renderQaCaseExecutionReport(run, interrupted));
  // 重名的两份自动环境与一份人工记录必须产出独立证据组。
  for (const [environmentId, outcome] of [["env-one","failed"],["env-two","passed"]]) {
    const id = randomUUID();
    db.prepare("INSERT INTO qa_case_observations(id,runId,caseHash,requestId,observation,createdAt) VALUES(?,?,?,?,?,?)")
      .run(id, run.id, empty.caseHash, randomUUID(), JSON.stringify({
        caseId:"TC-01", environment:env, environmentId, source:"api", build:"api-1", expectedPreviousId:null,
        actual:"返回 " + outcome, evidence:"实测 GET · " + environmentId, outcome,
      }),Date.now());
  }
  await page.setContent(renderQaCaseExecutionReport(legacy, await store.get(run.id)));
  const groups = page.locator(".environment").filter({has:page.getByRole("heading",{name:env,exact:true})});
  assert.equal(await groups.count(),3);
  for (const id of ["env-one","env-two"]) {
    const group = groups.filter({has:page.getByText(id,{exact:true})});
    assert.match(await group.innerText(), /API 自动执行/);
    assert.equal(await group.locator(".observation").count(),1);
    assert.equal(await group.locator(".defect").count(), id === "env-one" ? 1 : 0);
    assert.equal(await group.getByText("同环境回归通过",{exact:true}).count(),0);
  }
  console.log("PASS offline HTML: reviewed design, unexecuted cases, independent environments, original results, draft links, Unicode and literal markup");
} finally {
  await browser.close();
  db.close();
  await rm(dataDir, { recursive: true, force: true });
}
