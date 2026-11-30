import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { QaLoops } from "../src/qaLoops.js";
import type { QaAgent } from "../src/qaLoopTypes.js";

const root = await mkdtemp(join(tmpdir(), "qa-case-execution-"));
const design = {id:"TC-01",title:"未勾选时留在登录页",ruleIds:[1],expected:"仍在登录页",steps:["不勾选，提交"]};
const agents: {executor: QaAgent; codex: QaAgent} = {
  executor: async ({prompt}) => prompt.startsWith("[ROUTE]") ? '{"kind":"test_cases"}' :
    JSON.stringify(prompt.includes("[OUTLINE]") ? {coverage:[design.title], samples:[design]} : {cases:[design]}),
  codex: async ({prompt}) => JSON.stringify(prompt.includes("[DIRECTION]") ? {decision:"guide",guidance:"核对页面"} :
    {decision:"approve",reason:"符合第 1 段"}),
};
let loops = new QaLoops(root, agents);
const serve = () => startFrontendServer({
  backend: { subscribe: () => () => {} } as unknown as LocalAgentBackend,
  qaLoops: loops, port: 0, publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
let server = await serve();
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
try {
  const task = loops.create({title:"登录用例",requirement:"未勾选时保留登录页。"});
  const endpoint = (runId = task.id) => server.url + "/api/qa-loops/" + runId + "/case-execution";
  const post = (data: object, runId = task.id) => fetch(endpoint(runId), {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(data)});
  const view = async () => {
    const response = await fetch(endpoint());
    assert.equal(response.status,200,"已终审用例应支持执行登记");
    return response.json();
  };
  await loops.wait(task.id);
  assert.equal(loops.get(task.id).status,"reviewed");
  const frozen = await readFile(join(root,"qa-loops",task.id,"design-cases-r1.json"));
  const caseHash = createHash("sha256").update(frozen).digest("hex");
  const empty = await view();
  assert.deepEqual(empty,{runId:task.id,caseHash,records:[],defects:[]});
  const initial = {runId:task.id,caseHash,caseId:design.id,expectedPreviousId:null,requestId:randomUUID(),
    outcome:"failed",build:"build-A",environment:"qa-1",actual:"提交后进入首页",evidence:"网页录屏 001，00:12 进入首页"};
  const wrongId = randomUUID();
  assert.equal((await post({...initial,runId:wrongId})).status,409);
  assert.equal((await post({...initial,caseHash:"0".repeat(64)})).status,409);
  assert.equal((await post({...initial,caseId:"TC-02"})).status,409);
  assert.equal((await post({...initial,evidence:"  "})).status,400);
  assert.equal((await post({...initial,operator:"Codex"})).status,400);
  assert.equal((await fetch(endpoint(wrongId))).status,404);
  assert.deepEqual(await view(),empty);
  const other = loops.create({title:"第二个任务",requirement:"未勾选时保留登录页。"});
  await loops.wait(other.id);
  assert.equal((await post(initial,other.id)).status,409);
  assert.deepEqual((await (await fetch(endpoint(other.id))).json()).records,[]);
  db.exec("CREATE TRIGGER injected_failure BEFORE INSERT ON qa_case_observations BEGIN SELECT RAISE(ABORT,'disk fault'); END");
  assert.equal((await post(initial)).status,500);
  assert.deepEqual(await view(),empty);
  db.exec("DROP TRIGGER injected_failure");
  const firstResponses = await Promise.all([post(initial),post(initial)]);
  assert.deepEqual(firstResponses.map(r=>r.status),[200,200]);
  const first = await view();
  assert.equal(first.records.length,1);
  assert.equal(first.records[0].evidence,initial.evidence);
  assert.equal(first.defects[0].status,"draft");
  const firstId = first.records[0].id;
  assert.equal(first.defects[0].firstFailureId,firstId);
  assert.equal((await post({...initial,actual:"不同观测"})).status,409);
  const next = {...initial,requestId:randomUUID(),outcome:"passed",build:"build-B",actual:"仍在登录页",evidence:"录屏 002 00:19 留在登录页"};
  assert.equal((await post(next)).status,409);
  assert.equal((await post({...next,environment:"qa-2"})).status,200);
  assert.equal((await view()).defects[0].status,"draft");
  const blocked = {...next,outcome:"blocked",actual:"测试环境维护，无法复验",evidence:"维护记录 003",expectedPreviousId:firstId};
  const paused = await (await post({...blocked,requestId:randomUUID()})).json();
  assert.equal(paused.defects[0].status,"draft");
  const baseline = paused.records.at(-1).id;
  const replay = {...next,expectedPreviousId:baseline,requestId:randomUUID()};
  const rivals = await Promise.all([post(replay),post({...replay,requestId:randomUUID()})]);
  assert.deepEqual(rivals.map(r=>r.status).sort(),[200,409]);
  const fixed = await view();
  assert.equal(fixed.records.length,4);
  assert.equal(fixed.defects.length,1);
  assert.equal(fixed.defects[0].status,"regression_passed");
  assert.equal(fixed.defects[0].firstFailureId,firstId);
  assert.equal(fixed.defects[0].lastRecordId,fixed.records.at(-1).id);
  assert.equal((await post(initial)).status,200);
  assert.deepEqual(await view(),fixed);
  await server.close(); await loops.close();
  loops = new QaLoops(root,agents); server = await serve();
  assert.deepEqual(await view(),fixed);
  const repeated = await (await post({...initial,requestId:randomUUID(),expectedPreviousId:fixed.records.at(-1).id})).json();
  assert.equal(repeated.defects.length,1);
  assert.equal(repeated.defects[0].firstFailureId,firstId);
  assert.equal(repeated.defects[0].status,"draft");
  const saved = loops.get(task.id);
  assert.deepEqual([saved.status,saved.bugs,saved.evidence],["reviewed",[],[]]);
  const runBody = String(db.prepare("SELECT body FROM qa_runs WHERE id=?").get(task.id)!.body);
  // 旧状态、不同任务和篡改批准快照均在真实 HTTP 边界核验。
  const replace = (changes: object) => db.prepare("UPDATE qa_runs SET body=? WHERE id=?")
    .run(JSON.stringify({...JSON.parse(runBody),...changes}),task.id);
  for (const change of [{status:"running"},{taskKind:"general"},{designCases:[{...design,title:"未经复核"}]}]) {
    replace(change);
    assert.equal((await fetch(endpoint())).status,409);
    assert.equal((await post({...initial,requestId:randomUUID()})).status,409);
  }
  replace({taskKind:undefined,mode:"requirements",reviewedCaseHash:undefined});
  assert.deepEqual(await view(),repeated);
  replace({taskKind:undefined,mode:undefined,reviewedCaseHash:undefined});
  assert.deepEqual(await view(),repeated);
  const changed = saved.designCases!.map(item => ({...item, expected:"旧库中未经通过的改版"}));
  replace({taskKind:undefined,mode:undefined,reviewedCaseHash:undefined,designCases:changed});
  assert.equal((await fetch(endpoint())).status,409);
  const invalidDigest = createHash("sha256").update(JSON.stringify(changed,null,2)).digest("hex");
  assert.equal((await post({...initial,caseHash:invalidDigest,requestId:randomUUID()})).status,409);
  replace({taskKind:undefined,mode:undefined,reviewedCaseHash:undefined});
  const artifact = join(root,"qa-loops",task.id,"design-review-r1.json");
  await rename(artifact,artifact+".offline");
  const unavailable = await view();
  assert.match(unavailable.readOnlyReason,/终审原件/);
  assert.deepEqual(unavailable.records,repeated.records);
  assert.equal((await post({...initial,requestId:randomUUID()})).status,409);
  assert.equal((await fetch(endpoint()+"/report")).status,409);
  await rename(artifact+".offline",artifact);
  assert.deepEqual(await view(),repeated);
  replace({taskKind:undefined,mode:"shipping-demo"});
  assert.equal((await fetch(endpoint())).status,409);
  console.log("PASS case-execution HTTP: reviewed bytes, isolation, validation, idempotent retry, competing writes, defect/regression by environment, persisted history and legacy design");
} finally {
  await server.close(); await loops.close(); db.close();
  await rm(root,{recursive:true,force:true});
}
