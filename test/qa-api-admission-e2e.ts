import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { QaLoops } from "../src/qaLoops.js";

if (process.argv[2] === "--crash-worker") {
  const [directory,origin,serialized] = process.argv.slice(3);
  const cmd = JSON.parse(serialized!);
  const noModel = async () => { throw Error("意外启动模型"); };
  const loops = new QaLoops(directory!, {executor:noModel,codex:noModel},
    () => [{id:"env-a",name:"QA",baseUrl:origin!,appVersion:"v2"}]);
  await loops.caseExecution.run(cmd.runId,cmd);
  await loops.close();
  process.exit(0);
}

const work = await mkdtemp(join(tmpdir(), "qa-api-admission-"));
let received!: () => void;
const firstGet = new Promise<void>(resolve => { received = resolve; });
let held: ServerResponse | undefined;
let calls = 0;
let price = 11;
let holdNext = false;
const send = (res: ServerResponse) => {
  res.writeHead(200, {"Content-Type":"application/json"});
  res.end(JSON.stringify({price}));
};
const target = createServer((req,res) => {
  assert.equal(req.url,"/catalog");
  if (++calls === 1 || holdNext) { held = res; received(); } else send(res);
});
await new Promise<void>(resolve => target.listen(0,"127.0.0.1",resolve));
const origin = "http://127.0.0.1:" + (target.address() as AddressInfo).port;
const envs = ["env-a","env-b"].map(id => ({id,name:"QA",baseUrl:origin,appVersion:"v1"}));
const noModel = async () => { throw new Error("执行批准版本期间不得调用模型"); };
const open = () => new QaLoops(work,{executor:noModel,codex:noModel},()=>envs);
const loops = open(), second = open();
const serve = (qaLoops: QaLoops) => startFrontendServer({qaLoops,port:0,
  backend:{subscribe:()=>()=>{}} as unknown as LocalAgentBackend, publicRoot:fileURLToPath(new URL("../public",import.meta.url))});
const server = await serve(loops), other = await serve(second);
const db = new DatabaseSync(join(work,"qa-loops.sqlite"));
const id = randomUUID();
const apiPlan = {steps:[{method:"GET",path:"/catalog",assertions:[{target:"status",expected:200},{target:"json",path:"price",expected:10}]}]};
const design = [{id:"price",title:"商品价格",expected:"价格 10",steps:["读取目录"],ruleIds:[1],rule:"GET /catalog 价格 10",apiPlan}];
const caseHash = createHash("sha256").update(JSON.stringify(design,null,2)).digest("hex");
db.prepare("INSERT INTO qa_runs(id,owner,status,body) VALUES(?,?,?,?)").run(id,process.pid,"reviewed",
  JSON.stringify({id,status:"reviewed",stage:"finished",taskKind:"test_cases",designCases:design,reviewedCaseHash:caseHash}));
const path="/api/qa-loops/"+id+"/case-execution";
const post = (body:object,route="/run",s=server) => fetch(s.url+path+route,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
const initial = {runId:id,requestId:randomUUID(),caseHash,caseId:"price",environmentId:"env-a",build:"v1",expectedPreviousId:null};
try {
  const env = await fetch(server.url+path+"/environments");
  assert.equal(env.status,200,"可执行环境入口应已安装"); assert.equal((await env.json()).environments.length,2);
  for (const [body,status] of [[{...initial,environmentId:"other"},409],[{...initial,runId:randomUUID()},409],
    [{...initial,caseHash:"a".repeat(64)},409],[{...initial,outcome:"passed"},400],[{...initial,baseUrl:origin},400]] as const)
    assert.equal((await post(body)).status,status);
  assert.equal(calls,0);
  const delayed = post(initial);
  await Promise.race([firstGet, new Promise<void>((_,reject)=>{ const timer=setTimeout(()=>reject(Error("no GET")),3000); timer.unref(); })]);
  assert.equal((await post({...initial,requestId:randomUUID()},"/run",other)).status,409);
  assert.equal((await post({...initial,build:"changed"},"/run",other)).status,409);
  const inFlight = await (await fetch(other.url+path)).json();
  assert.deepEqual(inFlight.activeApiRuns,[{caseId:"price",environmentId:"env-a",environment:"QA",build:"v1"}]);
  assert.equal((await fetch(other.url+path+"/report")).status,409);
  send(held!);
  const original = await delayed; assert.equal(original.status,200);
  const fail = await original.json();
  assert.equal(fail.records.length,1); assert.equal(fail.records[0].source,"api");
  assert.equal(fail.defects[0].status,"draft"); assert.equal(fail.records[0].environmentId,"env-a");
  assert.equal((await post(initial,"/run",other)).status,200); assert.equal(calls,1);
  const manual = {runId:id,caseHash,caseId:"price",environment:"QA",build:"v1",outcome:"passed",actual:"人工检查",evidence:"现场记录",expectedPreviousId:null};
  assert.equal((await post({...manual,requestId:initial.requestId},"")).status,409);
  const manualId=randomUUID();
  assert.equal((await post({...manual,requestId:manualId},"")).status,200);
  assert.equal((await post({...initial,requestId:manualId})).status,409);
  const next = {...initial,requestId:randomUUID(),build:"v2"};
  assert.equal((await post(next)).status,409);assert.equal(calls,1);
  price=10;
  const independent=await (await post({...next,environmentId:"env-b"})).json();
  assert.equal(independent.defects.length,1);assert.equal(independent.defects[0].status,"draft");
  envs[0]!.baseUrl=origin+"/other";
  assert.equal((await post({...next,expectedPreviousId:fail.records[0].id,requestId:randomUUID()})).status,409);
  envs[0]!.baseUrl=origin;
  const fixed=await (await post({...next,expectedPreviousId:fail.records[0].id,requestId:randomUUID()})).json();
  assert.equal(fixed.defects.length,1); assert.equal(fixed.defects[0].status,"regression_passed");
  assert.equal(fixed.records.length,4); assert.equal(calls,3);
  const fresh=await (await fetch(other.url+path)).json();assert.deepEqual(fresh,fixed);
  const killed = {...next,requestId:randomUUID(),expectedPreviousId:fixed.records.at(-1).id};
  holdNext = true;
  const hit = new Promise<void>(resolve => {received=resolve;});
  const worker = spawn(process.execPath,[...process.execArgv,process.argv[1]!,"--crash-worker",work,origin,JSON.stringify(killed)],{stdio:"ignore"});
  const exited = once(worker,"exit");
  try {
    await Promise.race([hit,exited.then(()=>{throw Error("worker exited before issuing GET");}),
      new Promise<void>((_,reject)=>{const timer=setTimeout(()=>reject(Error("worker GET timeout")),5000);timer.unref();})]);
    worker.kill("SIGKILL"); await exited;
  } finally { if(worker.exitCode===null && worker.signalCode===null) worker.kill("SIGKILL"); }
  const interrupted=await (await fetch(other.url+path)).json();
  assert.equal(interrupted.records.at(-1).outcome,"blocked");
  assert.equal(interrupted.records.at(-1).previousId,killed.expectedPreviousId);
  assert.equal(interrupted.activeApiRuns,undefined);
  assert.equal((await post(killed)).status,200);assert.equal(calls,4,"中断不得隐式重发或写两次");
  assert.equal((await (await fetch(server.url+path)).json()).records.length,5);
  holdNext=false;
  const resumed=await (await post({...killed,requestId:randomUUID(),expectedPreviousId:interrupted.records.at(-1).id})).json();
  assert.equal(resumed.records.at(-1).outcome,"passed");assert.equal(calls,5);
  console.log("PASS real SIGKILL after GET: visible in-flight, persisted blocked on takeover, replay without another request and explicit same-case regression");
  console.log("PASS API admission: reviewed version, real server counts, simultaneous workers, idempotency, independent environments and manual evidence");
} finally {
  if(held&&!held.writableEnded) send(held);
  await server.close(); await other.close(); await loops.close(); await second.close(); db.close();
  await new Promise<void>(resolve=>target.close(()=>resolve())); await rm(work,{recursive:true,force:true});
}
