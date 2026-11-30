import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { QaAgentInput } from "../src/qaLoopTypes.js";
import { QaLoops } from "../src/qaLoops.js";

const root = await mkdtemp(join(tmpdir(), "qa-loop-e2e-"));
const tail = "材料末条：拒绝重复登记。";
const requirement = "登记后显示回执。\n" + "材料说明。".repeat(2700) + tail;
const name = "登记说明.MD";
const bytes = Buffer.from(requirement);
const body = { title: "从本次附件设计测试用例", requestId: randomUUID() };
const metadata = { name, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
const calls: { lane: string; prompt: string }[] = [];
const proposed = { title: "先覆盖登记成功", expected: "显示回执", ruleIds: [1] };
const streamedOutline = JSON.stringify({ coverage: ["登记成功"], samples: [proposed] }).padStart(31000);
const guidance = "在成功登记后核对回执，并补充拒绝重复登记的对照。";
const scenario = { id: "R1", title: "登记确认", steps: ["提交登记"], expected: "显示回执", ruleIds: [1] };
const duplicate = { id: "R2", title: "拒绝重复登记", steps: ["登记后再次提交相同记录"], expected: "拒绝重复登记", ruleIds: [2702] };
const agents = {
  executor: async ({ prompt, onText, onActivity }: QaAgentInput) => {
    if (prompt.startsWith("[ROUTE]")) {
      assert(prompt.includes("从本次附件设计测试用例"));
      return '{"kind":"test_cases","execute":false}';
    }
    calls.push({ lane: "executor", prompt });
    if (prompt.includes("[OUTLINE]")) {
      onActivity?.("session_ready");
      onActivity?.("turn_accepted");
      onText(streamedOutline.slice(0,20000));
      onText(streamedOutline.slice(20000));
      return streamedOutline;
    }
    // 第二个用例只在执行者确实收到本轮中途指导后生成。
    return JSON.stringify({ cases: prompt.includes(guidance) ? [scenario, duplicate] : [scenario] });
  },
  codex: async ({ prompt }: QaAgentInput) => {
    calls.push({ lane: "codex", prompt });
    if (prompt.includes("[DIRECTION]")) {
      assert.ok(prompt.includes(proposed.title), "监督者须收到实际产出的提纲样本");
      return JSON.stringify({ decision: "guide", guidance });
    }
    assert.ok(prompt.includes(duplicate.id), "完整用例应在应用中途指导后再送终审");
    return JSON.stringify({ decision: "approve", reason: "已按登记说明复核" });
  },
};
const expectedCases = [{ ...scenario, rule: "登记后显示回执。" }, { ...duplicate, rule: tail }];

try {
  const app = new QaLoops(root, agents);
  let runId: string;
  try {
    // 旧接口仍能启用与文档无关的示例，须在创建运行之前拒绝过时的调用。
    assert.throws(() => app.create({ ...body, mode: "shipping-demo" }, { name, bytes }), { status: 400 });
    assert.equal(app.list().length, 0);
    const selected = { name, bytes: Buffer.from(bytes) };
    const run = app.create(body, selected);
    runId = run.id;
    selected.bytes.fill(0);
    assert.deepEqual(run.document, metadata);
    assert.equal(run.requirement, "");
    assert.equal(app.create(body, { name, bytes }).id, runId);
    assert.throws(() => app.create(body, { name, bytes: Buffer.from(requirement + "变更") }), { status: 409 });
    assert.throws(() => app.create(body, { name: "同内容.md", bytes }), { status: 409 });
    assert.throws(() => app.create({ ...body, requirement: "手填正文" }), { status: 409 });
    assert.throws(() => app.create({ ...body, requirement }, { name, bytes }), { status: 400 });
    assert.throws(() => app.create({ ...body, document: metadata }, { name, bytes }), { status: 400 });
    const forged = { name, bytes, sha256: "伪造摘要" };
    assert.throws(() => app.create(body, forged), { status: 400 });
    assert.throws(() => app.create(body, { name: "../文件.md", bytes }), { status: 400 });
    assert.throws(() => app.create(body, { name: "旧文件.doc", bytes }), { status: 400 });
    assert.throws(() => app.create(body, { name, bytes: Buffer.alloc(0) }), { status: 400 });
    assert.throws(() => app.create(body, { name, bytes: Buffer.alloc(20 * 1024 * 1024 + 1) }), { status: 413 });
    const midway: number[] = [];
    app.subscribe(runId, (snapshot) => {
      if (snapshot.stage === "direction_review")
        midway.push(snapshot.designCases?.length ?? 0);
      if (snapshot.status === "reviewed") throw new Error("接收端已退出");
    });
    await app.wait(runId);
    const view = app.get(runId);
    assert.deepEqual(calls.map(({ lane, prompt }) => [lane, prompt.match(/\[(OUTLINE|DIRECTION|DESIGN|PLAN)\]/)?.[1]]), [
      ["executor", "OUTLINE"], ["codex", "DIRECTION"], ["executor", "DESIGN"], ["codex", "PLAN"],
    ], "Codex 必须在首份完整用例之前核对实际草案并给出指导");
    assert.equal(view.status, "reviewed", view.error);
    assert.equal(view.events.filter(e => e.streamId === "executor-1").map(e => e.text).join(""), streamedOutline);
    assert.deepEqual(view.events.filter(e => e.activity).map(e => e.activity), ["session_ready","turn_accepted"]);
    assert.ok(midway.length && midway.every(count => count === 0), "中途指导期间，提纲样本不能显示成已生成的完整用例");
    assert.deepEqual(view.designCases, expectedCases);
    assert.deepEqual(view.events.map(event => event.seq), view.events.map((_, i) => i + 1));
    assert.deepEqual(view.bugs, []);
    assert.deepEqual(view.evidence, []);
    assert(calls.every(({ prompt }) => prompt.includes(tail) && !/shipping_fee|subtotal|运费/.test(prompt)));
    assert.equal(calls[0].prompt.split(tail).length, 2);
    const workspace = join(root, "qa-loops", runId);
    assert.equal(await readFile(join(workspace, "requirement.md"), "utf8"), requirement);
    assert(!(await readdir(workspace)).some(file => file.endsWith(".py") || file.startsWith("execution-")));
    const broken = app.create({ title: "无法解析文件", requestId: randomUUID() }, {
      name: "损坏的需求.docx", bytes: Buffer.from("损坏的 Word"),
    });
    await app.wait(broken.id);
    assert.equal(app.get(broken.id).status, "blocked");
    assert.ok(app.get(broken.id).error);
    assert.equal(calls.length, 4);
  } finally {
    await app.close();
  }
  assert.throws(() => app.create(body, { name, bytes }), /关闭/);

  const reopened = new QaLoops(root, agents);
  const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
  try {
    const restored = reopened.create(body, { name, bytes });
    assert.equal(restored.id, runId);
    assert.equal(restored.status, "reviewed");
    assert.deepEqual(restored.document, metadata);
    assert.deepEqual(restored.designCases, expectedCases);
    const row = db.prepare("SELECT bytes FROM qa_documents WHERE runId=?").get(runId);
    assert.deepEqual(Buffer.from(row!.bytes as Uint8Array), bytes);
    db.exec("CREATE TRIGGER refuse_file BEFORE INSERT ON qa_documents BEGIN SELECT RAISE(FAIL,'模拟写盘失败'); END");
    const before = reopened.list();
    assert.throws(() => reopened.create({ ...body, requestId: randomUUID() }, { name, bytes }), /模拟写盘失败/);
    assert.deepEqual(reopened.list(), before);
    assert.equal(calls.length, 4);
  } finally {
    db.close();
    await reopened.close();
  }
  console.log("PASS selected document: frozen bytes, guided correction before full design, final review, admission failures and atomic rollback");
} finally {
  await rm(root, { recursive: true, force: true });
}
