import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { createDocumentVision } from "../src/qaGraphExecutor.js";
import { readQaRequirementDocument } from "../src/qaLoopDocument.js";
import { QaLoops } from "../src/qaLoops.js";

const root = await mkdtemp(join(tmpdir(), "qa-loop-upload-e2e-"));
const requirement = "用户需勾选隐私政策才能登录。";
const tail = "名单导入时拒绝重复域名";
const secondRequirement = "仓库清点时必须扫描货架编号。";
const longText = "材料说明。".repeat(2700) + tail;
const loginGuidance = "覆盖未确认条款的用户。";
const inventoryGuidance = "覆盖货架编号的扫描动作。";
const called = { executor: [] as string[], codex: [] as string[] };
const frozenFigure = "本省箭头指向审批栏。";
const png = "iVBORw0KGgoAAAANSUhEUgAAAAYAAAADCAIAAAA/Y+msAAAAE0lEQVR4nGPkFFFhQAVMaHzsQgAOwABHl9qPvQAAAABJRU5ErkJggg==";
type VisionRequest = {
  model: string;
  tools?: unknown;
  messages: Array<{ role: string; content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>;
};
const visionRequests: VisionRequest[] = [];
let visualReply = frozenFigure;
const visionServer = createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    res.writeHead(404).end();
    return;
  }
  void (async () => {
    let body = "";
    for await (const chunk of req) body += chunk;
    visionRequests.push(JSON.parse(body) as VisionRequest);
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { role: "assistant", content: visualReply }, finish_reason: "stop" }],
    }));
  })().catch((error: Error) => res.destroy(error));
});
await new Promise<void>((resolve) => visionServer.listen(0, "127.0.0.1", resolve));
const visionAddress = visionServer.address();
assert(visionAddress && typeof visionAddress !== "string");
const captureVision = createDocumentVision(async () => ({
  apiKey: "", providerId: "local-fixture",
  provider: {
    kind: "custom", preset: "custom", model: "local-vision", apiBackend: "chat_completions",
    baseUrl: `http://127.0.0.1:${visionAddress.port}/v1`, contextWindow: 32768, supportsImage: true,
  },
}), () => true);
const loops = new QaLoops(root, {
  executor: async ({ prompt }) => {
    if (prompt.startsWith("[ROUTE]")) return '{"kind":"test_cases"}';
    called.executor.push(prompt);
    const inventory = prompt.includes(secondRequirement);
    if (prompt.includes("[OUTLINE]")) {
      const sample = inventory
        ? { title: "清点准备", expected: "能够开始货架清点", ruleIds: [1] }
        : { title: "同意条款后登录", expected: "可继续登录", ruleIds: [1] };
      return JSON.stringify({ coverage: [sample.title], samples: [sample] });
    }
    assert.ok(prompt.includes(inventory ? inventoryGuidance : loginGuidance), "完整生成须接收当前文档专属的中途指导");
    if (inventory)
      return JSON.stringify({ cases: [{
        id: "inventory-scan", title: "货架扫码", steps: ["扫描货架编号"],
        expected: "识别待清点的货架", ruleIds: [1],
      }] });
    return JSON.stringify({ cases: [{
      id: "login-consent", title: "未同意隐私政策时登录", preconditions: "用户已填写登录信息",
      steps: ["保持隐私政策未勾选", "点击登录"], expected: "提示同意隐私政策并停留在登录页", ruleIds: [1],
    }] });
  },
  codex: async ({ prompt }) => {
    called.codex.push(prompt);
    if (prompt.includes("[DIRECTION]"))
      return JSON.stringify({ decision: "guide", guidance: prompt.includes(secondRequirement) ? inventoryGuidance : loginGuidance });
    return JSON.stringify({ decision: "approve", reason: "已核对" });
  },
}, undefined, undefined, captureVision);
const server = await startFrontendServer({
  backend: { subscribe: () => () => {} } as unknown as LocalAgentBackend,
  qaLoops: loops,
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
const endpoint = server.url + "/api/qa-loops";
const title = "平台用户登录与名单规则";
const name = "加长需求.DOCX";
const makeForm = (bytes: Uint8Array, filename = name, requestId = randomUUID()) => {
  const form = new FormData();
  form.set("title", title);
  form.set("instruction", "根据本次原件设计测试用例");
  form.set("requestId", requestId);
  form.set("document", new Blob([new Uint8Array(bytes)]), filename);
  return form;
};
const postForm = (form: FormData) => fetch(endpoint, { method: "POST", body: form });
const postText = (body: object) => fetch(endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});
async function makeWord(paragraphs: string[], withFigure = false) {
  const xml =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs
      .map((text) => "<w:p><w:r><w:t>" + text + "</w:t></w:r></w:p>")
      .join("") +
    (withFigure ? '<w:p><blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="figure"/></w:p>' : "") +
    "</w:body></w:document>";
  if (withFigure) await writeFile(join(root,"figure.png"),Buffer.from(png,"base64"));
  await writeFile(join(root, "document.xml"), xml);
  await promisify(execFile)(
    "python3",
    [
      "-c",
      [
        "from zipfile import ZipFile, ZIP_DEFLATED",
        "with ZipFile('input.docx', 'w', ZIP_DEFLATED) as archive:",
        " archive.write('document.xml', 'word/document.xml')",
        ...(withFigure ? [
          " archive.write('figure.png', 'word/media/figure.png')",
          ` archive.writestr('word/_rels/document.xml.rels', '<Relationships><Relationship Id="figure" Target="media/figure.png"/></Relationships>')`,
        ] : []),
        ' archive.writestr(\'[Content_Types].xml\', \'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>\')',
        ' archive.writestr(\'_rels/.rels\', \'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>\')',
      ].join("\n"),
    ],
    { cwd: root },
  );
  return readFile(join(root, "input.docx"));
}
try {
  assert.deepEqual((await (await fetch(endpoint)).json()).executors, ["langgraph"]);
  const bytes = await makeWord([requirement, longText], true);
  const requestId = randomUUID();
  const response = await postForm(makeForm(bytes, name, requestId));
  assert.equal(response.status, 201, "原始 Word 文档应作为任务文件提交");
  const first = await response.json();
  assert.ok(!("mode" in first), "新文档任务由原文驱动，无需设置类型");
  assert.equal(first.taskKind, "pending");
  assert.equal(first.designCases, undefined);
  assert.deepEqual(first.document, {
    name,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  assert.equal(first.requirement, "");
  await loops.wait(first.id);
  const history = await (await fetch(endpoint + "/" + first.id)).json();
  assert.equal(history.status, "reviewed", history.error);
  assert.equal(history.executorRuntime,"langgraph");
  assert(history.events.some((event:{lane:string;text:string})=>event.lane==="system" && event.text.includes("LocalAgent 正在起草")));
  assert.equal(history.designCases[0].id, "login-consent");
  assert.deepEqual(history.evidence, []);
  assert.deepEqual(history.bugs, []);
  assert.equal(history.requirement, "");
  assert(!JSON.stringify(history).includes(longText), "历史快照不应重复携带整份文件");
  assert.equal(visionRequests.length, 1);
  const [wire] = visionRequests;
  assert.equal(wire.model, "local-vision");
  assert.equal(wire.tools, undefined);
  assert.equal(wire.messages.length, 1);
  assert.equal(wire.messages[0].role, "user");
  const [caption, original] = wire.messages[0].content;
  assert.equal(caption.type, "text");
  for (const text of [name, "图 1", tail]) assert.ok(caption.text?.includes(text));
  assert.deepEqual(original, { type: "image_url", image_url: { url: "data:image/png;base64," + png } });
  assert((await readFile(join(root,"qa-loops",first.id,"requirement.md"),"utf8")).includes("图 1（模型读图）\n"+frozenFigure));
  for (const prompts of Object.values(called)) {
    assert.equal(prompts.length, 2);
    assert(prompts.every(prompt => prompt.includes(frozenFigure)),"两名角色须取得同一份视觉识读材料");
    assert(
      prompts.every((prompt) => prompt.includes(tail)),
      "两个角色须收到文件末尾要求",
    );
    assert(prompts.every(prompt => !/shipping_fee|运费|subtotal/.test(prompt) && !prompt.includes(secondRequirement) && !prompt.includes(inventoryGuidance)));
  }
  // 即使两份 Word 名称相同，新的任务也只能使用本次上传的字节、用例和回执。
  const secondResponse = await postForm(makeForm(await makeWord([secondRequirement])));
  assert.equal(secondResponse.status, 201);
  const second = await secondResponse.json();
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.document.sha256, first.document.sha256);
  await loops.wait(second.id);
  assert.equal(await readFile(join(root, "qa-loops", second.id, "requirement.md"), "utf8"), secondRequirement);
  const next = await (await fetch(endpoint + "/" + second.id)).json();
  assert.equal(next.status, "reviewed", next.error);
  assert.deepEqual(next.designCases.map((c: { id: string }) => c.id), ["inventory-scan"]);
  for (const prompts of Object.values(called)) {
    assert.equal(prompts.length, 4);
    for (const prompt of prompts.slice(2)) {
      assert.ok(prompt.includes(secondRequirement));
      assert(!prompt.includes(frozenFigure));
      assert.ok(!prompt.includes(title), "沿用上一份文档的任务名也不能成为第二份文档的分析材料");
      assert.ok(!prompt.includes(loginGuidance), "前一运行的指导不能流入新运行");
      assert.doesNotMatch(prompt, /隐私政策|重复域名|同意条款后登录|login-consent|shipping_fee|运费|subtotal/);
    }
  }
  const replay = await postForm(makeForm(bytes, name, requestId));
  assert.equal(replay.status, 201);
  assert.equal((await replay.json()).id, first.id);
  const explicitDefault = makeForm(bytes, name, requestId);
  explicitDefault.set("mode", "requirements");
  assert.equal((await (await postForm(explicitDefault)).json()).id, first.id);
  const differentExecutor = makeForm(bytes, name, requestId);
  differentExecutor.append("executorRuntime", "zcode");
  assert.equal((await postForm(differentExecutor)).status, 409);
  differentExecutor.append("executorRuntime", "langgraph");
  assert.equal((await postForm(differentExecutor)).status, 400);
  const removedDemo = makeForm(bytes);
  removedDemo.set("mode", "shipping-demo");
  assert.equal((await postForm(removedDemo)).status, 400, "旧示例不能新建运行");
  const changedMode = makeForm(bytes, name, requestId);
  changedMode.set("mode", "shipping-demo");
  assert.equal((await postForm(changedMode)).status, 400);
  assert.equal((await postForm(makeForm(Buffer.from("另一份文件"), name, requestId))).status, 409);

  const changedInstruction = makeForm(bytes, name, requestId);
  changedInstruction.set("instruction","改为翻译，不设计用例");
  assert.equal((await postForm(changedInstruction)).status, 409);
  const duplicateInstruction = makeForm(bytes);
  duplicateInstruction.append("instruction", "混入另一个任务");
  const duplicate = makeForm(bytes);
  duplicate.append("document", new Blob(["重复"]), "重复.md");
  const mixed = makeForm(bytes);
  mixed.append("requirement", "混合来源");
  const missing = makeForm(bytes);
  missing.delete("requestId");
  const wrongType = makeForm(bytes);
  wrongType.set("document", "文件名不能冒充原件");
  const unknownMode = makeForm(bytes);
  unknownMode.set("mode", "unspecified-mode");
  const duplicateMode = makeForm(bytes);
  duplicateMode.append("mode", "requirements");
  duplicateMode.append("mode", "shipping-demo");
  for (const invalid of [duplicate, duplicateInstruction, mixed, missing, wrongType, unknownMode, duplicateMode])
    assert.equal((await postForm(invalid)).status, 400);
  for (const invalidMode of ["unknown", "shipping-demo", ["requirements", "shipping-demo"]])
    assert.equal((await postText({ title, requirement, mode: invalidMode })).status, 400);
  assert.equal(
    (
      await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "multipart/form-data" },
        body: "oops",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(endpoint, {
        method: "POST",
        headers: { Origin: "http://example.invalid" },
        body: makeForm(bytes),
      })
    ).status,
    403,
  );
  assert.equal(
    (await postForm(makeForm(new Uint8Array(20 * 1024 * 1024 + 1), "过大.txt"))).status,
    413,
  );
  // 分块传输没有 Content-Length，实际累计字节数也必须受限。
  const streamedStatus = await new Promise<number>((resolve, reject) => {
    const req = request(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "multipart/form-data; boundary=t",
          "Transfer-Encoding": "chunked",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode!);
      },
    );
    req.on("error", reject);
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 21; i++) req.write(block);
    req.end();
  });
  assert.equal(streamedStatus, 413);
  assert.equal(loops.list().length, 2, "错误请求不应创建任务");
  const calls = called.executor.length;
  const corrupt = await postForm(makeForm(Buffer.from("损坏 Word 文件")));
  assert.equal(corrupt.status, 201);
  const broken = await corrupt.json();
  await loops.wait(broken.id);
  assert.equal(loops.get(broken.id).status, "blocked");
  assert.equal(called.executor.length, calls);
  const manualBody = { title: "手填", requirement, requestId: randomUUID() };
  const manual = await postText(manualBody);
  assert.equal(manual.status, 201);
  const typed = await manual.json();
  assert.ok(!("mode" in typed));
  await loops.wait(typed.id);
  assert.equal(loops.get(typed.id).requirement, requirement);
  assert.equal(loops.get(typed.id).status, "reviewed", loops.get(typed.id).error);
  assert.deepEqual(loops.list().find(run => run.id === typed.id), {
    id: typed.id, title: typed.title, status: "reviewed", createdAt: typed.createdAt, taskKind: "test_cases",
  });
  assert.equal((await postText({ ...manualBody, mode: "shipping-demo" })).status, 400);
  // 原始无标记记录和已标记的旧示例都不能凭旧请求号混入当前的文档任务。
  const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
  try {
    const oldDocument = { ...typed, mode: "requirements", taskKind: undefined, designCases: undefined, status: "reviewed" };
    db.prepare("UPDATE qa_runs SET body=? WHERE id=?").run(JSON.stringify(oldDocument), typed.id);
    assert.equal((await (await postText(manualBody)).json()).id, typed.id);
    for (const legacyMode of [undefined, "shipping-demo"]) {
      const request = randomUUID();
      const run = { ...typed, id: randomUUID(), status: "blocked", taskKind: undefined, designCases: undefined, mode: legacyMode };
      db.prepare("INSERT INTO qa_runs(id,request,owner,status,body) VALUES(?,?,?,?,?)")
        .run(run.id, request, process.pid, run.status, JSON.stringify(run));
      assert.equal((await postText({ ...manualBody, requestId: request })).status, 409);
      assert.equal((await postText({ ...manualBody, requestId: request, mode: "requirements" })).status, 409);
    }
    assert.equal(called.executor.length, calls + 2);
    assert.equal(called.codex.length, calls + 2);
    assert.equal(visionRequests.length, 1, "无图及重放均不能额外识读");
  } finally {
    db.close();
  }
  const legacyRequest = makeForm(Buffer.from(secondRequirement), "需求.txt");
  legacyRequest.set("executorRuntime", "zcode");
  legacyRequest.set("instruction", "概括需求。");
  const beforeRetired = loops.list().length;
  assert.equal((await postForm(legacyRequest)).status, 409);
  assert.equal(loops.list().length, beforeRetired);
  const archive = new DatabaseSync(join(root, "qa-loops.sqlite"));
  try {
    const oldId = randomUUID(), oldRequest = randomUUID();
    const snapshot = {...typed, id: oldId, executorRuntime: undefined, status: "reviewed"};
    archive.prepare("INSERT INTO qa_runs(id,request,owner,status,body) VALUES(?,?,?,?,?)")
      .run(oldId,oldRequest,process.pid,"reviewed",JSON.stringify(snapshot));
    assert.equal(loops.get(oldId).executorRuntime, undefined);
    assert.equal((await postText({...manualBody, requestId: oldRequest})).status, 409);
    assert.equal(archive.prepare("SELECT body FROM qa_runs WHERE id=?").get(oldId)?.body, JSON.stringify(snapshot));
  } finally {
    archive.close();
  }
  visualReply = "IMAGE_UNREADABLE";
  const originalOnly = await postForm(makeForm(await makeWord([], true)));
  assert.equal(originalOnly.status, 201);
  const imageTask = await originalOnly.json();
  const attemptsBefore = [called.executor.length, called.codex.length];
  await loops.wait(imageTask.id);
  const blocked = loops.get(imageTask.id);
  assert.equal(blocked.status, "blocked");
  assert.match(blocked.error || "", /图 1（模型未能辨认）/);
  assert.deepEqual([called.executor.length, called.codex.length], attemptsBefore);

  const withBody = await postForm(makeForm(await makeWord([requirement], true)));
  assert.equal(withBody.status, 201);
  const mixedTask = await withBody.json();
  await loops.wait(mixedTask.id);
  assert.equal(loops.get(mixedTask.id).status, "reviewed");
  const material = await readFile(join(root, "qa-loops", mixedTask.id, "requirement.md"), "utf8");
  assert(material.includes(requirement) && material.includes("图 1（模型未能辨认）"));
  assert(!material.includes(frozenFigure));
  for (const prompts of Object.values(called))
    assert(prompts.at(-1)?.includes("图 1（模型未能辨认）"));
  const longBody = "文".repeat(165_000);
  const heavy = await makeWord([longBody], true);
  const bounded = await readQaRequirementDocument(name, heavy, undefined, async () => async () => "图".repeat(63_000));
  assert(bounded.includes(longBody));
  assert.match(bounded, /图 1（模型读图结果过长）/);
  assert(Buffer.byteLength(bounded) <= 640 * 1024);
  const resolveUnexpected = async (): Promise<never> => { throw Error("unexpected model resolution"); };
  await assert.rejects(createDocumentVision(resolveUnexpected, () => undefined)(), /尚未确认/);
  assert.equal(await createDocumentVision(resolveUnexpected, () => false)(), undefined);
  console.log("PASS 图片任务读不清时保留逐图原因；纯图片无法辨认会阻塞，正文可用则继续，并向执行和复核提供同一份证据");
  console.log(
    "PASS Word original pixels and anchored context reach the bound vision endpoint once; both task roles receive its transcription; same-name files, replay and failures stay isolated",
  );
} finally {
  await server.close();
  await loops.close();
  await new Promise<void>((resolve) => visionServer.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
}
