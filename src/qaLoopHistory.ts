import { qaExecutorName, type QaRun, type QaView } from "./qaLoopTypes.js";

export function readStoredRun(body: string): QaRun {
  const run: QaRun = JSON.parse(body);
  if (run.status === "running" && run.executorRuntime !== "langgraph")
    return { ...run, status: "blocked", error: "此历史任务已归档，最后一次记录为运行中。" };
  return run;
}

/** 用当时的公开事件解释旧记录，保留落库的原始错误与输出。 */
export function explainArchivedDesignError(view: QaView): QaView {
  const last = view.events.at(-1);
  if (view.status !== "blocked" || last?.lane !== "system" || last.text !== view.error) return view;
  if (view.error === "The operation was aborted due to timeout") {
    // 上一阶段可能已有输出；不要据此误报当前阶段曾收到正文。
    const recent = view.events.slice(0, -1);
    const start = recent.findLastIndex(event => event.lane === "system");
    const partial = recent.slice(start + 1).some(event => event.streamId && event.text.trim());
    const error = partial
      ? "本阶段等待超时，已保留收到的公开正文。"
      : "本阶段等待超时，未收到公开正文。";
    return { ...view, error, events: [...recent, { ...last, text: error }] };
  }
  if (
    view.mode || Array.isArray(view.designCases) ||
    view.stage !== "design" ||
    !view.error?.startsWith("[")
  )
    return view;
  let issues;
  try {
    issues = JSON.parse(view.error);
  } catch {
    return view;
  }
  if (!Array.isArray(issues) || issues.length !== 1) return view;
  const [issue] = issues;
  if (
    issue?.code !== "too_small" ||
    issue.origin !== "array" ||
    issue.minimum !== 1 ||
    !Array.isArray(issue.path) ||
    issue.path.length !== 1 ||
    issue.path[0] !== "cases"
  )
    return view;

  // 只拼接紧邻终止事件的同一回合；更早的设计意见可能已经作废。
  const end = view.events.length - 2;
  const finalReply = view.events[end];
  let reason = "";
  if (finalReply?.lane === "executor") {
    let start = end;
    while (
      start > 0 &&
      finalReply.streamId &&
      view.events[start - 1].lane === "executor" &&
      view.events[start - 1].streamId === finalReply.streamId
    )
      start--;
    const text = view.events
      .slice(start, end + 1)
      .map((e) => e.text)
      .join("")
      .trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
    try {
      const reply = JSON.parse(fenced?.[1] ?? text);
      if (
        reply?.status === "blocked" &&
        Array.isArray(reply.cases) &&
        !reply.cases.length &&
        typeof reply.reason === "string"
      )
        reason = reply.reason.trim().slice(0, 1500);
    } catch {
      /* 当时的公开输出可能不完整，只报告已确认的空用例。 */
    }
  }
  const error =
    qaExecutorName(view) + " 在用例设计阶段停止。" +
    (reason || "本轮没有返回可审核的用例。");
  return { ...view, error, events: [...view.events.slice(0, -1), { ...last, text: error }] };
}
