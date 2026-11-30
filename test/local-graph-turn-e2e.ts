import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { newGraphTurn, runLocalGraphTurn } from "../src/localGraphEngine.js";
import type { GraphRunOptions, GraphTurnState } from "../src/localGraphTypes.js";

const workspace = await mkdtemp(join(tmpdir(), "localagent-graph-turn-"));
const file = join(workspace, "rule.txt");
try {
  const options: GraphRunOptions = {
    workspace,
    signal: new AbortController().signal,
    model: async ({ messages, tools }) => {
      assert(tools.some((tool) => tool.name === "Write"));
      if (messages.at(-1)?.role === "tool") return { text: "已处理", calls: [] };
      return {
        text: "",
        calls: [{ id: "write-1", name: "Write", args: { file_path: file, content: "正确规则" } }],
      };
    },
  };
  const start = () => newGraphTurn(crypto.randomUUID(), [{ role: "user", text: "更新文件规则" }]);
  const wait = async () => {
    const state = await runLocalGraphTurn(start(), options);
    assert.equal(state.phase, "waiting");
    assert(state.pending?.permission);
    return JSON.parse(JSON.stringify(state)) as GraphTurnState;
  };
  const decide = (state: GraphTurnState, kind: string) => {
    const p = state.pending!.permission!;
    return runLocalGraphTurn(state, options, {
      requestId: p.requestId,
      optionId: p.options.find((o) => o.kind === kind)!.optionId,
    });
  };
  let state = await wait();
  await assert.rejects(
    runLocalGraphTurn(state, options, { requestId: "stale", optionId: "allow" }),
  );
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await decide(state, "rejectOnce");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  state = await wait();
  await writeFile(file, "并行更新");
  const conflict = await decide(state, "allowOnce");
  assert.match(conflict.messages.find((m) => m.role === "tool")!.text, /变化|版本/);
  assert.equal(await readFile(file, "utf8"), "并行更新");
  state = await wait();
  const done = await decide(state, "allowOnce");
  assert.equal(done.phase, "done");
  assert.equal(await readFile(file, "utf8"), "正确规则");
  const check = { content: "核对结果", status: "in_progress", priority: "high" };
  const todo = await runLocalGraphTurn(start(), {
    ...options,
    model: async ({ messages }) =>
      messages.at(-1)?.role === "tool"
        ? { text: "已列入待办", calls: [] }
        : { text: "", calls: [{ id: "todo-1", name: "TodoWrite", args: { todos: [check] } }] },
  });
  const continued = newGraphTurn(crypto.randomUUID(), [
    ...todo.messages,
    { role: "user", text: "现有待办有哪些？" },
  ]);
  const readBack = await runLocalGraphTurn(continued, {
    ...options,
    model: async ({ messages }) => {
      if (messages.at(-1)?.callId === "todo-2") return { text: messages.at(-1)!.text, calls: [] };
      return { text: "", calls: [{ id: "todo-2", name: "TodoRead", args: {} }] };
    },
  });
  assert.deepEqual(JSON.parse(readBack.messages.at(-1)!.text).todos, [check]);
  const asking: GraphRunOptions = {
    ...options,
    model: async ({ messages }) => {
      if (messages.at(-1)?.role === "tool") return { text: messages.at(-1)!.text, calls: [] };
      return {
        text: "",
        calls: [
          {
            id: "ask",
            name: "AskUserQuestion",
            args: {
              questions: [
                {
                  header: "顺序",
                  question: "应如何排序？",
                  options: [
                    { label: "升序", description: "最小值优先" },
                    { label: "降序", description: "最大值优先" },
                  ],
                },
              ],
            },
          },
        ],
      };
    },
  };
  const q = await runLocalGraphTurn(start(), asking);
  const p = q.pending!.permission!;
  assert.deepEqual(
    p.options.map((o) => o.name),
    ["升序", "降序"],
  );
  const answered = await runLocalGraphTurn(JSON.parse(JSON.stringify(q)), asking, {
    requestId: p.requestId,
    optionId: "降序",
  });
  assert.equal(JSON.parse(answered.messages.at(-1)!.text).answers["应如何排序？"], "降序");

  const draftFile = join(workspace, "second.txt");
  const reviewEvents: string[] = [];
  const supervised: GraphRunOptions = {
    ...options,
    model: async ({ messages }) => {
      const latest = messages.at(-1)!;
      if (latest.role === "tool" && latest.text.includes("localagent-draft://")) {
        const uri = latest.text.match(/localagent-draft:\/\/[a-f0-9-]+/)![0];
        return {
          text: "",
          calls: [
            {
              id: "edit",
              name: "Edit",
              args: { file_path: uri, edits: [{ old_string: "设为 >= ", new_string: "设为 > " }] },
            },
          ],
        };
      }
      if (latest.role === "tool") return { text: "已保存", calls: [] };
      return {
        text: "",
        calls: [
          {
            id: "initial",
            name: "Write",
            args: { file_path: draftFile, content: "设为 >= 截止时间\n保留这行" },
          },
        ],
      };
    },
    review: async (step) => {
      reviewEvents.push(step.phase + " " + (step.toolName || "final"));
      const revise = step.phase === "before" && JSON.stringify(step.input).includes(">=");
      return { decision: revise ? "revise" : "allow", reason: revise ? "修正边界" : "通过" };
    },
  };
  let reviewed = await runLocalGraphTurn(start(), supervised);
  for (let i = 0; i < 2; i++) {
    assert.equal(reviewed.pending?.permission?.toolCall.kind, "Write");
    await assert.rejects(readFile(draftFile), { code: "ENOENT" });
    reviewed = await runLocalGraphTurn(reviewed, supervised, {
      requestId: reviewed.pending!.permission!.requestId,
      optionId: "allow",
    });
  }
  assert.equal(reviewed.phase, "done");
  assert.equal(await readFile(draftFile, "utf8"), "设为 > 截止时间\n保留这行");
  assert.deepEqual(reviewEvents, ["before Write", "before Write", "after Write", "final final"]);
  const output: string[] = [];
  const textCorrection: GraphRunOptions = {
    ...options,
    onText: (_, part) => output.push(part),
    model: async ({ messages, onText }) => {
      const v = messages.at(-1)!.internal ? "正确最终结论" : "错误草稿";
      onText(v);
      return { text: v, calls: [] };
    },
    review: async (step) => ({
      decision: step.output === "错误草稿" ? "revise" : "allow",
      reason: "纠正结果",
    }),
  };
  assert.equal((await runLocalGraphTurn(start(), textCorrection)).phase, "done");
  assert.deepEqual(output, ["正确最终结论"]);

  const large = "开始记录\n" + "证据输出".repeat(16000) + "\n结束标记";
  await writeFile(join(workspace, "large.txt"), large);
  const budgeted: GraphRunOptions = {
    ...options,
    contextWindow: 8192,
    model: async ({ messages }) => {
      const latest = messages.at(-1)!;
      if (latest.role === "tool") {
        assert.match(latest.text, /已截短/);
        assert.match(latest.text, /结束标记/);
        assert(latest.text.length < large.length);
        return { text: "已核对", calls: [] };
      }
      return { text: "", calls: [{ name: "Read", id: "long", args: { file_path: "large.txt" } }] };
    },
  };
  const bounded = await runLocalGraphTurn(start(), budgeted);
  assert.equal(bounded.messages.find((m) => m.callId === "long")?.text, large);
  const stop = new AbortController();
  const running = Promise.withResolvers<void>();
  const shell: GraphRunOptions = {
    ...options,
    signal: stop.signal,
    model: async () => ({
      text: "",
      calls: [
        {
          id: "shell",
          name: "Bash",
          args: { command: "printf running > started.txt && sleep 0.8 && touch late.txt" },
        },
      ],
    }),
    onTool: (t) => {
      if (t.status === "in_progress") running.resolve();
    },
  };
  const pending = await runLocalGraphTurn(start(), shell);
  const shellRun = runLocalGraphTurn(pending, shell, {
    requestId: pending.pending!.permission!.requestId,
    optionId: "allow",
  });
  await running.promise;
  const deadline = Date.now() + 3000;
  while (!(await readFile(join(workspace, "started.txt"), "utf8").catch(() => null))) {
    assert(Date.now() < deadline, "预先核对正在运行的真实 Bash 进程");
    await delay(10);
  }
  stop.abort();
  await assert.rejects(shellRun);
  await delay(1000);
  await assert.rejects(readFile(join(workspace, "late.txt")), { code: "ENOENT" });
  console.log(
    "PASS LangGraph 实际工具、序列化审批恢复、陈旧审批及版本、跨轮待办、单题选项、监督局部修订、工具上下文预算、正在运行的 Bash 取消",
  );
} finally {
  await rm(workspace, { recursive: true, force: true });
}
