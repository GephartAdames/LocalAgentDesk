/**
 * 首个真机验收路径：查询。人工打开小程序后，按搜索 → 打开详情 → 核验预期文案 → 截图取证。
 * 不编造小程序名或预期文案；缺少这些输入时拒绝生成。
 */
import { caseSchema, type TestCase } from "./types.js";

export interface QueryFlowInput {
  caseKey?: string;
  title?: string;
  ruleKeys?: string[];
  miniProgramName: string;
  searchText: string;
  expectedText: string;
  platform: "android" | "ios";
  searchLocator?: { strategy: "text" | "desc" | "accessibilityId" | "testid" | "label"; value: string };
  resultLocator?: { strategy: "text" | "desc" | "accessibilityId" | "testid" | "label"; value: string };
}

export function buildMobileQueryCase(input: QueryFlowInput): TestCase {
  const name = input.miniProgramName.trim();
  const search = input.searchText.trim();
  const expected = input.expectedText.trim();
  if (!name || !search || !expected) {
    throw new Error("查询用例需要提供小程序名称、搜索词和明确的预期文案，不能编造");
  }
  const ruleKeys = input.ruleKeys?.length ? input.ruleKeys : ["R-query"];
  const searchLocator = input.searchLocator ?? { strategy: "text" as const, value: "搜索" };
  const resultLocator = input.resultLocator ?? { strategy: "text" as const, value: search };
  return caseSchema.parse({
    case_key: input.caseKey ?? `mobile_query_${input.platform}`,
    title: input.title ?? `在「${name}」中搜索「${search}」并核验「${expected}」`,
    purpose: `在已打开的小程序「${name}」中完成一次查询，并核验详情出现预期文案。`,
    rule_keys: ruleKeys,
    type: "mobile",
    preconditions: [`微信已登录`, `小程序「${name}」已由人工打开`],
    steps: [
      {
        id: "s1",
        action: "human",
        kind: "login",
        prompt: `请确认微信已登录，并已打开小程序「${name}」，完成后继续`,
        answerVar: "human.ready",
      },
      { id: "s2", action: "observe" },
      { id: "s3", action: "tap", locator: searchLocator },
      { id: "s4", action: "type", text: search, locator: searchLocator },
      { id: "s5", action: "tap", locator: resultLocator },
      {
        id: "s6",
        action: "assert",
        assert: [{ target: "screenText", contains: expected, rule_keys: ruleKeys }],
      },
      { id: "s7", action: "screenshot", label: "query-detail" },
    ],
    assertions: [{ target: "screenText", contains: expected, rule_keys: ruleKeys }],
  });
}
