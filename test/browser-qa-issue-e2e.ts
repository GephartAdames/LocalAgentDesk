// 只控制缺陷单 HTTP 回执的时序；任务、网页执行历史、前端与浏览器来自隔离工作台。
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

const dir = await mkdtemp(join(tmpdir(), "local-issue-ui-"));
const noModel = async () => {
  throw new Error("本地缺陷单无需模型");
};
const loops = new QaLoops(dir, { executor: noModel, codex: noModel });
const db = new DatabaseSync(join(dir, "qa-loops.sqlite"));
const design = [
  {
    id: "top",
    title: "本省排行",
    steps: ["检查排行"],
    expected: "首行应为甲",
    rule: "省内降序",
    ruleIds: [1],
    browserPlan: {
      path: "/rank",
      role: "省运营",
      tableName: "排行",
      columns: { name: "企业", province: "省", count: "数量" },
      expectedRows: [{ name: "甲", province: "A", count: 2 }],
    },
  },
];
const caseHash = createHash("sha256")
  .update(JSON.stringify(design, null, 2))
  .digest("hex");
const record = {
  caseId: "top",
  environment: "本地验收",
  environmentId: "env",
  build: "v1",
  role: "省运营",
  accountId: "account",
  accountName: "甲账号",
  source: "browser",
  expectedPreviousId: null,
  outcome: "failed",
  actual: "第一行顺序错误",
  evidence: "预期甲 / 实际乙",
  hasScreenshot: true,
};
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jrkAAAAAASUVORK5CYII=",
  "base64",
);
function seed(title: string) {
  const id = randomUUID(),
    failureId = randomUUID();
  db.prepare("INSERT INTO qa_runs(id,owner,status,body) VALUES(?,?,?,?)").run(
    id,
    process.pid,
    "reviewed",
    JSON.stringify({
      id,
      title,
      taskKind: "test_cases",
      createdAt: Date.now(),
      requirement: "本省排行",
      status: "reviewed",
      stage: "finished",
      cases: [],
      evidence: [],
      bugs: [],
      attempts: 0,
      designCases: design,
      reviewedCaseHash: caseHash,
    }),
  );
  db.prepare(
    "INSERT INTO qa_case_observations(id, runId, caseHash, requestId, observation, createdAt) VALUES(?,?,?,?,?,?)",
  ).run(failureId, id, caseHash, randomUUID(), JSON.stringify(record), Date.now());
  return { id, failureId, path: "/api/qa-loops/" + id + "/case-execution/issues" };
}
const first = seed("有绑定的本地任务"),
  second = seed("另一份任务");
const server = await startFrontendServer({
  qaLoops: loops,
  port: 0,
  backend: {
    subscribe: () => () => {},
    getState: () => ({ settings: { theme: "system" } }),
  } as unknown as LocalAgentBackend,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  page.setDefaultTimeout(4000);
  const issue = {
    id: "QA-41",
    runId: first.id,
    firstFailureId: first.failureId,
    caseHash,
    caseId: "top",
    title: "本省排行",
    status: "open",
    actual: record.actual,
    evidence: record.evidence,
    hasScreenshot: true,
    canRepair: true,
    bindingRevision: "f".repeat(64),
    environment: record.environment,
    role: record.role,
    build: record.build,
  };
  const other = {
    ...issue,
    id: "QA-42",
    runId: second.id,
    firstFailureId: second.failureId,
    canRepair: false,
  };
  const requested = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>(),
    finishRepair = Promise.withResolvers<void>();
  let isCreated = false,
    creates = 0,
    initialReadFailed = false,
    screenshotReads = 0,
    verificationPolls = 0;
  let externalRepair = false,
    otherReadCount = 0;
  let phase: "open" | "blocked" | "running" | "verified" = "open";
  const repairIds: string[] = [];
  const checks = ["base", "candidate"].flatMap((phase) =>
    ["top", "control"].map((caseId) => ({
      phase,
      caseId,
      outcome: phase === "base" && caseId === "top" ? "failed" : "passed",
      actual: "实际 " + phase + " " + caseId,
      evidence: "观测 " + phase + " " + caseId,
    })),
  );
  const detail = () => {
    if (phase === "open") return issue;
    const attempt = { requestId: repairIds.at(-1), controlCaseId: "control" };
    if (phase === "blocked")
      return {
        ...issue,
        repair: { ...attempt, status: "blocked", error: "旧候选提交缺少目标文件" },
      };
    if (phase === "running")
      return {
        ...issue,
        status: "verifying",
        canRepair: false,
        repair: { ...attempt, status: "running", checks: checks.slice(0, 2) },
      };
    return {
      ...issue,
      status: "verified",
      canRepair: false,
      repair: {
        ...attempt,
        status: "verified",
        baseCommit: "a".repeat(40),
        candidateCommit: "b".repeat(40),
        branch: "codex/issue-41",
        changedFiles: ["src/ranking.ts"],
        checks,
      },
    };
  };
  await page.route("**/case-execution/issues**", async (route) => {
    const p = new URL(route.request().url()).pathname,
      method = route.request().method();
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (p.endsWith("/screenshot")) {
      if (p.startsWith(first.path + "/")) screenshotReads++;
      return route.fulfill({
        contentType: "image/png",
        body: pixel,
        headers: { "cache-control": "no-store" },
      });
    }
    if (p === second.path) return json({ issues: [other] });
    if (p === second.path + "/" + other.id) {
      otherReadCount++;
      return json(
        externalRepair
          ? {
              ...other,
              status: "verifying",
              repair: { status: "running", checks: checks.slice(0, 2) },
            }
          : other,
      );
    }
    if (p === first.path && method === "GET") {
      if (!initialReadFailed) {
        initialReadFailed = true;
        return json({ error: "本地单据暂时不可读" }, 503);
      }
      return json({ issues: isCreated ? [detail()] : [] });
    }
    if (p === first.path && method === "POST") {
      assert.deepEqual(route.request().postDataJSON(), {
        caseHash,
        firstFailureId: first.failureId,
      });
      creates++;
      isCreated = true;
      requested.resolve();
      await release.promise;
      return route.abort("failed");
    }
    if (p === first.path + "/" + issue.id && method === "GET") {
      if (phase === "running") verificationPolls++;
      return json(detail());
    }
    if (p === first.path + "/" + issue.id + "/repair" && method === "POST") {
      const { requestId, ...body } = route.request().postDataJSON();
      assert.deepEqual(body, {
        caseHash,
        firstFailureId: first.failureId,
        bindingRevision: issue.bindingRevision,
      });
      assert.match(requestId, /^[0-9a-f-]{36}$/);
      repairIds.push(requestId);
      if (repairIds.length === 1) return route.abort("failed");
      if (repairIds.length === 2) {
        phase = "blocked";
        issue.bindingRevision = "e".repeat(64);
      } else {
        phase = "running";
        await finishRepair.promise;
        phase = "verified";
      }
      return json(detail());
    }
    throw Error("意外请求 " + method + " " + p);
  });
  await page.goto(server.url + "/qa-loop.html#" + first.id);
  const card = page.locator(".design-case").first();
  await card.getByText("本地单据暂时不可读", { exact: false }).waitFor();
  assert.equal(await card.getByRole("button", { name: "提交到本地缺陷系统" }).count(), 0);
  await card.getByRole("button", { name: "重读缺陷单" }).click();
  const submit = card.getByRole("button", { name: "提交到本地缺陷系统" });
  await submit.evaluate((button) => {
    (button as HTMLButtonElement).click();
    (button as HTMLButtonElement).click();
  });
  await requested.promise;
  assert.equal(creates, 1);
  await page.locator("#runs").selectOption(second.id);
  await card.getByRole("button", { name: "查看缺陷单 QA-42" }).click();
  const dialog = page.getByRole("dialog", { name: "本地缺陷单", exact: true });
  await dialog.getByText("QA-42", { exact: true }).waitFor();
  const received = page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith(first.path),
  );
  release.resolve();
  await received;
  assert.equal(await dialog.getByRole("button", { name: "修复并回归" }).count(), 0);
  await page.keyboard.press("Escape");
  await page.locator("#runs").selectOption(first.id);
  await card.getByRole("button", { name: "查看缺陷单 QA-41" }).click();
  await dialog.getByText(record.evidence, { exact: true }).waitFor();
  await dialog.locator('img[alt="首次失败截图"]').evaluate(async (img) => {
    await (img as HTMLImageElement).decode();
  });
  await dialog.getByRole("button", { name: "修复并回归" }).click();
  await dialog.getByRole("alert").waitFor();
  await dialog.getByRole("button", { name: "修复并回归" }).click();
  await dialog.getByText("旧候选提交缺少目标文件", { exact: true }).waitFor();
  assert.equal(repairIds.length, 2);
  assert.equal(repairIds[0], repairIds[1], "回执丢失后复用同一尝试");
  await dialog.getByRole("button", { name: "修复并回归" }).click();
  for (const check of checks.slice(0, 2))
    await dialog.getByText(check.actual, { exact: true }).waitFor();
  assert.equal(await dialog.getByText(checks[2]!.actual, { exact: true }).count(), 0);
  assert.ok(verificationPolls > 0, "POST 未完成时主动读取已持久化的两条检查");
  finishRepair.resolve();
  await dialog.getByText("复验通过", { exact: true }).waitFor();
  assert.equal(repairIds.length, 3);
  assert.notEqual(repairIds[1], repairIds[2], "显式采用新修订时生成新的请求 ID");
  assert.equal(screenshotReads, 1, "轮询保留已加载的首次失败截图");
  for (const check of checks) await dialog.getByText(check.actual, { exact: true }).waitFor();
  assert.ok((await dialog.innerText()).includes("src/ranking.ts"));
  assert.ok((await dialog.innerText()).includes("codex/issue-41"));
  assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await page.keyboard.press("Escape");
  await card.getByText("修复分支复验通过", { exact: true }).waitFor();
  await page.reload();
  await card.getByText("修复分支复验通过", { exact: true }).waitFor();
  await card.getByRole("button", { name: "查看缺陷单 QA-41" }).click();
  await dialog.getByText("复验通过", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "修复并回归" }).count(), 0);
  await page.keyboard.press("Escape");
  externalRepair = true;
  await page.clock.install();
  await page.locator("#runs").selectOption(second.id);
  await card.getByRole("button", { name: "查看缺陷单 QA-42" }).click();
  await dialog.getByText(checks[0]!.actual, { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const countBeforeClose = otherReadCount;
  await page.clock.runFor(2200);
  assert.equal(otherReadCount, countBeforeClose, "退出缺陷单后停止轮询");
  await page.locator("#runs").selectOption(first.id);
  await page.clock.runFor(2200);
  assert.equal(otherReadCount, countBeforeClose, "切换任务后旧轮询不续跑");
  console.log(
    "PASS 缺陷单浏览器：读取失败、重复提交、丢回执、任务隔离、角色截图、同请求修复重试、绑定更新、受阻后复验、修复回执挂起时展示两条检查，完成时四条、修复分支状态、关闭后停止轮询",
  );
} finally {
  await browser.close();
  await server.close();
  await loops.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
}
