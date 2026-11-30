/**
 * API 执行器：结构化 HTTP + 断言 + 变量提取 + 外部写入登记与对账。
 *
 * 语义要点：
 * - 写请求先登记 outbox（幂等键跨尝试稳定），超时/断线标记 unknown 并交给控制器对账。
 * - 断言失败与工具失败分开：HTTP 通了但业务断言不成立 → failed + 证据，仍算「已执行」。
 * - 所有请求都记录脱敏后的请求/响应摘要与完整证据文件。
 */
import type { Assertion } from "./types.js";
import type { AssertionResult, ExecutionContext, StepOutcome } from "./exec-context.js";
import { StepFailure, evaluateAssertionBasics } from "./exec-context.js";
import { readJsonPath, sameValue, interpolateValue } from "./vars.js";

/** 在响应中按字段名唯一定位（层级不限）；命中多处则不猜。 */
function findUniqueLeaf(value: unknown, leaf: string, prefix = ""): { found: boolean; value?: unknown; path?: string } {
  const hits: Array<{ value: unknown; path: string }> = [];
  const visit = (node: unknown, path: string, depth: number): void => {
    if (depth > 8 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.slice(0, 20).forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      if (key === leaf) hits.push({ value: item, path: nextPath });
      visit(item, nextPath, depth + 1);
    }
  };
  visit(value, prefix, 0);
  if (hits.length !== 1) return { found: false };
  return { found: true, value: hits[0]!.value, path: hits[0]!.path };
}
import { summarizeRequest, summarizeResponse } from "./evidence.js";
import type { apiStepSchema } from "./types.js";
import type { z } from "zod";

type ApiStep = z.infer<typeof apiStepSchema>;

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function assertionTargetLabel(assertion: Assertion): string {
  return evaluateAssertionBasics(assertion).label;
}

export interface ApiHttpSnapshot {
  status: number;
  headers: Headers;
  body: unknown;
  text: string;
}

const lastHttpByContext = new WeakMap<ExecutionContext, ApiHttpSnapshot>();

export function lastApiHttp(context: ExecutionContext): ApiHttpSnapshot | undefined {
  return lastHttpByContext.get(context);
}

function rememberApiHttp(context: ExecutionContext, snapshot: ApiHttpSnapshot): void {
  lastHttpByContext.set(context, snapshot);
}

export function evaluateApiAssertions(
  assertions: Assertion[],
  response: { status: number; headers: Headers; body: unknown; text: string },
  jsonComparison: "runner" | "exact-scalar" = "runner",
): AssertionResult[] {
  return assertions.map((assertion, index) => {
    const base = { index, rule_keys: assertion.rule_keys, name: assertion.name ?? assertionTargetLabel(assertion) };
    switch (assertion.target) {
      case "status": {
        const passed = response.status === assertion.expected;
        return { ...base, target: "status", expected: assertion.expected, actual: response.status, passed, detail: `HTTP ${response.status}` };
      }
      case "json":
      case "businessCode": {
        const path = assertion.target === "businessCode" ? assertion.path || "code" : assertion.path;
        const read = readJsonPath(response.body, path);
        if (jsonComparison === "exact-scalar") {
          return { ...base, target: assertion.target, expected: assertion.expected, actual: read.value,
            passed: read.found && read.value === assertion.expected, detail: read.found ? path : path + " 缺失" };
        }
        const missing = !read.found || read.value === null || read.value === undefined || read.value === "";
        // 三种可判定写法：
        // - expected === null：字段必须不存在或为空（如「登录失败不得返回 token」）；
        // - expected 是受支持的匹配器哨兵（non-empty / exists / absent）：只判定存在性；
        // - 其他：按值比较。
        const sentinel = typeof assertion.expected === "string" ? assertion.expected.trim().toLowerCase() : "";
        const passed =
          assertion.expected === null
            ? missing
            : sentinel === "non-empty" || sentinel === "exists"
              ? !missing
              : sentinel === "absent"
                ? missing
                : read.found && sameValue(read.value, assertion.expected);
        return {
          ...base,
          target: assertion.target,
          expected: assertion.expected,
          actual: read.found ? read.value : null,
          passed,
          detail:
            assertion.expected === null || sentinel === "absent"
              ? read.found
                ? `${path} = ${JSON.stringify(read.value)}（要求为空）`
                : `${path} 不存在（符合要求）`
              : sentinel === "non-empty" || sentinel === "exists"
                ? missing
                  ? `${path} 不存在或为空（要求非空）`
                  : `${path} 非空（符合要求）`
                : read.found
                  ? `${path} = ${JSON.stringify(read.value)}`
                  : `${path} 不存在`,
        };
      }
      case "header": {
        const actual = response.headers.get(assertion.name);
        const passed = actual !== null && actual.includes(assertion.expected);
        return { ...base, target: "header", expected: assertion.expected, actual, passed, detail: `header ${assertion.name}` };
      }
      case "bodyText": {
        const passed = response.text.includes(assertion.contains);
        return { ...base, target: "bodyText", expected: assertion.contains, actual: passed ? "已包含" : "未包含", passed, detail: `body 包含 ${assertion.contains}` };
      }
      default:
        return {
          ...base,
          target: assertion.target,
          expected: null,
          actual: null,
          passed: false,
          detail: `API 执行器不支持断言类型 ${assertion.target}`,
        };
    }
  });
}

export async function requestWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...init, signal: AbortSignal.any([timeout, signal]) });
}

async function readBody(response: Response): Promise<{ body: unknown; text: string }> {
  const text = await response.text();
  try {
    return { body: JSON.parse(text), text };
  } catch {
    return { body: text, text };
  }
}

export async function executeApiStep(
  context: ExecutionContext,
  step: ApiStep,
  stepIndex: number,
): Promise<StepOutcome> {
  const stepId = step.id ?? `s${stepIndex + 1}`;
  const base: StepOutcome = {
    index: stepIndex,
    stepId,
    action: "http",
    status: "passed",
    requestSummary: "",
    responseSummary: "",
    error: "",
    assertions: [],
    evidenceIds: [],
    vars: {},
  };
  let interpolated: ApiStep;
  try {
    // 断言与 write 规格不参与请求前插值：
    // - 断言可能引用本步骤刚 extract 的字段（登录后校验 token 非空），那时变量还不存在；
    // - write.reconcile/cleanup 的路径引用的是本步骤产出的资源 id（如 /api/orders/${orderId}），
    //   请求前同样不存在，必须在写入成功后用当时的变量再插值。
    const { assert: rawAssert, write: rawWrite, ...rest } = step;
    interpolated = {
      ...(interpolateValue(rest, context.vars) as Omit<ApiStep, "assert" | "write">),
      assert: rawAssert,
      write: rawWrite,
    };
  } catch (error) {
    // 变量缺失属于「执行资产问题」，必须以步骤失败的形式落库（带步骤号与变量名），
    // 而不是作为执行器异常吞掉整个尝试，否则报告无法区分资产错误与产品缺陷。
    const message = error instanceof Error ? error.message : String(error);
    const outcome: StepOutcome = {
      ...base,
      status: "failed",
      error: `执行资产变量错误：${message}`,
      requestSummary: `step ${stepIndex + 1} 变量插值失败`,
      responseSummary: "",
    };
    context.onStep(outcome);
    throw new StepFailure(outcome, outcome.error);
  }
  const baseUrl = context.environment.apiBaseUrl || context.environment.baseUrl;
  const path = interpolated.path.startsWith("http") ? interpolated.path : `${baseUrl.replace(/\/+$/, "")}${interpolated.path}`;
  const url = new URL(path);
  for (const [key, value] of Object.entries(interpolated.query ?? {})) url.searchParams.set(key, String(value));
  context.assertAllowedUrl(url.href);

  const method = interpolated.method;
  const isWrite = WRITE_METHODS.has(method);
  const headers: Record<string, string> = { ...interpolated.headers };
  // 环境级 token：登录步骤若把 token 写进 env.token，后续请求自动带鉴权头。
  // 但步骤自己声明了同一个头时以步骤为准：重复的 Authorization 会被 Node 拼成
  // "Bearer a, Bearer b"，服务端解析失败并返回 401（真实观测到的清理失败原因）。
  const authHeaderName = context.environment.auth.headerName;
  const declaresAuthHeader = authHeaderName
    ? Object.keys(headers).some((name) => name.toLowerCase() === authHeaderName.toLowerCase())
    : true;
  if (authHeaderName && context.vars["env.token"] && !declaresAuthHeader) {
    headers[authHeaderName] = `${context.environment.auth.headerPrefix ?? "Bearer "}${String(context.vars["env.token"])}`;
  }
  if (interpolated.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
  } else if (interpolated.json !== undefined) {
    headers["content-type"] = headers["content-type"] ?? "application/json";
  }

  let idempotencyKey = "";
  // 用例显式声明的 Idempotency-Key（跨步骤重复时必须相同）优先：用步骤级指纹覆盖它会把
  // 「同一幂等键的第二次请求」变成两个不同键，测试就失去意义。
  const declaredKey = Object.entries(headers).find(([name]) => name.toLowerCase() === "idempotency-key")?.[1];
  if (isWrite && interpolated.write) {
    const started = context.beginWrite({
      step,
      stepIndex,
      method,
      url: url.href,
      body: interpolated.json ?? interpolated.form,
      intent: `${method} ${url.pathname} → ${interpolated.write.resourceType}`,
      declaredKey: declaredKey ?? "",
    });
    idempotencyKey = declaredKey && declaredKey.trim() ? declaredKey.trim() : started.idempotencyKey;
    if (!declaredKey) headers["idempotency-key"] = idempotencyKey;
    // 幂等键写进变量：对账路径可用 ${idempotency.key} 直接查回本次写入。
    context.vars["idempotency.key"] = idempotencyKey;
    base.vars["idempotency.key"] = idempotencyKey;
  }

  // GET/HEAD 不允许请求体：模型常给读请求写空的 json:{}，这里按 HTTP 语义忽略，
  // 并在请求摘要里保留原始声明，便于审查资产。
  const bodyAllowed = method !== "GET";
  const body = !bodyAllowed
    ? undefined
    : interpolated.form !== undefined
      ? new URLSearchParams(interpolated.form).toString()
      : interpolated.json !== undefined
        ? JSON.stringify(interpolated.json)
        : undefined;
  base.requestSummary = summarizeRequest(method, url.href, interpolated.json ?? interpolated.form);

  let response: Response;
  let responseBody: unknown;
  let text: string;
  try {
    response = await requestWithTimeout(
      url.href,
      { method, headers, body, redirect: "follow" },
      interpolated.timeoutMs ?? 20_000,
      context.signal,
    );
    ({ body: responseBody, text } = await readBody(response));
  } catch (error) {
    const cancelled = context.signal.aborted;
    const message = cancelled ? "请求被取消" : error instanceof Error ? error.message : String(error);
    base.status = cancelled || (isWrite && interpolated.write) ? "unknown" : "failed";
    base.error = cancelled ? message : `请求失败：${message}`;
    base.responseSummary = cancelled ? "取消时结果未知" : "无响应";
    if (isWrite && interpolated.write) {
      // 超时/断线时请求可能已经生效：标记 unknown 交给对账，不在这里断言失败。
      base.write = { status: "unknown", resourceId: "", intent: `${method} ${url.pathname}` };
      context.finishWrite({ stepIndex, status: "unknown", requestSummary: base.requestSummary, responseSummary: base.responseSummary, resourceId: "" });
    }
    base.evidenceIds.push(
      await context.recordEvidence({
        kind: "api-error",
        summary: `${method} ${url.pathname} 失败：${message}`,
        content: { method, url: url.href, error: message, cancelled },
        stepIndex,
      }),
    );
    if (cancelled) throw new StepFailure(base, message);
    if (!isWrite || !interpolated.write) throw new StepFailure(base, base.error);
    return base;
  }

  rememberApiHttp(context, { status: response.status, headers: response.headers, body: responseBody, text });
  base.responseSummary = summarizeResponse(response.status, responseBody);
  const evidenceId = await context.recordEvidence({
    kind: "api-response",
    summary: `${method} ${url.pathname} → HTTP ${response.status}`,
    content: {
      request: { method, url: url.href, headers, body: interpolated.json ?? interpolated.form },
      response: { status: response.status, headers: Object.fromEntries(response.headers), body: responseBody },
    },
    stepIndex,
  });
  base.evidenceIds.push(evidenceId);

  if (interpolated.extract) {
    for (const [name, path] of Object.entries(interpolated.extract)) {
      let read = readJsonPath(responseBody, path);
      if (!read.found) {
        // 资产纠偏：声明路径与实测不一致时，按「同名叶子字段」在响应中唯一定位。
        // 这不是放宽断言，只是修正取值位置；纠偏会作为修复记录留痕，原失败证据保留。
        const leaf = path.split(".").pop() ?? "";
        const located = leaf ? findUniqueLeaf(responseBody, leaf) : { found: false };
        if (!located.found) {
          base.status = "failed";
          base.error = `响应提取失败：${name} ← ${path} 不存在`;
          throw new StepFailure(base, base.error);
        }
        read = { found: true, value: located.value };
        context.onAssetCorrection?.({
          kind: "extract-path",
          detail: { variable: name, declaredPath: path, resolvedPath: located.path, responseSample: JSON.stringify(responseBody).slice(0, 400) },
        });
      }
      base.vars[name] = read.value;
      context.vars[name] = read.value;
      if (!name.includes(".")) context.vars[`data.${name}`] = read.value;
    }
  }
  if (interpolated.saveAs) {
    // saveAs 用点号时按原样登记；用单名时同时登记 data.<name>，兼容模型的两种引用写法。
    const names = [interpolated.saveAs];
    if (!interpolated.saveAs.includes(".")) names.push(`data.${interpolated.saveAs}`);
    for (const name of names) {
      base.vars[name] = responseBody;
      context.vars[name] = responseBody;
    }
  }
  if (interpolated.write) {
    const resourceIdRead = interpolated.write.idPath ? readJsonPath(responseBody, interpolated.write.idPath) : { found: false };
    const resourceId = resourceIdRead.found ? String(resourceIdRead.value) : "";
    if (interpolated.write.idPath) base.vars[`${interpolated.write.resourceType}.id`] = resourceId;
    const okStatus = response.status >= 200 && response.status < 300;
    base.write = {
      status: okStatus ? "applied" : "failed",
      resourceId,
      intent: `${method} ${url.pathname}`,
    };
    context.finishWrite({
      stepIndex,
      status: okStatus ? "applied" : "failed",
      requestSummary: base.requestSummary,
      responseSummary: base.responseSummary,
      resourceId,
      note: okStatus ? "" : `HTTP ${response.status}`,
    });
  }

  // 断言路径纠偏：声明路径在响应里不存在、但同名叶子字段唯一存在时，改按真实位置读取。
  // 这只修正「从哪里读」，不改变期望值；纠偏会作为修复记录留痕。
  if (interpolated.assert?.length) {
    interpolated.assert = interpolated.assert.map((assertion) => {
      if (assertion.target !== "json" && assertion.target !== "businessCode") return assertion;
      const path = assertion.target === "businessCode" ? assertion.path || "code" : assertion.path;
      const direct = readJsonPath(responseBody, path);
      if (direct.found) return assertion;
      const leaf = path.split(".").pop() ?? "";
      const located = leaf ? findUniqueLeaf(responseBody, leaf) : { found: false };
      if (!located.found || !located.path) return assertion;
      context.onAssetCorrection?.({
        kind: "assert-path",
        detail: { target: assertion.target, declaredPath: path, resolvedPath: located.path },
      });
      return { ...assertion, path: located.path } as typeof assertion;
    });
  }
  // 断言插值：先补上本步骤提取出的变量，再做期望值替换；单个断言变量缺失只失败该断言。
  const preparedAssertions = (interpolated.assert ?? []).map((assertion) => {
    try {
      return interpolateValue(assertion, context.vars) as typeof assertion;
    } catch (error) {
      return { ...assertion, __variableError: error instanceof Error ? error.message : String(error) };
    }
  });
  const variableErrors = preparedAssertions.filter((item) => "__variableError" in item);
  const cleanAssertions = preparedAssertions.filter((item) => !("__variableError" in item));
  const assertions = evaluateApiAssertions(cleanAssertions as never[], {
    status: response.status,
    headers: response.headers,
    body: responseBody,
    text,
  });
  for (const result of assertions) {
    const assertion = cleanAssertions[result.index];
    if (result.passed || assertion?.target !== "json") continue;
    const source = interpolated.extract?.[assertion.path];
    if (source && source !== assertion.path && !readJsonPath(responseBody, assertion.path).found && readJsonPath(responseBody, source).found) {
      result.ambiguousExtractAlias = `${assertion.path} ← ${source}`;
    }
  }
  for (const item of variableErrors) {
    base.assertions.push({
      index: base.assertions.length,
      name: item.name ?? "variable",
      target: item.target,
      expected: null,
      actual: null,
      passed: false,
      rule_keys: item.rule_keys,
      detail: `断言中的变量无法解析：${(item as { __variableError: string }).__variableError}`,
    });
  }
  base.assertions.push(...assertions);
  const failed = base.assertions.filter((item) => !item.passed);
  if (failed.length) {
    base.status = "failed";
    base.error = `断言失败：${failed.map((item) => `${item.name}（期望 ${JSON.stringify(item.expected)}，实际 ${JSON.stringify(item.actual)}）`).join("；")}`;
    base.evidenceIds.push(
      await context.recordEvidence({
        kind: "assertion-failure",
        summary: base.error.slice(0, 300),
        content: { assertions },
        stepIndex,
      }),
    );
  }
  return base;
}
