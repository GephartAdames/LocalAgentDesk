import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaLoops } from "../src/qaLoops.js";
import type { QaAgent } from "../src/qaLoopTypes.js";

const root = await mkdtemp(join(tmpdir(), "qa-requirement-design-"));
const requirement = "同意用户协议后才可登录。未勾选时保持登录页。";
const scenario = {
  id: "TC-01", title: "未同意时保留登录页", preconditions: "已打开登录页",
  steps: ["保持协议未勾选", "点击登录"], expected: "仍显示登录页", ruleIds: [2],
};
const revised = { ...scenario, steps: [...scenario.steps, "检查当前页面"] };
const reason = "文档缺少可判定的预期";
const outline = { coverage: ["登录入口及协议确认"], samples: [{ title: "直接登录", expected: "进入首页", ruleIds: [1] }] };
const guidance = "纠正草案中的直接登录预期，补充未勾选时停留在登录页的测试，并核对点击后的页面。";
const guideReply = JSON.stringify({ decision: "guide", guidance });
const decision = (verdict: string, text: string) => JSON.stringify({ decision: verdict, reason: text });
function staged(executor: QaAgent, codex: QaAgent, draft: QaAgent = async () => JSON.stringify(outline),
  direct: QaAgent = async () => guideReply): { executor: QaAgent; codex: QaAgent } {
  return {
    executor: args => {
      if (args.prompt.startsWith("[ROUTE]")) return Promise.resolve('{"kind":"test_cases"}');
      return args.prompt.includes("[OUTLINE]") ? draft(args) : executor(args);
    },
    codex: args => args.prompt.includes("[DIRECTION]") ? direct(args) : codex(args),
  };
}
async function exercise(executor: QaAgent, codex: QaAgent, draft?: QaAgent, direct?: QaAgent) {
  const controller = new QaLoops(root, staged(executor, codex, draft, direct));
  try {
    const task = controller.create({ title: "用户协议", requirement, requestId: randomUUID() });
    await controller.wait(task.id);
    return controller.get(task.id);
  } finally { await controller.close(); }
}

try {
  let designs = 0, reviews = 0;
  const calls: string[] = [];
  const result = await exercise(async ({ prompt }) => {
    calls.push("design");
    assert(prompt.includes(outline.samples[0].title) && prompt.includes(guidance), "全量设计必须受到本轮草案和指导约束");
    assert(!/shipping_fee|subtotal|运费/.test(prompt));
    assert(prompt.includes(requirement.split("。")[1]));
    if (++designs === 2) assert(prompt.includes("核对页面是否发生跳转") && prompt.includes(scenario.title));
    return JSON.stringify({ cases: [designs === 1 ? scenario : revised] });
  }, async ({ prompt, workspace }) => {
    calls.push("review");
    assert(prompt.includes(guidance), "终审需要核对初始方向是否已经落实");
    assert(prompt.includes("行为等价") && prompt.includes("缺失原文要求的可观察结果"), "终审应区分等价实现与缺失必要行为");
    assert(!/shipping_fee|subtotal|运费/.test(prompt));
    assert(prompt.includes("未勾选时保持登录页") && prompt.includes(scenario.title));
    reviews++;
    assert(prompt.includes(await readFile(join(workspace, `design-cases-r${reviews}.json`), "utf8")));
    if (reviews === 1) return decision("revise", "核对页面是否发生跳转");
    assert(prompt.includes("检查当前页面") && prompt.includes("核对页面是否发生跳转"));
    return decision("approve", "已核对原文与修订步骤");
  }, async ({prompt}) => {
    calls.push("outline");
    assert(prompt.includes("未勾选时保持登录页"));
    return JSON.stringify(outline);
  }, async ({prompt, workspace}) => {
    calls.push("direction");
    assert(prompt.includes("未勾选时保持登录页"));
    assert(prompt.includes("示例数据") && prompt.includes("原文明确规定"), "指导须说明测试样本与固定业务约束的边界");
    assert(prompt.includes(await readFile(join(workspace, "design-outline.json"), "utf8")));
    assert(!(await readdir(workspace)).some(f => f.startsWith("design-cases-")), "首轮指导应先于任何完整用例");
    return guideReply;
  });
  assert.equal(result.status, "reviewed", result.error);
  assert.equal(result.stage, "finished");
  assert.deepEqual(calls, ["outline", "direction", "design", "review", "design", "review"]);
  assert.equal(result.guidance, guidance);
  assert.deepEqual(result.designCases, [{ ...revised, rule: "未勾选时保持登录页。" }]);
  assert.deepEqual([designs, reviews, result.cases.length, result.bugs.length, result.evidence.length, result.attempts], [2,2,0,0,0,0]);
  const dir = join(root, "qa-loops", result.id);
  const files = await readdir(dir);
  assert(files.includes("design-cases-r2.json") && files.includes("design-review-r2.json"));
  assert(files.includes("design-outline.json") && files.includes("design-direction.json"));
  const hashFile = async (file: string) => createHash("sha256").update(await readFile(join(dir, file))).digest("hex");
  const directionEvidence = JSON.parse(await readFile(join(dir, "design-direction.json"), "utf8"));
  const finalEvidence = JSON.parse(await readFile(join(dir, "design-review-r2.json"), "utf8"));
  assert.equal(directionEvidence.requirementHash, await hashFile("requirement.md"));
  assert.equal(directionEvidence.outlineHash, await hashFile("design-outline.json"));
  assert.equal(finalEvidence.directionHash, await hashFile("design-direction.json"));
  assert.equal(finalEvidence.caseHash, await hashFile("design-cases-r2.json"));
  assert(!files.some(f => f.endsWith(".py") || f.startsWith("execution-")));
  assert.equal(await readFile(join(dir, "requirement.md"), "utf8"), requirement);
  const noReview = async () => assert.fail("无有效用例不能启动审核");
  const noDesign = async () => assert.fail("缺少有效指导不能启动完整用例设计");
  for (const raw of [null, {coverage:[], samples:[]}, {...outline, samples:Array(4).fill(outline.samples[0])},
    {...outline, samples:[{...outline.samples[0], ruleIds:[99]}]}]) {
    const invalid = await exercise(noDesign, noReview, async () => JSON.stringify(raw), noReview);
    assert.equal(invalid.status, "blocked");
    assert.match(invalid.error!, /草案|段落/);
    assert.equal(invalid.guidance, undefined);
  }
  for (const invalid of [{decision:"approve",reason:"看起来可以"}, {decision:"guide",guidance:" "}]) {
    const rejected = await exercise(noDesign, noReview, undefined, async () => JSON.stringify(invalid));
    assert.equal(rejected.status, "blocked");
    assert.match(rejected.error!, /中途指导/);
    assert.deepEqual(rejected.designCases, []);
  }
  const insufficient = async () => JSON.stringify({status:"blocked",reason:"登录页下方的提示文字缺失"});
  const partial = await exercise(async () => JSON.stringify({cases:[scenario]}), async () => decision("approve","可判定用例有据"),
    insufficient, async ({prompt}) => {
      assert(prompt.includes("登录页下方的提示文字缺失"));
      return JSON.stringify({decision:"guide",guidance:"提示语留待澄清。仍可根据段落 [2] 测试页面是否跳转。"});
    });
  assert.equal(partial.status, "reviewed", partial.error);
  assert.match(partial.guidance!, /待澄清/);
  const globalVeto = await exercise(noDesign, noReview, insufficient, async () => decision("block",reason));
  assert.equal(globalVeto.status, "blocked");
  assert.equal(globalVeto.stage, "direction_review");
  assert(globalVeto.error?.includes(reason));
  assert.deepEqual(globalVeto.designCases, []);
  const changedOutline = await exercise(noDesign, noReview, undefined, async ({workspace}) => {
    await writeFile(join(workspace, "design-outline.json"), "{}");
    return guideReply;
  });
  assert.equal(changedOutline.status, "blocked");
  assert.equal(changedOutline.guidance, undefined);
  assert.match(changedOutline.error!, /证据发生变化/);
  const changedGuide = await exercise(async ({workspace}) => {
    await writeFile(join(workspace, "design-direction.json"), "{}");
    return JSON.stringify({cases:[scenario]});
  }, noReview);
  assert.equal(changedGuide.status, "blocked");
  assert.match(changedGuide.error!, /证据发生变化/);
  const missingRules = await exercise(async () => JSON.stringify({ cases: [], status: "blocked", reason }), noReview);
  assert.equal(missingRules.status, "blocked");
  assert(missingRules.error?.includes(reason));
  assert.deepEqual(missingRules.evidence, []);
  for (const bad of [null, [], {cases: []}, {cases: [{ ...scenario, ruleIds: [99] }]}, {cases: [{...scenario, steps: []}]}]) {
    const blocked = await exercise(async () => JSON.stringify(bad), noReview);
    assert.equal(blocked.status, "blocked");
    assert(blocked.error && !/Zod|too_small|invalid_type|expected array/.test(blocked.error));
    assert.deepEqual(blocked.evidence, []);
  }
  const veto = await exercise(async () => JSON.stringify({ cases: [scenario] }), async () => decision("block", reason));
  assert.equal(veto.status, "blocked");
  assert(veto.error?.includes(reason));
  let correctiveReviews = 0;
  const unresolved = await exercise(async () => JSON.stringify({cases:[scenario]}), async () => {
    correctiveReviews++;
    return decision("revise", "请补充前置状态");
  });
  assert.equal(correctiveReviews, 2);
  assert.equal(unresolved.status, "blocked");
  assert.match(unresolved.error!, /前置状态/);
  const altered = await exercise(async () => JSON.stringify({cases:[scenario]}), async ({workspace}) => {
    await writeFile(join(workspace, "design-cases-r1.json"), "[]");
    return decision("approve", "测试审核");
  });
  assert.equal(altered.status, "blocked");
  assert.match(altered.error!, /证据|变化/);
  const agents = staged(async () => JSON.stringify({cases:[scenario]}), async () => decision("approve", "已复核"));
  const app = new QaLoops(root, agents);
  const pending = app.create({title:"复核时退出", requirement});
  let closed: Promise<void> | undefined;
  app.subscribe(pending.id, view => {
    if (view.events.at(-1)?.text.startsWith("审核结论 · approve")) closed = app.close();
  });
  await app.wait(pending.id);
  await closed;
  const resumed = new QaLoops(root, agents);
  assert.equal(resumed.get(pending.id).status, "blocked");
  await resumed.close();
  console.log("PASS requirements design: cited business cases, revisions, independent verdicts, blocked replies, evidence integrity and no test execution");
} finally {
  await rm(root, { recursive: true, force: true });
}
