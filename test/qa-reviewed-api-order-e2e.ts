/** 真实浏览器、临时 LocalAgent SQLite 与回环订单服务；可选真实 Codex 审核。 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { runCodex } from "../src/qaLoopCodex.js";
import type { QaAgent } from "../src/qaLoopTypes.js";
import { QaLoops } from "../src/qaLoops.js";
import { RunnerController } from "../src/runner/controller.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";
import { handleRunnerRequest } from "../src/runner/http.js";
import { fixtureDir, startOrderApp } from "./fixtures/order-app/server.js";

const archivedAt = process.env.LOCAL_AGENT_API_PILOT_EVIDENCE;
const realReview = process.argv.includes("--real-codex");
async function archive(name: string, contents: string) {
  if (archivedAt) {
    await mkdir(archivedAt, {recursive:true});
    await writeFile(join(archivedAt,name), contents, {mode:0o600});
  }
}
const digest = (data: string) => createHash("sha256").update(data).digest("hex");
const material = join(fixtureDir,"catalog-readonly.md");
const title = "已复核 API · 订单库存";
const root = await mkdtemp(join(tmpdir(),"reviewed-api-order-"));
const order = await startOrderApp({port:0});
const requests: {method:string; path:string; result:string; stock?:number}[] = [];
let mode: "faulty" | "repaired" | "offline" = "faulty";
// 只改送回客户端的低库存字段；同一监听地址、同一真实上游、同一对照样本。
const proxy = createServer((req,res) => {
  const path = req.url!;
  if (mode === "offline") {
    requests.push({method:req.method!,path,result:"disconnect"});
    req.socket.destroy();
    return;
  }
  void (async () => {
    const upstream = await fetch(order.url+path);
    const body = await upstream.json();
    if (mode === "faulty" && path === "/api/products/SKU-LOW" && body.data) body.data.stock = 7;
    requests.push({method:req.method!,path,result:String(upstream.status),stock:body.data?.stock});
    res.writeHead(upstream.status,{"Content-Type":"application/json"});
    res.end(JSON.stringify(body));
  })().catch(() => { res.writeHead(502); res.end(); });
});
await new Promise<void>(resolve => proxy.listen(0,"127.0.0.1",resolve));
const address = proxy.address();
assert.ok(address && typeof address !== "string");
const baseUrl = "http://127.0.0.1:"+address.port;
const runner = await RunnerController.open({dataDir:root});
const environmentId = runner.createEnvironment({name:"本机订单验收",baseUrl,apiBaseUrl:baseUrl,
  appVersion:"catalog-r1",browser:"none"});
function scenario(sku:string, expected:number, ruleId:number) {
  const path = "/api/products/"+sku;
  const text = "匿名 GET "+path+"，HTTP 200，data.sku 为字符串 "+sku+"，data.stock 为数字 "+expected;
  return {id:sku,title:sku+" 库存字段",preconditions:"环境已重置且无并发下单",steps:["发送不带凭据的 GET "+path,"核对状态、SKU 和库存数值及类型"],
    expected:text,ruleIds:[ruleId],apiPlan:{steps:[{method:"GET",path,assertions:[
      {target:"status",expected:200},{target:"json",path:"data.sku",expected:sku},{target:"json",path:"data.stock",expected},
    ]}]}};
}
let designs=0;
const reviews: string[]=[];
const marks: string[]=[];
const executor: QaAgent = async ({prompt}) => {
  if (prompt.startsWith("[ROUTE]")) return '{"kind":"test_cases"}';
  if (prompt.includes("[OUTLINE]")) return JSON.stringify({coverage:["按 SKU 查看低库存和零库存"],samples:[
    {title:"低库存查询",expected:"HTTP 200，返回 SKU-LOW，数值库存为 2",ruleIds:[1]},
    {title:"零库存查询",expected:"HTTP 200，返回 SKU-NONE，数值库存为 0",ruleIds:[2]},
  ]});
  const low = scenario("SKU-LOW",2,1);
  if (++designs === 1) low.apiPlan.steps[0].assertions[2].expected = 200;
  return JSON.stringify({cases:[low,scenario("SKU-NONE",0,2)]});
};
const codex: QaAgent = async params => {
  const direction=params.prompt.includes("[DIRECTION]");
  const reply = realReview ? await runCodex({...params,onIdentity:identity=>{
    marks.push(JSON.stringify(identity));params.onIdentity?.(identity);
  }}) : JSON.stringify(direction ? {decision:"guide",guidance:"覆盖两种 SKU 的 HTTP 200、data.sku 与库存数值，不依赖列表下标。"} :
    designs === 1 ? {decision:"revise",reason:"SKU-LOW 的机器断言把 data.stock 写成 HTTP 状态 200，第 1 段要求 2。仅修正该断言。"} :
      {decision:"approve",reason:"两条用例的机器断言与业务规则逐项相符。"});
  reviews.push(reply);
  return reply;
};
const environments = () => runner.listEnvironments().map(row => ({id:String(row.id), name:String(row.name),
  baseUrl:String(row.api_base_url || row.base_url), appVersion:String(row.app_version)}));
const loops=new QaLoops(root,{executor,codex},environments);
const server=await startFrontendServer({qaLoops:loops,port:0,publicRoot:fileURLToPath(new URL("../public",import.meta.url)),
  runner:{handle:(req,res,path)=>handleRunnerRequest(runner,req,res,path)},
  backend:{subscribe:()=>()=>{}, getState:()=>({settings:{theme:"system"}})} as unknown as LocalAgentBackend});
const browser=await launchBrowser(resolveBrowserExecutable(""));
const page=await browser.newPage();
page.setDefaultTimeout(8000);
const pendingCreated=()=>page.waitForResponse(r=>r.url()===server.url+"/api/qa-loops" && r.request().method()==="POST");
try {
  await page.goto(server.url+"/qa-loop.html");
  await page.locator("#new-run").click();
  await page.locator("#file").setInputFiles(material);
  await page.locator("#task-name").fill(title);
  await page.locator("#task-requirement").fill("根据这两条匿名查询的需求设计可执行 API 测试用例，分别验证每种 SKU。");
  const created=pendingCreated();
  await page.locator("#submit").click();
  const createResponse=await created;
  assert.equal(createResponse.status(),201);
  const {id}=await createResponse.json();
  await loops.wait(id);
  const run=loops.get(id);
  const dir=join(root,"qa-loops",id);
  if(archivedAt) {
    await mkdir(join(archivedAt,"review"),{recursive:true});
    for(const name of await readdir(dir)) if (/^design-|^requirement\.md$/.test(name))
      await cp(join(dir,name),join(archivedAt,"review",name));
    await archive("model-facts.json",JSON.stringify({designProvider:"deterministic-executor-adapter",reviewProvider:realReview?"gpt-6.2-astra":"deterministic-review-adapter",marks:marks.map(text=>JSON.parse(text)),reviews,designs,status:run.status,error:run.error},null,2));
  }
  assert.equal(run.status,"reviewed",run.error);
  assert.equal(requests.length,0,"批准方案之前及批准完成时均未自动访问目标");
  const endpoint=server.url+"/api/qa-loops/"+id+"/case-execution";
  const firstReview=JSON.parse(await readFile(join(dir,"design-review-r1.json"),"utf8"));
  assert.equal(firstReview.decision,"revise","业务期望与机器断言不一致必须退修");
  const lastReview=JSON.parse(await readFile(join(dir,"design-review-r2.json"),"utf8"));
  assert.equal(lastReview.decision,"approve");
  const frozen=await readFile(join(dir,"design-cases-r2.json"),"utf8");
  assert.equal(lastReview.caseHash,digest(frozen));
  assert.deepEqual(JSON.parse(frozen).map((c:{apiPlan:unknown})=>c.apiPlan),[scenario("SKU-LOW",2,1).apiPlan,scenario("SKU-NONE",0,2).apiPlan]);
  const ledger=async()=>(await fetch(endpoint)).json();
  const before=await ledger();
  assert.deepEqual(before.records,[]);assert.deepEqual(before.defects,[]);
  const runCase=async(sku:string,build:string,again=false,withControl=false) => {
    const card=page.locator(".design-case").filter({has:page.getByRole("heading",{name:sku+" 库存字段",exact:true})});
    await card.getByRole("button",{name:again?"回归 API":"运行 API",exact:true}).click();
    const dialog=page.locator("#case-api-editor");
    await dialog.getByLabel("测试环境").selectOption(environmentId);
    await dialog.getByLabel("构建版本").fill(build);
    if (withControl) {
      const group=dialog.getByRole("group",{name:"同时回归"});
      await group.getByRole("checkbox",{name:/SKU-NONE/}).check();
      if (archivedAt) await dialog.screenshot({path:join(archivedAt,"batch-selection.png")});
    }
    const action=withControl?"/regression":"/run";
    const responsePromise=page.waitForResponse(r=>r.url()===endpoint+action && r.request().method()==="POST");
    await dialog.getByRole("button",{name:/开始(运行|回归)/}).click();
    const reply=await responsePromise;
    assert.equal(reply.status(),200,await reply.text());
    await dialog.waitFor({state:"hidden"});
    return {data:await reply.json(),request:reply.request().postDataJSON()};
  };
  const faulty=await runCase("SKU-LOW","故障对照");
  assert.equal(faulty.data.records[0].source,"api");assert.equal(faulty.data.records[0].outcome,"failed");
  assert.equal(faulty.data.defects[0].status,"draft");
  assert.match(faulty.data.records[0].evidence,/data.stock[^\n]*预期 2[^\n]*实际 7/);
  assert.deepEqual(requests.map(x=>[x.method,x.path,x.stock]),[["GET","/api/products/SKU-LOW",7]]);
  const replay=await fetch(endpoint+"/run",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(faulty.request)});
  assert.equal(replay.status,200);assert.equal((await replay.json()).records.length,1);
  assert.equal(requests.length,1,"重放同一请求不应触发第二次目标调用");
  const control=await runCase("SKU-NONE","故障对照");
  assert.equal(control.data.records.at(-1).outcome,"passed");assert.equal(control.data.defects.length,1);
  const firstReport=await fetch(endpoint+"/report");assert.equal(firstReport.status,200);
  await archive("first-failure.html",await firstReport.text());
  mode="offline";
  const blocked=await runCase("SKU-LOW","目标断线",true);
  assert.equal(blocked.data.records.at(-1).outcome,"blocked");
  assert.equal(blocked.data.defects.length,1);assert.equal(blocked.data.defects[0].status,"draft");
  const blockedControl=await runCase("SKU-NONE","目标断线",true);
  assert.equal(blockedControl.data.records.at(-1).outcome,"blocked");
  assert.equal(blockedControl.data.defects.length,1,"对照用例遇到断线不能产生产品缺陷");
  assert.equal(blockedControl.data.defects[0].firstFailureId,faulty.data.records[0].id);
  mode="repaired";
  const issued: string[]=[];
  page.on("request", req => {
    if (req.method()==="POST" && req.url().startsWith(endpoint+"/")) issued.push(req.url().slice(endpoint.length));
  });
  await page.locator("#case-api-submit").evaluate(button => {
    button.setAttribute("data-pilot-clicks","0");
    button.addEventListener("click",()=>button.setAttribute("data-pilot-clicks",String(Number(button.getAttribute("data-pilot-clicks"))+1)));
  });
  const previousTargetRequests=requests.length;
  const batch=await runCase("SKU-LOW","恢复原版",true,true);
  const clickCount=Number(await page.locator("#case-api-submit").getAttribute("data-pilot-clicks"));
  assert.equal(clickCount,1,"两条回归应只点击一次");
  assert.deepEqual(issued,["/regression"],"浏览器只发一批，不能拆成相互独立的提交");
  const targetRequests=requests.slice(previousTargetRequests);
  assert.deepEqual(targetRequests.map(row=>[row.method,row.path,row.stock]).sort(),[
    ["GET","/api/products/SKU-LOW",2],["GET","/api/products/SKU-NONE",0],
  ]);
  const appended=batch.data.records.slice(4);
  assert.equal(appended.length,2);
  const low=appended.find((row:{caseId:string})=>row.caseId==="SKU-LOW");
  const zero=appended.find((row:{caseId:string})=>row.caseId==="SKU-NONE");
  assert.equal(low.outcome,"passed");assert.equal(zero.outcome,"passed");
  assert.match(low.evidence,/data.stock[^\n]*预期 2[^\n]*实际 2/);
  assert.match(zero.evidence,/data.stock[^\n]*预期 0[^\n]*实际 0/);
  assert.equal(low.previousId,blocked.data.records.at(-1).id);
  assert.equal(zero.previousId,blockedControl.data.records.at(-1).id);
  assert.equal(batch.data.defects.length,1);
  assert.equal(batch.data.defects[0].firstFailureId,faulty.data.records[0].id);
  assert.equal(batch.data.defects[0].status,"regression_passed");
  const retriedBatch=await fetch(endpoint+"/regression",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(batch.request)});
  assert.equal(retriedBatch.status,200);
  const retriedResult=await retriedBatch.json();
  assert.deepEqual(retriedResult.records,batch.data.records);
  assert.deepEqual(retriedResult.defects,batch.data.defects);
  assert.equal(requests.length,previousTargetRequests+2,"批量请求复投不能再向目标发 GET");
  await archive("batch-proof.json",JSON.stringify({clickCount,browserSubmissions:issued,command:batch.request,
    targetCalls:targetRequests,replayHTTP:retriedBatch.status,extraTargetCalls:requests.length-previousTargetRequests-2,
    acceptedRecordIds:appended.map((row:{id:string})=>row.id)},null,2));
  await page.reload();await page.getByText("同例回归通过",{exact:true}).waitFor();
  const final=await ledger();assert.deepEqual(final.records,batch.data.records);assert.deepEqual(final.defects,batch.data.defects);
  assert.equal(final.caseHash,lastReview.caseHash);
  assert.deepEqual(final.records.map((r:{outcome:string})=>r.outcome),["failed","passed","blocked","blocked","passed","passed"]);
  assert.equal(final.records.every((r:{source:string;environmentId:string})=>r.source==="api"&&r.environmentId===environmentId),true);
  const download=page.waitForEvent("download");
  await page.getByRole("link",{name:"导出报告"}).click();
  const report=await download;const local=await report.path();assert.ok(local);
  const html=await readFile(local,"utf8");
  for (const label of ["SKU-LOW","SKU-NONE","故障对照","目标断线","恢复原版"]) assert.ok(html.includes(label),label);
  await archive("regression-report.html",html);
  await archive("evidence.json",JSON.stringify({runId:id,caseHash:final.caseHash,review:lastReview,requests,records:final.records,defects:final.defects},null,2));
  if (archivedAt) await page.locator("#design-results").screenshot({path:join(archivedAt,"workbench.png")});
  console.log("PASS 订单 API 实跑：冻结两版审批、目标实收、故障与正常对照、重试未重打、断线受阻、一键原例和相邻对照回归及页面下载报告");
} finally {
  await browser.close();
  await server.close();await loops.close();await runner.close();
  await new Promise<void>(resolve=>{proxy.closeAllConnections();proxy.close(()=>resolve());});
  await order.close();await rm(root,{recursive:true,force:true});
}
