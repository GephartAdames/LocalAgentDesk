import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalAgent } from "../src/entry.js";
import type { QaAgent } from "../src/qaLoopTypes.js";
import { QaLoops } from "../src/qaLoops.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

// 数据准备与期望分别编写，目标页面只收到输入数据，不读审批结果。
const samples = [
  ["企业-05", "省-A", 5],
  ["企业-11", "省-A", 11],
  ["企业-03", "省-A", 3],
  ["外省企业", "省-B", 90],
  ["企业-07", "省-A", 7],
  ["企业-09", "省-A", 9],
  ["企业-10", "省-A", 10],
  ["企业-01", "省-A", 1],
  ["企业-04", "省-A", 4],
  ["企业-06", "省-A", 6],
  ["企业-08", "省-A", 8],
  ["企业-02", "省-A", 2],
] as const;
const expectedRows = [
  ["企业-11", 11],
  ["企业-10", 10],
  ["企业-09", 9],
  ["企业-08", 8],
  ["企业-07", 7],
  ["企业-06", 6],
  ["企业-05", 5],
  ["企业-04", 4],
  ["企业-03", 3],
  ["企业-02", 2],
].map(([name, count]) => ({ name: String(name), province: "省-A", count: Number(count) }));
const browserPlan = {
  path: "/rankings",
  tableName: "不合规签名总数 TOP10",
  role: "省公司运营",
  columns: { name: "企业", province: "省份", count: "不合规量" },
  expectedRows,
};
const instructions = [
  "省公司运营用 HTTP Basic 测试账号访问 /rankings 的「不合规签名总数 TOP10」表格，按企业、省份、不合规量三列核对本省降序前十名，样本已完成同步",
  ...expectedRows.map((row) => [row.name, row.province, row.count].join(" | ")),
];
const ruleIds = instructions.map((_, index) => index + 1);
const candidate = {
  id: "TOP-01",
  title: "本省不合规签名排行榜",
  ruleIds,
  steps: ["以省公司运营身份打开榜单", "逐行核对企业、省份和不合规量，并核对总行数"],
  expected: "只展示省-A 的 10 家企业，分值从 11 降至 2",
  browserPlan,
};
const temp = await mkdtemp(join(tmpdir(), "localagent-reviewed-ranking-"));
const archive = process.env.LOCAL_AGENT_RANKING_EVIDENCE;
async function save(name: string, data: Buffer | string) {
  if (archive) {
    await mkdir(archive, { recursive: true });
    await writeFile(join(archive, name), data, { mode: 0o600 });
  }
}
let faulty = true;
const username = "province-review";
const password = randomUUID();
const basic = "Basic " + Buffer.from(username + ":" + password).toString("base64");
const visits: string[] = [];
const site = createServer((req, res) => {
  if (req.url !== "/rankings" || req.method !== "GET") {
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.headers.authorization !== basic) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="Local QA fixture"' });
    res.end();
    return;
  }
  visits.push(faulty ? "换序版" : "修正版");
  const rows = samples
    .filter((row) => row[1] === "省-A")
    .sort((left, right) => right[2] - left[2])
    .slice(0, 10);
  if (faulty) [rows[1], rows[2]] = [rows[2]!, rows[1]!];
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本省统计</title>
    <style>body{font:17px -apple-system,BlinkMacSystemFont,sans-serif;background:#fafafa;color:#173946;padding:28px}
    table{border-collapse:collapse;background:white;min-width:600px}caption{background:#123b42;color:white;
    font-size:23px;text-align:left;font-weight:650;padding:16px}th,td{padding:7px 22px;text-align:left;
    border-bottom:1px solid #d6e1df}th{background:#eef4f2}td:last-child{text-align:right;font-variant-numeric:tabular-nums}</style>
    <p>2026-11-25 · 省-A · 省公司运营</p><table><caption>不合规签名总数 TOP10</caption>
    <thead><tr><th>企业</th><th>省份</th><th>不合规量</th></tr></thead><tbody>${rows
      .map((row) => "<tr>" + row.map((value) => "<td>" + value + "</td>").join("") + "</tr>")
      .join("")}</tbody></table></html>`);
});
await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
const origin = "http://127.0.0.1:" + (site.address() as AddressInfo).port;
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
try {
  // 通过原设计→中途指导→终审流程准备可复验的历史，不连接推理服务。
  const executor: QaAgent = async ({ prompt }) => {
    if (prompt.startsWith("[ROUTE]")) return JSON.stringify({ kind: "test_cases" });
    if (prompt.includes("[OUTLINE]"))
      return JSON.stringify({
        coverage: ["本省范围、前十与降序"],
        samples: [{ title: candidate.title, expected: candidate.expected, ruleIds: [1] }],
      });
    return JSON.stringify({ cases: [candidate] });
  };
  const codex: QaAgent = async ({ prompt }) =>
    JSON.stringify(
      prompt.includes("[DIRECTION]")
        ? { decision: "guide", guidance: "逐行核验冻结样本、所属省份与排行" }
        : { decision: "approve", reason: "用例采用本场景冻结的十条预期" },
    );
  const bootstrap = new QaLoops(temp, { executor, codex });
  let id: string;
  try {
    id = bootstrap.create({
      title: "本省企业榜单 · 本机试点",
      requirement: instructions.join("\n"),
    }).id;
    await bootstrap.wait(id);
    const run = bootstrap.get(id);
    assert.equal(run.status, "reviewed", run.error);
    assert.deepEqual(run.designCases?.[0]?.browserPlan, browserPlan, "审核必须保留可执行网页计划");
  } finally {
    await bootstrap.close();
  }
  const bundled = process.argv.includes("--bundled");
  const open: typeof startLocalAgent = bundled
    ? (await import(new URL("../dist/entry-bundle.mjs", import.meta.url).href)).startLocalAgent
    : startLocalAgent;
  app = await open({ port: 0, dataDir: temp });
  browser = await launchBrowser(resolveBrowserExecutable(""));
  const page = await browser.newPage({ viewport: { width: 1180, height: 900 } });
  page.setDefaultTimeout(8000);
  await page.goto(app.url + "/runner.html?view=config#env-form");
  const env = page.locator("#env-form");
  await env.locator("[name=name]").fill("本机榜单");
  await env.locator("[name=baseUrl]").fill(origin);
  await env.getByLabel("网页认证方式").selectOption("basic");
  const created = page.waitForResponse(
    (r) => r.url().endsWith("/api/runner/environments") && r.request().method() === "POST",
  );
  await env.getByRole("button", { name: "保存环境" }).click();
  const envReply = await created;
  assert.ok(envReply.ok(), await envReply.text());
  const { id: environmentId } = await envReply.json();
  const account = page.locator("#account-form");
  await account.locator("[name=environmentId]").selectOption(environmentId);
  await account.locator("[name=username]").fill(username);
  await account.locator("[name=password]").fill(password);
  await account.locator("[name=role]").fill(browserPlan.role);
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/api/runner/accounts") && r.request().method() === "POST",
  );
  await account.getByRole("button", { name: "保存账号" }).click();
  const accountReply = await saved;
  assert.ok(accountReply.ok(), await accountReply.text());
  const { id: accountId } = await accountReply.json();
  await page.goto(app.url + "/qa-loop.html");
  await page.locator("#runs").selectOption(id);
  const card = page.locator(".design-case").filter({ hasText: candidate.title });
  const endpoint = app.url + "/api/qa-loops/" + id + "/case-execution";
  const runCase = async (button: string, build: string) => {
    await card.getByRole("button", { name: button, exact: true }).click();
    const dialog = page.getByRole("dialog", { name: button, exact: true });
    await dialog.getByLabel("测试环境").selectOption(environmentId);
    await dialog.getByLabel("测试账号").selectOption(accountId);
    await dialog.locator("[name=build]").fill(build);
    const result = page.waitForResponse(
      (r) => r.url() === endpoint + "/browser" && r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: /开始(运行|回归)/ }).click();
    const response = await result;
    assert.ok(response.ok(), await response.text());
    await dialog.waitFor({ state: "hidden" });
    return { result: await response.json(), command: response.request().postDataJSON() };
  };
  assert.deepEqual(visits, []);
  const first = await runCase("运行网页", "换序版");
  const failed = first.result.records.at(-1);
  assert.equal(failed.outcome, "failed", failed.actual + "\n" + failed.evidence);
  assert.equal(failed.accountId, accountId);
  assert.equal(failed.source, "browser");
  assert.match(failed.evidence, /第\s*2\s*行/);
  assert.match(failed.evidence, /第\s*3\s*行/);
  assert.match(failed.evidence, /企业-09/);
  assert.match(failed.evidence, /企业-10/);
  assert.equal(first.result.defects.length, 1);
  assert.equal(first.result.defects[0].status, "draft");
  const getPng = async (recordId: string) => {
    const response = await fetch(endpoint + "/screenshots/" + recordId);
    assert.equal(response.status, 200);
    const png = Buffer.from(await response.arrayBuffer());
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    return png;
  };
  await save("failed-table.png", await getPng(failed.id));
  const outsideTask = await fetch(
    app.url + "/api/qa-loops/" + randomUUID() + "/case-execution/screenshots/" + failed.id,
  );
  assert.equal(outsideTask.status, 404);
  const screenshot = card.locator(".case-outcome").getByRole("link", { name: "查看截图" });
  await screenshot.click();
  const viewer = page.getByRole("dialog", { name: "实测截图" });
  await viewer.locator("img").waitFor();
  await page.keyboard.press("Escape");
  const visitsBeforeRetry = visits.length;
  const retry = await fetch(endpoint + "/browser", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(first.command),
  });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).records.length, 1);
  assert.equal(visits.length, visitsBeforeRetry);
  faulty = false;
  const next = await runCase("回归网页", "修正版");
  const passed = next.result.records.at(-1);
  assert.equal(passed.outcome, "passed", passed.actual + "\n" + passed.evidence);
  assert.equal(passed.previousId, failed.id);
  assert.equal(next.result.defects.length, 1);
  assert.equal(next.result.defects[0].firstFailureId, failed.id);
  assert.equal(next.result.defects[0].status, "regression_passed");
  assert.deepEqual(visits, ["换序版", "修正版"]);
  const latestPng = await getPng(passed.id);
  await save("passed-table.png", latestPng);
  await page.reload();
  await page.locator("#runs").selectOption(id);
  await card.getByText("同例回归通过", { exact: true }).waitFor();
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "导出报告" }).click();
  const download = await downloading;
  const html = await readFile((await download.path())!, "utf8");
  assert(!html.includes(password));
  assert(!html.includes(basic));
  await save("ranking-report.html", html);
  const offline = await browser.newContext({ offline: true, javaScriptEnabled: false });
  try {
    const report = await offline.newPage();
    await report.setContent(html);
    const images = await report
      .locator("img")
      .evaluateAll((nodes) =>
        nodes.map(
          (node) =>
            node instanceof HTMLImageElement &&
            node.src.startsWith("data:image/png;base64,") &&
            node.naturalWidth > 0,
        ),
      );
    assert(images.length >= 2);
    assert(images.every(Boolean));
    assert.match(await report.locator("body").innerText(), /同环境回归通过/);
  } finally {
    await offline.close();
  }
  if (archive) await card.screenshot({ path: join(archive, "workbench.png") });
  await save(
    "results.json",
    JSON.stringify(
      {
        fixture: "11 家省内企业，另 1 家省外企业，计数 90",
        role: browserPlan.role,
        design: "确定性测试回执",
        modelCalls: 0,
        bundled,
        runId: id,
        authorizedPageVisits: visits,
        replayExtraVisits: 0,
        records: next.result.records,
        defects: next.result.defects,
      },
      null,
      2,
    ),
  );
  console.log(
    "PASS 榜单网页：配置角色、登录、TOP10 第 2/3 行换序、两张实际截图、重放、原例回归与离线 HTML",
  );
} finally {
  await browser?.close();
  await app?.close();
  site.closeAllConnections();
  await new Promise<void>((resolve) => site.close(() => resolve()));
  await rm(temp, { recursive: true, force: true });
}
