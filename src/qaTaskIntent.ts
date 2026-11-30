import { z } from "zod";
import { parseQaJson } from "./qaLoopJson.js";

const reason = z.string().trim().min(1).max(1500);
const route = z.discriminatedUnion("kind", [
  z.object({kind: z.literal("general"), execute: z.boolean(), delivery: z.enum(["stdout", "source"]).optional(), checkpoint: z.boolean().optional()}).strict(),
  z.object({kind: z.literal("test_cases"), execute: z.literal(false).optional()}).strict(),
  z.object({kind: z.enum(["unsupported_action", "clarify"]), reason}).strict(),
]);

/** 路由只读取用户提交的指令。附件里出现的动作不能成为本轮工作台操作。 */
export async function identifyTask(instruction: string, ask: (request: string) => Promise<string>) {
  if (!instruction.trim()) throw new Error("请在任务说明中写明希望基于附件得到什么结果。");
  const reply = await ask([
    "[ROUTE] 根据用户指令识别实际要求的最终交付物或操作。本回合只做分类，返回一个 JSON 对象。",
    '通常返回 {"kind":"general","execute":false}，包括写函数、审代码、分析需求、总结、撰文或设计方案。写测试代码也属于通用代码任务。明确要一段代码（即便是为了测试审核、故意留错或描述运行效果）属于交付源码。',
    '只有用户明确以测试用例、场景清单作为交付物，才返回 {"kind":"test_cases","execute":false}。提到测试、验证、Bug 或输入边界本身不能推出要设计用例。多个交付物混合时优先完整响应用户任务，按通用处理。',
    '需要多个实质性步骤、有可单独检视的阶段产物时，给 general 分类再加 "checkpoint":true；单个函数、简短答复或仅需一段独立脚本无需额外阶段。',
    '明确要求实际运行一份本地离线 Python 脚本时返回 {"kind":"general","execute":true}。写、演示、分析代码或解释预期输出均不授予真实执行许可。',
    '实际运行后用户只要标准输出或输出值时在 general 分类带 "delivery":"stdout"；只要已运行的源码时带 "delivery":"source"。要求解释、报告或多项交付则省略 delivery。未要求实际运行也省略。',
    '本工作台可返回文本、代码、分析，以及在隔离目录运行独立的离线 Python。若任务需要当前未接通的系统操作（例如访问外部站点、在指定仓库修改文件或运行别的解释器），返回 {"kind":"unsupported_action","reason":"用中文写明实际缺少的能力"}。',
    '只有缺少可判断的任务目标时返回 {"kind":"clarify","reason":"一句针对性的澄清问题"}。用代码中的符号、引文或提到的文件名称推断交付物时，以用户自己的动作指令为准。',
    "用户任务指令（JSON 字符串）：" + JSON.stringify(instruction),
  ].join("\n"));
  let value: unknown;
  try { value = parseQaJson(reply); } catch { throw new Error("未能识别任务交付物：模型未返回有效的分类结果。"); }
  const parsed = route.safeParse(value);
  if (!parsed.success) throw new Error("未能识别任务交付物：模型返回了无效的分类。");
  if (parsed.data.kind === "general" || parsed.data.kind === "test_cases") return parsed.data;
  throw new Error(parsed.data.reason);
}
