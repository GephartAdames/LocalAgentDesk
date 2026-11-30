import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile, appendFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentRegistry } from "../src/agentRegistry.js";
import { CollaborationBoard, reviewerBinding } from "../src/collaborationBoard.js";
import { collaborationRoute } from "../src/collaborationRoutes.js";
import { CollaborationStore } from "../src/collaborationStore.js";
import { createCodexReviewChannel } from "../src/codexReviewChannel.js";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { RunnerController } from "../src/runner/controller.js";
import { startStubModelServer } from "./support/stub-model.js";

const dataDir = await mkdtemp(join(tmpdir(), "board-dispatch-"));
const sessionsRoot = join(dataDir, "sessions");
const dir = join(sessionsRoot, "2026/11/20");
const thread = randomUUID();
const sensitive = "PRIVATE-FIXTURE-" + randomUUID(), secret = randomUUID();
const issued = join(dataDir, "fake-queue.jsonl"),
  cli = join(dataDir, "codex-fixture");
const rollout = join(dir, "rollout-2026-11-20T00-01-00-" + thread + ".jsonl");
let hits = 0;
const upstream = createServer((req,res) => {
  if (req.url === "/" + sensitive) {
    hits++;
    res.writeHead(200, {"Content-Type":"application/json"}).end('{"ok":true}');
  } else res.writeHead(404).end();
});
const model = await startStubModelServer();
let registry = createAgentRegistry({ dataDir, codexSessionsRoot: sessionsRoot });
await registry.ready();
const openRunner = () =>
  RunnerController.open({
    dataDir,
    resolveReviewAgent: async (id) => reviewerBinding(registry, id),
  });
let runner = await openRunner();
const opened: string[] = [];
const openBoard = () =>
  new CollaborationBoard(
    new CollaborationStore(dataDir),
    registry,
    runner,
    createCodexReviewChannel({
      getProfile: (id) => registry.getProfile(id),
      codexExecutable: cli,
      sessionsRoot,
      openDesktopThread: async (url) => {
        opened.push(url);
      },
    }),
  );
let board = openBoard();
const chat = new Proxy({} as LocalAgentBackend, {
  get(_target, key) {
    if (key === "subscribe") return () => () => {};
    throw new Error("意外触发通用聊天功能");
  },
});
const web = await startFrontendServer({
  backend: chat,
  port: 0,
  publicRoot: dataDir,
  collaboration: (method, url, body) => collaborationRoute(board, method, url, body),
});
const api = async (path: string, body?: unknown) => {
  const response = await fetch(web.url + "/api/collaboration" + path, {
    method: body === undefined ? "GET" : "POST",
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: response.status, data: await response.json() };
};
const listSent = async (): Promise<string[]> =>
  (await readFile(issued, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
async function waitFor(predicate: () => Promise<boolean>) {
  const end = Date.now() + 12000;
  do {
    if (await predicate()) return;
    await delay(125);
  } while (Date.now() < end);
  assert.fail("等待待决投递对账超时");
}
async function reply(message: string, summary: string) {
  const envelope = JSON.parse(message.split("\n").at(-1)!);
  const turn = randomUUID(),
    time = new Date().toISOString();
  const add = (payload: unknown) =>
    JSON.stringify({ type: "event_msg", timestamp: time, payload }) + "\n";
  const output = {
    decisionRequestId: envelope.decisionRequestId,
    echo: envelope.echo,
    schemaVersion: envelope.schemaVersion,
    decision: "approve",
    summary,
    findings: [],
    coverage: { reviewedFiles: [], limitations: ["仅据摘要"] },
  };
  await appendFile(
    rollout,
    add({
      type: "task_started",
      turn_id: turn,
      turn_attribution: { turn_id: turn, turn_trigger: "queue" },
    }) +
      add({
        type: "item_completed",
        thread_id: thread,
        turn_id: turn,
        item: { type: "UserMessage", content: [{ type: "text", text: message }] },
      }) +
      add({
        type: "task_complete",
        root_turn_id: turn,
        turn_id: turn,
        last_agent_message: JSON.stringify(output),
      }),
  );
  return turn;
}

try {
  await mkdir(dir, { recursive: true });
  await writeFile(
    rollout,
    JSON.stringify({ type: "session_meta", payload: { id: thread, originator: "Codex Desktop" } }) +
      "\n",
  );
  await writeFile(issued, "");
  await writeFile(
    cli,
    "#!/usr/bin/env node\nconst fs=require('node:fs');const a=process.argv.slice(2);fs.appendFileSync(" +
      JSON.stringify(issued) +
      ", JSON.stringify(a[4])+'\\n');console.log('Queued message '+require('node:crypto').randomUUID()+' for thread '+a[2]+'.')\n",
    { mode: 0o700 },
  );
  await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done));
  const addr = upstream.address();
  assert(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port;
  const c = await registry.createProfile({
    name: "Codex fixture",
    adapterId: "codex-desktop",
    desktopThreadId: thread,
  });
  await registry.checkDesktopSession(c.agentId);
  const desktop = "/desktop/old-record";
  for (const [path, body] of [["/sessions",undefined],["/desktop",{}],[desktop + "/live",undefined],
    [desktop + "/capture",{}],[desktop + "/dispatch",{}],[desktop + "/open-thread",{}]] as const) {
    assert.equal((await api(path, body)).status, 410);
  }
  assert.equal((await api(desktop)).status, 404);
  assert.equal((await api(desktop + "/activity")).status, 404);
  assert.deepEqual((await api("")).data.desktops, []);
  assert.equal((await listSent()).length, 0);
  const env = runner.createEnvironment({
    name: "fixture",
    baseUrl: url,
    apiBaseUrl: url,
    appVersion: "v1",
  });
  await runner.saveSettings({
    model: { baseUrl: model.url, model: "stub", apiBackend: "chat_completions" },
    apiKey: secret,
  });
  model.plan = {
    goal_summary: "fixture",
    coverage: [{ id: "c", statement: "下单必须成功", rule_keys: ["R1"] }],
    cases: [
      {
        case_key: "one",
        title: sensitive,
        purpose: sensitive,
        rule_keys: ["R1"],
        type: "api",
        preconditions: [],
        data: {},
        steps: [
          {
            id: "one",
            action: "http",
            name: sensitive,
            method: "GET",
            path: "/" + sensitive,
            assert: [{ target: "status", expected: 200, rule_keys: ["R1"] }],
          },
        ],
        assertions: [],
        cleanup: [],
        human_points: [],
      },
    ],
    open_questions: [],
  };
  const { taskId } = await runner.createTask({
    title: "需审核的任务",
    goal: sensitive,
    environmentId: env,
    reviewAgentId: c.agentId,
    executors: ["api"],
    allowedWrites: false,
    materialTexts: [{ name: "fixture", content: "下单必须成功 " + sensitive }],
  });
  await runner.runTaskNow(taskId);
  const run = "/runner/" + taskId;
  const r1 = await api(run);
  assert.equal(r1.status, 200);
  const preview = {
    requestId: r1.data.requestId,
    previewHash: r1.data.previewHash,
    approved: true,
    note: "",
  };
  for (const forbidden of [sensitive, secret, url, "packageJson", "deliveredMessageSha256"])
    assert(!JSON.stringify(r1.data).includes(forbidden), forbidden);
  assert.equal((await api(run + "/dispatch", { ...preview, approved: false })).status, 400);
  assert.equal(
    (await api(run + "/dispatch", { ...preview, receipt: { decision: "approve" } })).status,
    400,
  );
  assert.equal(
    (await api(run + "/dispatch", { ...preview, previewHash: "0".repeat(64) })).status,
    409,
  );
  const race = await Promise.all(Array.from({ length: 4 }, () => api(run + "/dispatch", preview)));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409, 409, 409]);
  const [sent] = await listSent();
  assert.equal((await listSent()).length, 1);
  assert.equal((await api(run)).data.dispatch.phase, "queued");
  const openThread = { requestId: preview.requestId };
  const openUrl = "codex://threads/" + thread;
  assert.equal(
    (await api(run + "/open-thread", { ...openThread, url: "codex://threads/new" })).status,
    400,
  );
  assert.equal((await api(run + "/open-thread", {requestId:"old-archive-request"})).status,409);
  assert.equal((await api(run + "/open-thread", openThread)).status, 200);
  assert.deepEqual(opened, [openUrl]);
  assert.equal((await listSent()).length, 1);
  assert.equal((await api(run)).data.dispatch.phase, "queued");
  for (const forbidden of [sensitive, secret, url]) assert(!sent.includes(forbidden), forbidden);
  assert.equal(runner.reviewGate.current(taskId)?.status, "pending");
  assert.equal(hits, 0);
  console.log("PASS 跨模块冻结摘要、HTTP 白名单及分享确认和同请求并发去重");

  await board.close();
  runner.close();
  // 模拟已入队但进程尚未来得及写回 CLI 回执的崩溃窗口。
  const db = new DatabaseSync(join(dataDir, "collaboration.sqlite"));
  db.prepare("UPDATE dispatches SET phase='sending',messageId=NULL WHERE requestId=?").run(
    preview.requestId,
  );
  db.close();
  registry = createAgentRegistry({ dataDir, codexSessionsRoot: sessionsRoot });
  await registry.ready();
  runner = await openRunner();
  board = openBoard();
  await waitFor(async () => (await api(run)).data.dispatch.phase === "unknown");
  assert.equal((await api(run + "/open-thread", openThread)).status, 200);
  assert.equal((await api(run)).data.dispatch.phase, "unknown");
  assert.deepEqual(opened, [openUrl, openUrl]);
  assert.equal((await api(run + "/dispatch", preview)).status, 409);
  const turn = await reply(sent, "隔离测试：已复核");
  await waitFor(async () => (await api(run)).data.dispatch.phase === "validated");
  const approved = runner.reviewGate.current(taskId)!;
  assert.equal((await api(run + "/open-thread", openThread)).status, 409);
  assert.equal(approved.status, "approved");
  assert.equal(approved.turnId, turn);
  assert.equal((await listSent()).length, 1);
  assert.equal(hits, 0);
  const confirmed = await api(run);
  assert.equal(confirmed.data.dispatch.receipt.classification, "auxiliary");
  assert(!JSON.stringify(confirmed.data).includes("deliveredMessageSha256"));
  assert.equal((await api(run + "/dispatch", preview)).status, 409);
  await runner.confirmCodexReview(taskId, {
    requestId: approved.requestId,
    planHash: approved.planHash,
  });
  await runner.runTaskNow(taskId);
  assert.equal(hits, 1);
  console.log("PASS 新 board/runner/registry 实例只对账；重启接受正确回合且必须人工确认才能执行");

} finally {
  await web.close();
  await board.close();
  runner.close();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await model.close();
  await rm(dataDir, { recursive: true, force: true });
}
