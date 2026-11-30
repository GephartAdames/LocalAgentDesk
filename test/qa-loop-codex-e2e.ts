import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCodex } from "../src/qaLoopCodex.js";

// 可执行协议夹具只测 app-server 边界。--live 才使用已登录的真实 Codex。
const workspace = await mkdtemp(join(tmpdir(), "localagent-review-e2e-"));
const original = process.env.LOCAL_AGENT_CODEX_CLI;
try {
  if (process.argv.includes("--live")) {
    const chunks: string[] = [];
    const result = await runCodex({
      workspace,
      prompt:
        "独立核对：规则小计满100运费为0，否则运费8。实际小计100时收8。只返回JSON，包含decision（product_bug或no_bug）和reason，不调用工具。",
      signal: new AbortController().signal,
      onText: (s) => chunks.push(s),
      onIdentity: (id) => console.log("Actual review", JSON.stringify(id)),
    });
    assert.equal(JSON.parse(result).decision, "product_bug");
    assert(chunks.length > 1);
    assert.equal(chunks.join(""), result);
    console.log("Real model", chunks.length, "public deltas", result);
  } else {
    const path = join(workspace, "codex-fixture.mjs");
    await writeFile(
      path,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
const mode=readFileSync("mode","utf8"); const send=x=>console.log(JSON.stringify(x));
const notify=(method,params)=>send({method,params}); const tid="thread-fixture", turnId="turn-fixture";
for await (const s of createInterface({input:process.stdin})) {
  const {method,id,params:p}=JSON.parse(s); if(id==null)continue;
  let result;
  if(method==="initialize")result={};
  else if(method==="config/read")result={config:{mcp_servers:{registered:{command:"unused"}}}};
  else if(method==="thread/start"){
    if(p.config.mcp_servers.registered.enabled!==false||!p.ephemeral||p.environments.length)process.exit(40);
    result={thread:{id:tid},model:"gpt-6.2-astra",approvalPolicy:"never",cwd:process.cwd(),sandbox:{type:mode==="writable"?"workspaceWrite":"readOnly"}};
  }
  else if(method==="mcpServerStatus/list")result={data:[{runtimeStatus:mode==="tool"?"ready":"disabled",tools:{}}],nextCursor:null};
  else if(method==="turn/start"){
    if(mode==="tool"||mode==="writable")process.exit(41);
    notify("item/agentMessage/delta",{threadId:tid,turnId,itemId:"item-1",delta:"early-"});
    send({id,result:{turn:{id:turnId}}});
    if(mode==="hang")continue;
    for(const [threadId,turn,delta] of [[tid+"x",turnId,"foreign"],[tid,turnId+"x","old"],[tid,turnId,"abc"],[tid,turnId,"def"]])notify("item/agentMessage/delta",{threadId,turnId:turn,itemId:"item-1",delta});
    notify("item/reasoning/textDelta",{threadId:tid,turnId,itemId:"r",delta:"private"});
    const answer={threadId:tid,turnId,item:{type:"agentMessage",id:"item-1",phase:"final_answer",text:mode==="replaced"?"unrelated":"early-abcdef-tail"}};
    notify("item/completed",answer);
    notify("item/completed",answer);
    if(mode==="lost")process.exit(0);
    notify("turn/completed",{threadId:tid,turn:{id:turnId,status:mode==="failed"?"failed":"completed"}});
    continue;
  } else process.exit(44);
  send({id,result});
}
`,
    );
    await chmod(path, 0o700);
    process.env.LOCAL_AGENT_CODEX_CLI = path;
    for (const mode of ["complete", "replaced", "lost", "failed", "writable", "tool", "hang"]) {
      await writeFile(join(workspace, "mode"), mode);
      const chunks: string[] = [];
      const order: string[] = [];
      const signal = mode === "hang" ? AbortSignal.timeout(350) : AbortSignal.timeout(10000);
      const result = runCodex({
        workspace,
        prompt: "review",
        signal,
        onActivity: (activity) => order.push(activity),
        onIdentity: () => order.push("identity"),
        onText: (s) => { order.push("text"); chunks.push(s); },
      });
      if (mode === "complete") {
        assert.equal(await result, "early-abcdef-tail");
        assert.equal(chunks.join(""), "early-abcdef-tail", "完成通知须补齐缺少的后缀，重复通知不得重发");
        assert.deepEqual(order.slice(0,4), ["session_ready","turn_accepted","identity","text"]);
      } else await assert.rejects(result);
      if (mode === "writable" || mode === "tool") assert.deepEqual(order, []);
    }
    console.log("Codex review transport checked: admission, streamed suffix, repeated final, inconsistent final, abort and isolation");
  }
} finally {
  if (original === undefined) delete process.env.LOCAL_AGENT_CODEX_CLI;
  else process.env.LOCAL_AGENT_CODEX_CLI = original;
  await rm(workspace, { force: true, recursive: true });
}
