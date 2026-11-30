/**
 * 执行资产编译：把模型产出的用例变成「变量闭合」的可执行资产。
 *
 * 为什么需要单独一步：模型经常引用未赋值的 `${data.x}` 或写了 human 步骤却用别的变量名。
 * 直接执行会在中途失败，看起来像产品缺陷。编译阶段做两件确定的事：
 * 1. 把用例 `data` 里的字面值注入变量（`${data.sku}` 之类由此闭合）。
 * 2. 对只有 `${human.x}` 引用、却没有对应 human 步骤的情况，在首次使用前插入一个
 *    「人工提供 x」步骤——这正是需求要求的行为：缺凭据或验证码时进入等待。
 * 其余仍无法闭合的引用（例如自造的业务数据）保持为错误，交给计划校验重试。
 */
import type { TestCase } from "./types.js";

export interface CompiledAsset {
  testCase: TestCase;
  /** 编译器自动插入的人工步骤说明，写入资产 note 便于审查。 */
  insertedHumanSteps: Array<{ index: number; variable: string }>;
  /** 仍然无法闭合的变量引用。 */
  unresolved: Array<{ stepIndex: number; action: string; variable: string }>;
}

const BUILTIN_VARS = new Set([
  "acct.username",
  "acct.password",
  "acct.role",
  "env.baseUrl",
  "env.apiBaseUrl",
  "env.token",
  "idempotency.key",
]);

function collectVarRefs(value: unknown, into: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/\$\{([a-zA-Z0-9_.-]+)\}/g)) into.add(match[1]!);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectVarRefs(item, into);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) collectVarRefs(item, into);
  }
}

function defineFromSaveAs(defined: Set<string>, saveAs: string): void {
  defined.add(saveAs);
  const segments = saveAs.split(".");
  if (segments.length > 1) defined.add(segments[0]!);
  else defined.add(`data.${saveAs}`);
}

function isResolved(name: string, defined: Set<string>): boolean {
  if (defined.has(name)) return true;
  for (const key of defined) if (name.startsWith(`${key}.`)) return true;
  return false;
}

export function compileCase(testCase: TestCase): CompiledAsset {
  // data 里的每个键都可作为 ${data.key} 使用；同时暴露顶层 ${key} 以兼容模型写法。
  const defined = new Set(BUILTIN_VARS);
  for (const key of Object.keys(testCase.data ?? {})) {
    defined.add(`data.${key}`);
    defined.add(key);
  }
  const steps: TestCase["steps"] = [];
  const insertedHumanSteps: CompiledAsset["insertedHumanSteps"] = [];

  for (const step of testCase.steps) {
    // write 规格里的 ${...} 引用的是「本次写入产出的资源标识」，执行时还不存在，
    // 由对账/清理阶段用 outbox 记录的资源 id 解析。这里不参与编译期变量闭合判断。
    const { write: _writeSpec, ...stepForVars } = step as typeof step & { write?: unknown };
    const required = new Set<string>();
    collectVarRefs(stepForVars, required);
    const stepExtract = "extract" in step && step.extract ? Object.keys(step.extract as Record<string, string>) : [];
    for (const variable of required) {
      if (stepExtract.some((key) => variable === key || variable.startsWith(`${key}.`))) continue;
      if (isResolved(variable, defined)) continue;
      const autoProvisionable = variable.startsWith("human.") && variable.length > "human.".length;
      if (autoProvisionable) {
        // 需要人工提供的值：插入等待步骤，变量名即交互答案变量，保证后续引用必然闭合。
        steps.push({
          action: "human",
          kind: /captcha|code|验证码/i.test(variable) ? "captcha" : "config",
          prompt: `请提供 ${variable.replace(/^human\./, "")}（测试执行需要该值，无法自动生成）`,
          answerVar: variable,
        });
        insertedHumanSteps.push({ index: steps.length - 1, variable });
        defined.add(variable);
      }
    }
    steps.push(step);
    if ("saveAs" in step && typeof step.saveAs === "string" && step.saveAs) defineFromSaveAs(defined, step.saveAs);
    if ("extract" in step && step.extract) {
      for (const name of Object.keys(step.extract as Record<string, string>)) defineFromSaveAs(defined, name);
    }
    if (step.action === "human") defined.add(step.answerVar);
  }

  // 重新扫描：编译后仍缺失的引用（多为自造业务数据）必须报错。
  const unresolved: CompiledAsset["unresolved"] = [];
  steps.forEach((step, stepIndex) => {
    const { write: _writeSpec, ...stepForVars } = step as typeof step & { write?: unknown };
    const required = new Set<string>();
    collectVarRefs(stepForVars, required);
    for (const variable of required) {
      if (!isResolved(variable, defined)) unresolved.push({ stepIndex, action: step.action, variable });
    }
  });

  return {
    testCase: { ...testCase, steps },
    insertedHumanSteps,
    unresolved,
  };
}

export function compileCases(cases: TestCase[]): Array<CompiledAsset & { caseKey: string }> {
  return cases.map((testCase) => ({ ...compileCase(testCase), caseKey: testCase.case_key }));
}
