/**
 * UI 执行器：真实浏览器（playwright-core）+ 页面断言 + 截图/轨迹 + 人工接管。
 *
 * 选择 playwright-core 的原因：仓库已依赖 1.59.1，且不下载额外浏览器包；可执行文件由
 * runner 设置或环境变量给出，找不到时给出可操作错误而不是静默降级到假执行。
 *
 * 人工接管：`human` 动作发起交互并等待答案；答案到达后同一步骤继续，页面与登录态保留。
 */
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import type { Assertion, Locator, UiStep } from "./types.js";
import type { AssertionResult, ExecutionContext, StepOutcome } from "./exec-context.js";
import { HumanWait, StepFailure } from "./exec-context.js";
import { interpolateValue, sameValue } from "./vars.js";

// playwright-core 只提供运行时 API，类型从同包 types 导出。
import type { Browser, BrowserContext, Page } from "playwright-core";

type ChromiumModule = {
  chromium: {
    launch(options: { executablePath: string; headless: boolean; args?: string[] }): Promise<Browser>;
  };
};

const KNOWN_LAYOUTS = [
  // Playwright 官方缓存布局：<cache>/chromium_headless_shell-<rev>/chrome-headless-shell-<platform>/chrome-headless-shell
  "chrome-headless-shell-mac-arm64/chrome-headless-shell",
  "chrome-headless-shell-mac-x64/chrome-headless-shell",
  "chrome-headless-shell-linux/chrome-headless-shell",
  "chrome-linux/headless_shell",
  // 完整 Chromium 布局（无 headless shell 时可用）。
  "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
  "chrome-linux/chrome",
];

/** 扫描 Playwright 缓存目录，按真实安装布局找可执行文件；版本号不写死。 */
function discoverChromium(root: string): string {
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return "";
  }
  const shells = entries
    .filter((name) => name.startsWith("chromium_headless_shell-"))
    .sort()
    .reverse();
  const full = entries.filter((name) => /^chromium-\d+$/.test(name)).sort().reverse();
  for (const dir of [...shells, ...full]) {
    for (const layout of KNOWN_LAYOUTS) {
      const candidate = resolve(root, dir, layout);
      if (existsSync(candidate)) return candidate;
    }
  }
  return "";
}

/** 解析浏览器可执行文件：显式设置 > PLAYWRIGHT_CHROMIUM_EXECUTABLE > 缓存目录实测。 */
export function resolveBrowserExecutable(configured: string): string {
  if (configured && existsSync(configured)) return configured;
  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH || resolve(process.env.HOME || "", "Library/Caches/ms-playwright");
  const discovered = discoverChromium(root);
  if (discovered) return discovered;
  throw new Error(
    "找不到可用的 Chromium 可执行文件。请在设置中填写浏览器路径，或安装 Playwright 浏览器后重试。",
  );
}

export async function launchBrowser(executable: string): Promise<Browser> {
  const moduleName = "playwright-core";
  const { chromium } = (await import(moduleName)) as ChromiumModule;
  return chromium.launch({
    executablePath: executable,
    headless: process.env.RUNNER_HEADLESS === "0" ? false : true,
    args: ["--disable-dev-shm-usage"],
  });
}

function locatorFor(page: Page, locator: Locator) {
  switch (locator.strategy) {
    case "testid":
      return page.getByTestId(locator.value);
    case "label":
      return page.getByLabel(locator.value, { exact: locator.exact });
    case "role":
      return page.getByRole((locator.name || "button") as "button", { name: locator.value, exact: locator.exact });
    case "placeholder":
      return page.getByPlaceholder(locator.value, { exact: locator.exact });
    case "text":
      return page.getByText(locator.value, { exact: locator.exact });
    default:
      return page.locator(locator.value);
  }
}

/**
 * 断言重试窗口：页面在点击后可能仍在异步渲染或跳转。
 * 只对「可见性 / 文本 / URL」做短轮询（默认 6 秒），不改变期望值，也不吞掉真实失败。
 */
const UI_ASSERT_TIMEOUT_MS = 6000;

async function waitUntil(check: () => Promise<boolean>, timeoutMs = UI_ASSERT_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function evaluatePageAssertions(
  page: Page,
  assertions: Assertion[],
): Promise<AssertionResult[]> {
  const results: AssertionResult[] = [];
  for (const [index, assertion] of assertions.entries()) {
    const base = { index, rule_keys: assertion.rule_keys, name: assertion.name ?? assertion.target };
    if (assertion.target === "visible") {
      const locator = locatorFor(page, assertion.locator).first();
      const visible = await waitUntil(() => locator.isVisible().catch(() => false));
      const count = await locator.count().catch(() => 0);
      results.push({
        ...base,
        target: "visible",
        expected: true,
        actual: visible ? "visible" : count > 0 ? "exists-but-hidden" : "not-found",
        passed: visible,
        detail: `可见性 ${assertion.locator.strategy}=${assertion.locator.value}（元素${count} 个）`,
      });
      continue;
    }
    if (assertion.target === "text") {
      const locator = locatorFor(page, assertion.locator).first();
      await waitUntil(async () => (await locator.innerText().catch(() => "")).includes(assertion.contains));
      const text = await locator.innerText().catch(() => "");
      const passed = text.includes(assertion.contains);
      results.push({ ...base, target: "text", expected: assertion.contains, actual: text.slice(0, 300), passed, detail: `文本包含 ${assertion.contains}` });
      continue;
    }
    if (assertion.target === "url") {
      await waitUntil(async () => page.url().includes(assertion.contains));
      const url = page.url();
      const passed = url.includes(assertion.contains);
      results.push({ ...base, target: "url", expected: assertion.contains, actual: url, passed, detail: "URL 检查" });
      continue;
    }
    results.push({
      ...base,
      target: assertion.target,
      expected: null,
      actual: null,
      passed: false,
      detail: `UI 执行器不支持断言类型 ${assertion.target}`,
    });
  }
  return results;
}

export interface UiSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  tracePath: string;
}

export async function openUiSession(input: {
  executable: string;
  baseUrl: string;
  evidenceRoot: string;
  taskId: string;
  attemptId: string;
  context: ExecutionContext;
}): Promise<UiSession> {
  const browser = await launchBrowser(input.executable);
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, ignoreHTTPSErrors: true });
  const tracePath = resolve(input.evidenceRoot, input.taskId, `trace-${input.attemptId}-${randomUUID()}.zip`);
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  const page = await context.newPage();
  const consoleLines: string[] = [];
  page.on("console", (message) => {
    if (consoleLines.length < 200) consoleLines.push(`${message.type()}: ${message.text()}`.slice(0, 500));
  });
  page.on("pageerror", (error) => {
    if (consoleLines.length < 200) consoleLines.push(`pageerror: ${error.message}`.slice(0, 500));
  });
  input.context.vars["ui.console"] = consoleLines;
  return { browser, context, page, tracePath };
}

async function captureScreenshot(session: UiSession, context: ExecutionContext, stepIndex: number, label: string): Promise<string> {
  const name = `ui-${stepIndex + 1}-${label.replace(/[^\w.-]/g, "_").slice(0, 40) || "shot"}-${randomUUID()}.png`;
  const path = await context.evidence.writeBytes(name, await session.page.screenshot({ fullPage: true }));
  return context.recordEvidence({ kind: "screenshot", path, summary: `页面截图 ${label}`, stepIndex });
}

export async function executeUiStep(
  session: UiSession,
  context: ExecutionContext,
  step: UiStep,
  stepIndex: number,
): Promise<StepOutcome> {
  const stepId = step.id ?? `s${stepIndex + 1}`;
  const interpolated = interpolateValue(step, context.vars) as UiStep;
  const outcome: StepOutcome = {
    index: stepIndex,
    stepId,
    action: interpolated.action,
    status: "passed",
    requestSummary: "",
    responseSummary: "",
    error: "",
    assertions: [],
    evidenceIds: [],
    vars: {},
  };
  const page = session.page;
  const base = context.environment.baseUrl.replace(/\/+$/, "");

  const applyAssertions = async (assertions: Assertion[] | undefined): Promise<void> => {
    if (!assertions?.length) return;
    const results = await evaluatePageAssertions(page, assertions);
    outcome.assertions.push(...results);
    const failed = results.filter((item) => !item.passed);
    if (failed.length) {
      outcome.status = "failed";
      outcome.error = `页面断言失败：${failed.map((item) => `${item.name}（实际 ${JSON.stringify(item.actual)}）`).join("；")}`;
      outcome.evidenceIds.push(
        await context.recordEvidence({
          kind: "ui-assertion-failure",
          summary: outcome.error.slice(0, 300),
          content: { assertions: results, url: page.url() },
          stepIndex,
        }),
      );
      outcome.evidenceIds.push(await captureScreenshot(session, context, stepIndex, "assertion-failure"));
    }
  };

  try {
    switch (interpolated.action) {
    case "goto": {
      const url = interpolated.path.startsWith("http") ? interpolated.path : `${base}${interpolated.path}`;
      context.assertAllowedUrl(url);
      outcome.requestSummary = `GET ${url}`;
      // 页面自身可能立刻跳转（/orders → /login）：这种中断不代表步骤失败，
      // 只要最终落点可判定就继续，交给后续断言判断是否符合预期。
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (!/interrupted by another navigation|net::ERR_ABORTED/i.test(message)) throw error;
        await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      });
      outcome.responseSummary = `已打开 ${page.url()}`;
      await applyAssertions(interpolated.assert);
      break;
    }
    case "fill": {
      const locator = locatorFor(page, interpolated.locator).first();
      await locator.waitFor({ state: "visible", timeout: 15_000 });
      // 下拉框不能用 fill：资产里对 select 写 fill 是常见写法，这里按元素类型分流，
      // 记录分流事实，避免把它当作产品缺陷。
      // 数量等变量插值后可能是数字：Playwright 的 fill 只接受字符串，
      // 这是资产写法问题，统一转成字符串而不是让它变成执行失败。
      const fillValue = typeof interpolated.value === "string" ? interpolated.value : String(interpolated.value);
      const tagName = await locator.evaluate((element) => element.tagName.toLowerCase());
      if (tagName === "select") {
        await locator.selectOption(fillValue);
        outcome.requestSummary = `select ${interpolated.locator.strategy}=${interpolated.locator.value} value=${interpolated.value}`;
        context.onAssetCorrection?.({
          kind: "select-fill",
          detail: { locator: interpolated.locator, value: interpolated.value },
        });
      } else {
        await locator.fill(fillValue);
        outcome.requestSummary = `fill ${interpolated.locator.strategy}=${interpolated.locator.value}`;
      }
      break;
    }
    case "click": {
      const locator = locatorFor(page, interpolated.locator).first();
      await locator.waitFor({ state: "visible", timeout: 15_000 });
      await locator.click();
      outcome.requestSummary = `click ${interpolated.locator.strategy}=${interpolated.locator.value}`;
      break;
    }
    case "select": {
      const locator = locatorFor(page, interpolated.locator).first();
      await locator.selectOption(interpolated.value);
      outcome.requestSummary = `select ${interpolated.locator.value} = ${interpolated.value}`;
      break;
    }
    case "press": {
      if (interpolated.locator) await locatorFor(page, interpolated.locator).first().press(interpolated.key);
      else await page.keyboard.press(interpolated.key);
      outcome.requestSummary = `press ${interpolated.key}`;
      break;
    }
    case "waitFor": {
      if (interpolated.locator) {
        await locatorFor(page, interpolated.locator).first().waitFor({ state: "visible", timeout: 20_000 });
      }
      if (interpolated.ms) await page.waitForTimeout(interpolated.ms);
      await applyAssertions(interpolated.assert);
      outcome.requestSummary = `waitFor ${interpolated.locator?.value ?? `${interpolated.ms}ms`}`;
      break;
    }
    case "wait": {
      await page.waitForTimeout(interpolated.ms);
      outcome.requestSummary = `wait ${interpolated.ms}ms`;
      break;
    }
    case "screenshot": {
      outcome.evidenceIds.push(await captureScreenshot(session, context, stepIndex, interpolated.label ?? "manual"));
      outcome.requestSummary = "screenshot";
      break;
    }
    case "assert": {
      await applyAssertions(interpolated.assert);
      outcome.requestSummary = "assert";
      break;
    }
    case "human": {
      outcome.requestSummary = `human ${interpolated.kind}`;
      const answer = await context.requestHuman({
        kind: interpolated.kind,
        prompt: interpolated.prompt,
        stepIndex,
        answerVariable: interpolated.answerVar,
      });
      outcome.vars[interpolated.answerVar] = answer;
      context.vars[interpolated.answerVar] = answer;
      outcome.responseSummary = `已收到人工输入（${answer.length} 字符）`;
      break;
    }
    default: {
      outcome.status = "failed";
      outcome.error = `不支持的 UI 动作：${(interpolated as { action: string }).action}`;
    }
    }
  } catch (error) {
    // 浏览器 API 抛出的错误（定位超时、strict mode、元素类型不符）必须变成带步骤号的
    // StepFailure：否则控制器拿不到 step_index，既无法记录步骤也做不了定位修复。
    if (error instanceof StepFailure) throw error;
    const message = error instanceof Error ? error.message.split("\n")[0]! : String(error);
    outcome.status = "failed";
    outcome.error = `UI 步骤失败：${message}`;
    outcome.evidenceIds.push(
      await context.recordEvidence({
        kind: "ui-step-error",
        summary: outcome.error.slice(0, 300),
        content: { action: interpolated.action, url: page.url(), message },
        stepIndex,
      }).catch(() => ""),
    );
    outcome.evidenceIds = outcome.evidenceIds.filter(Boolean);
    await captureScreenshot(session, context, stepIndex, "step-error").catch(() => "");
  }

  if (outcome.status === "passed") {
    outcome.evidenceIds.push(await captureScreenshot(session, context, stepIndex, interpolated.action));
  } else if (outcome.status === "failed") {
    throw new StepFailure(outcome, outcome.error);
  }
  return outcome;
}

export async function closeUiSession(
  session: UiSession,
  context: ExecutionContext,
  options: { downloadTrace: boolean },
): Promise<void> {
  try {
    if (options.downloadTrace) {
      await session.context.tracing.stop({ path: session.tracePath });
      await context.recordEvidence({
        kind: "trace",
        path: session.tracePath,
        summary: "浏览器轨迹（screenshots+snapshots）",
      });
    } else {
      await session.context.tracing.stop();
    }
  } catch {
    /* 轨迹写入失败不应掩盖真正的执行错误。 */
  }
  await session.context.close().catch(() => {});
  await session.browser.close().catch(() => {});
}

/** 人工接管后仍可能命中的分支：登录页出现时由控制器发起 login 交互。 */
export function humanWaitOutcome(error: unknown): HumanWait | null {
  return error instanceof HumanWait ? error : null;
}

export function isHumanWait(error: unknown): error is HumanWait {
  return error instanceof HumanWait;
}

export { sameValue };
