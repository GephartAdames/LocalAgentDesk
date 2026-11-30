import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { workspaceInstructions } from "./localGraphInstructions.js";
import { boundedGraphMessages } from "./localGraphContext.js";
import { isGraphImage } from "./localGraphImages.js";
import type {
  GraphMessage,
  GraphRunOptions,
  GraphToolCall,
  GraphTurnState,
} from "./localGraphTypes.js";

const allowed = new Set(["Read", "Glob", "Grep"]);
const system: GraphMessage = {
  role: "system",
  text: "你是本机 Explore 只读子代理。根据独立委派在本工作区使用 Read、Glob 或 Grep 核查文本，引用实际工具返回的路径与内容，说明局限。遵守适用的项目规则。",
};

type ChildRunner = (messages: GraphMessage[], options: GraphRunOptions) => Promise<GraphTurnState>;

/** A review failure in a delegated operation must stop the supervised parent turn too. */
export class ExploreSupervisionStop extends Error {}

export async function exploreWorkspace(
  call: GraphToolCall,
  turn: GraphTurnState,
  parent: GraphRunOptions,
  run: ChildRunner,
): Promise<string> {
  const start = turn.messages.findLastIndex((m) => m.role === "user" && !m.internal);
  // Count completed delegations, including failures. A resumed parent keeps the same budget.
  const completed = new Set(
    turn.messages
      .slice(start)
      .filter((m) => m.role === "tool")
      .map((m) => m.callId),
  );
  const prior = turn.messages
    .slice(start)
    .flatMap((m) => m.calls ?? [])
    .filter((c) => c.name === "Agent" && completed.has(c.id)).length;
  if (prior >= 4) throw new Error("本回合已达到四次 Explore 委派预算。");

  const observations: Array<{
    callId: string;
    tool: string;
    input: unknown;
    status: string;
    sha256: string;
    excerpt: string;
  }> = [];
  const childIds = new Map<string, string>();
  const childId = (id: string) => {
    const saved = childIds.get(id) ?? randomUUID();
    childIds.set(id, saved);
    return saved;
  };
  const signal = AbortSignal.any([parent.signal, AbortSignal.timeout(180_000)]);
  let rounds = 0,
    calls = 0;
  const childOptions: GraphRunOptions = {
    workspace: parent.workspace,
    signal,
    async model(request) {
      if (++rounds > 6) throw new Error("Explore 已达到六步模型推理预算。");
      const tools = request.tools
        .filter((tool) => allowed.has(tool.name))
        .map((tool) =>
          tool.name === "Read"
            ? { ...tool, description: "Read lines of a workspace UTF-8 text file." }
            : tool,
        );
      const reply = await parent.model({
        ...request,
        tools,
        messages: boundedGraphMessages(
          request.messages,
          tools,
          Math.min(parent.contextWindow ?? 16000, 16000),
        ),
      });
      signal.throwIfAborted();
      calls += reply.calls.length;
      if (calls > 12) throw new Error("Explore 已达到十二次只读工具调用预算。");
      for (const child of reply.calls) {
        if (
          !allowed.has(child.name) ||
          (child.name === "Read" && isGraphImage(String(child.args.file_path)))
        )
          throw new Error("Explore 只可使用工作区只读文本工具 Read、Glob、Grep。");
        if (childIds.has(child.id)) throw new Error("Explore 重复使用了工具调用编号。");
      }
      return reply;
    },
    onTool(tool) {
      const id = childId(tool.toolCallId);
      parent.onTool?.({ ...tool, toolCallId: id, title: "Explore · " + tool.title });
      if (tool.status !== "completed" && tool.status !== "failed") return;
      const output = String(tool.content ?? "");
      observations.push({
        callId: id,
        tool: tool.kind ?? tool.title,
        input: tool.rawInput,
        status: tool.status,
        sha256: createHash("sha256").update(output).digest("hex"),
        excerpt: output.slice(0, 1200),
      });
    },
  };
  if (parent.review)
    childOptions.review = async (step) => {
      // The parent reviews the finished Agent result, including the summary and real receipts.
      if (step.phase === "final") return { decision: "allow", reason: "交给父会话核对委派结果。" };
      try {
        const verdict = await parent.review!(
          {
            ...step,
            callId: childId(step.callId),
            toolName: "Explore · " + step.toolName,
            input: {
              parentTool: "Agent",
              parentCallId: call.id,
              subagentType: "Explore",
              delegatedTask: call.args.prompt,
              arguments: step.input,
            },
          },
          signal,
        );
        if (verdict.decision === "block") throw new Error("Codex 已阻止子代理：" + verdict.reason);
        return verdict;
      } catch (err) {
        throw new ExploreSupervisionStop(
          err instanceof Error ? err.message : "子代理监督结果无效。",
        );
      }
    };
  const rules = await workspaceInstructions(
    await realpath(parent.workspace),
    Math.min(parent.contextWindow ?? 16000, 16000),
    false,
  );
  const end = await run(
    [
      { ...system, text: system.text + "\n\n" + rules.text },
      { role: "user", text: String(call.args.prompt) },
    ],
    childOptions,
  );
  if (end.phase !== "done" || !observations.some((o) => o.status === "completed"))
    throw new Error("Explore 没有取得实际只读工具回执。");
  return JSON.stringify({ summary: end.messages.at(-1)?.text ?? "", observations });
}
