import assert from "node:assert/strict";
import type { RunnerController } from "../../src/runner/controller.js";
import type { ReportData } from "../../src/runner/report.js";

/** 用步骤实证核对库存边界。其他失败或模型给出的缺陷标签不能为此场景代签。 */
export function verifyOrderReport(controller: RunnerController, taskId: string): void {
  const report = controller.report(taskId).json as ReportData;
  const { calls, promptTokens, completionTokens } = controller.store.modelUsage(taskId);
  assert.deepEqual(report.usage, { modelCalls: calls, promptTokens, completionTokens });
  const screenshots = report.evidence.filter(item => item.kind === "screenshot");
  assert.ok(screenshots.length > 0, "应有真实浏览器截图");
  assert.equal(new Set(screenshots.map(item => item.path)).size, screenshots.length, "截图必须保留各自文件");
  let partial = false, empty = false, sufficient = false;
  for (const attempt of controller.store.listAttempts(taskId)) {
    const steps = controller.store.listSteps(attempt.id);
    const stock = new Map<string, { stock: number; price: number }>();
    const responses = controller.store.listEvidence(taskId, attempt.id)
      .filter(row => row.kind === "api-response")
      .sort((a, b) => Number(a.step_index) - Number(b.step_index));
    for (const row of responses) {
      const { request, response } = JSON.parse(String(controller.store.evidence(String(row.id))?.content_json));
      const path = new URL(request.url).pathname;
      if (path === "/api/products" && request.method === "GET" && Array.isArray(response.body?.data)) {
        for (const product of response.body.data) stock.set(product.sku, product);
      }
      if (path !== "/api/orders" || request.method !== "POST") continue;
      const { sku, quantity } = request.body;
      const product = stock.get(sku);
      if (!product || !Number.isInteger(quantity) || quantity <= 0) continue;
      const step = steps.find(item => item.step_index === row.step_index);
      const checks = JSON.parse(String(step?.assertions_json ?? "[]")) as Array<{ expected: unknown; passed: boolean }>;
      if (product.stock > 0 && quantity > product.stock && response.status === 200 && response.body.data?.id) {
        partial ||= step?.status === "failed" && checks.some(a => !a.passed && [409, "INSUFFICIENT_STOCK"].includes(a.expected as string | number))
          && report.defects.some(item => item.attempt_id === attempt.id);
      }
      if (sku === "SKU-NONE" && product.stock === 0) {
        empty ||= step?.status === "passed" && response.status === 409 && response.body.code === "INSUFFICIENT_STOCK" && checks.some(a => a.passed);
      }
      if (sku === "SKU-RICH" && product.stock >= quantity) {
        sufficient ||= step?.status === "passed" && response.status === 200 && Boolean(response.body.data?.id)
          && response.body.data?.total === product.price * quantity && checks.some(a => a.passed);
      }
    }
  }
  assert.deepEqual({ partial, empty, sufficient }, { partial: true, empty: true, sufficient: true }, "D1 与两个正常对照都须命中实际订单响应");
}
