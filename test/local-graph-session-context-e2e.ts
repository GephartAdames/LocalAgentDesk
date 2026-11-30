import { boundedGraphMessages } from "../src/localGraphContext.js";
import { sessionContextReader } from "../src/localGraphSessionContext.js";
import { modeAllowsTool, prepareTool } from "../src/localGraphTools.js";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import type { FrontendSession } from "../src/contract.js";

const dir = await mkdtemp(join(tmpdir(), "localagent-session-recall-")),
  workspace = join(dir, "workspace");
await mkdir(workspace);
const marker = "BONUS_" + randomUUID(),
  outsider = "OTHER_" + randomUUID(),
  query = "榜单截止时间";
const seed = "草稿".repeat(320) + "。榜单截止时刻的业务代号为 " + marker + "，当日可继续登记。";
let bId = "";
let checkedBefore = false,
  received = "";
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const incoming = JSON.parse(Buffer.concat(chunks).toString());
  const msgs = incoming.messages,
    last = msgs.at(-1);
  const ask = last.role === "user" ? last.content : "";
  let msg: {
    content: string;
    tool_calls?: Array<{ id: string; type: string; function: { name: string; arguments: string } }>;
  } = { content: "OK" };
  if (ask === "请检索" || ask === "错误会话" || ask === "恢复后") {
    checkedBefore = !JSON.stringify(msgs).includes(marker);
    if (
      !incoming.tools.some(
        (t: { function: { name: string } }) => t.function.name === "ReadSessionContext",
      )
    ) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "普通聊天应声明会话历史检索" } }));
      return;
    }
    msg = {
      content: "",
      tool_calls: [
        {
          id: randomUUID(),
          type: "function",
          function: {
            name: "ReadSessionContext",
            arguments: JSON.stringify({ query, ...(ask === "错误会话" ? { sessionId: bId } : {}) }),
          },
        },
      ],
    };
  } else if (last.role === "tool") {
    received = last.content;
    msg = { content: "READ_DONE" };
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ index: 0, finish_reason: msg.tool_calls ? "tool_calls" : "stop", message: msg }],
    }),
  );
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const address = server.address();
assert(address && typeof address !== "string");
const options = { dataDir: dir, defaultWorkspace: workspace };
let backend = await createLocalGraphBackend(options);
async function send(id: string, text: string): Promise<FrontendSession> {
  await backend.prompt(id, text);
  for (let n = 0; n < 350; n++) {
    const session = backend.getState().sessions.find((s) => s.id === id)!;
    assert.notEqual(session.status, "error", session.messages.at(-1)?.text);
    if (session.status === "idle") return session;
    await wait(15);
  }
  throw Error("会话超时。");
}
try {
  await backend.saveSettings({
    modelProvider: {
      model: "session-context-test",
      contextWindow: 16000,
      baseUrl: "http://127.0.0.1:" + address.port + "/v1",
      apiBackend: "chat_completions",
    },
    apiKey: "fixture",
  });
  const a = await backend.createSession(),
    b = await backend.createSession();
  bId = b.id;
  await send(b.id, "榜单截止时刻仅另一条会话可见 " + outsider);
  const original = (await send(a.id, seed)).messages.find((m) => m.role === "user")!;
  for (let i = 0; i < 6; i++) await send(a.id, "filler" + i + "x".repeat(7800));
  await send(a.id, "请检索");
  assert(checkedBefore, "发送查询前，原始标记已从模型窗口裁剪");
  let output = JSON.parse(received);
  assert(output.content.includes(marker));
  assert(!received.includes(outsider));
  assert.equal(output.references[0].messageId, original.id);
  assert.equal(output.references[0].role, "user");
  await send(a.id, "错误会话");
  assert.match(received, /当前会话/);
  assert(!received.includes(outsider));
  await backend.dispose();
  backend = await createLocalGraphBackend(options);
  await send(a.id, "恢复后");
  output = JSON.parse(received);
  assert(output.content.includes(marker));
  assert.equal(output.sessionId, a.id);
  const transcript = [
    { id: "old", role: "user", text: "库存 QA_57" },
    {
      id: "answer",
      role: "assistant",
      text: "已核对附件。",
      attachments: [{ name: "SECRET_ATTACHMENT", body: "SECRET_BODY" }],
    },
    { id: "inline", role: "user", text: "图片 data:image/png;base64,aGVsbG8=" },
    { id: "private", role: "system", text: "SECRET_INTERNAL" },
    { id: "current", role: "user", text: "SECRET_CURRENT" },
  ];
  const read = sessionContextReader("legacy-chat", transcript, "current")!;
  const signal = AbortSignal.timeout(10000);
  const lookup = async (query: string, strategy: "topic" | "handoff" | "relevant" = "relevant") =>
    JSON.parse(await read({ query, strategy }, signal));
  transcript[0]!.text = "MUTATED";
  transcript.push({ id: "later", role: "assistant", text: "SECRET_LATER" });
  let matched = await lookup("QA_57", "handoff");
  assert.deepEqual(
    matched.references.map((r: { messageId: string }) => r.messageId),
    ["old", "answer"],
  );
  assert(matched.content.includes("库存 QA_57") && matched.content.includes("已核对附件"));
  assert(!JSON.stringify(matched).includes("SECRET_ATTACHMENT"));
  assert.equal((await lookup("SECRET_INTERNAL")).status, "not_found");
  assert.equal((await lookup("SECRET_CURRENT")).status, "not_found");
  assert.equal((await lookup("SECRET_LATER")).status, "not_found");
  assert.equal((await lookup("MUTATED")).status, "not_found");
  assert.equal((await lookup("aGVsbG8=")).status, "not_found");
  const capped = JSON.parse(
    await read({ query: "库存", sessionId: "legacy-chat", maxTokens: 1 }, signal),
  );
  assert(Buffer.byteLength(capped.content) <= 3);
  assert(capped.truncated);
  assert(modeAllowsTool(true, "ReadSessionContext", true));
  assert(!modeAllowsTool(false, "ReadSessionContext", false));
  assert.equal(sessionContextReader("no-boundary", transcript, "absent"), undefined);
  assert.equal((await lookup("附件", "topic")).references[0].messageId, "answer");
  const long = Array.from({ length: 2100 }, (_, i) => ({
    id: "m" + i,
    role: "user",
    text: "词条 " + i,
  }));
  const many = sessionContextReader("limited", long, "m2099")!;
  const limited = JSON.parse(await many({ query: "词条" }, signal));
  assert.equal(limited.references.length, 12);
  assert(limited.truncated);
  assert.equal(limited.messageCount, 2000);
  const observed = JSON.stringify({
    ...limited,
    content: ("词条甲".repeat(150) + "\n\n").repeat(12),
  });
  const view = boundedGraphMessages(
    [
      { role: "user", text: "恢复原话" },
      {
        role: "assistant",
        text: "",
        calls: [{ id: "r", name: "ReadSessionContext", args: { query: "词条" } }],
      },
      { role: "tool", text: observed, callId: "r" },
    ],
    [],
    640,
  );
  const packed = JSON.parse(view.at(-1)!.text);
  assert.equal(packed.selectedMessageCount, 1);
  assert.equal(packed.references[0].messageId, limited.references[0].messageId);
  assert(packed.truncated && packed.content.startsWith("词条甲"));
  const control = new AbortController();
  const canceled = many({ query: "词条" }, control.signal);
  control.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  for (const unsupported of [{ attachment: { messageId: "old" } }, { cursor: 0 }])
    await assert.rejects(
      prepareTool(
        workspace,
        { id: "invalid", name: "ReadSessionContext", args: { query: "read", ...unsupported } },
        [],
      ),
      /游标翻页和附件下载/,
    );
  console.log(
    "PASS current session recall after graph trimming, related Chinese query, public citation, session isolation and restart",
  );
} finally {
  await backend.dispose();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
}
