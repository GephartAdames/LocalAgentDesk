import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { QaLoops } from "../src/qaLoops.js";
import type { QaRun } from "../src/qaLoopTypes.js";

const root = await mkdtemp(join(tmpdir(), "qa-history-"));
const noReplay = async () => {
  throw new Error("回看历史不应重新调用模型");
};
const controller = new QaLoops(root, { executor: noReplay, codex: noReplay });
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
const reason = "文档没有说明账号在审批被撤销后的访问权限。";
const reply = JSON.stringify({ cases: [], status: "blocked", reason });
const diagnostic = JSON.stringify([
  {
    origin: "array",
    code: "too_small",
    minimum: 1,
    inclusive: true,
    path: ["cases"],
    message: "Too small",
  },
]);
function seed(error: string, chunks: string[]) {
  const run: QaRun = {
    id: randomUUID(),
    title: "旧版文档任务",
    requirement: "",
    stage: "design",
    status: "blocked",
    attempts: 0,
    createdAt: Date.now(),
    cases: [],
    evidence: [],
    bugs: [],
    error,
  };
  db.prepare("INSERT INTO qa_runs (id,request,owner,status,body) VALUES (?,?,?,?,?)").run(
    run.id,
    randomUUID(),
    process.pid,
    run.status,
    JSON.stringify(run),
  );
  const insert = db.prepare(
    "INSERT INTO qa_events (id,seq,at,lane,text,streamId) VALUES (?,?,?,?,?,?)",
  );
  // 前一轮也有回执；当前回执缺失时，不能借用旧原因。
  insert.run(run.id, 1, run.createdAt, "zcode", reply, "zcode-1");
  insert.run(run.id, 2, run.createdAt, "system", "正在从需求设计用例 · r2", null);
  chunks.forEach((chunk, i) => insert.run(run.id, 3 + i, run.createdAt, "zcode", chunk, "zcode-3"));
  insert.run(run.id, 3 + chunks.length, run.createdAt, "system", error, null);
  return run.id;
}
try {
  const id = seed(diagnostic, [reply.slice(0, 18), reply.slice(18)]);
  const historical = controller.get(id);
  assert.ok(historical.error?.includes(reason), "已归档的模型阻塞说明应出现在历史报告中");
  assert.doesNotMatch(historical.error ?? "", /订单运费示例/, "历史报告的提示语只能说明本次运行已有的事实");
  assert.equal(historical.events.at(-1)?.text, historical.error);
  assert.equal(
    historical.events
      .slice(2, 4)
      .map((e) => e.text)
      .join(""),
    reply,
  );
  assert.equal(historical.status, "blocked");
  assert.equal(
    JSON.parse(String(db.prepare("SELECT body FROM qa_runs WHERE id=?").get(id)?.body)).error,
    diagnostic,
  );
  assert.equal(
    db.prepare("SELECT text FROM qa_events WHERE id=? ORDER BY seq DESC LIMIT 1").get(id)?.text,
    diagnostic,
  );
  const incomplete = controller.get(seed(diagnostic, ['{"cases":']));
  assert(!incomplete.error?.includes(reason));
  assert(!incomplete.error?.includes("too_small"));
  assert.equal(controller.get(seed("连接中断", [reply])).error, "连接中断");
  const timeout = "The operation was aborted due to timeout";
  const silentId = seed(timeout, []);
  const silent = controller.get(silentId);
  assert.match(silent.error ?? "", /本阶段等待超时.*未收到公开正文/);
  assert.equal(silent.events.at(-1)?.text, silent.error);
  assert.equal(JSON.parse(String(db.prepare("SELECT body FROM qa_runs WHERE id=?").get(silentId)?.body)).error, timeout);
  const interrupted = controller.get(seed(timeout, ['{"coverage":[']));
  assert.match(interrupted.error ?? "", /本阶段等待超时.*已保留/);
  const unfinished = seed("旧服务停止前的最后事件", []);
  db.prepare("UPDATE qa_runs SET owner=2147483647,status='running',body=json_set(body,'$.status','running') WHERE id=?").run(unfinished);
  const stored = () => db.prepare("SELECT status,body FROM qa_runs WHERE id=?").get(unfinished);
  const original = stored();
  const reopened = new QaLoops(root, {executor:noReplay, codex:noReplay});
  try {
    assert.equal(reopened.list().find(x => x.id === unfinished)?.status, "blocked");
    assert.match(reopened.get(unfinished).error ?? "", /归档/);
    assert.deepEqual(stored(),original);
    assert.equal(reopened.get(unfinished).events.length,3);
  } finally { await reopened.close(); }
  console.log("PASS 历史任务恢复分片阻塞原因，保留原始证据，缺失回执不借用其他轮次");
} finally {
  db.close();
  await controller.close();
  await rm(root, { recursive: true, force: true });
}
