import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import type { FrontendSession } from "../src/contract.js";

const dir = await realpath(await mkdtemp(join(tmpdir(), "graph-plan-")));
const workspace = join(dir, "work");
await mkdir(workspace);
const plan = "  1. 核对需求\n2. 仅更新指定文件\n";
const advertised = new Map<string, string[]>();
const call = (name: string, args: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const write = () => call("Write", { file_path: "result.txt", content: "approved" });
const exit = () =>
  call("ExitPlanMode", { plan, allowedPrompts: [{ tool: "Bash", prompt: "运行测试" }] });
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const part of req) chunks.push(Buffer.from(part));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const last = body.messages.at(-1);
  const step = last.role === "user" ? last.content : "";
  if (step)
    advertised.set(
      step,
      body.tools.map((t: { function: { name: string } }) => t.function.name),
    );
  const calls =
    step === "进入规划"
      ? [call("EnterPlanMode"), write(), call("Bash", { command: "echo failed > bypass.txt" })]
      : step === "申请执行"
        ? [exit(), write()]
        : step === "检查限制"
          ? [write()]
          : [];
  const message = calls.length ? { content: "", tool_calls: calls } : { content: "本轮结束" };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ index: 0, finish_reason: calls.length ? "tool_calls" : "stop", message }],
    }),
  );
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const addr = server.address();
assert(addr && typeof addr !== "string");
const args = { dataDir: dir, defaultWorkspace: workspace };
let backend = await createLocalGraphBackend(args);
async function wait(id: string, predicate: (s: FrontendSession) => boolean) {
  for (let i = 0; i < 400; i++) {
    const sess = backend.getState().sessions.find((s) => s.id === id)!;
    assert.notEqual(sess.status, "error", sess.messages.at(-1)?.text);
    if (predicate(sess)) return sess;
    await delay(15);
  }
  throw Error("未达到预期会话状态");
}
const stopped = (s: FrontendSession) => s.status === "idle" || s.status === "waiting_permission";
try {
  await backend.saveSettings({
    modelProvider: {
      model: "plan-contract",
      baseUrl: "http://127.0.0.1:" + addr.port + "/v1",
      contextWindow: 32768,
      apiBackend: "chat_completions",
    },
    apiKey: "fixture",
  });
  const { id } = await backend.createSession();
  const send = async (s: string, target = id) => {
    await backend.prompt(target, s);
    return wait(target, stopped);
  };
  const first = await send("进入规划");
  assert(advertised.get("进入规划")?.includes("EnterPlanMode"), "普通会话须声明原生规划工具");
  assert(!advertised.get("进入规划")!.includes("ExitPlanMode"));
  assert.equal(first.permissions.length, 0);
  assert.equal(first.planning, true);
  assert.deepEqual(
    first.tools.filter((t) => t.status === "failed").map((t) => t.kind),
    ["Write", "Bash"],
  );
  for (const f of ["result.txt", "bypass.txt"])
    await assert.rejects(readFile(join(workspace, f)), { code: "ENOENT" });
  const other = await backend.createSession();
  await send("其他会话", other.id);
  assert(advertised.get("其他会话")?.includes("Write"));
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  const restricted = await send("检查限制");
  assert.equal(restricted.planning, true);
  assert.equal(restricted.permissions.length, 0);
  assert(advertised.get("检查限制")?.includes("ExitPlanMode"));
  for (const name of ["EnterPlanMode", "Write", "Edit", "Bash", "Agent"])
    assert(!advertised.get("检查限制")!.includes(name));
  for (const answer of ["deny", null] as const) {
    const pending = await send("申请执行");
    const permission = pending.permissions[0]!;
    assert.equal(permission.toolCall.content, plan);
    await assert.rejects(backend.resolvePermission("obsolete", "allow"));
    await backend.resolvePermission(permission.requestId, answer);
    await wait(id, (s) => s.status === "idle");
    assert.equal(backend.getState().sessions.find((s) => s.id === id)!.planning, true);
    await assert.rejects(readFile(join(workspace, "result.txt")), { code: "ENOENT" });
    await assert.rejects(backend.resolvePermission(permission.requestId, "allow"));
  }
  const pending = (await send("申请执行")).permissions[0]!;
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  assert.equal(
    backend.getState().sessions.find((s) => s.id === id)?.permissions[0]?.toolCall.content,
    plan,
  );
  await backend.resolvePermission(pending.requestId, "allow");
  const writing = await wait(id, (s) => s.permissions[0]?.toolCall.kind === "Write");
  assert(!writing.planning);
  await assert.rejects(readFile(join(workspace, "result.txt")), { code: "ENOENT" });
  await backend.resolvePermission(writing.permissions[0]!.requestId, "allow");
  await wait(id, (s) => s.status === "idle");
  assert.equal(await readFile(join(workspace, "result.txt"), "utf8"), "approved");
  await backend.dispose();
  backend = await createLocalGraphBackend(args);
  await send("重启后");
  assert(advertised.get("重启后")?.includes("Write"));
  console.log(
    "PASS 原生规划：动态工具清单、同批写入/命令拒绝、会话隔离、拒绝/取消/重复答复、跨轮与冷启、完整计划审批、写入另行批准",
  );
} finally {
  await backend.dispose();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
}
