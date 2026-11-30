/**
 * 对账与清理：未知写入核对、恢复起点计算、用例级与任务级清理。
 *
 * 对账原则：只有查询明确「已生效」或「确认未命中」时才写确定状态；查询本身失败一律保留
 * unknown，绝不用超时或推测替代核对。清理失败单独记录，不掩盖原始失败证据。
 */
import type { EvidenceWriter } from "./evidence.js";
import { runCleanupSteps } from "./execute.js";
import type { ExecutionContext } from "./exec-context.js";
import { readJsonPath } from "./vars.js";
import { transaction } from "./db.js";
import type { AttemptRow } from "./store-base.js";
import { assertAllowedTargets } from "./runner-context.js";
import type { RunnerHost } from "./runner-host.js";
import type { TaskInput, TestCase } from "./types.js";

type Environment = ExecutionContext["environment"];
type Account = ExecutionContext["account"];

interface ReconcileSpec {
  method?: string;
  path?: string;
  query?: Record<string, string>;
  jsonPath?: string;
}

/**
 * 对账请求同样需要鉴权：环境声明了 login 方式时，用任务账号重新换取 token。
 * 没有这一步，受保护环境的对账永远 401，写入会被永久标记 unknown。
 */
async function reconcileAuthHeader(environment: Environment, account: Account): Promise<Record<string, string>> {
  const auth = environment.auth ?? {};
  if (auth.type !== "login" || !auth.loginPath) return {};
  if (!account) return {};
  const base = (environment.apiBaseUrl || environment.baseUrl).replace(/\/+$/, "");
  try {
    const body: Record<string, string> = {};
    body[auth.usernameField ?? "username"] = account.username;
    body[auth.passwordField ?? "password"] = account.password;
    const response = await fetch(`${base}${auth.loginPath}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return {};
    const payload = (await response.json()) as unknown;
    const path = auth.tokenJsonPath ?? "token";
    const read = readJsonPath(payload, path);
    if (!read.found || typeof read.value !== "string") return {};
    return { [auth.headerName ?? "authorization"]: `${auth.headerPrefix ?? "Bearer "}${read.value}` };
  } catch {
    return {};
  }
}

const WRITE_KEY = "${idempotency.key}";
const ACCOUNT_NAME = "${acct.username}";

/** 在 URL 组件内插值，验证最终请求目标。片段、参数名和已被覆盖的参数不携带写入身份。 */
function reconcileTarget(spec: ReconcileSpec, base: string, username: string, writeKey: string) {
  if (!spec.path) return null;
  const url = new URL(spec.path.startsWith("http") ? spec.path : `${base.replace(/\/+$/, "")}${spec.path}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.host.includes("${")) return null;
  url.hash = "";
  const resolveValue = (template: string) => {
    if (template === WRITE_KEY && writeKey) return writeKey;
    if (template.replaceAll(ACCOUNT_NAME, "").includes("${")) throw new Error("无法绑定查单字段");
    return template.replaceAll(ACCOUNT_NAME, () => username);
  };

  const keySegments: number[] = [];
  const segments = url.pathname.split("/");
  for (const [index, segment] of segments.entries()) {
    const template = decodeURIComponent(segment);
    if (!template.includes("${")) continue;
    const value = resolveValue(template);
    if (value === "." || value === "..") return null;
    if (template === WRITE_KEY) keySegments.push(index);
    segments[index] = encodeURIComponent(value);
  }
  url.pathname = segments.join("/");

  const params = new URLSearchParams(url.search);
  for (const [name, value] of Object.entries(spec.query ?? {})) params.set(name, value);
  const keyParams: string[] = [];
  url.search = "";
  for (const [name, template] of params) {
    if (name.includes("${")) return null;
    if (template === WRITE_KEY) {
      if (!name || params.getAll(name).length !== 1) return null;
      keyParams.push(name);
    }
    url.searchParams.append(name, resolveValue(template));
  }
  const sentSegments = url.pathname.split("/");
  const bound = writeKey.length > 0 && (keySegments.some(index => decodeURIComponent(sentSegments[index]!) === writeKey)
    || keyParams.some(name => url.searchParams.get(name) === writeKey));
  return { url, bound };
}

/** 只有约定的空集合或 404 能证明未命中。结构错误、同一键多条、错误响应均为未知。 */
export async function queryReconcile(
  spec: ReconcileSpec,
  environment: Environment,
  account: Account,
  idempotencyKey = "",
  allowlist: string[] = [],
  requireWriteBinding = false,
): Promise<string | number | null | undefined> {
  if (spec.method?.toUpperCase() !== "GET" && spec.method !== undefined) return null;
  try {
    const target = reconcileTarget(spec, environment.apiBaseUrl || environment.baseUrl, account?.username ?? "", idempotencyKey);
    if (!target || (requireWriteBinding && !target.bound)) return null;
    const { url } = target;
    assertAllowedTargets(url.href, allowlist, environment);
    const headers = await reconcileAuthHeader(environment, account);
    if (environment.auth?.type === "login" && !Object.keys(headers).length) return null;
    const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(15_000) });
    if (response.status === 404) return undefined;
    if (!response.ok || !spec.jsonPath) return null;
    const body: unknown = await response.json();
    // 对账集合只能指向按本次身份查到的唯一对象，不从模糊列表随意挑第一个。
    const normalized = spec.jsonPath.replace(/^\$\.?/, "");
    for (const match of normalized.matchAll(/\[([^\]]*)\]/g)) {
      if (!target.bound || match[1] !== "0") return null;
      const collection = readJsonPath(body, normalized.slice(0, match.index)).value;
      if (!Array.isArray(collection) || collection.length > 1) return null;
      if (!collection.length) return normalized.slice(0, match.index).includes("[") ? null : undefined;
    }
    const id = readJsonPath(body, spec.jsonPath).value;
    if (typeof id === "string" && id.trim()) return id;
    return typeof id === "number" && Number.isFinite(id) ? id : null;
  } catch {
    return null;
  }
}

export class UnknownWrite extends Error {}

type WriteDescription = {
  resourceType?: string;
  idPath?: string;
  cleanup?: { method?: string; path?: string };
  reconcile?: ReconcileSpec;
};

/** 即时响应和恢复查询使用相同事务保存结果与资源；重复到达的结果不能重复登记。 */
export function recordWrite(
  host: RunnerHost,
  row: Record<string, unknown>,
  environmentId: string,
  status: string,
  request: string,
  response: string,
  identifier: string,
  note: string,
  vars?: Record<string, unknown>,
): void {
  transaction(host.store.db, () => {
    const current = host.store.openOutboxForStep(String(row.attempt_id), Number(row.step_index));
    if (!current || current.id !== row.id || !["pending", "unknown"].includes(String(current.status))) return;
    host.store.updateOutbox(String(row.id), status, request, response, identifier, note);
    if (vars && status === "applied") {
      host.store.setAttemptResumePoint(String(row.attempt_id), Number(row.step_index), vars);
    }
    const spec = JSON.parse(String(row.reconcile_json)) as WriteDescription;
    if ((status === "applied" || status === "reconciled_applied") && spec.resourceType) {
      host.store.addResource({
        taskId: String(row.task_id), environmentId, type: spec.resourceType,
        identifier: identifier || `${row.case_key}:${row.step_index}`, cleanup: spec.cleanup ?? {},
        caseKey: String(row.case_key), note: request,
      });
    }
  });
}

/** 先处理全部未知意图，再允许执行任何新的业务步骤。 */
export async function reconcileOutbox(
  host: RunnerHost,
  taskId: string,
  environment: Environment,
  account: Account,
  evidence: EvidenceWriter,
): Promise<void> {
  const open = host.store.openOutbox(taskId);
  if (!open.length) return;
  const { targetAllowlist } = JSON.parse(host.store.task(taskId)!.input_json) as TaskInput;
  host.setStage(taskId, "reconcile", `正在核对 ${open.length} 个未知结果的外部写入`, "reconcile");
  for (const row of open) {
    const spec = (JSON.parse(String(row.reconcile_json)) as WriteDescription).reconcile;
    const request = String(row.request_summary);
    const resolved = spec && await queryReconcile(spec, environment, account, String(row.idempotency_key ?? ""), targetAllowlist, true);
    if (!spec || resolved === null) {
      const message = spec ? "查单未确认本次写入，请核对查单地址的写入幂等键和返回值后点击继续" : "缺少查单方式，无法确认原写入结果";
      recordWrite(host, row, environment.id, "unknown", request, String(row.response_summary ?? ""), "", message);
      throw new UnknownWrite(message);
    }
    const status = resolved === undefined ? "reconciled_not_applied" : "reconciled_applied";
    const note = resolved === undefined ? "查单确认未生效" : "查单确认已生效，原写请求的响应仍未观测到";
    recordWrite(host, row, environment.id, status, request, JSON.stringify(resolved) ?? "", String(resolved ?? ""), note);
    host.store.addEvent(taskId, "info", "reconcile", note, { outbox: row.id, resourceId: resolved });
    await evidence.writeJson(`reconcile-${row.id}.json`, { request, status, resolved });
  }
  host.setStage(taskId, "execute", "写入已核对，继续执行用例", "execute");
}

/** 兼容已确认写入与下一步进度之间进程退出的情况；仅复用查证到的标识。 */
export function recoveredProgress(host: RunnerHost, previous: AttemptRow, testCase: TestCase, assetId: string) {
  const vars = JSON.parse(previous.vars_json) as Record<string, unknown>;
  let index = previous.resume_step_index;
  if (previous.asset_id !== assetId) throw new UnknownWrite("中断时的执行资产版本已变化，无法安全继续");
  const writes = host.store.listOutbox(previous.task_id).filter(row => row.attempt_id === previous.id);
  for (const row of writes) {
    const stepIndex = Number(row.step_index);
    if (row.status === "reconciled_not_applied") {
      // 兼容旧版本将未知步骤的 checkpoint 提前推进一格。
      index = Math.min(index, stepIndex);
      continue;
    }
    if (!["applied", "reconciled_applied"].includes(String(row.status)) || stepIndex + 1 < index) continue;
    const step = testCase.steps[stepIndex];
    if (step?.action !== "http" || !step.write) throw new UnknownWrite("写入与执行资产步骤不匹配");
    vars["idempotency.key"] = row.idempotency_key;
    if (row.resource_id && step.write.idPath) {
      const value = row.status === "reconciled_applied" ? JSON.parse(String(row.response_summary)) : row.resource_id;
      vars[`${step.write.resourceType}.id`] = value;
      for (const [name, path] of Object.entries(step.extract ?? {})) {
        if (path === step.write.idPath) {
          if (!Object.hasOwn(vars, name) || row.status === "reconciled_applied") vars[name] = value;
          if (!name.includes(".")) vars[`data.${name}`] = vars[name];
        }
      }
    }
    index = stepIndex + 1;
  }
  return { index, vars };
}

/** 在同一恢复链上，查到资源不能证明原写请求的状态、头部或正文断言。 */
export function unobservedWriteAssertions(host: RunnerHost, attemptId: string, testCase: TestCase): string[] {
  const current = host.store.attempt(attemptId);
  if (!current?.resumed_from_attempt_id) return [];
  const writes = host.store.listOutbox(current.task_id);
  const missing = new Set<string>();
  let ancestorId = current.resumed_from_attempt_id;
  while (ancestorId) {
    const steps = host.store.listSteps(ancestorId);
    for (const row of writes) {
      if (row.attempt_id !== ancestorId || !["applied", "reconciled_applied"].includes(String(row.status))) continue;
      const index = Number(row.step_index);
      const step = testCase.steps[index];
      if (step?.action !== "http" || !step.assert?.length) continue;
      if (!steps.some(prior => prior.step_index === index && prior.status === "passed")) {
        missing.add(String(row.step_id));
      }
    }
    ancestorId = host.store.attempt(ancestorId)?.resumed_from_attempt_id ?? "";
  }
  return [...missing];
}

/** 用例级清理：按任务的 cleanupMode 决定是否执行，结果与失败原因都落库。 */
export async function cleanupCase(
  host: RunnerHost,
  input: {
    taskId: string;
    attemptId: string;
    testCase: TestCase;
    environment: Environment;
    account: Account;
    evidence: EvidenceWriter;
    mode: string;
    conclusion: string;
  },
): Promise<void> {
  if (input.mode === "never") {
    for (const resource of host.store.listResources(input.taskId, "created")) {
      host.store.markResource(String(resource.id), "retained", "任务策略为不清理");
    }
    return;
  }
  if (input.mode === "success" && input.conclusion !== "passed") return;
  if (!input.testCase.cleanup.length) return;
  const attempt = host.store.attempt(input.attemptId);
  // 清理前先用清理账号换取 token，注入到清理步骤的鉴权头（否则删除请求必然 401/403）。
  const cleanupVars: Record<string, unknown> = attempt ? (JSON.parse(attempt.vars_json) as Record<string, unknown>) : {};
  const auth = input.environment.auth ?? {};
  const taskRow = host.store.task(input.taskId);
  const snapshot = taskRow ? (JSON.parse(taskRow.snapshot_json) as { cleanupAccountId?: string | null }) : {};
  const cleanupAccountId = snapshot.cleanupAccountId ?? taskRow?.account_id ?? null;
  if (auth.type === "login" && auth.loginPath && cleanupAccountId) {
    const account = host.store.account(String(cleanupAccountId));
    const password = host.secrets.accountPassword(String(cleanupAccountId));
    if (account && password) {
      const base = (input.environment.apiBaseUrl || input.environment.baseUrl).replace(/\/+$/, "");
      try {
        const response = await fetch(`${base}${auth.loginPath}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            [auth.usernameField ?? "username"]: String(account.username),
            [auth.passwordField ?? "password"]: password,
          }),
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) {
          const payload = (await response.json()) as unknown;
          const token = readJsonPath(payload, auth.tokenJsonPath ?? "token");
          if (token.found && typeof token.value === "string") {
            cleanupVars["env.token"] = token.value;
            // 资产里的清理步骤可能自带 Authorization: Bearer ${adminToken}：
            // 用清理账号的 token 填充这些常见变量名，避免 401 导致清理失败。
            for (const name of ["adminToken", "cleanupToken", "token"]) {
              if (cleanupVars[name] === undefined || name === "adminToken") cleanupVars[name] = token.value;
            }
          }
        }
      } catch {
        /* 清理鉴权失败会在执行步骤里体现为 401/403，并记录为清理失败。 */
      }
    }
  }
  const context: ExecutionContext = {
    taskId: input.taskId,
    attemptId: input.attemptId,
    caseKey: "",
    environment: input.environment,
    account: input.account,
    vars: cleanupVars,
    signal: AbortSignal.timeout(30_000),
    evidence: input.evidence,
    recordEvidence: async (record) =>
      host.store.addEvidence({
        taskId: input.taskId,
        attemptId: input.attemptId,
        caseKey: "",
        stepIndex: record.stepIndex ?? null,
        kind: `cleanup-${record.kind}`,
        path: record.path ?? null,
        summary: record.summary,
        content: record.content,
      }),
    onStep: () => {},
    requestHuman: async () => {
      throw new Error("清理步骤不允许等待人工处理");
    },
    assertAllowedUrl: (url) => assertAllowedTargets(url, [], input.environment),
    beginWrite: () => ({ idempotencyKey: "" }),
    finishWrite: () => {},
  };
  const results = await runCleanupSteps(context, input.testCase.cleanup, 1000);
  const failures = results.filter((item) => !item.ok);
  // 只标记该用例自己创建的资源：其余用例的资源由其自己的清理步骤负责。
  for (const resource of host.store.listResources(input.taskId, "created", input.testCase.case_key)) {
    host.store.markResource(
      String(resource.id),
      failures.length ? "cleanup_failed" : "cleaned",
      failures.length ? failures.map((item) => item.error).join("; ").slice(0, 300) : "",
    );
  }
  host.store.addEvent(
    input.taskId,
    failures.length ? "warn" : "info",
    "cleanup",
    failures.length ? `清理失败 ${failures.length} 项` : "清理完成",
  );
}

/** 任务级兜底清理：处理用例清理后仍标记 created 的资源。 */
export async function stageCleanup(host: RunnerHost, taskId: string): Promise<void> {
  const resources = host.store.listResources(taskId, "created");
  const task = host.store.task(taskId)!;
  const input = JSON.parse(task.input_json) as TaskInput;
  if (!resources.length) {
    host.setStage(taskId, "cleanup", "没有需要清理的测试资源", "report");
    return;
  }
  if (input.cleanupMode === "never") {
    for (const resource of resources) host.store.markResource(String(resource.id), "retained", "任务策略为不清理");
    return;
  }
  host.setStage(taskId, "cleanup", `正在清理 ${resources.length} 个测试资源`, "cleanup");
  const snapshot = JSON.parse(task.snapshot_json) as {
    environment: { id: string; baseUrl: string; apiBaseUrl: string };
  };
  const base = (snapshot.environment.apiBaseUrl || snapshot.environment.baseUrl).replace(/\/+$/, "");
  for (const resource of resources) {
    const cleanup = JSON.parse(String(resource.cleanup_json ?? "{}")) as { method?: string; path?: string };
    if (!cleanup.path) {
      host.store.markResource(String(resource.id), "retained", "没有清理方式，保留");
      continue;
    }
    const path = cleanup.path.replace(/\$\{([\w.]+)\}/g, (match, key: string) => {
      // 资源行是唯一事实源：清理路径里任何 id 类占位符都解析为该资源的标识，
      // 不再依赖执行时变量（跨任务/跨尝试时变量可能已丢失）。
      if (key.endsWith("Id") || key.endsWith(".id")) return String(resource.identifier);
      return match;
    });
    try {
      // 清理请求同样需要鉴权：环境声明 login 时用任务账号换取 token；
      // 403/401 记录为清理失败并保留原因，不静默丢弃。
      const headers: Record<string, string> = {};
      // 注意：environment.auth 已经是对象，不能再 String() 一次（会变成 "[object Object]"）。
      const snapshotAuth = (JSON.parse(task.snapshot_json) as { environment?: { auth?: unknown } }).environment?.auth;
      const auth = (typeof snapshotAuth === "string" ? JSON.parse(snapshotAuth) : (snapshotAuth ?? {})) as {
        type?: string;
        loginPath?: string;
        usernameField?: string;
        passwordField?: string;
        tokenJsonPath?: string;
        headerName?: string;
        headerPrefix?: string;
      };
      const snapshot = JSON.parse(task.snapshot_json) as { cleanupAccountId?: string | null };
      const cleanupAccountId = snapshot.cleanupAccountId ?? task.account_id;
      if (auth.type === "login" && auth.loginPath && cleanupAccountId) {
        const account = host.store.account(cleanupAccountId);
        const password = host.secrets.accountPassword(String(cleanupAccountId));
        if (account && password) {
          const loginResponse = await fetch(`${base}${auth.loginPath}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              [auth.usernameField ?? "username"]: String(account.username),
              [auth.passwordField ?? "password"]: password,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (loginResponse.ok) {
            const payload = (await loginResponse.json()) as unknown;
            const token = readJsonPath(payload, auth.tokenJsonPath ?? "token");
            if (token.found && typeof token.value === "string") {
              headers[auth.headerName ?? "authorization"] = `${auth.headerPrefix ?? "Bearer "}${token.value}`;
            }
          }
        }
      }
      const response = await fetch(`${base}${path}`, {
        method: cleanup.method ?? "DELETE",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok || response.status === 404) {
        host.store.markResource(String(resource.id), "cleaned", `HTTP ${response.status}`);
      } else {
        host.store.markResource(String(resource.id), "cleanup_failed", `HTTP ${response.status}`);
      }
    } catch (error) {
      host.store.markResource(String(resource.id), "cleanup_failed", error instanceof Error ? error.message : "清理请求失败");
    }
  }
}
