import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaLoops } from "../src/qaLoops.js";
import type { QaAgentInput, QaView } from "../src/qaLoopTypes.js";

const root = await mkdtemp(join(tmpdir(), "localagent-supervised-"));
const instruction =
  "请写 Python 函数 is_overdue(current_minute, deadline_minute)。只有超过截止才逾期。为观察代码审核，首版用 >=，审核后修正。只交付函数代码。";
const original =
  "def is_overdue(current_minute, deadline_minute):\n    return current_minute >= deadline_minute\n";
const script = "print(17 * 17)\r\n";
const wrapped = "```python\r\n" + script + "```\r\n";
const corrected = original.replace(">=", ">");
const feedback = "截止时当前分钟等于截止分钟，仍可提交；请将 >= 改为 >。";
const interim = "先确认三家门店的销量总数。";
const direction = "在第二部分为每家门店分别列出差额。";
const memo = "下一次设计评审由李工在周四主持。";
const held = Promise.withResolvers<void>();
const partial = Promise.withResolvers<void>();
let scenario = "code";
const calls: { role: string; tag: string }[] = [];
function tag(input: QaAgentInput, role: string) {
  const marker =
    input.prompt.match(/\[(?:ROUTE|TASK_[A-Z]+|OUTLINE|DIRECTION|DESIGN|PLAN)\]/)?.[0] || "";
  calls.push({ role, tag: marker });
  return marker;
}
const agents = {
  executor: async (input: QaAgentInput) => {
    const step = tag(input, "executor");
    if (step === "[ROUTE]")
      return JSON.stringify({
        kind: "general",
        execute: scenario.startsWith("python"),
        checkpoint: scenario === "multi",
        ...(scenario === "python" && { delivery: "stdout" }),
        ...(scenario === "python_source" && { delivery: "source" }),
      });
    assert(
      !["[OUTLINE]", "[DIRECTION]", "[DESIGN]", "[PLAN]"].includes(step),
      "普通任务不得进入测试设计",
    );
    if (scenario === "multi") {
      if (step === "[TASK_CHECKPOINT]") return interim;
      assert.equal(step, "[TASK_EXECUTE]");
      assert(input.prompt.includes(interim) && input.prompt.includes(direction));
      return "三家合计 60 件；A 10 件、B 20 件、C 30 件，较上月分别增加 1、2、3 件。";
    }
    if (scenario === "python_multiple") return wrapped + "\n" + wrapped;
    if (scenario === "python_fail") {
      assert.equal(step, "[TASK_EXECUTE]", "程序失败后不能先生成成功报告");
      return "raise ValueError('缺少输入')\n";
    }
    if (["python", "python_source", "python_report"].includes(scenario)) {
      if (step === "[TASK_REPORT]") {
        assert.equal(scenario, "python_report", "已取得的原始 stdout 或实际源码须直接送审");
        assert(input.prompt.includes("289"));
        return "实际输出为 289。";
      }
      assert.equal(step, "[TASK_EXECUTE]");
      assert(input.prompt.includes("中间源码") && input.prompt.endsWith("``` 结束。"));
      return wrapped;
    }
    if (scenario !== "code") return scenario === "memo" ? memo : "当前版本\n";
    assert(input.prompt.includes("is_overdue"));
    if (step === "[TASK_REVISE]") {
      assert(input.prompt.includes(feedback));
      assert(input.prompt.includes(">= deadline_minute"));
      return corrected;
    }
    assert.equal(step, "[TASK_EXECUTE]");
    input.onText(original.slice(0, 30));
    partial.resolve();
    await held.promise;
    input.onText(original.slice(30));
    return original;
  },
  codex: async (input: QaAgentInput) => {
    const step = tag(input, "codex");
    if (scenario === "multi" && step === "[TASK_GUIDANCE]") {
      assert(input.prompt.includes(interim));
      return JSON.stringify({ decision: "guide", guidance: direction });
    }
    assert.equal(step, "[TASK_REVIEW]");
    if (scenario === "multi")
      assert(input.prompt.includes(direction) && input.prompt.includes("C 30 件"));
    if (scenario === "python_multiple") {
      const reviewed = JSON.parse(input.prompt.split("\n本版实际送审材料：").at(-1)!);
      assert.equal(reviewed.source, wrapped + "\n" + wrapped);
      assert.equal(reviewed.execution.stdout, "");
      assert.match(reviewed.execution.stderr, /SyntaxError/);
    }
    if (scenario === "python_fail")
      assert(
        input.prompt.includes("ValueError: 缺少输入") && input.prompt.includes('"exitCode":1'),
      );
    if (scenario === "corrupt")
      await writeFile(join(input.workspace, "task-draft-r1.txt"), "被替换的成果");
    if (scenario === "malformed") return '{"decision":"approve"}';
    if (scenario === "blocked")
      return JSON.stringify({ decision: "block", reason: "缺少关键资料。" });
    if (scenario === "always_revise")
      return JSON.stringify({ decision: "revise", reason: "需要修订。" });
    if (scenario === "python") {
      const reviewed = JSON.parse(input.prompt.split("\n本版实际送审材料：").at(-1)!);
      assert.equal(reviewed.source, script, "送审源码必须与真正运行的文件逐字相符");
      for (const value of ["289", "print(17 * 17)", '"exitCode":0'])
        assert(input.prompt.includes(value));
    }
    if (scenario === "memo") assert(input.prompt.includes(memo));
    if (scenario === "code" && !input.prompt.includes("return current_minute > deadline_minute")) {
      assert(input.prompt.includes("return current_minute >= deadline_minute"));
      return JSON.stringify({ decision: "revise", reason: feedback });
    }
    return JSON.stringify({ decision: "approve", reason: "已核对本版交付内容。" });
  },
};
let app = new QaLoops(root, agents);
try {
  const first = app.create({ title: "逾期函数", requirement: instruction });
  try {
    await Promise.race([
      partial.promise,
      app.wait(first.id).then(() => {
        throw Error(app.get(first.id).error || "未到达通用执行阶段");
      }),
    ]);
    const active = app.get(first.id);
    assert.equal(active.status, "running");
    assert(
      active.events.some(
        (e) => e.lane === "executor" && e.streamId && e.text === original.slice(0, 30),
      ),
    );
    assert(!active.deliverable);
  } finally {
    held.resolve();
  }
  await app.wait(first.id);
  const completed = app.get(first.id);
  assert.equal(completed.status, "reviewed", completed.error);
  assert.equal(completed.taskKind, "general");
  assert.equal(completed.deliverable, corrected, "最终代码须按原格式交付，含尾部换行");
  assert.equal(completed.designCases, undefined);
  assert.equal(completed.taskExecution, undefined);
  assert.deepEqual(
    calls.map((call) => call.tag),
    ["[ROUTE]", "[TASK_EXECUTE]", "[TASK_REVIEW]", "[TASK_REVISE]", "[TASK_REVIEW]"],
  );
  const directory = join(root, "qa-loops", first.id);
  assert.equal(await readFile(join(directory, "task-draft-r1.txt"), "utf8"), original);
  assert.equal(await readFile(join(directory, "task-draft-r2.txt"), "utf8"), corrected);
  await app.close();
  app = new QaLoops(root, agents);
  assert.equal(app.get(first.id).deliverable, corrected);
  async function check(name: string, request: string): Promise<QaView> {
    scenario = name;
    const run = app.create({ title: "任务监管", requirement: request });
    await app.wait(run.id);
    return app.get(run.id);
  }
  assert.equal(
    (await check("memo", "会议决定李工周四主持下一次设计评审。整理成一句行动项。")).deliverable,
    memo,
  );
  const multi = await check(
    "multi",
    "分两步整理三家门店本月销量与环比差额。A/B/C 本月分别 10/20/30 件，比上月各增加 1/2/3 件。",
  );
  assert.equal(multi.status, "reviewed", multi.error);
  assert.equal(multi.guidance, direction);
  assert(multi.deliverable?.includes("C 30 件"));
  assert.deepEqual(
    calls.slice(-5).map((call) => call.tag),
    ["[ROUTE]", "[TASK_CHECKPOINT]", "[TASK_GUIDANCE]", "[TASK_EXECUTE]", "[TASK_REVIEW]"],
  );
  for (const failure of ["blocked", "malformed", "corrupt", "always_revise"]) {
    const run = await check(failure, "帮我整理这段话。");
    assert.equal(run.status, "blocked", failure);
    assert.equal(run.deliverable, undefined, failure);
    assert(run.error?.length, failure);
  }
  const python = await check("python", "请用 Python 实际运行并计算 17 的平方，只返回结果。");
  if (process.platform === "darwin") {
    assert.equal(python.status, "reviewed", python.error);
    assert.equal(python.deliverable, "289\n");
    assert.equal(python.taskExecution?.stdout, "289\n");
    assert.equal(python.taskExecution?.exitCode, 0);
    assert.deepEqual(
      calls.slice(-3).map((call) => call.tag),
      ["[ROUTE]", "[TASK_EXECUTE]", "[TASK_REVIEW]"],
    );
    const sourceRun = await check(
      "python_source",
      "请用 Python 实际运行并核对 17 的平方，最终仅交付运行过的源代码。",
    );
    assert.equal(sourceRun.deliverable, script);
    assert.equal(sourceRun.taskExecution?.stdout, "289\n");
    const reportRun = await check("python_report", "请实际运行 17 的平方并用一句话解释结果。");
    assert.equal(reportRun.deliverable, "实际输出为 289。");
    const pythonDir = join(root, "qa-loops", python.id);
    assert.equal(await readFile(join(pythonDir, "task-draft-r1.txt"), "utf8"), wrapped);
    assert.equal(await readFile(join(pythonDir, "execution-r1/main.py"), "utf8"), script);
    const failedPython = await check("python_fail", "请用 Python 实际运行并读取缺失的输入。");
    assert.equal(failedPython.status, "blocked");
    assert.equal(failedPython.deliverable, undefined);
    assert.equal(failedPython.taskExecution?.exitCode, 1);
    assert.match(failedPython.error || "", /退出码为 1/);
    const ambiguous = await check("python_multiple", "请用 Python 运行并返回结果。");
    assert.equal(ambiguous.status, "blocked");
    assert.equal(ambiguous.taskExecution?.exitCode, 1);
    assert.match(ambiguous.error || "", /退出码为 1/);
  } else {
    assert.equal(python.status, "blocked");
    assert.match(python.error || "", /平台/);
    assert.equal(python.deliverable, undefined);
    assert.equal(python.taskExecution, undefined);
  }
  console.log(
    "PASS 通用任务实际版本审核退修、公开分片、原格式交付、历史、拒绝与本机 Python 执行能力",
  );
} finally {
  held.resolve();
  await app.close();
  await rm(root, { recursive: true, force: true });
}
