/**
 * runner 的共享定义：数据目录布局、阶段标签、阶段错误与配置解析。
 *
 * 这些内容被控制器各分层与 HTTP 层共用；放在独立文件避免控制器分层之间互相 import。
 */
import { resolve } from "node:path";

export interface RunnerPaths {
  dataDir: string;
  databasePath: string;
  secretsPath: string;
  evidenceRoot: string;
  reportsRoot: string;
  settingsPath: string;
}

export function runnerPaths(dataDir: string): RunnerPaths {
  const root = resolve(dataDir, "runner");
  return {
    dataDir,
    databasePath: resolve(root, "runner.db"),
    secretsPath: resolve(root, "secrets.json"),
    evidenceRoot: resolve(root, "evidence"),
    reportsRoot: resolve(root, "reports"),
    settingsPath: resolve(root, "runner-settings.json"),
  };
}

export const STAGE_LABEL: Record<string, string> = {
  intake: "收集材料",
  "extract-rules": "理解需求",
  plan: "生成计划",
  review: "设计复核",
  "codex-review": "Codex 辅助审核",
  assets: "准备执行资产",
  execute: "执行测试",
  reconcile: "核对未知写入",
  cleanup: "清理数据",
  report: "生成报告",
  done: "完成",
};

/** 阶段级失败：任务进入 engine_error，阶段号留在 tasks.stage 供界面定位。 */
export class StageError extends Error {
  constructor(
    readonly stage: string,
    message: string,
  ) {
    super(message);
  }
}

/** 预算停止不是引擎错误：任务状态为 stopped_budget，并照常产出报告。 */
export class BudgetStop extends Error {}


/** 目标白名单：给了白名单就只允许这些源；否则只允许任务自己的环境源。 */
export function assertAllowedTargets(
  url: string,
  allowlist: string[],
  environment: { baseUrl: string; apiBaseUrl: string },
): void {
  const parsed = new URL(url);
  const sources = [environment.baseUrl, environment.apiBaseUrl].filter((item) => {
    try {
      return Boolean(item) && Boolean(new URL(item).host);
    } catch {
      return false;
    }
  });
  if (!allowlist.length && !sources.length) {
    throw new Error("当前环境未配置 HTTP 地址，不允许发起网络请求");
  }
  const allowed = allowlist.length
    ? allowlist.map((item) => new URL(item.includes("://") ? item : `http://${item}`).host)
    : sources.map((item) => new URL(item).host);
  if (!allowed.includes(parsed.host)) {
    throw new Error(`目标 ${parsed.host} 不在任务授权范围内（允许：${allowed.join(", ")}）`);
  }
}

export function parseEnvironment(input: unknown): {
  name: string;
  baseUrl: string;
  apiBaseUrl: string;
  healthPath: string;
  appVersion: string;
  browser: string;
  authJson: string;
  platform: string;
  deviceId: string;
  miniProgramName: string;
  entryMode: string;
} {
  if (!input || typeof input !== "object") throw new Error("环境配置无效");
  const source = input as Record<string, unknown>;
  const platformRaw = String(source.platform ?? "web").trim() || "web";
  if (!["web", "android", "ios"].includes(platformRaw)) {
    throw new Error("环境 platform 只能是 web、android 或 ios");
  }
  const deviceId = String(source.deviceId ?? "").trim();
  const miniProgramName = String(source.miniProgramName ?? "").trim();
  const entryMode = String(source.entryMode ?? "manual").trim() || "manual";
  if (entryMode !== "manual" && entryMode !== "auto") throw new Error("entryMode 只能是 manual 或 auto");
  const auth = (source.auth ?? {}) as Record<string, unknown>;
  const authJson = {
    type: ["none", "login", "basic"].includes(String(auth.type)) ? String(auth.type) : "none",
    ...(auth.loginPath ? { loginPath: String(auth.loginPath) } : {}),
    ...(auth.usernameField ? { usernameField: String(auth.usernameField) } : {}),
    ...(auth.passwordField ? { passwordField: String(auth.passwordField) } : {}),
    ...(auth.tokenJsonPath ? { tokenJsonPath: String(auth.tokenJsonPath) } : {}),
    ...(auth.headerName ? { headerName: String(auth.headerName) } : {}),
    ...(auth.headerPrefix ? { headerPrefix: String(auth.headerPrefix) } : {}),
    ...(auth.successJsonPath ? { successJsonPath: String(auth.successJsonPath) } : {}),
    ...(auth.successValue !== undefined ? { successValue: auth.successValue } : {}),
  };
  if (platformRaw === "android" || platformRaw === "ios") {
    if (!deviceId) throw new Error("手机环境必须指定 deviceId");
    return {
      name: String(source.name ?? "未命名环境"),
      baseUrl: String(source.baseUrl ?? "").trim(),
      apiBaseUrl: String(source.apiBaseUrl ?? source.baseUrl ?? "").trim(),
      healthPath: String(source.healthPath ?? ""),
      appVersion: String(source.appVersion ?? ""),
      browser: "none",
      authJson: JSON.stringify(authJson),
      platform: platformRaw,
      deviceId,
      miniProgramName,
      entryMode,
    };
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(String(source.baseUrl ?? ""));
  } catch {
    throw new Error("环境地址必须是 HTTP(S)");
  }
  if (!["http:", "https:"].includes(baseUrl.protocol)) throw new Error("环境地址必须是 HTTP(S)");
  const apiBaseUrl = source.apiBaseUrl ? new URL(String(source.apiBaseUrl)) : baseUrl;
  return {
    name: String(source.name ?? "未命名环境"),
    baseUrl: baseUrl.href.replace(/\/+$/, ""),
    apiBaseUrl: apiBaseUrl.href.replace(/\/+$/, ""),
    healthPath: String(source.healthPath ?? "/healthz"),
    appVersion: String(source.appVersion ?? ""),
    browser: String(source.browser ?? "auto"),
    authJson: JSON.stringify(authJson),
    platform: "web",
    deviceId: "",
    miniProgramName: "",
    entryMode: "manual",
  };
}

export function parseAccount(input: unknown): {
  environmentId: string;
  name: string;
  username: string;
  password: string;
  role: string;
} {
  if (!input || typeof input !== "object") throw new Error("账号配置无效");
  const source = input as Record<string, unknown>;
  const username = String(source.username ?? "").trim();
  if (!username) throw new Error("账号用户名不能为空");
  return {
    environmentId: String(source.environmentId ?? ""),
    name: String(source.name ?? username),
    username,
    password: "",
    role: String(source.role ?? "user"),
  };
}
