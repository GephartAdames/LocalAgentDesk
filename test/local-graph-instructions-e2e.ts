import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import { createQaGraphExecutor } from "../src/qaGraphExecutor.js";

const root = await realpath(await mkdtemp(join(tmpdir(), "graph-instructions-")));
const a = join(root, "a"),
  b = join(root, "b"),
  state = join(root, "state");
await Promise.all([mkdir(a), mkdir(b)]);
await writeFile(join(root, "AGENTS.md"), "PARENT_PRIVATE");
await writeFile(join(a, "AGENTS.md"), "RULE_ALPHA_1");
await writeFile(join(b, "AGENTS.md"), "RULE_BETA");
const requests: Array<{ system: string[]; body: string; tools?: unknown }> = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  const anthropic = req.url?.endsWith("/messages");
  const system = anthropic
    ? payload.system
      ? [payload.system]
      : []
    : payload.messages
        .filter((m: { role: string }) => m.role === "system")
        .map((m: { content: string }) => m.content);
  requests.push({ body, system, tools: payload.tools });
  res.writeHead(200, { "Content-Type": "application/json" });
  if (anthropic)
    res.end(
      JSON.stringify({
        type: "message",
        content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn",
      }),
    );
  else {
    const write = payload.messages.at(-1)?.content === "请求写文件";
    const message = write
      ? {
          content: "",
          tool_calls: [
            {
              id: "write",
              type: "function",
              function: {
                name: "Write",
                arguments: JSON.stringify({ file_path: join(a, "result.txt"), content: "ok" }),
              },
            },
          ],
        }
      : { content: "done" };
    res.end(
      JSON.stringify({
        choices: [{ index: 0, message, finish_reason: write ? "tool_calls" : "stop" }],
      }),
    );
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const address = server.address();
assert(address && typeof address !== "string");
const model = {
  baseUrl: "http://127.0.0.1:" + address.port + "/v1",
  model: "fixture",
  imageInputMode: "enabled",
  contextWindow: 32768,
  apiBackend: "chat_completions",
};
const options = { dataDir: state, defaultWorkspace: a };
let backend = await createLocalGraphBackend(options);
async function until(id: string, status: string) {
  for (let i = 0; i < 200; i++) {
    const s = backend.getState().sessions.find((s) => s.id === id)!;
    if (s.status === status) return s;
    if (s.status === "error") throw Error(s.messages.at(-1)?.text);
    await delay(20);
  }
  throw Error("未取得会话状态 " + status);
}
function checkSystem(i: number, cwd: string, marker: string) {
  const { system, body } = requests[i];
  assert.equal(system.length, 1);
  assert(system[0].includes("LocalAgent"));
  assert.match(system[0], /无法辨认.*本机 OCR/);
  assert(system[0].includes(cwd));
  assert(system[0].includes(marker));
  assert(!body.includes("PARENT_PRIVATE"));
  return system[0];
}
try {
  await backend.saveSettings({ modelProvider: model });
  const first = await backend.createSession(a);
  await backend.prompt(first.id, "请求写文件");
  const wait = await until(first.id, "waiting_permission");
  const start = checkSystem(0, a, "RULE_ALPHA_1");
  await writeFile(join(a, "AGENTS.md"), "RULE_ALPHA_2");
  await backend.dispose();
  backend = await createLocalGraphBackend(options);
  await backend.resolvePermission(wait.permissions[0].requestId, "allow");
  await until(first.id, "idle");
  assert.equal(checkSystem(1, a, "RULE_ALPHA_1"), start);
  assert.equal(await readFile(join(a, "result.txt"), "utf8"), "ok");
  await backend.prompt(first.id, "追问");
  const completed = await until(first.id, "idle");
  checkSystem(2, a, "RULE_ALPHA_2");
  assert(!requests[2].body.includes("RULE_ALPHA_1"));
  assert(!JSON.stringify(completed.messages).includes("RULE_ALPHA_"));
  const db = new DatabaseSync(join(state, "localagent-graph.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT history FROM graph_sessions WHERE id=?").get(first.id)!;
    assert(!String(row.history).includes("RULE_ALPHA_"));
  } finally {
    db.close();
  }
  await backend.saveSettings({ modelProvider: { ...model, apiBackend: "anthropic_messages" } });
  const second = await backend.createSession(b);
  await backend.prompt(second.id, "本工作区的项目规则");
  await until(second.id, "idle");
  checkSystem(3, b, "RULE_BETA");
  assert(!requests[3].body.includes("RULE_ALPHA_"));
  await rm(join(b, "AGENTS.md"));
  await symlink(join(root, "AGENTS.md"), join(b, "AGENTS.md"));
  await backend.prompt(second.id, "规则是否变动");
  await until(second.id, "idle");
  checkSystem(4, b, "AGENTS.md");
  assert(!requests[4].body.includes("RULE_BETA"));
  await rm(join(b, "AGENTS.md"));
  await writeFile(join(b, "AGENTS.md"), "RULE_LONG_" + "x".repeat(500000) + "_OUTSIDE_BUDGET");
  await backend.prompt(second.id, "长规则");
  await until(second.id, "idle");
  const large = checkSystem(5, b, "RULE_LONG_");
  assert.match(large, /截取/);
  assert(Buffer.byteLength(large) < 20000 && !large.includes("_OUTSIDE_BUDGET"));
  const controlled = createQaGraphExecutor(() => backend.resolveModel(second.id));
  assert.equal(
    await controlled({
      workspace: b,
      prompt: "QA_ONLY",
      signal: new AbortController().signal,
      onText: () => {},
    }),
    "done",
  );
  assert.deepEqual(requests[6].system, []);
  assert.equal(requests[6].tools, undefined);
  assert(!requests[6].body.includes("RULE_LONG_"));
  console.log(
    "PASS 普通聊天双协议注入系统身份与工作区规则；同轮重启冻结、新轮更新、无历史污染、工作区隔离、外部软链与超长、QA 专用输入隔离",
  );
} finally {
  await backend.dispose();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(root, { recursive: true, force: true });
}
