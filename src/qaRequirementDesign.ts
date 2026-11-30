import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { apiPlanHasSource, reviewedApiExecutionFacts, reviewedApiPlanSchema } from "./qaReviewedApiPlan.js";
import { browserPlanHasSource, reviewedBrowserPlanSchema } from "./qaReviewedBrowserPlan.js";
import type { QaRun } from "./qaLoopTypes.js";

type DesignCase = NonNullable<QaRun["designCases"]>[number];
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const text = z.string().trim().min(1);
const citations = z.array(z.number().int().positive()).min(1);
const businessCase = z.object({
  id: text.max(80), title: text.max(300), preconditions: text.optional(),
  steps: z.array(text).min(1), expected: text, ruleIds: citations, apiPlan: z.unknown().optional(), browserPlan: z.unknown().optional(),
});
const outlineReply = z.union([
  z.object({ status: z.literal("blocked"), reason: text }),
  z.object({
    coverage: z.array(text).min(1),
    samples: z.array(z.object({ title: text, expected: text, ruleIds: citations })).min(1).max(3),
  }),
]);
const directionReply = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("guide"), guidance: text }),
  z.object({ decision: z.literal("block"), reason: text }),
]);
const reviewReply = z.object({
  decision: z.enum(["approve", "revise", "block"]),
  reason: text.max(2000),
});
type Verdict = z.infer<typeof reviewReply>;

function modelReply<T>(raw: unknown, schema: z.ZodType<T>, explanation: string): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error(explanation);
  return result.data;
}

function designPlan(raw: unknown, executor: string) {
  const envelope = z.object({ cases: z.unknown().optional(), status: z.unknown().optional(), reason: z.unknown().optional() }).safeParse(raw);
  if (!envelope.success) throw new Error(`${executor} 未返回包含用例列表或阻塞原因的对象。`);
  const { cases, status, reason } = envelope.data;
  // 明确的阻塞是模型对需求作出的判断，原先直接校验数组会把它的原因盖掉。
  if (status === "blocked") {
    const detail = typeof reason === "string" ? reason.trim() : "";
    throw new Error(detail ? `${executor} 暂停用例设计：` + detail : `${executor} 暂停了用例设计，未提供原因。`);
  }
  if (Array.isArray(cases) && !cases.length) throw new Error(`${executor} 未生成测试用例，无法进入审核。`);
  return modelReply(cases, z.array(businessCase).min(1),
    `${executor} 返回的用例格式不完整。每条用例需要编号、标题、操作步骤、预期结果和有效的需求段落编号。`);
}

interface DesignContext {
  executor?: string;
  requirement: string;
  rules: string[];
  workspace: string;
  signal: AbortSignal;
  artifact: (file: string, content: string) => Promise<void>;
  outline: (instructions: string) => Promise<unknown>;
  direct: (instructions: string) => Promise<unknown>;
  acceptDirection: (guidance: string) => void;
  design: (revision: number, instructions: string) => Promise<unknown>;
  review: (revision: number, cases: DesignCase[], instructions: string) => Promise<unknown>;
  acceptReview: (verdict: Verdict) => void;
}

export async function designRequirementCases(ctx: DesignContext) {
  const { requirement, rules, workspace, signal } = ctx;
  const executor = ctx.executor ?? "LocalAgent";
  const requirementHash = digest(requirement);
  const frozen = new Map([["requirement.md", requirement]]);
  async function freeze(file: string, data: unknown) {
    const serialized = JSON.stringify(data, null, 2);
    await ctx.artifact(file, serialized);
    frozen.set(file, serialized);
    return serialized;
  }
  async function verifyInputs() {
    signal.throwIfAborted();
    await Promise.all([...frozen].map(async ([file, expected]) => {
      if (await readFile(join(workspace, file), "utf8") !== expected)
        throw new Error("本次需求、草案、指导或用例证据发生变化，本轮结果无效。");
    }));
    signal.throwIfAborted();
  }
  function checkCitations(ruleIds: number[], source: string) {
    if (ruleIds.some(n => n > rules.length) || new Set(ruleIds).size !== ruleIds.length)
      throw new Error(`${source} 引用的段落编号越界或重复，请核对原文。`);
  }

  // 先交付可修正的小草案；最终用例首次生成前就要收到监督者对本次原文的指导。
  const draft = modelReply(await ctx.outline(
    '[OUTLINE] 只提交精简覆盖提纲和 1–3 个代表场景，供监督者调整方向。' +
    '只返回 {"coverage":["拟覆盖的业务流程与待澄清点"],"samples":[{"title":"场景","expected":"简明可观察预期","ruleIds":[1]}]}。' +
    '引用原文段落编号。有局部分歧时先展示能确定的场景，在提纲中标出分歧。如果一个场景也无法设计，返回 {"status":"blocked","reason":"具体原因"} 给监督者核实。',
  ), outlineReply, `${executor} 的设计草案需要覆盖提纲、1–3 个附段落依据的代表场景，或具体的阻塞原因。`);
  if ("samples" in draft) {
    for (const sample of draft.samples) checkCitations(sample.ruleIds, sample.title);
  }
  await verifyInputs();
  const serializedOutline = await freeze("design-outline.json", draft);
  const outlineHash = digest(serializedOutline);
  const steering = modelReply(await ctx.direct(
    `[DIRECTION] 作为监督者审阅原文与 ${executor} 的草案，在全量设计前给出可执行的方向。` +
    '具体指出哪些场景保留、如何纠正样本、下一步补哪些边界，以及哪些矛盾的预期须暂缓并列为待澄清。' +
    '每项必改意见要指出原文依据和缺少的可观察行为。用来说明方法的名称或数值标为「示例数据，可替换」；只有原文明确规定的取值、关系和边界才是业务约束。' +
    '局部矛盾须继续其余可判定部分；草案报告阻塞时仍须独立核对原文。' +
    '返回 {"decision":"guide","guidance":"交给执行者的具体指导"}。只有整份需求都无法继续，返回 {"decision":"block","reason":"整体无法继续的原文依据"}。' +
    reviewedApiExecutionFacts + `\n本次 ${executor} 草案：` + serializedOutline,
  ), directionReply, "Codex 未给出有效的中途指导或整体阻塞原因，无法继续设计。");
  await verifyInputs();
  const serializedDirection = await freeze("design-direction.json", { requirementHash, outlineHash, ...steering });
  signal.throwIfAborted();
  if (steering.decision === "block") throw new Error("Codex 在草案阶段暂停设计：" + steering.reason);
  ctx.acceptDirection(steering.guidance);
  const directionHash = digest(serializedDirection);
  let feedback = "";
  let previousReview = "";
  for (let revision = 1; revision <= 2; revision++) {
    await verifyInputs();
    const response = await ctx.design(revision,
      '[DESIGN] 按照本次原文和监督者的指导修正草案、展开完整用例；草案中的原始预期只作为待核对假设。' +
      '覆盖有依据的核心流程、权限、边界与异常；局部冲突保留为指导中的待澄清项，不编造断言，继续其他可判定场景。' +
      '只返回 {"cases":[{"id":"TC-01","title":"场景","preconditions":"可选前置条件","steps":["操作步骤"],"expected":"可观察的预期结果","ruleIds":[1]}]}。' +
      '若引用段落明确给出不依赖鉴权或写入的只读 GET 接口、状态码和 JSON 业务字段预期，且可据此验证整条用例，可附 apiPlan。' +
      reviewedApiExecutionFacts + '形状为 {"steps":[{"method":"GET","path":"原文的相对路径","assertions":[{"target":"status","expected":200},{"target":"json","path":"字段路径","expected":"原文确定的标量"}]}]}。' +
      '每步包含一个状态和至少一个业务断言；JSON 值的类型与原文一致。无依据、依赖凭据/写入/UI、只校验状态或覆盖不全时省略 apiPlan，保留文字用例。' +
      '若引用材料明确指定采用测试账号 HTTP Basic 访问的榜单页面、角色、表名、列名及可独立核对的有序样本，可改附 browserPlan。' +
      '形状为 {"path":"页面相对路径","tableName":"表格的可访问名称","role":"测试角色","columns":{"name":"企业列","province":"省份列","count":"数量列"},"expectedRows":[{"name":"样本企业","province":"样本省份","count":1}]}。' +
      '仅使用引文中完整的独立有序预期清单（三元组按企业 | 省份 | 数量逐行给出），逐行保留。样本未给出确定的并列次序或缺少路径、列名、独立预期时留作文字用例。勿填写凭据，勿同时添加两种执行计划。' +
      '每条至少引用一个实际原文编号，用例编号唯一。如果整份需求均无法形成可判定的用例，返回 {"status":"blocked","cases":[],"reason":"具体原因"}。' +
      '\n你的初始草案：' + serializedOutline + '\nCodex 中途指导：' + steering.guidance + feedback,
    );
    const plan = designPlan(response, executor);
    if (new Set(plan.map(c => c.id)).size !== plan.length) throw new Error(`${executor} 返回了重复的用例编号。`);
    const planIssues: string[] = [];
    const cases = plan.map(({apiPlan: proposed, browserPlan: proposedBrowser, ...c}) => {
      checkCitations(c.ruleIds, "用例 " + c.id);
      const passages = c.ruleIds.map(n => rules[n - 1]!);
      const checked = reviewedApiPlanSchema.safeParse(proposed);
      const apiPlan = proposedBrowser === undefined && checked.success && apiPlanHasSource(checked.data, passages) ? checked.data : undefined;
      const checkedBrowser = reviewedBrowserPlanSchema.safeParse(proposedBrowser);
      const browserPlan = proposed === undefined && checkedBrowser.success && browserPlanHasSource(checkedBrowser.data, passages)
        ? checkedBrowser.data : undefined;
      if (proposedBrowser !== undefined && !browserPlan)
        planIssues.push(c.id + " 的网页计划结构、独立样本依据或执行方式不明确，本版仅保留文字设计。");
      if (proposed !== undefined && !apiPlan)
        planIssues.push(c.id + " 的接口计划结构或原文依据不足，本版仅保留文字设计。");
      return { ...c, ...(apiPlan && {apiPlan}), ...(browserPlan && {browserPlan}), rule: c.ruleIds.map(n => {
        const passage = rules[n - 1];
        return passage.length > 160 ? `[${n}] ${passage.slice(0, 160)}…` : passage;
      }).join("\n") };
    });
    await verifyInputs();
    const serialized = await freeze(`design-cases-r${revision}.json`, cases);
    const verdict = modelReply(await ctx.review(revision, cases,
      '[PLAN] 对本版完整用例进行终审。逐项以原文段落核对前置条件、动作和可观察结果，再对照本次指导及前次退修意见。' +
      '接受行为等价的写法：步骤明确如何取得基准值、构造符合约束的输入，并逐项验证预期，就已覆盖相应行为。原文没有规定字面值时，数据名称、用例编号或措辞与建议不同也可通过。' +
      '如果缺失原文要求的可观察结果、引文或必要操作，选 revise，在理由中列出用例编号、原文编号、仍缺少的具体检查及改法。对这一版已经落实的修订不重复退回。' +
      reviewedApiExecutionFacts + '带 apiPlan 的用例要逐项检查相对 GET 路径、所需账号或前置写入、HTTP 状态、JSON 字段、数据类型和每个预期值的本段依据。' +
      '该接口计划须覆盖整条用例，包括顺序、边界和各操作，且无须凭据。' +
      '带 browserPlan 的用例须核对已引用的页面、测试角色、表名、列名、全部预期行及顺序，以独立样本和业务规则确认该表能覆盖整条用例。' +
      '缺少关键业务断言或规则存在但计划不完整，退回对应条目并保留其他正确内容。无法通过此类 GET 操作验证的用例可作为文字用例批准。' +
      (planIssues.length ? "\n本版计划校验：" + planIssues.join("\n") + "\n" : "") +
      '局部冲突可排除有歧义断言后继续，整体无法形成可信用例才选 block。明确说明尚待澄清的部分。本版覆盖原文要求并落实了有依据的指导，即选 approve。只回答 {"decision":"...","reason":"简明中文理由"}。' +
      '\n本轮 Codex 中途指导：' + steering.guidance + previousReview + '\n本次送审用例 JSON：' + serialized,
    ), reviewReply, "Codex 的审核回执缺少有效结论或理由，无法确认本轮审核。");
    await verifyInputs();
    await freeze(`design-review-r${revision}.json`, {
      revision, requirementHash, outlineHash, directionHash, caseHash: digest(serialized), ...verdict,
    });
    signal.throwIfAborted();
    ctx.acceptReview(verdict);
    signal.throwIfAborted();
    if (verdict.decision === "approve") return digest(serialized);
    if (verdict.decision === "block" || revision === 2)
      throw new Error("Codex 未通过本版用例复核：" + verdict.reason);
    previousReview = "\n上一版 Codex 终审修订意见：" + verdict.reason;
    feedback = "\n上一版用例 JSON：" + JSON.stringify(plan) + previousReview +
      "。在上一版基础上修订，返回完整用例列表。";
  }
}
