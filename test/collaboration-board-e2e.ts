import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CollaborationStore, hashText } from "../src/collaborationStore.js";

const data = await mkdtemp(join(tmpdir(), "collab-archive-"));
let store = new CollaborationStore(data);
const db = new DatabaseSync(join(data, "collaboration.sqlite"));
const job = "old-job", request = "old-request";
const target = { agentId:"retired-id", workspaceKey:"work", sessionId:"session" };
const snapshot = JSON.stringify({ title:"Synthetic", status:"idle", events:[], nextSeq:1 });
const activity = { entries:[{id:"call", kind:"command", text:"saved output"}], truncated:false };
const rawDispatch = JSON.stringify({reviewText:"already sent"});
try {
  db.prepare("INSERT INTO desktop_jobs VALUES(?,?,?,?,?,?)").run(job,"观察档案",JSON.stringify(target),"reviewer","thread",1);
  db.prepare("INSERT INTO desktop_snapshots VALUES(?,?,?,?,?,?)").run(job,1,request,hashText(snapshot),10,snapshot);
  db.prepare("INSERT INTO desktop_activity VALUES(?,?,?)").run(job,JSON.stringify(activity),20);
  db.prepare("INSERT INTO dispatches(requestId,kind,itemId,threadId,phase,active,prepared,updatedAt) VALUES(?,?,?,?,?,?,?,?)")
    .run(request,"desktop",job,"thread","queued",1,rawDispatch,20);
  const original = db.prepare("SELECT * FROM dispatches WHERE requestId=?").get(request);
  db.exec("DROP INDEX active_runner_review_per_thread;CREATE UNIQUE INDEX one_active_review_per_thread ON dispatches(threadId) WHERE active=1");
  store.close();
  store = new CollaborationStore(data);
  assert.deepEqual(store.active(), [], "退休的待观察请求不能启动远端轮询");
  assert.equal(store.desktop(job).target.agentId, target.agentId);
  assert.equal(store.desktop(job).requestId, request);
  assert.equal(store.history(job).length, 1);
  assert.deepEqual(store.activity(job), {...activity, observedAt:20});
  assert.deepEqual(db.prepare("SELECT * FROM dispatches WHERE requestId=?").get(request), original);
  // 同线程的退休记录不阻塞新的内置执行器审核，仍防止两个活动审核使用同线程。
  const insert = db.prepare("INSERT INTO dispatches(requestId,kind,itemId,threadId,phase,active,prepared,updatedAt) VALUES(?,'runner',?,'thread','queued',1,'{}',21)");
  insert.run("runner-1","task-1");
  assert.throws(() => insert.run("runner-2","task-2"), /UNIQUE/);
  assert.deepEqual(store.active(), ["runner-1"]);
  console.log("PASS 历史快照、活动和投递原文保留，升级不重放，旧线程与新审核隔离");
} finally {
  db.close();
  store.close();
  await rm(data, {recursive:true,force:true});
}
