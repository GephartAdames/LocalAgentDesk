/**
 * 计划与用例的程序校验。
 *
 * 为什么必须程序校验：模型可能引用不存在的规则、给出没有依据的断言、重复 case_key 或省略
 * 执行器。这些都必须变成可追溯的问题，而不是让报告跟着模型自述走。
 */
import type { TestCase, TestPlan } from "./types.js";
import { planSchema } from "./types.js";

export interface RuleRef {
  rule_key: string;
  status: string;
}

export interface ValidationIssue {
  severity: "high" | "medium" | "low";
  area: string;
  case_key?: string;
  rule_key?: string;
  issue: string;
}

export interface ValidationResult {
  ok: boolean;
  plan?: TestPlan;
  issues: ValidationIssue[];
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function validatePlan(
  candidate: unknown,
  rules: RuleRef[],
  options: { executors: string[]; allowedWrites: boolean; requiredRuleKeys?: string[] },
): ValidationResult {
  const issues: ValidationIssue[] = [];
  const parsed = planSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const problem of parsed.error.issues.slice(0, 12)) {
      issues.push({
        severity: "high",
        area: "schema",
        issue: `${problem.path.join(".") || "<root>"}: ${problem.message}`,
      });
    }
    return { ok: false, issues };
  }
  const plan = parsed.data;
  const known = new Map(rules.map((rule) => [rule.rule_key, rule.status]));
  const seen = new Set<string>();

  for (const item of plan.coverage) {
    for (const ruleKey of item.rule_keys) {
      if (!known.has(ruleKey)) {
        issues.push({
          severity: "high",
          area: "coverage",
          rule_key: ruleKey,
          issue: `覆盖点 ${item.id} 引用了不存在的规则 ${ruleKey}`,
        });
      }
    }
  }

  for (const testCase of plan.cases) {
    if (seen.has(testCase.case_key)) {
      issues.push({
        severity: "high",
        area: "case",
        case_key: testCase.case_key,
        issue: `case_key 重复：${testCase.case_key}`,
      });
    }
    seen.add(testCase.case_key);

    for (const ruleKey of testCase.rule_keys) {
      if (!known.has(ruleKey)) {
        issues.push({
          severity: "high",
          area: "case",
          case_key: testCase.case_key,
          rule_key: ruleKey,
          issue: `用例引用了不存在的规则 ${ruleKey}`,
        });
      }
    }
    if (!options.executors.includes(testCase.type)) {
      issues.push({
        severity: "high",
        area: "case",
        case_key: testCase.case_key,
        issue: `用例要求 ${testCase.type} 执行器，但任务未授权该执行器`,
      });
    }
    const stepAssertions = testCase.steps.flatMap((step) => ("assert" in step ? (step.assert ?? []) : []));
  // businessCode/json 断言的 expected 允许为 null（表示「字段必须为空」），schema 已校验类型。
    const allAssertions = [...testCase.assertions, ...stepAssertions];
    if (!allAssertions.length) {
      issues.push({
        severity: "high",
        area: "case",
        case_key: testCase.case_key,
        issue: "用例没有任何断言，无法判定通过或失败",
      });
    }
    for (const assertion of allAssertions) {
      for (const ruleKey of assertion.rule_keys) {
        if (!known.has(ruleKey)) {
          issues.push({
            severity: "high",
            area: "assertion",
            case_key: testCase.case_key,
            rule_key: ruleKey,
            issue: `断言引用了不存在的规则 ${ruleKey}`,
          });
        }
      }
    }
    // 读请求带请求体会被真实 HTTP 客户端拒绝：作为资产问题提示，不阻塞整份计划。
    for (const step of testCase.steps) {
      if (step.action !== "http") continue;
      if (step.method === "GET" && step.json !== undefined) {
        issues.push({
          severity: "medium",
          area: "step",
          case_key: testCase.case_key,
          issue: "GET 步骤带了 json 请求体，执行时会被忽略",
        });
      }
    }
    // 库存是会被前序用例消耗的可变数据：extract 里用 stock=50 这类精确相等筛选很脆弱，
    // 前一个用例下过单后就匹配不到，会变成假失败。要求改用区间比较。
    for (const step of testCase.steps) {
      if (step.action !== "http" || !step.extract) continue;
      for (const [name, path] of Object.entries(step.extract)) {
        if (/\bstock\s*==?\s*\d+/.test(path)) {
          issues.push({
            severity: "high",
            area: "step",
            case_key: testCase.case_key,
            issue: `extract ${name} 使用了库存精确相等筛选（${path}）；库存会被前序用例消耗，请改用 stock>0 / stock>=1 这类区间条件`,
          });
        }
      }
    }
    // 下单类写用例必须先从商品接口取到 sku：否则会拿空/错 sku 下单，
    // 响应变成 PRODUCT_NOT_FOUND，断言失败就失去测试意义。这是可执行性硬要求。
    const httpSteps = testCase.steps.filter((step): step is Extract<typeof step, { action: "http" }> => step.action === "http");
    const orderWrite = httpSteps.find(
      (step) => step.write && /order|订单/i.test(step.write.resourceType ?? ""),
    );
    if (orderWrite) {
      const skuRef = JSON.stringify(orderWrite.json ?? "").match(/\$\{([\w.]+)}/g) ?? [];
      const extractsSku = httpSteps.some(
        (step) =>
          step !== orderWrite &&
          step.extract &&
          Object.values(step.extract).some((path) => /sku/i.test(path)) &&
          httpSteps.indexOf(step) < httpSteps.indexOf(orderWrite),
      );
      if (skuRef.length && !extractsSku) {
        issues.push({
          severity: "high",
          area: "step",
          case_key: testCase.case_key,
          issue: "下单步骤使用了变量 sku，但前序没有从商品接口 extract 出 sku；请先 GET /api/products 并按库存过滤提取 sku",
        });
      }
    }
    if (!options.allowedWrites) {
      const writes = testCase.steps.filter(
        (step) => "action" in step && step.action === "http" && WRITE_METHODS.has((step as { method: string }).method),
      );
      if (writes.length) {
        issues.push({
          severity: "high",
          area: "case",
          case_key: testCase.case_key,
          issue: "任务未授权业务写入，但用例包含写请求",
        });
      }
    }
    if (testCase.cleanup.length && !testCase.steps.some((step) => "write" in step && step.write)) {
      issues.push({
        severity: "low",
        area: "case",
        case_key: testCase.case_key,
        issue: "用例有清理步骤，但写入步骤未声明 cleanup 来源",
      });
    }
    // 变量引用必须先有定义：否则执行阶段才失败，容易被误判成产品缺陷。
    issues.push(...validateVariableFlow(testCase));
  }

  const coveredRules = new Set(plan.cases.flatMap((testCase) => testCase.rule_keys));
  // 用户指定的范围要点：没有用例覆盖就是范围缺口，必须让计划重新生成。
  for (const ruleKey of options.requiredRuleKeys ?? []) {
    if (coveredRules.has(ruleKey)) continue;
    issues.push({
      severity: "high",
      area: "coverage",
      rule_key: ruleKey,
      issue: `任务要求覆盖的范围要点对应规则 ${ruleKey} 没有出现在任何用例中，请补充覆盖该规则的用例`,
    });
  }
  for (const rule of rules) {
    if (rule.status !== "confirmed") continue;
    if (!coveredRules.has(rule.rule_key)) {
      issues.push({
        severity: "medium",
        area: "coverage",
        rule_key: rule.rule_key,
        issue: `已确认规则 ${rule.rule_key} 没有被任何用例覆盖`,
      });
    }
  }

  const high = issues.filter((issue) => issue.severity === "high").length;
  return { ok: high === 0, plan: high === 0 ? plan : undefined, issues };
}

/** 用例可执行性：依赖未确认规则的用例阻塞，其余继续执行。 */
export function caseExecability(testCase: TestCase, rules: RuleRef[]): { execability: string; reason: string } {
  const pending = new Set(rules.filter((rule) => rule.status !== "confirmed").map((rule) => rule.rule_key));
  const blocked = testCase.rule_keys.filter((ruleKey) => pending.has(ruleKey));
  if (!blocked.length) return { execability: "executable", reason: "" };
  return {
    execability: "blocked",
    reason: `依赖未确认规则：${blocked.join(", ")}`,
  };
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

/** saveAs 同时登记原文与 `data.` 前缀形式，兼容模型的两种写法。 */
function defineSaveAs(defined: Set<string>, saveAs: string): void {
  defined.add(saveAs);
  const segments = saveAs.split(".");
  if (segments.length > 1) defined.add(segments[0]!);
  else defined.add(`data.${saveAs}`);
}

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

/** human.* 变量由资产编译器自动插入等待步骤补齐，因此在计划校验时不视为错误。 */
function isProvisionable(name: string): boolean {
  return name.startsWith("human.") && name.length > "human.".length;
}

/**
 * 变量是否可解析：精确命中，或命中某个已定义对象的前缀。
 * 模型常写 `${data.login.token}` 而登录步骤只 saveAs 了 `login`；把 `data.login` 与
 * `login` 一起登记后，前缀匹配即可闭合这类嵌套引用，不必要求模型逐一列出。
 */
function isResolved(name: string, defined: Set<string>): boolean {
  if (defined.has(name)) return true;
  for (const key of defined) {
    if (name.startsWith(`${key}.`)) return true;
  }
  return false;
}

/**
 * 变量流校验：每个 ${x} 必须有来源（内建变量、前序 saveAs、人工 answerVar）。
 *
 * 为什么必须做：模型会写出 ${data.productId} 这类从未被赋值的引用，执行时才失败，看起来像
 * 产品缺陷。提前在计划阶段拦截，才能把「资产有问题」和「产品有问题」分开。
 */
export function validateVariableFlow(testCase: TestCase): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  // 用例 data 中的键天然就是 ${data.key} 的来源；顶层同名写法一并允许。
  const defined = new Set(BUILTIN_VARS);
  for (const key of Object.keys(testCase.data ?? {})) {
    defined.add(`data.${key}`);
    defined.add(key);
  }
  for (const [index, step] of testCase.steps.entries()) {
    // write 规格的变量在写入后才存在（资源 id），由对账/清理解析，不在计划阶段判定。
    const { write: _writeSpec, ...stepForVars } = step as typeof step & { write?: unknown };
    const required = new Set<string>();
    collectVarRefs(stepForVars, required);
    // 同一步骤 extract 出的变量可用于本步骤的断言（先取响应再校验）。
    const stepExtract = "extract" in step && step.extract ? Object.keys(step.extract as Record<string, string>) : [];
    for (const name of required) {
      if (stepExtract.some((key) => name === key || name.startsWith(`${key}.`))) continue;
      if (isResolved(name, defined) || isProvisionable(name)) continue;
      // 变量不闭合属于「资产问题」，不是计划不可用：降级为 medium，由此用例在资产编译阶段被阻塞，
      // 其余用例继续执行。整份计划因个别用例的变量写法失败会浪费预算且掩盖真实覆盖。
      issues.push({
        severity: "medium",
        area: "variable",
        case_key: testCase.case_key,
        issue: `步骤 ${index + 1}（${step.action}）引用了未定义变量 \${${name}}；该变量不是内建变量、用例 data 键、前序 saveAs 或人工答案变量`,
      });
    }
    if ("saveAs" in step && typeof step.saveAs === "string" && step.saveAs) {
      defineSaveAs(defined, step.saveAs);
    }
    if ("extract" in step && step.extract) {
      for (const name of Object.keys(step.extract as Record<string, string>)) defineSaveAs(defined, name);
    }
    if (step.action === "human") defined.add(step.answerVar);
  }
  return issues;
}

/** 覆盖分母：按规则统计已确认规则中形成有效用例、可执行、已执行的数量。 */
export function coverageStats(
  rules: RuleRef[],
  cases: Array<{ rule_keys_json: string; execability: string }>,
  executedRuleKeys: Set<string>,
): {
  confirmedRules: number;
  pendingRules: number;
  rulesWithCases: number;
  rulesWithExecutableCases: number;
  rulesExecuted: number;
  uncoveredRuleKeys: string[];
  pendingRuleKeys: string[];
} {
  const confirmed = rules.filter((rule) => rule.status === "confirmed");
  const pending = rules.filter((rule) => rule.status !== "confirmed");
  const withCases = new Set<string>();
  const executable = new Set<string>();
  for (const testCase of cases) {
    const keys: string[] = JSON.parse(testCase.rule_keys_json);
    for (const key of keys) {
      withCases.add(key);
      if (testCase.execability === "executable") executable.add(key);
    }
  }
  const confirmedKeys = new Set(confirmed.map((rule) => rule.rule_key));
  return {
    confirmedRules: confirmed.length,
    pendingRules: pending.length,
    rulesWithCases: [...withCases].filter((key) => confirmedKeys.has(key)).length,
    rulesWithExecutableCases: [...executable].filter((key) => confirmedKeys.has(key)).length,
    rulesExecuted: [...executedRuleKeys].filter((key) => confirmedKeys.has(key)).length,
    uncoveredRuleKeys: [...confirmedKeys].filter((key) => !withCases.has(key)),
    pendingRuleKeys: pending.map((rule) => rule.rule_key),
  };
}
