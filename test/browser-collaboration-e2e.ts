// 浏览器原生页面验收。所有 Agent、任务和回执均为隔离的本地测试数据。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const now = Date.now();
const profiles = [{id:"c1", name:"Codex 测试审核", adapter:"codex-desktop", verified:true, threadId:"thread-1"}];
const target = {
  agentId: "z1",
  configRevision: 3,
  boundAt: "binding-date",
  mainInstanceId: "inst",
  windowId: 1,
  hostId: "h",
  generation: 2,
  workspaceKey: "workspace-a",
  sessionId: "same-id",
};
const evt = (seq: number, type: string) => ({
  seq,
  type,
  timestamp: now + seq,
  eventId: "evt-" + seq,
});
const frozen = (rev: number) => ({
  title: "同号会话 1",
  status: "idle",
  events: rev === 1 ? [evt(1, "old-event")] : [evt(2, "frozen-new-event")],
  nextSeq: rev,
  truncated: true,
});
const command = {
  id: "cmd-1",
  turnId: "zs-turn",
  timestamp: now,
  kind: "command",
  title: "python3 example.py",
  status: "running",
  text: '<img alt="fixture output">\n' + "fixture output\n".repeat(40),
  truncated: true,
};
const diff = {
  id: "edit-1",
  turnId: "zs-turn",
  timestamp: now + 1,
  kind: "diff",
  title: "example.py",
  status: "completed",
  text: "@@ -1,2 +1,2 @@\n context\n-old\n+new",
  truncated: false,
};
const activities = {entries:[command,diff], truncated:false, observedAt:now, sourceStatus:"archived"};
let failIndex = true, failActivity = false;
let holdActivity: Promise<void> | undefined;
const forbiddenRequests: string[] = [];
const sent: unknown[] = [];
let submitted = false;
const receipt = {
  turnId: "review-turn-1",
  threadId: "thread-1",
  decisionRequestId: "request-2",
  reviewRunId: "obs",
  decisionSha256: "b".repeat(64),
  decision: {
    decision: "approve",
    summary: "已核对测试摘要",
    coverage: { reviewedFiles: [], limitations: [] },
    findings: [],
  },
};
const preview = (n: number) => "允许发送的摘要 r" + n;
function detail(kind: string, id: string) {
  const n = kind === "runner" ? 1 : 2;
  return {
    kind,
    id,
    requestId: "request-" + n,
    revision: n,
    snapshotId: "digest",
    reviewerId: "c1",
    reviewerRevision: 3,
    threadId: "thread-1",
    state: kind === "runner" ? "pending" : "archived",
    title: kind === "runner" ? "内置测试计划" : "浏览器观察",
    preview: preview(n),
    previewHash: String(n).repeat(64),
    dispatch: kind === "runner" ? submitted ? {phase:"queued", active:true, messageId:"queue"} : null
      : {phase:"validated", active:false, receipt},
    reviewerName: "Codex 测试审核",
    desktop:
      kind === "runner"
        ? null
        : { target, snapshot: frozen(n), capturedAt: now },
    history: kind === "desktop" ? [{ revision: n, capturedAt: now, phase:"validated", receipt }] : [],
  };
}
const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if ([
      "/collaboration.html", "/collaboration.js", "/collaboration.css", "/workbench.css",
      "/workbench-shell.js", "/appearance.js", "/studio.css", "/assets/material-symbols.svg",
    ].includes(url.pathname)) {
      const ext = url.pathname.split(".").pop()!;
      const contentTypes: Record<string, string> = {
        html: "text/html; charset=utf-8", css: "text/css", js: "application/javascript", svg: "image/svg+xml",
      };
      res.writeHead(200, { "content-type": contentTypes[ext] });
      res.end(await readFile(new URL("../public" + url.pathname, import.meta.url)));
      return;
    }
    const reply = (value: unknown, code = 200) => {
      res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    };
    if (req.url === "/api/state?view=appearance") return reply({ settings: { theme: "system" } });
    const path = url.pathname.slice("/api/collaboration".length);
    let text = "";
    for await (const chunk of req) text += String(chunk);
    const body = text ? JSON.parse(text) : null;
    if (path === "") {
      if (failIndex) return reply({error:"服务暂不可用"},503);
      return reply({profiles, runners:[{id:"runner-1",title:"审核执行任务",agent:"c1"}],
        desktops:[{id:"obs",title:"浏览器观察",reviewerId:"c1"}]});
    }
    if (path === "/desktop/obs/activity") {
      if (holdActivity) await holdActivity;
      return failActivity ? reply({error:"归档读取故障"},503) : reply(activities);
    }
    if (path === "/desktop/obs") return reply(detail("desktop","obs"));
    if (path === "/runner/runner-1") return reply(detail("runner","runner-1"));
    if (path === "/runner/runner-1/dispatch" && req.method === "POST") {
      sent.push(body);
      submitted = true;
      return reply(detail("runner","runner-1"));
    }
    if (url.pathname.startsWith("/api/collaboration")) forbiddenRequests.push(path);
    reply({ error: "no fixture" }, 404);
  })().catch((err) => res.writeHead(500).end(String(err)));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const addr = server.address();
assert(addr && typeof addr === "object");
const base = "http://127.0.0.1:" + addr.port + "/collaboration.html";
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(base + "#observe");
  await page.getByText(/服务暂不可用/).waitFor();
  assert.equal(await page.getByRole("link",{name:/接入已有/}).count(),0);
  assert.equal(await page.locator("form#create").count(),0);
  failIndex = false;
  await page.getByRole("button",{name:"刷新协作记录"}).click();
  await page.getByRole("link",{name:/浏览器观察/}).click();
  await page.locator("#receipt").getByText("已核对测试摘要",{exact:true}).waitFor();
  const review = await page.locator("#review-column").boundingBox();
  const activity = await page.locator("#execution-column").boundingBox();
  assert(review && activity && review.x + review.width <= activity.x);
  await page.locator("#activity-list").getByText("example.py",{exact:true}).waitFor();
  assert.equal(await page.locator("#activity-list .diff-added").innerText(),"+new");
  assert.equal(await page.locator("#activity-list img").count(),0);
  assert.equal(await page.locator("#compose").isVisible(),false);
  assert.equal(await page.locator("#open-thread-panel").isVisible(),false);
  assert.equal(await page.locator("#capture,#toggle-live").count(),0);
  await page.locator("#frozen-events").getByText("frozen-new-event").waitFor();
  failActivity = true;
  await page.getByRole("button",{name:"刷新详情"}).click();
  await page.locator("#activity-status").getByText(/归档读取故障.*上次/).waitFor();
  assert.equal(await page.locator("#activity-list .diff-added").innerText(),"+new");
  failActivity = false;
  const held = Promise.withResolvers<void>();
  holdActivity = held.promise;
  const started = page.waitForRequest(r => r.url().endsWith("/obs/activity"));
  await page.getByRole("button",{name:"刷新详情"}).click();
  await started;
  await page.getByRole("link",{name:/审核执行任务/}).click();
  holdActivity = undefined;
  held.resolve();
  await page.locator("#runner-link").waitFor();
  assert.equal(await page.locator("#runner-link").getAttribute("href"),"/runner?taskId=runner-1");
  assert.equal(await page.locator("#activity-list").innerText(),"");
  await page.locator("#note").fill("核对本版摘要");
  await page.getByRole("button",{name:"确认发送给 Codex"}).click();
  await page.locator("#receipt").getByText(/排队消息/).waitFor();
  assert.equal(sent.length,1);
  await page.setViewportSize({width:390,height:844});
  await page.goto(base + "#desktop/obs");
  await page.locator("#activity-list").getByText("example.py",{exact:true}).waitFor();
  const upper = await page.locator("#review-column").boundingBox();
  const lower = await page.locator("#execution-column").boundingBox();
  assert(upper && lower && upper.y + upper.height <= lower.y);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.deepEqual(forbiddenRequests,[]);
  assert.deepEqual(errors,[]);
  console.log("PASS history-only desktop archive, saved activity, same-task receipts, failed reload and navigation isolation, runner dispatch, mobile layout");
} finally {
  await browser.close();
  await new Promise<void>(resolve => server.close(() => resolve()));
}
