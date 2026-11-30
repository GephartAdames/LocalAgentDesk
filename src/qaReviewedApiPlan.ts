import { z } from "zod";
import { evaluateApiAssertions, requestWithTimeout } from "./runner/exec-api.js";

// 仅凭字段名判别时检查凭据字段末尾，signatureCount、sessionDuration 等业务指标仍可核对。
const sensitiveKey =
  /(?:password|passwd|authorization|credentials?|session(?:id|key)?|cookies?|secret|token|apikey|privatekey|signature)$/i;
const hasSensitiveField = (path: string) =>
  path.split(/[.[\]]/).some((key) => sensitiveKey.test(key.replace(/[-_]/g, "")));
const sensitiveValue = /\b(?:bearer\s+\S+|sk-[\w-]{12,}|eyJ[\w-]{6,}\.[\w-]+\.[\w-]+)\b/i;
const fieldPath = /^(?:\$\.)?[A-Za-z_][\w-]*(?:\[\d{1,5}\]|\.[A-Za-z_][\w-]*)*$/;

function hasControl(value: string): boolean {
  return [...value].some((letter) => {
    const code = letter.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function allowedPath(path: string): boolean {
  if (!path.startsWith("/") || /(?:^\/\/|[\\#\s{}])/.test(path) || hasControl(path)) return false;
  try {
    const pathname = path.split("?")[0]!;
    if (/%(?:2f|5c|25|00|3f|23)/i.test(pathname)) return false;
    const decoded = decodeURIComponent(pathname);
    if (
      /[\\{}]/.test(decoded) ||
      hasControl(decoded) ||
      decoded.split("/").some((part) => part === "." || part === "..")
    )
      return false;
    const url = new URL(path, "http://local.invalid");
    return (
      url.origin === "http://local.invalid" &&
      !sensitiveValue.test(decoded) &&
      [...url.searchParams].every(
        ([key, value]) => !hasSensitiveField(key) && !sensitiveValue.test(value),
      )
    );
  } catch {
    return false;
  }
}
export const reviewedRelativePath = z.string().min(1).max(256).refine(allowedPath);

const scalar = z.union([
  z
    .string()
    .max(128)
    .refine((s) => !sensitiveValue.test(s)),
  z.number().finite(),
  z.boolean(),
]);
const assertionSchema = z.discriminatedUnion("target", [
  z.object({ target: z.literal("status"), expected: z.number().int().min(200).max(599) }).strict(),
  z
    .object({
      target: z.literal("json"),
      path: z
        .string()
        .max(96)
        .regex(fieldPath)
        .refine((p) => !hasSensitiveField(p)),
      expected: scalar,
    })
    .strict(),
]);
const apiStep = z
  .object({
    method: z.literal("GET"),
    path: reviewedRelativePath,
    assertions: z
      .array(assertionSchema)
      .min(2)
      .max(6)
      .refine((items) => items.filter((item) => item.target === "status").length === 1),
  })
  .strict();
export const reviewedApiPlanSchema = z.object({ steps: z.array(apiStep).min(1).max(4) }).strict();
export type ReviewedApiPlan = z.infer<typeof reviewedApiPlanSchema>;
/** Runtime guarantees shared with design and review when evaluating executable API cases. */
export const reviewedApiExecutionFacts =
  "本机 apiPlan 执行器固定对每步发送匿名 GET（credentials: omit），不发送 Authorization 或 Cookie，不使用会话凭据，不跟随重定向。" +
  "这些行为对每个请求自动生效，无需给计划增加认证、清理会话或脚本字段。" +
  "JSON 断言按指定字段路径严格比较标量类型和值，字段缺失或类型、值不符会失败；不能解析响应时记录为受阻并保存原因。";
export type ReviewedApiResult = {
  outcome: "passed" | "failed" | "blocked";
  actual: string;
  evidence: string;
};

const asRegex = (literal: string) => literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 仅以本用例所引用的段落绑定数据，词边界避免把 12 误作 1 或把 total 误作 tal。 */
function citedLiteral(value: string | number | boolean, passages: string[]): boolean {
  const literal = String(value);
  if (literal === "") return passages.some((p) => p.includes('""') || p.includes("空字符串"));
  const before = typeof value === "number" ? "(?<![\\w.+-])" : "(?<![\\w-])";
  const after = typeof value === "number" ? "(?![\\w]|\\.\\d)" : "(?![\\w-])";
  const expression = new RegExp(before + asRegex(literal) + after);
  return passages.some((p) => expression.test(p));
}

export function apiPlanHasSource(plan: ReviewedApiPlan, passages: string[]) {
  return plan.steps.every((step) => {
    const operation = new RegExp(
      "\\b[Gg][Ee][Tt][ \\t`]+" + asRegex(step.path) + "(?=$|[\\s`'\",;）)。，；、：])",
    );
    // 明确属于另一接口的段落不能给本步骤提供预期，独立引用的公共规则仍可参与复核。
    const evidence = passages.filter(
      (p) => operation.test(p) || !/\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+`?\//i.test(p),
    );
    return (
      evidence.some((passage) => operation.test(passage)) &&
      step.assertions.every((a) => {
        if (!citedLiteral(a.expected, evidence)) return false;
        if (a.target === "status") return true;
        const names = a.path.replace(/^\$\./, "").match(/[A-Za-z_][\w-]*/g) ?? [];
        return names.every((name) => citedLiteral(name, evidence));
      })
    );
  });
}

const maxResponseBytes = 1024 * 1024;
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("响应缺少 JSON 正文");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel();
        throw new Error("响应超过 1 MiB");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new Error("响应无法解析为 JSON");
  }
}

function observed(value: unknown): string {
  if (value === undefined) return "字段缺失";
  if (value !== null && typeof value === "object") return Array.isArray(value) ? "数组" : "对象";
  if (typeof value === "string" && sensitiveValue.test(value)) return "已遮盖";
  const repr = JSON.stringify(value);
  return repr.length > 70 ? repr.slice(0, 66) + "…" : repr;
}

function comparisonEvidence(expected: unknown, actual: unknown): string {
  const expectedText = observed(expected);
  const actualText = observed(actual);
  const comparison = "预期 " + expectedText + "，实际 " + actualText;
  if (
    typeof expected !== "string" ||
    typeof actual !== "string" ||
    expected === actual ||
    expectedText !== actualText ||
    actualText === "已遮盖"
  )
    return comparison;

  // 两个截短预览可能完全相同；按码点定位差异，只保存位置，避免展开响应正文。
  const actualCharacters = actual[Symbol.iterator]();
  let position = 1;
  for (const character of expected) {
    if (actualCharacters.next().value !== character) break;
    position++;
  }
  return comparison + "（首处差异在第 " + position + " 个字符）";
}

export async function executeReviewedApiPlan(
  plan: ReviewedApiPlan,
  apiBaseUrl: string,
  signal: AbortSignal,
): Promise<ReviewedApiResult> {
  const evidence: string[] = [];
  const result = (outcome: ReviewedApiResult["outcome"], actual: string) => ({
    outcome,
    actual,
    evidence: [...evidence, actual].join("\n").slice(0, 8000),
  });
  if (!reviewedApiPlanSchema.safeParse(plan).success)
    return result("blocked", "已冻结的接口计划无法校验。");
  let base: URL;
  try {
    base = new URL(apiBaseUrl);
  } catch {
    return result("blocked", "环境的 API 地址无效。");
  }
  if (
    !["http:", "https:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    return result("blocked", "环境 API 地址应为 HTTP(S) 基准地址。");

  for (const [index, step] of plan.steps.entries()) {
    const url = new URL(base.href.replace(/\/$/, "") + step.path);
    if (url.origin !== base.origin) return result("blocked", "步骤超出所选环境。");
    evidence.push("步骤 " + (index + 1) + " · GET " + step.path);
    let response: Response;
    try {
      response = await requestWithTimeout(
        url.href,
        {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          headers: { accept: "application/json" },
        },
        10000,
        signal,
      );
    } catch {
      return result(
        "blocked",
        signal.aborted ? "执行已中止，未取得本步骤响应。" : "测试环境连接失败或等待超时。",
      );
    }
    const expectedStatus = step.assertions.find((a) => a.target === "status")!.expected;
    const status = response.status;
    evidence.push("HTTP 预期 " + expectedStatus + "，实际 " + status);
    if (
      (status >= 300 && status < 400) ||
      ([401, 403, 408, 429, 502, 503, 504].includes(status) && expectedStatus !== status)
    ) {
      await response.body?.cancel();
      return result("blocked", "环境返回 HTTP " + status + "，本步骤未取得可用于业务断言的响应。");
    }
    if (status !== expectedStatus) {
      await response.body?.cancel();
      return result(
        "failed",
        "步骤 " +
          (index + 1) +
          " 的 HTTP 状态不符，预期 " +
          expectedStatus +
          "，实际 " +
          status +
          "。",
      );
    }
    let body: unknown;
    try {
      body = await readJson(response);
    } catch (error) {
      const message =
        error instanceof Error &&
        ["响应缺少 JSON 正文", "响应超过 1 MiB", "响应无法解析为 JSON"].includes(error.message)
          ? error.message
          : "响应读取中断或超时";
      return result("blocked", message + "，无法完成本步骤的 JSON 断言。");
    }
    const assertions = step.assertions
      .filter((a) => a.target === "json")
      .map((a) => ({ ...a, rule_keys: [] }));
    const findings = evaluateApiAssertions(
      assertions,
      { status, headers: response.headers, body, text: "" },
      "exact-scalar",
    );
    for (const finding of findings) {
      evidence.push(
        (finding.passed ? "通过 " : "失败 ") +
          finding.detail +
          " · " +
          comparisonEvidence(finding.expected, finding.actual),
      );
    }
    const mismatch = findings.find((f) => !f.passed);
    if (mismatch)
      return result("failed", "步骤 " + (index + 1) + " 的 " + mismatch.detail + " 与期望不符。");
  }
  return result("passed", plan.steps.length + " 个 API 步骤的 HTTP 状态与业务字段断言均已通过。");
}
