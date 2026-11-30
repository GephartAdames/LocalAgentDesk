import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newGraphTurn, runLocalGraphTurn } from "../src/localGraphEngine.js";
import type { GraphModel, GraphModelReply, GraphRunOptions } from "../src/localGraphTypes.js";
import type { FrontendTool } from "../src/contract.js";

const workspace = await mkdtemp(join(tmpdir(), "localagent-explore-"));
const sentinel = randomUUID();
const childTask = "核对库存配置值";
const parentPrivate = "另一个上下文中的信息" + randomUUID();
const delegate = {
  id: "outer",
  name: "Agent",
  args: { subagent_type: "Explore", description: "查库存", prompt: childTask },
};
const read = { id: "read", name: "Read", args: { file_path: "inventory.txt" } };
const events: FrontendTool[] = [],
  reviews: string[] = [];
const finish = (text: string): GraphModelReply => ({ text, calls: [] });
const turn = () =>
  newGraphTurn(randomUUID(), [
    { role: "user", text: parentPrivate },
    { role: "assistant", text: "另一次答复" },
    { role: "user", text: "委派只读检索，审阅回执" },
  ]);
async function exercise(
  child: GraphModel,
  extra: Partial<GraphRunOptions> = {},
  args = delegate.args,
) {
  return runLocalGraphTurn(turn(), {
    workspace,
    signal: new AbortController().signal,
    onTool: (event) => events.push(event),
    model: async (request) => {
      if (!request.tools.some((t) => t.name === "Agent")) {
        assert.deepEqual(request.tools.map((t) => t.name).sort(), ["Glob", "Grep", "Read"]);
        assert(!JSON.stringify(request.messages).includes(parentPrivate));
        assert(
          request.messages.some(
            (m) => m.role === "system" && m.text.includes("检索遵守根目录指引"),
          ),
        );
        assert(request.messages.some((m) => m.role === "user" && m.text === childTask));
        return child(request);
      }
      const last = request.messages.at(-1)!;
      return last.role === "tool"
        ? finish(last.text)
        : { text: "", calls: [{ ...delegate, args }] };
    },
    ...extra,
  });
}
try {
  await writeFile(join(workspace, "AGENTS.md"), "检索遵守根目录指引");
  await writeFile(join(workspace, "inventory.txt"), sentinel);
  const query: GraphModel = async ({ messages }) =>
    messages.at(-1)?.role === "tool"
      ? finish("本机查得 " + messages.at(-1)!.text)
      : { text: "", calls: [read] };
  const done = await exercise(query, {
    review: async (step) => {
      reviews.push((step.toolName ?? "final") + "/" + step.phase);
      if (step.toolName === "Explore · Read") {
        assert.deepEqual(step.input, {
          parentTool: "Agent",
          parentCallId: delegate.id,
          subagentType: "Explore",
          delegatedTask: childTask,
          arguments: read.args,
        });
      }
      return { decision: "allow", reason: "范围内" };
    },
  });
  assert.equal(done.phase, "done");
  const result = JSON.parse(done.messages.at(-1)!.text);
  assert(result.summary.includes(sentinel));
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].tool, "Read");
  assert.equal(result.observations[0].status, "completed");
  const childEvent = events.find((e) => e.kind === "Read" && e.status === "completed");
  assert(childEvent && childEvent.content === sentinel && childEvent.toolCallId !== read.id);
  assert.deepEqual(reviews, [
    "Agent/before",
    "Explore · Read/before",
    "Explore · Read/after",
    "Agent/after",
    "final/final",
  ]);

  const search = await exercise(async ({ messages }) => {
    if (messages.at(-1)?.role === "tool") return finish(messages.at(-1)!.text);
    return {
      text: "",
      calls: [
        { id: "find", name: "Glob", args: { pattern: "*.txt" } },
        {
          id: "search",
          name: "Grep",
          args: { pattern: sentinel, path: "inventory.txt", output_mode: "content" },
        },
      ],
    };
  });
  const matches = JSON.parse(search.messages.at(-1)!.text);
  assert.deepEqual(
    matches.observations.map((o: { tool: string }) => o.tool),
    ["Glob", "Grep"],
  );
  assert.equal(matches.observations[0].excerpt, "inventory.txt");
  assert(matches.observations[1].excerpt.includes(sentinel));

  const elsewhere = await exercise(async ({ messages }) =>
    messages.at(-1)?.role === "tool"
      ? finish("没读到")
      : { text: "", calls: [{ ...read, args: { file_path: "../outside.txt" } }] },
  );
  assert.match(elsewhere.messages.at(-1)!.text, /实际.*回执/);
  assert(
    events.some(
      (t) => t.kind === "Read" && t.status === "failed" && String(t.content).includes("工作区之外"),
    ),
  );

  const overBudget = await exercise(async () => ({
    text: "",
    calls: Array.from({ length: 13 }, (_, i) => ({ ...read, id: "many-" + i })),
  }));
  assert.match(overBudget.messages.at(-1)!.text, /十二次/);
  let delegates = 0,
    children = 0;
  const burst = await runLocalGraphTurn(turn(), {
    workspace,
    signal: new AbortController().signal,
    model: async (request) => {
      if (request.tools.some((t) => t.name === "Agent")) {
        if (++delegates > 5) return finish(request.messages.at(-1)!.text);
        return { text: "", calls: [{ ...delegate, id: "d" + delegates }] };
      }
      if (request.messages.at(-1)?.role !== "tool") children++;
      return query(request);
    },
  });
  assert.equal(children, 4);
  assert.match(burst.messages.at(-1)!.text, /四次/);

  const selfReport = await exercise(async () => finish("声称已经读到"));
  assert.match(selfReport.messages.at(-1)!.text, /实际.*回执/);
  for (const forbidden of [
    { ...read, name: "Write", args: { file_path: "inventory.txt", content: "bad" } },
    { ...read, name: "Bash", args: { command: "pwd" } },
    { ...delegate, id: "nested" },
    { ...read, args: { file_path: "diagram.png" } },
  ]) {
    const rejected = await exercise(async () => ({ text: "", calls: [forbidden] }));
    assert.match(rejected.messages.at(-1)!.text, /Explore.*只读文本/);
  }
  assert.equal(await readFile(join(workspace, "inventory.txt"), "utf8"), sentinel);
  const otherType = await exercise(
    query,
    {},
    { ...delegate.args, subagent_type: "general-purpose" },
  );
  assert.match(otherType.messages.at(-1)!.text, /同步只读 Explore/);
  await assert.rejects(
    exercise(query, {
      review: async (step) =>
        step.toolName === "Explore · Read"
          ? { decision: "block", reason: "暂停检索" }
          : { decision: "allow", reason: "可继续" },
    }),
    /暂停检索/,
  );
  const controller = new AbortController();
  await assert.rejects(
    exercise(
      async ({ signal }) => {
        controller.abort(new Error("停止父会话"));
        signal.throwIfAborted();
        return finish("不应结束");
      },
      { signal: controller.signal },
    ),
    /停止父会话/,
  );
  let rounds = 0;
  const exhausted = await exercise(async () => ({
    text: "",
    calls: [{ ...read, id: "q" + ++rounds }],
  }));
  assert.equal(rounds, 6);
  assert.match(exhausted.messages.at(-1)!.text, /预算/);
  console.log(
    "PASS native Explore delegation, independent context, scoped verified receipts, inherited supervision, read-only enforcement, cancellation and inference budget",
  );
} finally {
  await rm(workspace, { recursive: true, force: true });
}
