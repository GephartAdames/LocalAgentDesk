import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, rm, access, rename, rmdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import type { FrontendSession } from "../src/contract.js";

const dir = await realpath(await mkdtemp(join(tmpdir(), "graph-workbench-"))),
  ws = join(dir, "work"),
  file = join(ws, "result.txt");
await mkdir(ws);
const calls: string[] = [];
const checklist = [{ content: "复核库存差异", priority: "high", status: "pending" }];
const server = createServer(async (req, res) => {
  const body: Buffer[] = [];
  for await (const part of req) body.push(Buffer.from(part));
  const input = JSON.parse(Buffer.concat(body).toString());
  calls.push(input.model);
  const last = input.messages.at(-1);
  const checklistTool =
    last.content === "建立待办"
      ? "TodoWrite"
      : last.content === "读取待办"
        ? "TodoRead"
        : undefined;
  const message =
    last.role === "user" && checklistTool
      ? {
          content: "",
          tool_calls: [
            {
              id: crypto.randomUUID(),
              type: "function",
              function: {
                name: checklistTool,
                arguments: JSON.stringify(
                  checklistTool === "TodoWrite" ? { todos: checklist } : {},
                ),
              },
            },
          ],
        }
      : last.content === "扩充历史"
        ? { content: "x".repeat(85000) }
        : last.role === "tool"
          ? { content: "操作已完成" }
          : String(last.content).includes("问候")
            ? { content: "你好" }
            : {
                content: "",
                tool_calls: [
                  {
                    id: "write-bound",
                    type: "function",
                    function: {
                      name: "Write",
                      arguments: JSON.stringify({ file_path: file, content: "only-approved" }),
                    },
                  },
                ],
              };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message }],
    }),
  );
});
await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
const address = server.address();
assert(address && typeof address !== "string");
const args = { dataDir: dir, defaultWorkspace: ws };
let backend = await createLocalGraphBackend(args);
async function until(id: string, p: (s: FrontendSession) => boolean) {
  for (let i = 0; i < 300; i++) {
    const s = backend.getState().sessions.find((s) => s.id === id)!;
    if (p(s)) return s;
    await delay(20);
  }
  throw Error(
    "会话超时 " +
      JSON.stringify(
        backend.getState().sessions.map((s) => ({
          status: s.status,
          error: s.messages.at(-1)?.text,
          tools: s.tools,
        })),
      ),
  );
}
try {
  const base = {
    baseUrl: "http://127.0.0.1:" + address.port + "/v1",
    model: "model-a",
    contextWindow: 32768,
    apiBackend: "chat_completions",
  };
  await backend.saveSettings({ modelProvider: base, apiKey: "test-only" });
  const first = await backend.createSession();
  await backend.prompt(first.id, "请写文件");
  const waiting = await until(first.id, (s) => s.permissions.length === 1);
  const approval = waiting.permissions[0].requestId;
  assert.equal(waiting.status, "waiting_permission");
  await assert.rejects(access(file));
  await assert.rejects(backend.deleteSession(first.id, ws));
  await assert.rejects(backend.resolvePermission(approval, "wrong"));
  await backend.saveSettings({ modelProvider: { ...base, model: "model-b" } });
  assert.equal((await backend.resolveModel(first.id)).provider.model, "model-a");
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  assert.equal(backend.getState().sessions[0].permissions[0].requestId, approval);
  assert.equal(calls.length, 1, "冷启动不能重跑模型或工具");
  const failureDb = new DatabaseSync(join(dir, "localagent-graph.sqlite"));
  try {
    failureDb.exec(
      "CREATE TRIGGER qa_reject_checkpoints BEFORE UPDATE ON graph_sessions BEGIN SELECT RAISE(ABORT,'injected write failure'); END",
    );
    await assert.rejects(backend.resolvePermission(approval, "allow"), /injected write failure/);
    assert.equal(
      backend.getState().sessions[0].permissions[0]?.requestId,
      approval,
      "写盘失败后保留原审批",
    );
    await assert.rejects(access(file));
  } finally {
    failureDb.exec("DROP TRIGGER qa_reject_checkpoints");
    failureDb.close();
  }
  await backend.resolvePermission(approval, "allow");
  const completed = await until(
    first.id,
    (s) => s.status === "idle" && s.tools.some((tool) => tool.status === "completed"),
  );
  assert.equal(await readFile(file, "utf8"), "only-approved");
  assert.deepEqual(calls, ["model-a", "model-a"]);
  assert(completed.messages.some((m) => m.text === "操作已完成"));
  await assert.rejects(backend.resolvePermission(approval, "allow"));
  await backend.organization.renameSession(first.id, ws, completed.title, "保留当前版本");
  await backend.organization.setArchived(first.id, ws, true, 0);
  await assert.rejects(backend.prompt(first.id, "不应发送"));
  await backend.organization.setArchived(first.id, ws, false, 1);
  const second = await backend.createSession();
  await backend.prompt(second.id, "问候");
  await until(second.id, (s) => s.status === "idle" && s.messages.some((m) => m.text === "你好"));
  assert.equal(calls.at(-1), "model-b");
  const path = join(dir, "frontend-langgraph.json");
  assert(!(await readFile(path, "utf8")).includes("test-only"));
  await rename(path, path + ".backup");
  await mkdir(path);
  try {
    await assert.rejects(backend.saveSettings({ codexSupervisionEnabled: true }));
    assert.equal(backend.getState().settings.codexSupervisionEnabled, false);
  } finally {
    await rmdir(path);
    await rename(path + ".backup", path);
  }
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  assert.equal(backend.getState().sessions.find((s) => s.id === first.id)?.title, "保留当前版本");
  assert.equal((await backend.resolveModel(first.id)).apiKey, "test-only");
  await backend.deleteSession(first.id, ws);
  assert.deepEqual(
    backend.getState().sessions.map((s) => s.id),
    [second.id],
  );
  await backend.prompt(second.id, "建立待办");
  await until(second.id, (s) => s.status === "idle");
  await backend.prompt(second.id, "扩充历史");
  await until(second.id, (s) => s.status === "idle");
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  await backend.prompt(second.id, "读取待办");
  const readTodo = await until(second.id, (s) => s.status === "idle");
  const result = readTodo.tools.findLast((t) => t.kind === "TodoRead");
  assert.deepEqual(
    JSON.parse(String(result?.content)).todos,
    checklist,
    "上下文裁剪后仍须返回同一会话原待办",
  );
  console.log(
    "PASS 工作台新图：两次冷启、保留待审批、只执行一次、工具结果、原会话模型、改名/归档、配置写盘失败保护和按工作区删除",
  );
} finally {
  await backend.dispose();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
}
