import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { QaLoops } from "../src/qaLoops.js";
import type { QaAgentInput, QaEvent, QaView } from "../src/qaLoopTypes.js";

async function connect(endpoint: string, signal: AbortSignal) {
  const response = await fetch(endpoint, { signal });
  assert.equal(response.status, 200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    close: () => reader.cancel(),
    next: async () => {
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        assert(!chunk.done, "终态快照之前不应关闭");
        buffer += chunk.value;
      }
      const end = buffer.indexOf("\n\n");
      const lines = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const json = lines.find(line => line.startsWith("data: "))!;
      return { name: lines.find(line => line.startsWith("event: "))?.slice(7), data: JSON.parse(json.slice(6)) };
    },
  };
}

class ObservedLoops extends QaLoops {
  fullReads = 0;
  override get(id: string) {
    this.fullReads++;
    return super.get(id);
  }
}
const root = await mkdtemp(join(tmpdir(), "qa-stream-"));
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
// 同时检验旧库只有原始事件列时打开新版所需的迁移。
db.exec("CREATE TABLE qa_events(id TEXT NOT NULL,seq INTEGER NOT NULL,at INTEGER NOT NULL,lane TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,seq))");
const ready = Promise.withResolvers<QaAgentInput>();
const finish = Promise.withResolvers<string>();
const loops = new ObservedLoops(root, {
  executor: async input => {
    if (input.prompt.startsWith("[ROUTE]")) return '{"kind":"test_cases"}';
    if (input.prompt.includes("另一任务的需求")) {
      const reply = JSON.stringify({ status: "blocked", reason: "另一任务的公开结果" });
      input.onText(reply);
      return reply;
    }
    ready.resolve(input);
    return finish.promise;
  },
  codex: async () => JSON.stringify({ decision: "block", reason: "验收结束" }),
});
const server = await startFrontendServer({
  port: 0, publicRoot: root, qaLoops: loops,
  backend: { subscribe: () => () => {} } as unknown as LocalAgentBackend,
});
const abort = new AbortController();
const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]);
try {
  const { id } = loops.create({title:"上传任务",requirement:"保存后显示成功。"});
  const input = await ready.promise;
  const endpoint = server.url + "/api/qa-loops/" + id + "/events";
  const missing = await fetch(endpoint.replace(id, randomUUID()) + "?stream=delta");
  assert.equal(missing.status, 404);
  const live = await connect(endpoint + "?stream=delta", signal);
  const initial = await live.next();
  assert.equal(initial.name, "snapshot");
  assert.equal(initial.data.id, id);
  assert(initial.data.events.every((e: QaEvent) => !("activity" in e)));
  const other = loops.create({ title: "另一任务", requirement: "另一任务的需求" });
  await loops.wait(other.id);
  input.onActivity!("turn_accepted");
  const status = await live.next();
  assert.equal(status.name, "snapshot");
  assert.equal(status.data.id, id, "其他运行的事件不得进入此订阅");
  const accepted = status.data.events.at(-1);
  assert.equal(accepted.seq, initial.data.events.at(-1).seq + 1);
  assert.equal(accepted.activity, "turn_accepted");
  assert.equal(accepted.lane, "executor");
  assert(!accepted.streamId);
  const last = accepted.seq;

  const prefix = '{"coverage":[';
  const fragment = '"' + "例".repeat(28000) + '"';
  const suffix = '],"samples":[{"title":"保存","expected":"显示成功","ruleIds":[1]}]}';
  const before = loops.fullReads;
  input.onText(prefix);
  const first = await live.next();
  assert.equal(first.name, "delta", "普通输出应在回合结束前只发送本次增量");
  assert.deepEqual(Object.keys(first.data).sort(), ["event", "id"]);
  assert.equal(first.data.id, id);
  assert.equal(first.data.event.seq, last + 1);
  assert.equal(first.data.event.text, prefix);
  assert.equal(loops.fullReads, before, "增量订阅者在线时输出文字无需查询完整历史");
  await live.close();

  const legacy = await connect(endpoint, signal);
  // 取得隔离服务器上的真实响应，在测试期间明确暂停写出，避免依赖操作系统 TCP 缓冲大小。
  const responses = channel("http.server.request.start");
  const captured = Promise.withResolvers<ServerResponse>();
  const capture = (message: unknown) => captured.resolve((message as {response: ServerResponse}).response);
  responses.subscribe(capture);
  const reconnect = await connect(endpoint + "?stream=delta", signal).finally(() => responses.unsubscribe(capture));
  const response = await captured.promise;
  assert.equal((await legacy.next()).name, "snapshot");
  const replay = await reconnect.next();
  assert.equal(replay.name, "snapshot");
  assert.deepEqual(replay.data.events.at(-1), first.data.event);
  db.exec("CREATE TRIGGER no_body_rewrite BEFORE UPDATE ON qa_runs BEGIN SELECT RAISE(ABORT,'文字增量重写了运行记录'); END");
  // 大分片触发背压后在同一个事件循环内继续输出，恢复包须包含所有尚未发出的文字。
  const socket = response.socket;
  assert(socket);
  socket.cork();
  try {
    // SSE 注释不会改变事件；先填入缓冲，在不超过单轮正文上限的前提下跨过真实的写入水位。
    response.write(": " + " ".repeat(socket.writableHighWaterMark - 1024) + "\n");
    input.onText(fragment);
    assert(response.writableNeedDrain, "验证环境已对该订阅施加写入背压");
    input.onText(suffix);
  } finally {
    socket.uncork();
  }
  db.exec("DROP TRIGGER no_body_rewrite");
  const legacyUpdate = await legacy.next();
  assert.equal(legacyUpdate.name, "snapshot");
  assert.equal(legacyUpdate.data.id, id);
  await legacy.close();
  let text = prefix;
  let caughtUpBySnapshot = false;
  while (!text.endsWith(suffix)) {
    const packet = await reconnect.next();
    assert.equal(packet.data.id, id);
    if (packet.name === "delta") text += packet.data.event.text;
    else {
      assert.equal(packet.name, "snapshot");
      caughtUpBySnapshot = true;
      text = packet.data.events.filter((e: QaEvent) => e.streamId === first.data.event.streamId)
        .map((e: QaEvent) => e.text).join("");
    }
  }
  assert(caughtUpBySnapshot, "大分片使写缓冲饱和后须恢复完整的本任务快照");
  assert.equal(text, prefix + fragment + suffix);
  finish.resolve(text);
  await loops.wait(id);
  let terminal: QaView;
  do {
    const packet = await reconnect.next();
    assert.equal(packet.name, "snapshot");
    terminal = packet.data;
  } while (terminal.status === "running");
  assert.equal(terminal.status, "blocked");
  assert.deepEqual(terminal.events.map(e => e.seq), terminal.events.map((_,i) => i + 1));
  assert.deepEqual(terminal, loops.get(id));
  await reconnect.close();
  console.log("PASS QA SSE deltas, immediate output, durable replay, snapshot compatibility and slow consumers");
} finally {
  finish.resolve("");
  abort.abort();
  await server.close();
  await loops.close();
  db.close();
  await rm(root,{recursive:true,force:true});
}
