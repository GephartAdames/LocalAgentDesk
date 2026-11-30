import { contextLookupSchema } from "./localGraphSessionContext.js";
import { randomUUID } from "node:crypto";
import { Client } from "langsmith/client";
import { RunTree } from "langsmith/run_trees";
import { getCurrentRunTree, withRunTree } from "langsmith/traceable";
import { LangChainTracer } from "@langchain/core/tracers/tracer_langchain";
import { Annotation, StateGraph, START, END } from "@langchain/langgraph";
import { isGraphImage, prepareGraphImage, readGraphImage } from "./localGraphImages.js";
import { exploreWorkspace, ExploreSupervisionStop } from "./localGraphExplore.js";
import { boundedGraphMessages } from "./localGraphContext.js";
import {
  executeGraphTool,
  modeAllowsTool,
  localGraphTools,
  offeredGraphTools,
  prepareTool,
  questionPermission,
} from "./localGraphTools.js";
import type {
  GraphApproval,
  GraphMessage,
  GraphPending,
  GraphRunOptions,
  GraphToolCall,
  GraphTurnState,
  GraphVerdict,
} from "./localGraphTypes.js";

export function newGraphTurn(
  turnId: string,
  messages: GraphMessage[],
  session: Pick<GraphTurnState, "planning" | "todos"> = {},
): GraphTurnState {
  const todos =
    session.todos ?? messages.findLast((m) => m.role === "tool" && m.todos !== undefined)?.todos;
  return {
    turnId,
    messages,
    planning: session.planning === true,
    todos,
    phase: "model",
    rounds: 0,
    remaining: [],
    drafts: [],
  };
}

function receipt(state: GraphTurnState, call: GraphToolCall, text: string): GraphTurnState {
  const messages: GraphMessage[] = [...state.messages, { role: "tool", callId: call.id, text }];
  let queuedImages = state.queuedImages;
  if (!state.remaining.length && queuedImages?.length) {
    messages.push({
      role: "user",
      internal: true,
      text:
        "以下原图从经用户批准的工作区文件读取，依次对应：" +
        JSON.stringify(queuedImages.map((item) => item.file)),
      images: queuedImages.map((item) => item.image),
    });
    queuedImages = undefined;
  }
  return {
    ...state,
    phase: state.remaining.length ? "tools" : "model",
    pending: undefined,
    queuedImages,
    messages,
  };
}
function toolView(options: GraphRunOptions, call: GraphToolCall, status: string, content?: string) {
  options.onTool?.({
    toolCallId: call.id,
    title: call.name,
    kind: call.name,
    status,
    rawInput: call.args,
    content,
  });
}
function needsApproval(p: GraphPending) {
  return (
    p.imageRead?.mode === "original" ||
    p.effective.name === "ExitPlanMode" ||
    p.effective.name === "Write" ||
    p.effective.name === "Edit" ||
    p.effective.name === "Bash"
  );
}
function validApproval(state: GraphTurnState, decision?: GraphApproval) {
  const p = state.pending?.permission;
  if (
    !decision ||
    !p ||
    state.phase !== "waiting" ||
    decision.requestId !== p.requestId ||
    (decision.optionId !== null && !p.options.some((o) => o.optionId === decision.optionId))
  ) {
    throw new Error("审批请求不存在、选项无效或请求已处理。");
  }
}

class LocalOnlyTraceClient extends Client {
  override async createRun(): Promise<void> {}
  override async updateRun(): Promise<void> {}
}
const channels = Annotation.Root({ turn: Annotation<GraphTurnState>() });

/** Each wait returns a serializable continuation. Only a saved approval may resume side effects. */
export async function runLocalGraphTurn(
  initial: GraphTurnState,
  options: GraphRunOptions,
  approval?: GraphApproval,
): Promise<GraphTurnState> {
  const { signal } = options;
  signal.throwIfAborted();
  if (approval) validApproval(initial, approval);
  if (
    initial.queuedImages?.some(
      (item) => !options.supportsImage || item.modelLabel !== options.modelLabel,
    )
  )
    throw Error("此前批准接收原图的模型已变化，请重新选择文件并确认。");
  if ((initial.phase === "waiting" && !approval) || initial.phase === "done") return initial;
  if (initial.phase === "executing")
    throw new Error("上一次工具执行已中断，需要核对实际结果后再继续。");

  async function save(turn: GraphTurnState) {
    signal.throwIfAborted();
    await options.onCheckpoint?.(turn);
    signal.throwIfAborted();
    return { turn };
  }
  function available(turn: GraphTurnState) {
    return options.toolsEnabled === false
      ? []
      : localGraphTools.filter((t) =>
          modeAllowsTool(turn.planning, t.name, !!options.readSessionContext),
        );
  }
  async function infer({ turn }: typeof channels.State) {
    signal.throwIfAborted();
    if (turn.rounds >= 128) throw new Error("本轮已达到 128 次模型步骤，请核对进度后继续。");
    const id = randomUUID();
    let streamed = "";
    const tools = offeredGraphTools(available(turn), options.contextWindow, turn.selectedTool);
    const reply = await options.model({
      messages: boundedGraphMessages(turn.messages, tools, options.contextWindow),
      tools,
      signal,
      onText: (delta) => {
        if (signal.aborted || !delta) return;
        streamed += delta;
        if (!options.review) options.onText?.(id, delta);
      },
    });
    signal.throwIfAborted();
    if (!reply.text.startsWith(streamed)) throw new Error("模型的最终文本与已收到的内容不一致。");
    if (!options.review && reply.text.length > streamed.length)
      options.onText?.(id, reply.text.slice(streamed.length));
    if (!reply.text.trim() && !reply.calls.length) throw new Error("模型未返回文本或工具调用。");
    if (reply.calls.length && options.toolsEnabled === false)
      throw new Error("本次任务只接受文本结果，模型提出了工具操作。");
    if (
      reply.calls.length > 64 ||
      new Set(reply.calls.map((c) => c.id)).size !== reply.calls.length ||
      reply.calls.some((c) => !c.id?.trim() || !c.name?.trim())
    )
      throw new Error("模型返回了无效或重复的工具调用。");
    const message: GraphMessage = {
      id,
      role: "assistant",
      text: reply.text,
      ...(reply.calls.length && { calls: reply.calls }),
    };
    const next: GraphTurnState = {
      ...turn,
      rounds: turn.rounds + 1,
      messages: [...turn.messages, message],
      remaining: reply.calls,
      phase: reply.calls.length ? "tools" : "done",
    };
    if (!reply.calls.length && options.review) {
      const verdict = await options.review({ phase: "final", callId: id, output: reply.text });
      signal.throwIfAborted();
      if (verdict.decision === "block") throw new Error("Codex 已阻止最终答复：" + verdict.reason);
      if (verdict.decision === "revise") {
        message.internal = true;
        next.messages.push({
          role: "user",
          text: "Codex 要求修订：" + verdict.reason,
          internal: true,
        });
        next.phase = "model";
      } else options.onText?.(id, reply.text);
    } else if (options.review && reply.text) options.onText?.(id, reply.text);
    return save(next);
  }

  async function prepare({ turn }: typeof channels.State) {
    const [call, ...remaining] = turn.remaining;
    const next = { ...turn, remaining };
    let pending: GraphPending;
    try {
      // 同批工具可能跨越模式切换；以当前持久状态逐个核对，不能仅依赖模型看到的工具清单。
      if (call!.name === "ToolSearch") {
        const tools = available(turn);
        if (
          !offeredGraphTools(tools, options.contextWindow).some((t) => t.name === "ToolSearch") ||
          Object.keys(call!.args).length !== 1 ||
          !tools.some((t) => t.name === call!.args.name)
        )
          throw new Error("当前会话未开放这项工具。");
        pending = { call: call!, effective: call! };
      } else {
        if (call!.name === "ReadSessionContext" && !options.readSessionContext)
          throw Error("当前任务没有绑定会话历史。");
        if (!modeAllowsTool(turn.planning, call!.name, !!options.readSessionContext))
          throw new Error(
            turn.planning
              ? "只读规划中不能使用 " + call!.name + "。请先提交计划并等待批准。"
              : "当前会话未进入只读规划。",
          );
        pending = await prepareTool(options.workspace, call!, turn.drafts);
      }
      if (
        pending.effective.name === "Read" &&
        isGraphImage(String(pending.effective.args.file_path))
      ) {
        if (
          pending.effective.args.offset !== undefined ||
          pending.effective.args.limit !== undefined
        )
          throw Error("读取原图或图片文字请提供文件名，图片不支持按文件行截取。");
        pending.imageRead = await prepareGraphImage(
          String(pending.effective.args.file_path),
          turn,
          options,
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "工具提案无效。";
      toolView(options, call!, "failed", msg);
      return save(receipt(next, call!, msg));
    }
    toolView(options, pending.call, "pending");
    if (pending.effective.name === "AskUserQuestion") {
      pending.permission = questionPermission(pending.call);
      return save({ ...next, phase: "waiting", pending });
    }
    if (!needsApproval(pending)) return save({ ...next, phase: "tools", pending });
    const image = pending.imageRead;
    const exitPlan = pending.effective.name === "ExitPlanMode";
    pending.permission = {
      requestId: randomUUID(),
      toolCall: {
        title: exitPlan
          ? "批准计划并结束只读规划"
          : image
            ? "向当前会话模型发送原图"
            : pending.effective.name,
        kind: pending.effective.name,
        rawInput: image
          ? { file_path: image.file, model: image.modelLabel, sha256: image.sha256 }
          : pending.effective.args,
        content: exitPlan
          ? String(pending.effective.args.plan)
          : image
            ? "允许把 " +
              image.file +
              " 的原图发送给当前会话模型 " +
              (image.modelLabel ?? "") +
              "？"
            : pending.effective.args,
      },
      options: [
        { optionId: "allow", name: "允许", kind: "allowOnce" },
        { optionId: "deny", name: "拒绝", kind: "rejectOnce" },
      ],
    };
    return save({ ...next, phase: "waiting", pending });
  }
  async function execute({ turn }: typeof channels.State) {
    signal.throwIfAborted();
    const pending = turn.pending!;
    const call = pending.call,
      effective = pending.effective;
    const answer =
      effective.name === "AskUserQuestion" ? (approval?.optionId ?? undefined) : undefined;
    if (
      approval &&
      pending.permission &&
      (approval.optionId === null || (!answer && approval.optionId !== "allow"))
    ) {
      const message =
        approval.optionId === null ? "人工已取消工具请求。" : "人工拒绝了此工具操作。";
      toolView(options, call, "failed", message);
      return save(receipt(turn, call, message));
    }
    const reviewArgs = { callId: call.id, toolName: effective.name, input: effective.args };
    const allowed: GraphVerdict = { decision: "allow", reason: "" };
    const before = (await options.review?.({ ...reviewArgs, phase: "before" })) ?? allowed;
    signal.throwIfAborted();
    if (before.decision !== "allow") {
      let text = "Codex 要求修订：" + before.reason;
      let drafts = turn.drafts;
      if (before.decision === "revise" && effective.name === "Write" && pending.baseline) {
        const uri = "localagent-draft://" + randomUUID();
        drafts = [
          ...drafts.filter((d) => d.baseline.file !== pending.baseline!.file),
          {
            uri,
            target: String(effective.args.file_path),
            content: String(effective.args.content),
            baseline: pending.baseline,
          },
        ];
        text += "\n请使用 Edit 对当前草稿 " + uri + " 提交局部替换，可在 edits 中提交多处修改。";
      }
      toolView(options, call, "failed", text);
      if (before.decision === "block") throw new Error("Codex 已阻止工具操作：" + before.reason);
      return save(receipt({ ...turn, drafts }, call, text));
    }
    // 持久化先于副作用；崩溃后不能将“可能已写入”误作待审批重新执行。
    await save({ ...turn, phase: "executing", pending: { ...pending, permission: undefined } });
    toolView(options, call, "in_progress");
    let text: string, success: boolean;
    let queuedImages = turn.queuedImages;
    const planChange = effective.name === "EnterPlanMode" || effective.name === "ExitPlanMode";
    try {
      if (effective.name === "ToolSearch") {
        text = "下一步可调用 " + String(effective.args.name) + "。";
      } else if (planChange) {
        text =
          effective.name === "EnterPlanMode"
            ? JSON.stringify({ message: "已进入只读规划", mode: "plan", previousMode: "guarded" })
            : JSON.stringify({
                approved: true,
                plan: effective.args.plan,
                previousMode: "plan",
                mode: "guarded",
              });
      } else if (effective.name === "ReadSessionContext" && options.readSessionContext) {
        text = await options.readSessionContext(contextLookupSchema.parse(effective.args), signal);
      } else if (effective.name === "Agent") {
        text = await exploreWorkspace(effective, turn, options, (messages, childOptions) =>
          runLocalGraphTurn(newGraphTurn(randomUUID(), messages), childOptions),
        );
      } else if (pending.imageRead) {
        const result = await readGraphImage(pending.imageRead, call.id, options);
        text = result.text;
        if (result.original) queuedImages = [...(queuedImages ?? []), result.original];
      } else {
        text = await executeGraphTool(options.workspace, pending, signal, turn.todos ?? [], answer);
      }
      success = true;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ExploreSupervisionStop) {
        toolView(options, call, "failed", error.message);
        throw error;
      }
      text = error instanceof Error ? error.message : "工具执行失败。";
      success = false;
    }
    signal.throwIfAborted();
    if (!planChange) toolView(options, call, success ? "completed" : "failed", text);
    const toolOutput = text;
    const verdict =
      (await options.review?.({
        ...reviewArgs,
        phase: "after",
        output: { status: success ? "success" : "failure", text },
      })) ?? allowed;
    signal.throwIfAborted();
    if (planChange && verdict.decision !== "allow") {
      success = false;
      text = "会话模式未变更。";
      toolView(options, call, "failed", text + verdict.reason);
    }
    if (verdict.decision === "block") throw new Error("Codex 阻止继续操作：" + verdict.reason);
    if (verdict.decision === "revise") text += "\nCodex 要求修订：" + verdict.reason;
    const drafts =
      success && pending.baseline
        ? turn.drafts.filter((d) => d.baseline.file !== pending.baseline!.file)
        : turn.drafts;
    const next = receipt(
      {
        ...turn,
        drafts,
        selectedTool:
          success && effective.name === "ToolSearch" && verdict.decision === "allow"
            ? String(effective.args.name)
            : undefined,
        queuedImages: verdict.decision === "allow" ? queuedImages : turn.queuedImages,
      },
      call,
      text,
    );
    if (success && effective.name === "TodoWrite") {
      next.todos = JSON.parse(toolOutput).todos;
      next.messages.findLast((m) => m.role === "tool" && m.callId === call.id)!.todos = next.todos;
    }
    if (success && planChange) {
      next.planning = effective.name === "EnterPlanMode";
      const saved = await save(next);
      toolView(options, call, "completed", text);
      return saved;
    }
    return save(next);
  }
  function route({ turn }: typeof channels.State) {
    if (turn.phase === "waiting" || turn.phase === "done") return END;
    if (turn.phase === "model") return "infer";
    return turn.pending ? "execute" : "prepare";
  }
  const graph = new StateGraph(channels)
    .addNode("infer", infer)
    .addNode("prepare", prepare)
    .addNode("execute", execute)
    .addConditionalEdges(
      START,
      (state) => (approval && state.turn.phase === "waiting" ? "execute" : route(state)),
      ["infer", "prepare", "execute", END],
    )
    .addConditionalEdges("infer", route, ["infer", "prepare", END])
    .addConditionalEdges("prepare", route, ["infer", "prepare", "execute", END])
    .addConditionalEdges("execute", route, ["infer", "prepare", END])
    .compile();
  // LangGraph 在异步子节点会重建追踪上下文。宿主已启用追踪时为整个
  // 调用绑定无网络传输的正式客户端接口，避免框架自行读取宿主的追踪端点。
  const activeTrace =
    getCurrentRunTree(true) ||
    ["LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING", "LANGSMITH_TRACING_V2"].some(
      (key) => process.env[key] === "true",
    );
  const config = { signal, recursionLimit: 1024 };
  if (!activeTrace) return (await graph.invoke({ turn: initial }, config)).turn;
  const discardTraces = new LocalOnlyTraceClient({
    tracingMode: "langsmith",
    tracingSamplingRate: 0,
    hideInputs: true,
    hideOutputs: true,
    apiUrl: "http://127.0.0.1",
    apiKey: "local-only",
    fetchImplementation: async () => {
      throw Error("本地执行图不向追踪服务发送数据。");
    },
  });
  const end = await withRunTree(
    new RunTree({ name: "LocalAgent", client: discardTraces, replicas: [], tracingEnabled: true }),
    () =>
      graph.invoke(
        { turn: initial },
        { ...config, callbacks: [new LangChainTracer({ client: discardTraces, replicas: [] })] },
      ),
  );
  return end.turn;
}
