import { fitSessionContextReceipt } from "./localGraphSessionContext.js";
import type { GraphMessage, GraphToolDefinition } from "./localGraphTypes.js";

const tokens = (s: string) => Math.ceil(Buffer.byteLength(s, "utf8") / 3);
const cost = (m: GraphMessage) =>
  8 + tokens(m.text) + tokens(JSON.stringify(m.calls ?? [])) + 1024 * (m.images?.length ?? 0);
function abbreviated(text: string, bytes: number) {
  const all = Buffer.from(text);
  if (all.byteLength <= bytes) return text;
  const marker = "\n…（模型输入已截短，完整工具结果保存在本会话）…\n";
  const available = Math.max(0, bytes - Buffer.byteLength(marker));
  return (
    all.subarray(0, Math.ceil(available * 0.7)).toString("utf8") +
    marker +
    all.subarray(all.length - Math.floor(available * 0.3)).toString("utf8")
  );
}

/** Build the provider request view. The transcript and tool observation on disk stay complete. */
export function boundedGraphMessages(
  messages: GraphMessage[],
  tools: GraphToolDefinition[],
  window?: number,
): GraphMessage[] {
  if (!window) return messages;
  const budget = Math.floor(window * 0.7) - tokens(JSON.stringify(tools)) - 16;
  let total = messages.reduce((n, m) => n + cost(m), 0);
  if (total <= budget) return messages;
  const active = messages.findLastIndex((m) => m.role === "user" && !m.internal);
  if (active < 0) throw new Error("本轮缺少原始用户请求。");
  const view = [...messages];
  // A recall quotes history excluded from this request. Preserve its JSON and citations
  // while older turns are available to drop; slicing JSON would make those quotes unusable.
  const recalled = new Set(
    messages
      .slice(active)
      .flatMap((m) =>
        (m.calls ?? []).filter((call) => call.name === "ReadSessionContext").map((call) => call.id),
      ),
  );
  // 超长输出优先保留开头和末尾。例如命令退出码通常在最后，文件路径在开头。
  for (const [i, m] of view.entries()) {
    if (total <= budget) break;
    if (
      m.role !== "tool" ||
      (i > active && recalled.has(m.callId ?? "")) ||
      Buffer.byteLength(m.text) < 320
    )
      continue;
    const next = {
      ...m,
      text: abbreviated(
        m.text,
        Math.max(240, Buffer.byteLength(m.text) - (total - budget) * 3 - 16),
      ),
    };
    total += cost(next) - cost(m);
    view[i] = next;
  }
  if (total <= budget) return view;
  // 旧对话从整轮边界移除；保留系统指令与本次原始用户消息。
  const prefix = view.slice(0, active);
  const before = prefix.filter((m) => m.role === "system");
  if (before.length < prefix.length)
    before.push({
      role: "user",
      internal: true,
      text: "更早的已结束对话未放入本次请求，原记录保留在工作台。",
    });
  const current = view.slice(active);
  let size = before.reduce((n, m) => n + cost(m), 0) + current.reduce((n, m) => n + cost(m), 0);
  // 长工具循环中缩减已经完成的完整调用组；保留最近一组的真实调用与响应。
  for (let i = 1; i < current.length && size > budget; i++) {
    const m = current[i];
    if (!m?.calls?.length || m.role !== "assistant") continue;
    const n = m.calls.length,
      results = current.slice(i + 1, i + n + 1);
    if (
      i + n + 1 >= current.length ||
      results.length !== n ||
      results.some((item, j) => item.role !== "tool" || item.callId !== m.calls![j]!.id)
    )
      continue;
    const summary: GraphMessage = {
      role: "assistant",
      internal: true,
      text:
        "此前已执行的工具（历史节选）\n" +
        m.calls.map((call, j) => call.name + " · " + results[j]!.text.slice(0, 100)).join("\n"),
    };
    const prior = cost(m) + results.reduce((amount, item) => amount + cost(item), 0);
    if (prior <= cost(summary)) continue;
    current.splice(i, n + 1, summary);
    size += cost(summary) - prior;
  }
  for (const [i, m] of current.entries()) {
    if (size <= budget) break;
    if (m.role !== "tool" || !recalled.has(m.callId ?? "")) continue;
    const allowance = Buffer.byteLength(m.text) - (size - budget) * 3 - 8;
    const text = fitSessionContextReceipt(m.text, allowance);
    if (text) {
      current[i] = { ...m, text };
      size += cost(current[i]!) - cost(m);
    }
  }
  if (size > budget)
    throw new Error(
      "当前指令、原图与最近工具调用超出绑定模型的上下文窗口。请缩小任务或换用更大窗口的模型。",
    );
  return [...before, ...current];
}
