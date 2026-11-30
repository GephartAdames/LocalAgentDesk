// 复验：pnpm exec tsx packages/local-agent/test/browser-runner-codex-review-e2e.ts
// 原生壳所用 HTML/JS 在隔离 Chromium 中真实渲染。服务端、任务与回执均由本地夹具提供。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const reviewer = {
  agentId: "codex-A",
  name: "桌面审核 A",
  adapterId: "codex-desktop",
  roleIntent: "auxiliary",
  archived: false,
  desktopThreadId: "thread-a",
  desktopSessionCheck: { status: "verified" },
};
const tasks = [
  { id: "source", title: "回归基线", status: "completed", stage: "done", mode: "generate" },
  {
    id: "other",
    title: "另一项任务",
    status: "waiting_review",
    stage: "codex-review",
    mode: "generate",
  },
];
const review = {
  requestId: "req-1",
  planHash: "hash-1",
  threadId: "thread-a",
  status: "pending",
  planRevision: 2,
  summary: "",
};
const taskDetail = (id: string) => ({
  task: {
    id,
    title: id === "created" ? "新测试" : "另一项任务",
    status: "waiting_review",
    mode: "regression",
    stageLabel: "审核",
    snapshotHash: "snapshot",
    usage: { modelCalls: 0, attempts: 0, repairs: 0 },
    budget: { maxModelCalls: 20, maxAttempts: 20, maxRepairs: 2 },
    message: "等待审核",
  },
  codexReview:
    id === "other"
      ? { ...review, requestId: "req-other", status: "rejected", summary: "需修订" }
      : review,
  plan: null,
  events: [],
  evidence: [],
  rules: [],
  outbox: [],
  interactions: [],
});
let created: Record<string, unknown> = {};
const confirmBodies: unknown[] = [];
const renewBodies: unknown[] = [];
const streams = new Map<ServerResponse, string>();
let unblockConfirm: () => void = () => {};
const confirmWait = new Promise<void>((resolve) => {
  unblockConfirm = resolve;
});
const assets: Record<string, [string, string]> = {
  "/runner": ["runner.html", "text/html; charset=utf-8"],
  "/runner.js": ["runner.js", "application/javascript"],
  "/runner.css": ["runner.css", "text/css"],
  "/studio.css": ["studio.css", "text/css"],
  "/appearance.js": ["appearance.js", "application/javascript"],
  "/assets/material-symbols.svg": ["assets/material-symbols.svg", "image/svg+xml"],
  "/workbench.css": ["workbench.css", "text/css"],
  "/workbench-shell.js": ["workbench-shell.js", "application/javascript"],
};
const server = createServer((req, res) => {
  void (async () => {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    if (Object.hasOwn(assets, pathname)) {
      const [file, contentType] = assets[pathname];
      res.writeHead(200, { "content-type": contentType });
      res.end(await readFile(new URL("../public/" + file, import.meta.url)));
      return;
    }
    const json = (data: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.url === "/api/state?view=appearance") return void json({ settings: { theme: "system" } });
    if (pathname === "/api/runner/events") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": fixture\n\n");
      streams.set(res, searchParams.get("taskId") ?? "");
      res.on("close", () => streams.delete(res));
      return;
    }
    if (pathname === "/api/agents")
      return void json({
        profiles: [
          reviewer,
          { ...reviewer, agentId: "old", archived: true },
          { ...reviewer, agentId: "unverified", desktopSessionCheck: { status: "missing" } },
          { ...reviewer, agentId: "zcode", adapterId: "zcode-desktop" },
        ],
      });
    if (pathname === "/api/runner/settings") return void json({});
    if (pathname === "/api/runner/environments")
      return void json({ environments: [{ id: "env", name: "测试环境" }] });
    if (pathname === "/api/runner/accounts") return void json({ accounts: [] });
    let body = "";
    for await (const chunk of req) body += String(chunk);
    if (pathname === "/api/runner/tasks" && req.method === "POST") {
      created = JSON.parse(body);
      return void json({ taskId: "created" });
    }
    if (pathname === "/api/runner/tasks") return void json({ tasks });
    if (pathname === "/api/runner/tasks/created/renew-review") {
      renewBodies.push(JSON.parse(body));
      review.requestId = "req-renewed";
      review.status = "pending";
      review.summary = "";
      return void json({ ok: true });
    }
    if (pathname === "/api/runner/tasks/created/confirm-review") {
      confirmBodies.push(JSON.parse(body));
      await confirmWait;
      return void json({ ok: true });
    }
    if (pathname.startsWith("/api/runner/tasks/"))
      return void json(taskDetail(pathname.split("/").pop()!));
    res.writeHead(404).end();
  })().catch((error) => {
    res.writeHead(500).end(String(error));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
assert(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port;
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(base + "/runner?new=1");
  assert.equal(await page.locator('section[data-view="new"]').isVisible(), true);
  const styles = await page.evaluate(() =>
    Array.from(document.styleSheets)
      .filter(sheet => sheet.href && sheet.cssRules.length)
      .map(sheet => new URL(sheet.href!).pathname),
  );
  assert.deepEqual(styles, ["/studio.css", "/workbench.css", "/runner.css"]);
  const field = page.locator('[name="reviewAgentId"]');
  await field.selectOption("codex-A");
  assert.deepEqual(
    await field
      .locator("option")
      .evaluateAll((options) => options.map((x) => (x as HTMLOptionElement).value)),
    ["", "codex-A"],
  );
  await page.locator('[name="title"]').fill("新测试");
  await page.locator('[name="goal"]').fill("核对");
  await page.locator('[name="materialText"]').fill("合成测试");
  await page.locator('[name="mode"]').selectOption("regression");
  await page.locator('[name="reuseFromTaskId"]').fill("source");
  await page.getByRole("button", { name: "创建并启动" }).click();
  await page.locator("#detail-title").filter({ hasText: "新测试" }).waitFor();
  assert.equal(created.reviewAgentId, "codex-A");
  assert.equal(created.reuseFromTaskId, "source");
  const link = page.locator('a[href="/collaboration.html#runner/created"]');
  await link.waitFor();
  assert.equal(await page.getByRole("button", { name: "确认执行此版本" }).isVisible(), false);
  review.status = "approved";
  review.summary = "可执行";
  const update = () => {
    for (const [res, id] of streams)
      if (id === "created")
        res.write("event: state\ndata: " + JSON.stringify({ task: taskDetail(id) }) + "\n\n");
  };
  const pump = setInterval(update, 50);
  const confirm = page.getByRole("button", { name: "确认执行此版本" });
  try {
    await confirm.waitFor({ timeout: 3500 });
  } finally {
    clearInterval(pump);
  }
  await confirm.click();
  await page.waitForFunction(
    () => document.querySelector<HTMLButtonElement>("#confirm-review")?.disabled === true,
  );
  await page.getByRole("tab", { name: "任务", exact: true }).click();
  await page.locator("#task-list").getByText("另一项任务", { exact: true }).click();
  await page.getByText("需修订", { exact: true }).waitFor();
  unblockConfirm();
  await page.waitForLoadState("domcontentloaded");
  assert.deepEqual(confirmBodies, [{ requestId: "req-1", planHash: "hash-1" }]);
  assert.equal(await page.locator("#detail-title").innerText(), "另一项任务");
  await page.goto(base + "/runner?taskId=other");
  await page.getByText("需修订", { exact: true }).waitFor();
  assert.equal(await page.locator('a[href="/collaboration.html#runner/other"]').isVisible(), true);
  review.status = "expired";
  await page.goto(base + "/runner?taskId=created");
  await page.getByRole("button", { name: "重新发起审核" }).click();
  await page.getByText("等待 Codex 审核", { exact: true }).waitFor();
  assert.deepEqual(renewBodies, [{ requestId: "req-1", planHash: "hash-1" }]);
  assert.equal(await page.getByRole("button", { name: "确认执行此版本" }).isVisible(), false);
  assert.deepEqual(errors, []);
  console.log(
    "PASS 原生 Runner 页面表单、回归来源、筛选审核者、定位详情、实时审核、确认与切换任务",
  );
} finally {
  unblockConfirm();
  await browser.close();
  for (const stream of streams.keys()) stream.end();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
