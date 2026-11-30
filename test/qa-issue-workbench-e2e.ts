import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { QaAgent } from "../src/qaLoopTypes.js";
import { QaLoops } from "../src/qaLoops.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const temp = await mkdtemp(join(tmpdir(), "localagent-issue-workbench-"));
const dataDir = join(temp, "workbench");
const repo = join(temp, "sample");
const archive = process.env.LOCAL_AGENT_ISSUE_EVIDENCE;
const bundled = process.argv.includes("--bundled");
// 与日用入口一样启动完整服务，重开时使用新 PID 读取同一份隔离数据库。
async function openWorkbench() {
  const entry = fileURLToPath(
    new URL(bundled ? "../dist/entry-bundle.mjs" : "../src/entry.ts", import.meta.url),
  );
  const child = spawn(process.execPath, [...(bundled ? [] : process.execArgv), entry], {
    env: {
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      PLAYWRIGHT_CHROMIUM_EXECUTABLE: resolveBrowserExecutable(""),
      LOCAL_AGENT_PORT: "0",
      LOCAL_AGENT_DATA_DIR: dataDir,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(child, "exit");
  const close = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    const [code, signal] = await closed;
    assert(code === 0 || signal === "SIGTERM", "工作台子进程没有正常关闭");
  };
  const lines = createInterface({ input: child.stdout });
  const deadline = AbortSignal.timeout(35000);
  const abort = () => lines.close();
  deadline.addEventListener("abort", abort, { once: true });
  try {
    for await (const line of lines) {
      const url = /^Local Agent Desk: (http:\/\/127\.0\.0\.1:\d+)\/?$/.exec(line)?.[1];
      if (url && child.pid) return { url, pid: child.pid, close };
    }
    throw Error("工作台进程未报告可用的本地入口。");
  } catch (error) {
    await close();
    throw error;
  } finally {
    deadline.removeEventListener("abort", abort);
    lines.close();
  }
}
const execute = promisify(execFile);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const git = async (...args: string[]) =>
  (
    await execute(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "user.name=LocalAgent QA",
        "-c",
        "user.email=qa@example.invalid",
        "-C",
        repo,
        ...args,
      ],
      { env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    )
  ).stdout;
async function save(name: string, content: string | Buffer) {
  if (archive) await writeFile(join(archive, name), content, { mode: 0o600 });
}

const role = "省公司运营";
const tableName = "不合规签名总数 TOP10";
const columns = { name: "企业", province: "省份", count: "不合规量" };
// 预期来自用例自身冻结的清单，不调用示例应用的排序代码。
const counts = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2];
const rows = (values: number[]) =>
  values.map((count) => ({
    name: "企业-" + String(count).padStart(2, "0"),
    province: "省-A",
    count,
  }));
const instructions: string[] = [];
function designCase(
  id: string,
  title: string,
  path: string,
  expectedRows: ReturnType<typeof rows>,
) {
  const source = [
    role +
      "用 HTTP Basic 测试账号访问 " +
      path +
      " 的「" +
      tableName +
      "」表格，按企业、省份、不合规量三列核对本省降序前十名，样本已完成同步",
    ...expectedRows.map((row) => [row.name, row.province, row.count].join(" | ")),
  ];
  const ruleIds = source.map((_, index) => instructions.length + index + 1);
  instructions.push(...source);
  return {
    id,
    title,
    ruleIds,
    steps: ["登录并打开本省榜单", "逐行比对样本和行数"],
    expected: "只展示省-A 的 " + expectedRows.length + " 家企业并按数量降序",
    browserPlan: { path, role, tableName, columns, expectedRows },
  };
}
const main = designCase("TOP-01", "本省企业前十名", "/rankings", rows(counts));
const control = designCase("TOP-02", "本省只有一家企业", "/single", rows([5]));

let app: Awaited<ReturnType<typeof openWorkbench>> | undefined;
let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
let target: ReturnType<typeof spawn> | undefined;
let targetClosed: Promise<unknown> | undefined;
try {
  await mkdir(dataDir);
  if (archive) await mkdir(archive, { recursive: true });
  await cp(fileURLToPath(new URL("./fixtures/qa-issue-sample", import.meta.url)), repo, {
    recursive: true,
  });
  await git("init", "-q", "-b", "main");
  await git("add", "--", "src/ranking.mjs", "server.mjs");
  await git("commit", "-qm", "本省榜单基线");
  const baseCommit = (await git("rev-parse", "HEAD")).trim();
  const username = "province-review",
    password = randomUUID();
  target = spawn(process.execPath, ["server.mjs"], {
    cwd: repo,
    env: {
      PATH: process.env.PATH,
      LOCAL_AGENT_QA_USERNAME: username,
      LOCAL_AGENT_QA_PASSWORD: password,
      LOCAL_AGENT_QA_ROLE: role,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  targetClosed = once(target, "exit");
  const lines = createInterface({ input: target.stdout! });
  const [line] = await once(lines, "line", { signal: AbortSignal.timeout(8000) });
  lines.close();
  const port = JSON.parse(line).port;
  assert(Number.isInteger(port) && port > 0 && port <= 65535);
  const origin = "http://127.0.0.1:" + port;
  assert.equal((await fetch(origin + "/rankings")).status, 401);

  const executor: QaAgent = async ({ prompt }) => {
    if (prompt.startsWith("[ROUTE]")) return JSON.stringify({ kind: "test_cases" });
    if (prompt.includes("[OUTLINE]"))
      return JSON.stringify({
        coverage: ["省级榜单与相邻边界"],
        samples: [{ title: main.title, expected: main.expected, ruleIds: [1] }],
      });
    return JSON.stringify({ cases: [main, control] });
  };
  const codex: QaAgent = async ({ prompt }) =>
    JSON.stringify(
      prompt.includes("[DIRECTION]")
        ? { decision: "guide", guidance: "两组分别按原文清单核对省份、数量和名次" }
        : { decision: "approve", reason: "两份计划和各自冻结的样本相符" },
    );
  const bootstrap = new QaLoops(dataDir, { executor, codex });
  let runId: string, caseHash: string;
  try {
    runId = bootstrap.create({
      title: "本省榜单 · 本地缺陷闭环",
      requirement: instructions.join("\n"),
    }).id;
    await bootstrap.wait(runId);
    const run = bootstrap.get(runId);
    assert.equal(run.status, "reviewed", run.error);
    assert.deepEqual(
      run.designCases?.map((row) => row.browserPlan),
      [main.browserPlan, control.browserPlan],
    );
    assert(run.reviewedCaseHash);
    caseHash = run.reviewedCaseHash;
  } finally {
    await bootstrap.close();
  }
  app = await openWorkbench();
  const initialPid = app.pid;
  browser = await launchBrowser(resolveBrowserExecutable(""));
  const page = await browser.newPage({ viewport: { width: 1250, height: 950 } });
  page.setDefaultTimeout(10000);
  const waitPost = (url: string) =>
    page.waitForResponse((r) => r.url() === url && r.request().method() === "POST", {
      timeout: 145000,
    });
  await page.goto(app.url + "/runner.html?view=config#env-form");
  const env = page.locator("#env-form");
  await env.locator("[name=name]").fill("本地榜单测试");
  await env.locator("[name=baseUrl]").fill(origin);
  await env.getByLabel("网页认证方式").selectOption("basic");
  const creating = waitPost(app.url + "/api/runner/environments");
  await env.getByRole("button", { name: "保存环境" }).click();
  const envResponse = await creating;
  assert.ok(envResponse.ok(), await envResponse.text());
  const { id: environmentId } = await envResponse.json();
  const account = page.locator("#account-form");
  await account.locator("[name=environmentId]").selectOption(environmentId);
  await account.locator("[name=username]").fill(username);
  await account.locator("[name=password]").fill(password);
  await account.locator("[name=role]").fill(role);
  const saving = waitPost(app.url + "/api/runner/accounts");
  await account.getByRole("button", { name: "保存账号" }).click();
  const accountResponse = await saving;
  assert.ok(accountResponse.ok(), await accountResponse.text());
  const { id: accountId } = await accountResponse.json();
  const binding = {
    runId,
    caseHash,
    environmentId,
    accountId,
    role,
    build: "本省榜单初版",
    originCaseId: main.id,
    controlCaseId: control.id,
    repoPath: repo,
    baseCommit,
    productFiles: ["src/ranking.mjs"],
    strategy: "reverse-numeric-sort",
    launcher: { executable: process.execPath, args: ["server.mjs"] },
  };
  const bind = () =>
    writeFile(
      join(dataDir, "qa-repair-bindings.json"),
      JSON.stringify({ version: 1, bindings: [binding] }),
      { mode: 0o600 },
    );
  const resource = "/api/qa-loops/" + runId + "/case-execution";
  const endpoint = app.url + resource;
  await page.goto(app.url + "/qa-loop.html#" + runId);
  const card = page.locator(".design-case").filter({ hasText: main.title });
  await card.getByRole("button", { name: "运行网页", exact: true }).click();
  const executeDialog = page.getByRole("dialog", { name: "运行网页", exact: true });
  await executeDialog.getByLabel("测试环境").selectOption(environmentId);
  await executeDialog.getByLabel("测试账号").selectOption(accountId);
  await executeDialog.locator("[name=build]").fill(binding.build);
  const execution = waitPost(endpoint + "/browser");
  await executeDialog.getByRole("button", { name: "开始运行" }).click();
  const executionResponse = await execution;
  assert.ok(executionResponse.ok(), await executionResponse.text());
  const ledger = await executionResponse.json();
  const failed = ledger.records.at(-1);
  assert.equal(failed.outcome, "failed", failed.actual);
  assert.equal(failed.caseId, main.id);
  assert.equal(failed.accountId, accountId);
  assert.equal(failed.role, role);
  assert.equal(ledger.defects[0].firstFailureId, failed.id);
  const filing = waitPost(endpoint + "/issues");
  await card.getByRole("button", { name: "提交到本地缺陷系统" }).click();
  const receipt = await filing;
  assert.ok(receipt.ok(), await receipt.text());
  const issue = await receipt.json();
  assert.equal(issue.id, "QA-1");
  assert.equal(issue.firstFailureId, failed.id);
  assert.equal(issue.canRepair, false);
  const path = resource + "/issues/" + issue.id;
  const screenshot = async (url: string) => {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") || "", /image\/png/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    return bytes;
  };
  const png = await screenshot(endpoint + "/screenshots/" + failed.id);
  assert.deepEqual(await screenshot(app.url + path + "/screenshot"), png);
  assert.equal(issue.screenshotSha256, hash(png));
  await save("first-failure.png", png);
  const post = (url: string, body: unknown) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const duplicate = await post(endpoint + "/issues", { caseHash, firstFailureId: failed.id });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).id, issue.id);
  const wrongTask = app.url + path.replace(runId, randomUUID());
  assert.equal((await fetch(wrongTask)).status, 404);
  assert.equal((await fetch(wrongTask + "/screenshot")).status, 404);
  await bind();
  const openTicket = () => card.getByRole("button", { name: "查看缺陷单 " + issue.id }).click();
  const dialog = page.getByRole("dialog", { name: "本地缺陷单", exact: true });
  await openTicket();
  await dialog
    .locator('img[alt="首次失败截图"]')
    .evaluate((el) => (el as HTMLImageElement).decode());
  const repairButton = dialog.getByRole("button", { name: "修复并回归" });
  await repairButton.waitFor();
  const rejected = await post(app.url + path + "/repair", {
    caseHash,
    firstFailureId: failed.id,
    requestId: randomUUID(),
    bindingRevision: "f".repeat(64),
  });
  assert.equal(rejected.status, 409);
  assert.equal((await (await fetch(app.url + path)).json()).repair, undefined);
  const repairing = waitPost(app.url + path + "/repair");
  await repairButton.click();
  const repairResponse = await repairing;
  assert.ok(repairResponse.ok(), await repairResponse.text());
  const verified = await repairResponse.json();
  assert.equal(verified.status, "verified", JSON.stringify(verified.repair));
  const attempt = verified.repair;
  const expectedChecks = [
    ["base", main.id, "failed"],
    ["base", control.id, "passed"],
    ["candidate", main.id, "passed"],
    ["candidate", control.id, "passed"],
  ];
  assert.deepEqual(
    attempt.checks.map((item: { phase: string; caseId: string; outcome: string }) => [
      item.phase,
      item.caseId,
      item.outcome,
    ]),
    expectedChecks,
  );
  assert.equal(attempt.checks[0].evidence, failed.evidence);
  assert.deepEqual(attempt.changedFiles, binding.productFiles);
  assert.equal(attempt.baseCommit, baseCommit);
  assert.equal((await git("rev-parse", attempt.branch)).trim(), attempt.candidateCommit);
  assert.equal((await git("rev-parse", attempt.candidateCommit + "^")).trim(), baseCommit);
  assert.equal((await git("rev-parse", "main")).trim(), baseCommit);
  assert.equal((await git("status", "--porcelain")).trim(), "");
  const diff = await git("diff", "--no-color", baseCommit, attempt.candidateCommit);
  assert.equal(diff, attempt.diff);
  assert.match(diff, /^-\s*\.sort\(.*left\.count - right\.count/m);
  assert.match(diff, /^\+\s*\.sort\(.*right\.count - left\.count/m);
  const replay = await post(app.url + path + "/repair", repairResponse.request().postDataJSON());
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), verified);
  assert.equal((await git("branch", "--list", "codex/qa-*")).trim(), attempt.branch);

  await dialog.getByText("复验通过", { exact: true }).waitFor();
  const table = dialog.locator(".issue-verification table");
  await table.waitFor();
  const readCells = () =>
    table
      .locator("tbody tr")
      .evaluateAll((trs) =>
        trs.map((tr) => [...tr.querySelectorAll("td")].slice(0, 3).map((td) => td.innerText)),
      );
  const visibleChecks = [
    ["原版本", "原用例 · TOP-01", "失败"],
    ["原版本", "相邻用例 · TOP-02", "通过"],
    ["修复版", "原用例 · TOP-01", "通过"],
    ["修复版", "相邻用例 · TOP-02", "通过"],
  ];
  assert.deepEqual(await readCells(), visibleChecks);
  if (archive) {
    await dialog.locator(".issue-heading").scrollIntoViewIfNeeded();
    await dialog.evaluate((el) => {
      el.scrollTop = 0;
    });
    await page.screenshot({ path: join(archive, "workbench-window.png") });
    await dialog
      .locator(".issue-verification")
      .screenshot({ path: join(archive, "verified-workbench.png") });
  }
  await page.goto("about:blank");
  await app.close();
  app = undefined;
  app = await openWorkbench();
  assert.notEqual(app.pid, initialPid, "工作台重开必须来自一个新进程");
  await page.goto(app.url + "/qa-loop.html#" + runId);
  await openTicket();
  await dialog.getByText("复验通过", { exact: true }).waitFor();
  assert.deepEqual(await readCells(), visibleChecks);
  assert.deepEqual(await screenshot(app.url + path + "/screenshot"), png);
  const reread = await fetch(app.url + path);
  assert.equal(reread.status, 200);
  assert.deepEqual(await reread.json(), verified);
  const list = await fetch(app.url + resource + "/issues");
  assert.deepEqual(
    (await list.json()).issues.map((row: { id: string }) => row.id),
    [issue.id],
  );
  assert.equal((await (await fetch(app.url + resource)).json()).records[0].id, failed.id);
  if (archive) {
    const bundle = join(archive, "sample-repair.bundle");
    await git("bundle", "create", bundle, "--branches");
    await git("bundle", "verify", bundle);
  }
  await save("candidate.patch", diff);
  const report = JSON.stringify(
    {
      scope: "合成榜单示例，设计者和审核者回执固定，真实浏览器、工作台、Git 与 SQLite。",
      modelCalls: 0,
      bundled,
      runId,
      caseHash,
      issue: verified,
      reopened: true,
      workbenchPids: [initialPid, app.pid],
      issueCount: 1,
      duplicateRepairBranchCount: 1,
      mainHeadAfter: baseCommit,
      screenshotSha256: hash(png),
      visibleChecks,
    },
    null,
    2,
  );
  assert(!report.includes(password));
  assert(!report.includes(Buffer.from(username + ":" + password).toString("base64")));
  await save("results.json", report);
  console.log(
    "PASS 工作台缺陷闭环：真实网页首次失败、同单截图、幂等提单、陈旧绑定拒绝、隔离分支自动修复、原例及相邻四次实测、进程重开读回。",
    issue.id,
  );
} finally {
  await browser?.close();
  await app?.close();
  if (target && target.exitCode === null && target.signalCode === null) target.kill("SIGTERM");
  if (targetClosed) await targetClosed;
  await rm(temp, { recursive: true, force: true });
}
