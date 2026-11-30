// 浏览器验收只使用隔离 HTTP/SSE 夹具，验证页面行为，不产生真实模型结论。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { Page } from "playwright-core";
import {
  launchBrowser,
  resolveBrowserExecutable,
} from "../src/runner/exec-ui.js";

const now = Date.now();
const requirement = "账号只有在同意条款后才能登录。";
const makeRun = (id: string, title: string) => ({
  id,
  title,
  requirement,
  document: undefined as { name: string; size: number } | undefined,
  status: "running",
  error: undefined as string | undefined,
  stage: "design",
  createdAt: now,
  attempts: 0,
  events: [] as {
    seq: number;
    at: number;
    lane: string;
    text: string;
    streamId?: string;
    activity?: "session_ready" | "turn_accepted" | "retrying";
  }[],
  cases: [
    { id: "threshold", input: 100, expected: 0, rule: "达到 100 元免运费。" },
  ],
  bugs: [] as { id: string; title: string; status: string; caseId: string }[],
  evidence: [] as {
    label: string;
    caseHash: string;
    codeHash: string;
    results: {
      id: string;
      input: number;
      expected: number;
      actual: number;
      passed: boolean;
    }[];
  }[],
});
const run = makeRun("run-new", "已归档的边界任务");
const completedDesignCases = [{
  id: "login-1", title: "首次登录确认条款", preconditions: "用户还未签署条款",
  steps: ["打开登录页", "勾选同意并登录"], expected: "用户进入主页",
  ruleIds: [1], rule: "同意条款后可以登录。",
}];
const design = {
  ...makeRun("run-design", "审核登录需求"),
  cases: [],
  stage: "design_outline",
  guidance: undefined as string | undefined,
  events: [{ seq: 1, at: now, lane: "system", text: "已保存需求原件，正在读取文档" }] as typeof run.events,
  designCases: [] as typeof completedDesignCases,
};
const legacyDesign = { ...design, id: "legacy-design", title: "旧版需求任务", status: "blocked", stage: "plan_review", designCases: completedDesignCases, events: [] };
const generic = {
  executorRuntime: "langgraph",
  ...makeRun("generic-code", "判断任务是否逾期"),
  taskKind: "pending",
  stage: "task_routing",
  cases: [],
  deliverable: undefined as string | undefined,
  taskExecution: undefined as {command: string; exitCode: number; revision: number; stdout: string; stderr: string} | undefined,
};
const old = makeRun("run-old",
  "用 Python 实现 is_overdue 👩🏽‍💻(current_minute, deadline_minute)，判断任务是否逾期。两个参数都是同一天内的整数分钟。只有当前时间超过截止时间才算逾期，刚好到截止时间仍可提交。",
);
old.events.push({ seq: 1, at: now, lane: "executor", text: "old run only" });
old.status = "blocked";
old.error = "需求缺少角色授权范围，无法确定预期。";
const clients = new Map<ServerResponse, string>();
let streams = 0;
let designStreams = 0;
let deltaRequested = false;
let allowCreate = false,
  created = false;
let badList = true;
const push = (reply: ServerResponse, snapshot: typeof design | typeof run) =>
  reply.write("event: snapshot\ndata: " + JSON.stringify(snapshot) + "\n\n");
const broadcast = (snapshot: typeof design | typeof run = run) => clients.forEach((id, reply) => {
  if (id === snapshot.id) push(reply, snapshot);
});
const uploads: { name: string; bytes: Buffer; title: string; requestId: string; instruction: string | null; executorRuntime: string | null }[] = [];
const manual: { title: string; requirement: string; requestId: string; executorRuntime?: string }[] = [];
let attachmentReads = 0;
const server = createServer(async (req, res) => {
  const path = new URL(req.url!, "http://localhost").pathname;
  const json = (body: unknown, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.url === "/api/state?view=appearance") return json({ settings: { theme: "system" } });
  if (path === "/api/attachments/read") {
    attachmentReads++;
    return json({ error: "选件不应调用附件解析接口" }, 400);
  }
  if (path === "/api/collaboration") return json({ profiles: [], desktops: [], runners: [] });
  if (path === "/api/qa-loops") {
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const data = Buffer.concat(chunks);
      const type = req.headers["content-type"] || "";
      if (type.startsWith("multipart/form-data")) {
        const form = await new Response(new Uint8Array(data), { headers: { "content-type": type } }).formData();
        assert.deepEqual([...form.keys()].sort(), ["document",
          ...(form.has("instruction") ? ["instruction"] : []), "requestId", "title"]);
        const file = form.get("document");
        assert(file instanceof File);
        const requestId = String(form.get("requestId"));
        assert.match(requestId, /^[0-9a-f-]{36}$/);
        uploads.push({ executorRuntime: form.get("executorRuntime") as string | null, instruction: form.get("instruction") as string | null, title: String(form.get("title")), requestId, name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
        design.requirement = "";
        design.document = { name: file.name, size: file.size };
      } else {
        assert.match(type, /^application\/json/);
        const submitted = JSON.parse(data.toString("utf8"));
        assert.deepEqual(Object.keys(submitted).sort(), ["requestId", "requirement", "title"]);
        manual.push(submitted);
      }
      if (!allowCreate) return json({ error: "夹具创建失败" }, 409);
      created = true;
      return json(design, 201);
    }
    return badList
      ? json({ error: "夹具历史读取失败" }, 503)
      : json({ runs: created ? [design, run, old, legacyDesign, generic] : [old, generic],
        executors: ["langgraph"] });
  }
  if (path.endsWith("/events") && path.startsWith("/api/qa-loops/")) {
    const snapshot = [run, design, generic].find(task => path === "/api/qa-loops/" + task.id + "/events");
    assert(snapshot);
    assert.equal(path, "/api/qa-loops/" + snapshot.id + "/events");
    if (snapshot === run) streams += 1;
    else designStreams++;
    deltaRequested = new URL(req.url!, "http://localhost").searchParams.get("stream") === "delta";
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
    });
    res.write("retry: 200\n\n");
    clients.set(res, snapshot.id);
    push(res, snapshot);
    res.on("close", () => clients.delete(res));
    return;
  }
  if (path === "/api/qa-loops/" + design.id + "/case-execution") {
    return json({ runId: design.id, caseHash: createHash("sha256").update(JSON.stringify(design.designCases, null, 2)).digest("hex"), records: [], defects: [] });
  }
  if (path.startsWith("/api/qa-loops/"))
    return json([old, design, run, legacyDesign, generic].find(task => path.endsWith("/" + task.id)));
  const filename = path === "/" ? "index.html" : path.slice(1);
  if (!/^[\w.-]+$/.test(filename) && filename !== "assets/material-symbols.svg") {
    res.writeHead(404);
    res.end();
    return;
  }
  try {
    const data = await readFile(
      new URL("../public/" + filename, import.meta.url),
    );
    const mime = filename.endsWith(".css")
      ? "text/css"
      : filename.endsWith(".js")
        ? "application/javascript"
        : filename.endsWith(".svg") ? "image/svg+xml" : "text/html";
    res.writeHead(200, { "Content-Type": mime + ";charset=utf-8" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert.ok(address && typeof address !== "string");
const base = "http://127.0.0.1:" + address.port;
async function verifyDocumentSubmission(page: Page) {
  const picker = page.locator("#file");
  const draft = page.locator("#task-requirement");
  const title = page.getByLabel("任务名称");
  assert.equal(await title.inputValue(), "", "普通需求不应预填订单运费任务");
  assert.equal(await draft.inputValue(), "");
  assert.equal(await page.getByLabel("任务类型").count(), 0);
  assert.doesNotMatch(await page.getByRole("dialog").innerText(), /运费|小计/);
  const submit = page.getByRole("button", { name: "开始运行" });
  const summary = page.locator("#document-summary");
  const remove = page.getByRole("button", { name: "移除文档" });
  const longText = "需".repeat(13_297);
  const longFile = { name: "完整需求.md", mimeType: "text/markdown", buffer: Buffer.from(longText) };
  const fileName = "账号 & 权限.DOCX";
  const binary = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x80, 0x7f]);
  const chooseWord = (bytes: Buffer) =>
    picker.setInputFiles({ name: fileName, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: bytes });
  const accept = (await picker.getAttribute("accept"))!.toLowerCase().split(",");
  for (const ext of [".docx", ".txt", ".md", ".markdown"]) assert(accept.includes(ext));
  assert(!accept.includes(".doc"));
  await page.evaluate(() => {
    const guard = { read() {
      document.body.dataset.clientRead = "true";
      throw new Error("文件应由浏览器直接上传");
    } };
    for (const method of ["text", "arrayBuffer", "stream", "bytes"])
      Object.defineProperty(File.prototype, method, { value: guard.read });
    for (const method of ["readAsText", "readAsArrayBuffer", "readAsBinaryString", "readAsDataURL"])
      Object.defineProperty(FileReader.prototype, method, { value: guard.read });
  });

  await draft.fill(requirement);
  const manualTitle = await title.inputValue();
  await picker.setInputFiles(longFile);
  assert(await draft.isVisible(), "附件任务也应能填写对这份材料的具体指令");
  assert.equal(await draft.inputValue(), "", "手写任务正文不能变成下一份文档的指令");
  await draft.fill("提取这份材料的用户角色");
  assert.equal(await title.inputValue(), "完整需求");
  assert((await summary.innerText()).includes(longFile.name));
  assert(await submit.isEnabled());
  await chooseWord(binary);
  assert.equal(await title.inputValue(), "账号 & 权限");
  assert.equal(await draft.inputValue(), "", "切换文件应清掉只属于前一份文件的指令");
  assert((await summary.innerText()).includes(fileName));
  assert(!(await summary.innerText()).includes(longFile.name));
  await remove.click();
  assert.equal(await draft.inputValue(), requirement);
  assert(await draft.isVisible());
  assert.equal(await title.inputValue(), manualTitle);

  await chooseWord(binary);
  await picker.setInputFiles({ name: "旧格式.doc", mimeType: "application/msword", buffer: binary });
  await page.getByRole("alert").filter({ hasText: ".docx" }).waitFor();
  assert(await page.locator("#submit").isDisabled());
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await page.getByRole("button", { name: "新建任务" }).click();
  assert(await draft.isVisible());
  assert.equal(await draft.inputValue(), requirement);
  assert.equal(attachmentReads, 0);
  assert.equal(manual.length + uploads.length, 0);

  await title.fill(design.title);
  async function rejectedSubmission() {
    const response = page.waitForResponse(res => res.request().method() === "POST" && res.url() === base + "/api/qa-loops");
    await submit.click();
    assert.equal((await response).status(), 409);
    await page.getByText("夹具创建失败", { exact: true }).waitFor();
  }
  await rejectedSubmission();
  assert.equal(manual[0].requirement, requirement);
  assert.equal(manual[0].title, design.title);
  assert.equal(await page.getByLabel("任务执行者").count(), 0);
  await rejectedSubmission();
  assert.equal(manual[1].requestId, manual[0].requestId);
  await picker.setInputFiles(longFile);
  assert.equal(await title.inputValue(), design.title, "保留用户填写的标题");
  await rejectedSubmission();
  assert.deepEqual(uploads[0].bytes, longFile.buffer);
  assert.equal(uploads[0].instruction, null, "支持只上传原件");
  assert.equal(uploads[0].name, longFile.name);
  assert.equal(uploads[0].executorRuntime, null);
  assert.notEqual(manual[0].requestId, uploads[0].requestId);
  await chooseWord(binary);
  await rejectedSubmission();
  assert.notEqual(uploads[1].requestId, uploads[0].requestId);
  assert((await summary.innerText()).includes(fileName));

  // 同名同长度的另一版本也必须取得独立请求标识，不在浏览器读取内容比对。
  const revised = Buffer.from(binary);
  revised[revised.length - 1]--;
  await chooseWord(revised);
  await draft.fill("设计一套回归用例");
  await rejectedSubmission();
  assert.equal(uploads[2].instruction, "设计一套回归用例");
  assert.notEqual(uploads[2].requestId, uploads[1].requestId);
  await draft.fill("列出登录用例");
  await rejectedSubmission();
  assert.equal(uploads[3].instruction, "列出登录用例");
  assert.notEqual(uploads[3].requestId, uploads[2].requestId, "同一文件的不同任务指令应产生新请求");
  allowCreate = true;
  await submit.click();
  await page.waitForURL(url => url.hash === "#" + design.id);
  assert.equal(uploads.length, 5);
  assert.deepEqual(uploads[4], uploads[3], "失败后按开始运行重试应携带同一原件和请求标识");
  assert.deepEqual(uploads[3].bytes, revised);
  assert.equal(uploads[3].title, design.title);
  assert.equal(uploads[3].name, fileName);
  assert.equal(attachmentReads, 0);
  assert.equal(await page.locator("body").getAttribute("data-client-read"), null);
  await page.locator("#requirement").filter({ hasText: fileName }).waitFor({ state: "attached" });
}

async function verifyGenericTask(page: Page) {
  await page.locator("#runs").selectOption(generic.id);
  const stage = page.locator("#stage");
  await page.getByText("直播已连接", { exact: true }).waitFor();
  await stage.getByText("确认任务目标").waitFor();
  assert.equal(await page.locator("#executor-title").innerText(),"LocalAgent 执行");
  assert.equal(await page.locator("#executor-port").getAttribute("aria-label"),"LocalAgent 执行输出");
  assert.notEqual(await page.locator("#title").getAttribute("title"), old.title);
  const report = page.locator("#report");
  assert.doesNotMatch(await page.locator("main").innerText(), /测试用例|设计输出|用例终审|测试未执行/);
  const before = "def is_overdue(current_minute, deadline_minute):\n    return current_minute >= deadline_minute";
  const after = before.replace(">=", ">");
  function event(lane: string, text: string, streamId?: string) {
    generic.events.push({ seq: generic.events.length + 1, at: now, lane, text, streamId });
    broadcast(generic);
  }
  generic.taskKind = "general";
  generic.stage = "task_checkpoint";
  event("system", "ZCode 开始较长任务的第一步。");
  await stage.getByText("LocalAgent 提交阶段成果").waitFor();
  event("executor", "依用户要求保留 ZCode 字样作为示例。", "checkpoint");
  await page.locator("#executor-output").getByText("依用户要求保留 ZCode 字样作为示例。",{exact:true}).waitFor();
  generic.stage = "task_guidance";
  event("system", "Codex 核对阶段成果。");
  await stage.getByText("Codex 中途指导").waitFor();
  event("codex", "检查相等的那一行。", "mid-review");
  await page.locator("#codex-output").getByText("检查相等的那一行。", {exact:true}).waitFor();
  generic.stage = "task_execution";
  event("system", "ZCode 正在执行任务。");
  await stage.getByText("LocalAgent 执行任务").waitFor();
  event("executor", before, "first-version");
  await page.locator("#executor-output pre").getByText(before).waitFor();
  await page.locator("#executor-empty").filter({hasText:"正在接收公开输出"}).waitFor();
  generic.stage = "task_review";
  event("system", "Codex 正在核对当前版本。");
  await stage.getByText("Codex 审核产物").waitFor();
  event("codex", "截止时刻仍可提交，该行的 >= 应改成 >。", "first-review");
  await page.locator("#codex-output").getByText("截止时刻仍可提交", {exact:false}).waitFor();
  assert(await page.locator("#deliverable").isHidden());
  assert(await page.locator("#actual-execution").isHidden(), "仅编写代码时没有运行证据");
  generic.stage = "task_revision";
  event("system", "已送达本次退修意见。");
  await stage.getByText("LocalAgent 按意见修订").waitFor();
  event("executor", after, "revision");
  await page.locator("#executor-output pre").getByText(after, {exact:true}).waitFor();
  generic.stage = "task_run";
  event("system", "执行当前版本。");
  await stage.getByText("运行脚本", {exact:true}).waitFor();
  event("executor", "$ python3 task.py");
  event("executor", "开", "command-r2-stdout");
  event("executor", "始", "command-r2-stdout");
  event("executor", "一条警告", "command-r2-stderr");
  event("executor", "False", "command-r2-stdout");
  event("executor", "进程退出码 0");
  await page.locator("#executor-output").getByText("进程退出码 0", {exact: true}).waitFor();
  const observedStreams = page.locator("#executor-output .command-stream");
  assert.deepEqual(await observedStreams.locator("small").allTextContents(), ["标准输出", "标准错误", "标准输出"]);
  assert.deepEqual(await observedStreams.locator("pre").allTextContents(), ["开始", "一条警告", "False"]);
  generic.stage = "finished";
  generic.status = "reviewed";
  generic.deliverable = after;
  event("system", "Codex 已通过当前版本。");
  await page.getByText("直播已结束", {exact:true}).waitFor();
  await report.getByText("最终交付", {exact:true}).waitFor();
  assert.equal(await page.locator("#deliverable").textContent(), after);
  assert.doesNotMatch(await report.innerText(), /测试用例|测试未执行|Bug 记录|审核结论/);
  assert.match(await page.locator("#runs option:checked").innerText(), /已复核/);
  assert.doesNotMatch(await page.locator("#runs option:checked").innerText(), /用例/);
  await page.locator("#runs").selectOption("");
  await page.locator("#status").getByText("等待任务").waitFor();
  generic.taskExecution = { revision: 2, command: "python3 task.py", stdout: "False\n", stderr: "example warning\n", exitCode: 0 };
  await page.locator("#runs").selectOption(generic.id);
  await page.getByText("直播已结束", {exact:true}).waitFor();
  const observed = page.locator("#actual-execution");
  await observed.locator("summary").click();
  const evidence = await observed.innerText();
  for (const expected of ["r2", "python3 task.py", "退出码 0", "False", "example warning"])
    assert(evidence.includes(expected), "回看时应显示实际运行证据 " + expected);
  assert.equal(await page.locator("#deliverable").textContent(), after);
  await page.locator("#runs").selectOption("");
  await page.locator("#status").getByText("等待任务").waitFor();
  assert(await report.isHidden());

  // 标准输出的合法结果可以是零字节；复核状态与交付正文分别核对。
  generic.taskExecution = { revision: 1, command: "python3 task.py", stdout: "", stderr: "", exitCode: 0 };
  generic.deliverable = "";
  await page.locator("#runs").selectOption(generic.id);
  await page.getByText("直播已结束", {exact:true}).waitFor();
  assert.equal(await page.locator("#report-title").innerText(), "最终交付");
  assert.equal(await page.locator("#counts").innerText(), "标准输出为空");
  assert.equal(await page.locator("#deliverable").textContent(), "");
  await page.locator("#runs").selectOption("");
  await page.locator("#status").getByText("等待任务").waitFor();
}

async function verifyTaskNavigation(page: Page) {
  const header = page.getByRole("banner");
  const connect = header.getByRole("link", {name: "接入已有 ZCode 会话", exact: true});
  assert.equal(await connect.count(), 0);
  assert(await header.getByRole("button", {name: "新建任务"}).isVisible());
  const opener = header.getByRole("button", {name: "任务监管导航"});
  const records = header.getByRole("link", {name: "协作记录"});
  const runner = header.getByRole("link", {name: "测试任务"});
  assert(await records.isHidden());
  await opener.focus();
  await page.keyboard.press("Enter");
  await records.waitFor();
  assert.equal(await records.getAttribute("href"), "/collaboration.html");
  assert.equal(await runner.getAttribute("href"), "/runner");
  await page.keyboard.press("Tab");
  assert(await records.evaluate(el => document.activeElement === el));
  await page.keyboard.press("Escape");
  await records.waitFor({state:"hidden"});
  assert(await opener.evaluate(el => document.activeElement === el));
}

async function verifyLongTitle(page: Page) {
  const title = page.locator("#title");
  const idleSize = await title.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
  const history = page.getByRole("combobox", { name: "选择任务", exact: true });
  assert.equal(await history.locator('option[value=""]').textContent(), "选择任务");
  await history.selectOption(old.id);
  await title.getByText(old.title, { exact: true }).waitFor();
  for (const width of [1220, 375]) {
    await page.setViewportSize({ width, height: 800 });
    const geometry = await title.evaluate(el => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const status = document.querySelector("#status")!.getBoundingClientRect();
      const history = document.querySelector("#runs")!.getBoundingClientRect();
      return {
        lines: rect.height / parseFloat(style.lineHeight),
        clipped: el.scrollWidth > el.clientWidth && style.textOverflow === "ellipsis",
        fontSize: parseFloat(style.fontSize),
        statusAlongside: status.x >= rect.right && status.y < rect.bottom && status.bottom > rect.y,
        historyAlongside: history.x > status.right && history.y < rect.bottom && history.bottom > rect.y,
        pageFits: document.documentElement.scrollWidth <= innerWidth,
      };
    });
    assert(geometry.lines <= 1.05 && geometry.clipped, `${width}px 的长任务标题应省略为一行：${JSON.stringify(geometry)}`);
    assert(geometry.fontSize < idleSize && geometry.fontSize <= 16);
    assert(geometry.statusAlongside && geometry.pageFits);
    if (width === 1220) assert(geometry.historyAlongside);
  }
  assert.equal(await title.getAttribute("title"), old.title, "悬停应能读取原任务名");
  const segments = Array.from(new Intl.Segmenter().segment(old.title), part => part.segment);
  const option = history.locator("option:checked");
  assert.equal(await option.textContent(), segments.slice(0, 24).join("") + "… · 需处理");
  assert.equal(await option.getAttribute("title"), old.title);
  assert.equal(await history.inputValue(), old.id);
  assert((await history.locator(`option[value="${generic.id}"]`).textContent())?.startsWith(generic.title + " · "));
  await page.setViewportSize({ width: 1220, height: 800 });
  await history.selectOption("");
  await title.getByText("任务监管", { exact: true }).waitFor();
  assert.equal(await title.getAttribute("title"), null, "空态应清除之前的任务名");
  assert.equal(await title.evaluate(el => parseFloat(getComputedStyle(el).fontSize)), idleSize);
}

const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage({
    viewport: { width: 1220, height: 800 },
  });
  page.setDefaultTimeout(8000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(base + "/qa-loop.html");
  await page.getByText("等待审核输出", { exact: true }).waitFor();
  await page.getByText("夹具历史读取失败", { exact: false }).waitFor();
  badList = false;
  await page.getByRole("button", { name: "刷新任务列表" }).click();
  await page
    .locator('select#runs option[value="run-old"]')
    .waitFor({ state: "attached" });
  await verifyTaskNavigation(page);
  await verifyLongTitle(page);
  await verifyGenericTask(page);
  await page.getByRole("button", { name: "新建任务" }).click();
  assert.doesNotMatch(await page.getByRole("dialog").innerText(), /编写用例|设计用例/);
  await verifyDocumentSubmission(page);
  await page.getByText("直播已连接", { exact: true }).waitFor();
  const designing = page.locator("#executor-empty");
  const reviewing = page.locator("#codex-empty");
  assert.match(await designing.innerText(), /正在读取.*文档/);
  assert.match(await reviewing.innerText(), /草案/);
  const stage = page.locator("#stage");
  function next(lane: string, text: string, extra?: Partial<typeof run.events[number]>) {
    design.events.push({ seq: design.events.length + 1, at: now, lane, text, ...extra });
    broadcast(design);
  }
  next("system", "ZCode 正在拟定覆盖提纲与代表场景");
  await stage.getByText("拟定测试草案").waitFor();
  await designing.filter({ hasText: "等待 ZCode 返回测试草案" }).waitFor();
  assert.equal(await page.locator("#executor-title").innerText(),"ZCode 执行","历史用例保留执行者");
  next("executor", "[会话] model · executor · first");
  await page.locator("#executor-output summary").waitFor();
  assert(await designing.isVisible(), "仅收到会话标识，仍应提示等待模型首段");
  next("executor", "ZCode 已建立本次会话。", { activity: "session_ready" });
  await designing.filter({hasText: /已建立.*会话/}).waitFor();
  next("executor", "已接收本回合。", { activity: "turn_accepted" });
  await designing.filter({hasText: /已接收.*等待首段/}).waitFor();
  next("executor", "模型连接正在重试（2/6）。", { activity: "retrying" });
  await designing.filter({hasText: /2\/6.*等待首段/}).waitFor();
  const before = await designing.innerText();
  await page.waitForFunction(text => document.getElementById("executor-empty")?.textContent !== text, before);
  assert.equal(deltaRequested, true, "浏览器应订阅增量通道");
  function sendDelta(event: typeof run.events[number], id = design.id) {
    for (const [client, runId] of clients) if (runId === design.id)
      client.write("event: delta\ndata: " + JSON.stringify({id,event}) + "\n\n");
  }
  const sample = { seq: design.events.length + 1, at: now, lane: "executor", text: "覆盖登录", streamId: "executor-outline" };
  design.events.push(sample);
  sendDelta(sample);
  await page.locator("#executor-output pre").getByText("覆盖登录", {exact:true}).waitFor();
  await designing.filter({hasText:"正在接收公开输出"}).waitFor();
  const continuation = {...sample, seq: sample.seq + 1, text: "，代表场景为首次同意条款。\n" + "额外正文\n".repeat(90)};
  design.events.push(continuation);
  sendDelta(continuation);
  sendDelta(continuation);
  sendDelta({...continuation, seq: continuation.seq + 1, text:"跨任务内容"}, "unrelated");
  const draftRow=page.locator('#executor-output [data-seq="'+sample.seq+'"] pre');
  await draftRow.filter({hasText:"覆盖登录，代表场景为首次同意条款。"}).waitFor();
  assert.equal(await draftRow.textContent(),sample.text+continuation.text);
  assert.equal(await page.locator("#executor-output").getByText("跨任务内容").count(),0);
  const missed = {...sample, seq: continuation.seq+1, text:"补发缺失片段"};
  const afterGap = {...sample, seq: missed.seq+1, text:"缺口之后"};
  design.events.push(missed,afterGap);
  const priorConnections=designStreams;
  sendDelta(afterGap);
  await draftRow.filter({hasText:"补发缺失片段缺口之后"}).waitFor();
  assert.ok(designStreams > priorConnections,"断序后应重连，从本次运行的快照补足缺口");
  design.stage = "direction_review";
  next("system", "Codex 正在审阅草案");
  assert.equal(await page.locator("#design-results article").count(), 0, "代表场景不能计入完整用例");
  await stage.getByText("Codex 指导设计方向").waitFor();
  await page.getByRole("heading", { name: "Codex 监督" }).waitFor();
  await reviewing.filter({ hasText: "等待 Codex 给出设计指导" }).waitFor();
  next("codex", "[会话] model · reviewer · direction");
  await page.locator("#codex-output summary").waitFor();
  assert(await reviewing.isVisible(), "指导回合已建立，尚未收到公开指导");
  const guidance = "补写首次未同意时应停留在登录页的场景";
  next("codex", JSON.stringify({ decision: "guide", guidance }));
  await reviewing.filter({hasText:"正在接收公开输出"}).waitFor();
  assert.equal(await page.locator("#status").innerText(), "运行中", "中途指导不能成为终审通过");
  assert.equal(await page.locator("#codex-output .review-verdict").count(), 0, "流中的草稿不代表控制器已经采纳");
  design.guidance = guidance;
  next("codex", "设计指导 · " + guidance + "\n");
  const guideCard = page.locator("#codex-output .review-verdict");
  await guideCard.getByText("设计指导", { exact: true }).waitFor();
  assert.equal(await guideCard.locator("p").innerText(), guidance);
  await page.locator("#codex-output").getByText("指导原文", { exact: true }).waitFor();
  design.stage = "design";
  next("system", "ZCode 正按 Codex 指导展开用例");
  await stage.getByText("按指导编写用例").waitFor();
  await designing.filter({ hasText: "等待 ZCode 按指导返回用例" }).waitFor();
  assert(await page.locator("#executor-port").evaluate(el=>el.scrollTop > el.clientHeight), "上一阶段输出已超过一屏且跟随到底部");
  const hintBox=await designing.boundingBox(), portBox=await page.locator("#executor-port").boundingBox();
  assert(hintBox && portBox && hintBox.y >= 0 && hintBox.y+hintBox.height <= portBox.y+1, "新阶段提示应留在滚动窗外可见的固定栏头");
  assert.match(await page.locator("#codex-output").innerText(), new RegExp(guidance));
  next("executor", "补充未同意时停留在登录页的用例。");
  await designing.filter({hasText:"正在接收公开输出"}).waitFor();
  design.designCases = completedDesignCases;
  design.stage = "plan_review";
  next("system", "Codex 正在终审本版用例");
  await stage.getByText("Codex 终审用例").waitFor();
  await reviewing.filter({ hasText: "等待 Codex 返回终审意见" }).waitFor();
  next("codex", "补齐未勾选时的页面检查步骤");
  await reviewing.filter({hasText:"正在接收公开输出"}).waitFor();
  design.stage = "design";
  next("system", "ZCode 收到终审修订意见，正在重写");
  await designing.filter({ hasText: "等待 ZCode 按指导返回用例" }).waitFor();
  assert(await page.getByText("补充未同意时停留在登录页的用例。", { exact: true }).isVisible());
  design.stage = "finished";
  design.status = "reviewed";
  next("codex", "审核结论 · approve · 场景与登录要求一致");
  await page.locator("#status").getByText("用例已复核", {exact:true}).waitFor();
  await page.getByText("直播已结束", { exact:true }).waitFor();
  const report = page.locator("#report");
  for (const value of ["首次登录确认条款", "用户还未签署条款", "打开登录页", "勾选同意并登录", "用户进入主页", "同意条款后可以登录。"])
    await report.getByText(value, { exact:true }).waitFor();
  await report.getByText(/测试未执行/).waitFor();
  assert.doesNotMatch(await report.innerText(), /小计|预期运费|Bug 记录|执行证据|修复/);
  assert(await page.locator("#follow").isHidden());
  await page.getByRole("button", { name: "新建任务" }).click();
  assert.equal(await page.getByLabel("任务名称").inputValue(), "");
  assert.equal(await page.getByLabel("任务执行者").count(),0);
  assert.equal(await page.locator("#task-requirement").inputValue(), "");
  assert(await page.locator("#document-summary").isHidden());
  assert(await report.isHidden(), "新建时不显示上个任务的报告");
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await report.getByText("首次登录确认条款", { exact: true }).waitFor();
  await page.locator("#runs").selectOption(run.id);
  await page.getByText("直播已连接", { exact: true }).waitFor();
  run.events.push(
    {
      seq: 1,
      at: now,
      lane: "codex",
      text: "检查等于阈值时的预期",
      streamId: "public-message",
    },
    { seq: 2, at: now, lane: "executor", text: "line 1\n<unsafe-output>" },
  );
  broadcast();
  await page
    .locator("#codex-output")
    .getByText("检查等于阈值时的预期")
    .waitFor();
  await page
    .locator("#executor-output")
    .getByText("<unsafe-output>", { exact: false })
    .waitFor();
  assert.equal(await page.locator("unsafe-output").count(), 0);
  const firstEvent = await page
    .locator('#executor-output [data-seq="2"]')
    .elementHandle();
  assert.ok(firstEvent);
  await page.getByRole("button", { name: "暂停跟随" }).click();
  run.events.push({
    seq: 3,
    at: now,
    lane: "executor",
    text: "line 2 in progress",
  });
  broadcast();
  broadcast();
  await page.locator("#executor-output").getByText("line 2 in progress").waitFor();
  assert.equal(await page.locator('#executor-output [data-seq="2"]').count(), 1);
  assert.equal(await firstEvent.evaluate((node) => node.isConnected), true);
  await page.getByRole("button", { name: "恢复跟随" }).click();
  clients.forEach((_, client) => client.end());
  run.events.push({
    seq: 4,
    at: now,
    lane: "codex",
    text: "。重连期间的意见",
    streamId: "public-message",
  });
  await page
    .locator("#codex-output")
    .getByText("检查等于阈值时的预期。重连期间的意见")
    .waitFor();
  assert.equal(await page.locator("#codex-output .event").count(), 1);
  const raw = '{"decision":"approve","reason":"边界通过"}';
  run.events.push(
    {
      seq: 5,
      at: now,
      lane: "codex",
      text: "[会话] gpt-6.2-astra · rrrr-1111111111 · tttt-2222222222\n",
    },
    { seq: 6, at: now, lane: "codex", text: raw, streamId: "r2" },
    {
      seq: 7,
      at: now,
      lane: "executor",
      text: "[修复候选 · candidate-1.py]\n-old\n+new",
    },
  );
  broadcast();
  await page.getByText(raw, { exact: true }).waitFor();
  run.events.push({
    seq: 8,
    at: now,
    lane: "codex",
    text: "审核结论 · approve · 边界通过\n",
  });
  broadcast();
  await page.getByText("边界通过", { exact: true }).waitFor();
  assert.equal(
    await page
      .locator("#codex-output details pre")
      .filter({ hasText: raw })
      .isVisible(),
    false,
  );
  await page.getByText("审核原文", { exact: true }).click();
  await page.getByText(raw, { exact: true }).waitFor();
  const ids = page
    .locator("#codex-output details")
    .filter({ hasText: "rrrr-1111111111" });
  assert.equal(await ids.locator("pre").isVisible(), false);
  await ids.locator("summary").click();
  assert.match(await ids.locator("pre").innerText(), /tttt-2222222222/);
  assert.equal(
    await page.locator("#executor-output .diff-add").innerText(),
    "+new",
  );
  assert.equal(
    (await page.locator("#executor-output .diff-remove").innerText()).trim(),
    "-old",
  );
  assert.ok(streams >= 2);
  run.stage = "finished";
  run.status = "passed";
  run.attempts = 1;
  run.bugs.push({
    id: "BUG-1",
    title: "边界未免运费",
    status: "closed",
    caseId: "threshold",
  });
  for (const [label, actual] of [
    ["基线", 8],
    ["复验", 0],
  ] as const)
    run.evidence.push({
      label,
      caseHash: "same-test",
      codeHash: "code-fingerprint-" + label,
      results: [
        {
          id: "threshold",
          input: 100,
          expected: 0,
          actual,
          passed: actual === 0,
        },
      ],
    });
  run.events.push({ seq: 9, at: now, lane: "system", text: "复验已结束" });
  broadcast();
  await page.getByText("直播已结束", { exact: true }).waitFor();
  await page.getByText("边界未免运费", { exact: false }).first().waitFor();
  assert.doesNotMatch(
    await page.locator("#evidence-list").textContent() ?? "",
    /版本指纹|same-test|code-fingerprint-/,
  );
  assert.equal(
    await page
      .locator("#evidence-list tr")
      .filter({ hasText: "threshold" })
      .count(),
    2,
  );
  const columns = await page
    .locator(".console")
    .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().x));
  assert.ok(columns[0] < columns[1]);
  await page.locator("#runs").selectOption(legacyDesign.id);
  await stage.getByText("审核用例", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Codex 审核" }).waitFor();
  assert.doesNotMatch(await page.locator("main").innerText(), /按指导编写|Codex 终审|中途指导/);
  await page.locator("#runs").selectOption(old.id);
  await page.getByText("old run only", { exact: true }).waitFor();
  const failure = page.getByText(old.error, { exact: true });
  assert(await failure.isVisible());
  assert((await failure.boundingBox())!.y < (await page.locator(".consoles").boundingBox())!.y);
  assert.equal(await page.getByText("line 2 in progress").count(), 0);
  assert.equal(await page.locator("#report").getByText("执行证据", {exact:true}).isVisible(), true);
  await page.locator("#runs").selectOption(design.id);
  await page.getByText("首次登录确认条款", { exact:true }).waitFor();
  assert.equal(await failure.count(), 0, "不能保留旧任务的失败提示");
  await page.setViewportSize({ width: 375, height: 700 });
  await verifyTaskNavigation(page);
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  const home = await (await page.request.get(base + "/")).text();
  assert.match(home, /href="\/qa-loop.html"/);
  await page.goto(base + "/collaboration.html");
  const nav = page.getByRole("navigation", { name: "工作台导航" });
  await nav.getByRole("button", { name: "协作记录导航" }).click();
  await nav.getByRole("link", {name: "任务监管", exact: true}).click();
  await page.waitForURL(base + "/qa-loop.html");
  const capabilities = page.waitForResponse(r => r.url() === base + "/api/qa-loops" && r.ok());
  await page.getByRole("button", { name: "刷新任务列表" }).click();
  await capabilities;
  await page.getByRole("button", { name: "新建任务" }).click();
  assert(await page.getByLabel("任务执行者").isHidden(), "仅有原生引擎时隐藏兼容选项");
  assert.deepEqual(errors, []);
  console.log(
    "Browser task supervision passed: checkpoint, guidance, execution, revision, approved code, script evidence, case design, old reports, per-document instructions, uploads, SSE, history and mobile.",
  );
} finally {
  await browser.close();
  clients.forEach((_, c) => c.end());
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
