/**
 * 手机执行器：统一走 MobileController。每步动作后重新观察；控件树为空时保留截图并可走识别兜底。
 */
import { resolve } from "node:path";
import type { Assertion, Step } from "./types.js";
import type { AssertionResult, ExecutionContext, StepOutcome } from "./exec-context.js";
import { StepFailure } from "./exec-context.js";
import {
  findNode,
  needsImeVerification,
  observationText,
  type MobileController,
  type MobileLocator,
  type MobileObservation,
  type MobilePageState,
} from "./mobile-types.js";
import { interpolateValue } from "./vars.js";

export interface MobileSession {
  controller: MobileController;
  lastObservation: MobileObservation | null;
}

export function openMobileSession(controller: MobileController): MobileSession {
  return { controller, lastObservation: null };
}

export async function closeMobileSession(session: MobileSession | null): Promise<void> {
  if (!session) return;
  await session.controller.close?.();
}

export function pagesSeemCompatible(previous: MobilePageState | undefined, current: MobileObservation, accountHint?: string): boolean {
  if (!previous) return true;
  if (previous.platform !== current.pageState.platform || previous.deviceId !== current.pageState.deviceId) return false;
  if (previous.app && current.pageState.app && previous.app !== current.pageState.app) return false;
  if (previous.bundle && current.pageState.bundle && previous.bundle !== current.pageState.bundle) return false;
  if (accountHint && current.pageState.raw && current.pageState.raw.includes("未登录")) return false;
  return true;
}

function asLocator(value: unknown): MobileLocator {
  const locator = value as MobileLocator;
  if (!locator?.strategy || !locator.value) throw new Error("步骤缺少有效定位");
  return locator;
}

export function evaluateMobileAssertions(observation: MobileObservation, assertions: Assertion[]): AssertionResult[] {
  const text = observationText(observation);
  return assertions.map((assertion, index) => {
    const base = { index, rule_keys: assertion.rule_keys, name: assertion.name ?? assertion.target };
    if (assertion.target === "screenText" || assertion.target === "bodyText") {
      const expected = assertion.target === "screenText" || assertion.target === "bodyText" ? assertion.contains : "";
      const passed = text.includes(expected);
      return {
        ...base,
        target: assertion.target,
        expected,
        actual: text.slice(0, 500),
        passed,
        detail: passed ? `屏幕文本包含「${expected}」` : `屏幕文本未包含「${expected}」`,
      };
    }
    if (assertion.target === "pageState") {
      const record = observation.pageState as unknown as Record<string, unknown>;
      const actual = record[assertion.path];
      const passed = String(actual ?? "") === String(assertion.expected ?? "");
      return {
        ...base,
        target: "pageState",
        expected: assertion.expected,
        actual,
        passed,
        detail: `pageState.${assertion.path}`,
      };
    }
    if (assertion.target === "visible") {
      const node = findNode(observation, assertion.locator as MobileLocator);
      const passed = Boolean(node);
      return {
        ...base,
        target: "visible",
        expected: true,
        actual: passed ? "visible" : "not-found",
        passed,
        detail: `控件 ${assertion.locator.strategy}=${assertion.locator.value}`,
      };
    }
    if (assertion.target === "text") {
      const node = findNode(observation, assertion.locator as MobileLocator);
      const actual = node ? `${node.text} ${node.desc}`.trim() : "";
      const passed = actual.includes(assertion.contains);
      return {
        ...base,
        target: "text",
        expected: assertion.contains,
        actual,
        passed,
        detail: `控件文本包含 ${assertion.contains}`,
      };
    }
    return {
      ...base,
      target: assertion.target,
      expected: null,
      actual: null,
      passed: false,
      detail: `手机执行器不支持断言类型 ${assertion.target}`,
    };
  });
}

async function rememberObservation(
  session: MobileSession,
  context: ExecutionContext,
  observation: MobileObservation,
  stepIndex: number,
): Promise<string[]> {
  session.lastObservation = observation;
  context.vars["mobile.pageState"] = observation.pageState;
  context.vars["mobile.screenText"] = observationText(observation).slice(0, 2000);
  context.vars["mobile.source"] = observation.source;
  const evidenceIds: string[] = [];
  if (observation.nodes.length) {
    evidenceIds.push(
      await context.recordEvidence({
        kind: "ui-tree",
        summary: `手机控件树 ${observation.nodes.length} 个节点`,
        content: observation.nodes.slice(0, 200),
        stepIndex,
      }),
    );
  }
  if (observation.screenshotBase64 && context.evidence.writeBytes) {
    const name = `mobile-${stepIndex + 1}-${Date.now()}.png`;
    const path = await context.evidence.writeBytes(name, Buffer.from(observation.screenshotBase64, "base64"));
    evidenceIds.push(await context.recordEvidence({ kind: "screenshot", path, summary: "手机屏幕截图", stepIndex }));
    observation.screenshotPath = path;
  } else if (observation.screenshotPath) {
    evidenceIds.push(
      await context.recordEvidence({ kind: "screenshot", path: observation.screenshotPath, summary: "手机屏幕截图", stepIndex }),
    );
  }
  if (!observation.nodes.length && observation.screenText) {
    evidenceIds.push(
      await context.recordEvidence({
        kind: "ocr",
        summary: "控件树为空，使用屏幕文本兜底",
        content: observation.screenText.slice(0, 2000),
        stepIndex,
      }),
    );
  }
  return evidenceIds;
}

async function reobserve(session: MobileSession, context: ExecutionContext, stepIndex: number): Promise<{ observation: MobileObservation; evidenceIds: string[] }> {
  const observation = await session.controller.observe();
  const evidenceIds = await rememberObservation(session, context, observation, stepIndex);
  return { observation, evidenceIds };
}

export async function executeMobileStep(
  session: MobileSession,
  context: ExecutionContext,
  step: Step,
  index: number,
): Promise<StepOutcome> {
  const interpolated = interpolateValue(step, context.vars) as Step & {
    text?: string;
    locator?: MobileLocator;
    from?: { x: number; y: number };
    to?: { x: number; y: number };
    durationMs?: number;
    ms?: number;
    label?: string;
    assert?: Assertion[];
  };
  const base: StepOutcome = {
    index,
    stepId: interpolated.id ?? `s${index + 1}`,
    action: interpolated.action,
    status: "passed",
    requestSummary: interpolated.action,
    responseSummary: "",
    error: "",
    assertions: [],
    evidenceIds: [],
    vars: {},
  };
  try {
    switch (interpolated.action) {
      case "observe": {
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.responseSummary = `观察完成，控件 ${observation.nodes.length} 个，来源 ${observation.source}`;
        break;
      }
      case "tap": {
        await session.controller.tap(asLocator(interpolated.locator));
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.requestSummary = `tap ${interpolated.locator?.strategy}=${interpolated.locator?.value}`;
        base.responseSummary = `点击后控件 ${observation.nodes.length} 个`;
        break;
      }
      case "type": {
        const text = String(interpolated.text ?? "");
        await session.controller.type(text, { locator: interpolated.locator, verify: false });
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.requestSummary = `type ${text.slice(0, 80)}`;
        if (needsImeVerification(text) && !observationText(observation).includes(text)) {
          throw new Error(`中文或非常规输入未回显：未能在当前页面读到「${text}」。请检查输入法，或转人工接管`);
        }
        base.responseSummary = "输入完成并已回读";
        break;
      }
      case "swipe": {
        if (!interpolated.from || !interpolated.to) throw new Error("滑动步骤需要 from 与 to 坐标");
        await session.controller.swipe({ from: interpolated.from, to: interpolated.to, durationMs: interpolated.durationMs });
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.requestSummary = `swipe (${interpolated.from.x},${interpolated.from.y}) -> (${interpolated.to.x},${interpolated.to.y})`;
        base.responseSummary = `滑动后控件 ${observation.nodes.length} 个`;
        break;
      }
      case "back": {
        await session.controller.back();
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.responseSummary = `返回后控件 ${observation.nodes.length} 个`;
        break;
      }
      case "screenshot": {
        const label = interpolated.label || "shot";
        const name = `mobile-${index + 1}-${label.replace(/[^\w.-]/g, "_")}.png`;
        const target = resolve(context.evidence.root, context.taskId, name);
        const shot = await session.controller.screenshot(target);
        if (shot.base64 && !shot.path && context.evidence.writeBytes) {
          shot.path = await context.evidence.writeBytes(name, Buffer.from(shot.base64, "base64"));
        }
        if (shot.path) {
          base.evidenceIds.push(await context.recordEvidence({ kind: "screenshot", path: shot.path, summary: `手机截图 ${label}`, stepIndex: index }));
        }
        base.responseSummary = `已保存截图 ${label}`;
        break;
      }
      case "wait": {
        await new Promise((resolveWait) => setTimeout(resolveWait, interpolated.ms ?? 500));
        const { evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.responseSummary = `等待 ${interpolated.ms ?? 500}ms`;
        break;
      }
      case "assert": {
        const { observation, evidenceIds } = await reobserve(session, context, index);
        base.evidenceIds = evidenceIds;
        base.assertions = evaluateMobileAssertions(observation, interpolated.assert ?? []);
        break;
      }
      default:
        throw new Error(`手机执行器不支持步骤 ${interpolated.action}`);
    }
  } catch (error) {
    if (error instanceof StepFailure) throw error;
    base.status = "failed";
    base.error = error instanceof Error ? error.message : String(error);
    throw new StepFailure(base, base.error);
  }
  const failed = base.assertions.filter((item) => !item.passed);
  if (failed.length) {
    base.status = "failed";
    base.error = failed.map((item) => item.detail).join("；");
    throw new StepFailure(base, base.error);
  }
  return base;
}
