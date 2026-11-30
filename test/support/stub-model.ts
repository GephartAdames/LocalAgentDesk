/**
 * 故障验证用的确定性「模型」：只扮演规划角色，不产生随机输出。
 *
 * 为什么不用真实模型：故障注入验证的是恢复语义（对账、取消、预算、报告口径），
 * 模型质量是另一个层次的验证。用固定计划可以让失败点、超时点完全可控。
 */
import { createServer, type Server } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

export interface StubModelHandle {
  url: string;
  /** 覆盖返回的计划 JSON。 */
  plan: unknown;
  rules?: unknown;
  reportReviewDelayMs?: number;
  /** 真实调用计数，用于断言「预算耗尽」是否按调用次数触发。 */
  calls: number;
  close(): Promise<void>;
}

const RULES = {
  rules: [
    { key: "R1", text: "下单必须成功并返回订单号", category: "business", status: "confirmed", source_quote: "下单必须成功" },
  ],
  open_questions: [],
};

const REVIEW = { issues: [] };
const DIAGNOSIS = {
  category: "product_defect",
  confidence: "medium",
  summary: "断言与规则不符",
  evidence: ["断言失败"],
  undetermined: false,
  repair_hint: "none",
};
const REPORT_REVIEW = { issues: [] };
// 定位修复桩：把资产里故意写错的选择器纠正为真实存在的 testid。
const LOCATOR = {
  locator: { strategy: "testid", value: "login-submit" },
  reason: "页面存在 data-testid=login-submit",
  confidence: "high",
};

export async function startStubModelServer(): Promise<StubModelHandle> {
  const handle: Partial<StubModelHandle> & { calls: number } = { calls: 0, plan: null };
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "stub", object: "model" }] }));
        return;
      }
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404);
        res.end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      handle.calls += 1;
      const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
      const system = body.messages.find((message) => message.role === "system")?.content ?? "";
      const payload = system.includes("测试规则抽取器")
        ? (handle.rules ?? RULES)
        : system.includes("测试计划生成器")
          ? (handle.plan ?? { coverage: [], cases: [], open_questions: [] })
          : system.includes("独立的测试设计评审员")
            ? REVIEW
            : system.includes("失败诊断员")
              ? DIAGNOSIS
              : system.includes("UI 定位修复助手")
                ? LOCATOR
                : system.includes("报告复核员")
                  ? REPORT_REVIEW
                  : { ok: true };
      if (system.includes("报告复核员") && handle.reportReviewDelayMs) await delay(handle.reportReviewDelayMs);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-stub",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify(payload) }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 200 },
        }),
      );
    })();
  });
  await new Promise<void>((yes, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", no);
      yes();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("桩服务端口异常");
  handle.url = `http://127.0.0.1:${address.port}/v1`;
  handle.close = () =>
    new Promise<void>((yes) => {
      server.closeAllConnections();
      server.close(() => yes());
    });
  return handle as StubModelHandle;
}
