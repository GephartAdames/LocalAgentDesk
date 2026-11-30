import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { glob, link, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { scoped } from "./localGraphWorkspace.js";
import { workspaceSkill } from "./localGraphSkills.js";
import { contextLookupSchema } from "./localGraphSessionContext.js";
import { z } from "zod";
import type { FrontendPermission } from "./contract.js";
import type {
  GraphDraft,
  GraphFileBaseline,
  GraphPending,
  GraphToolCall,
  GraphToolDefinition,
  GraphTodo,
} from "./localGraphTypes.js";

const string = z.string().min(1);
const change = z.object({
  old_string: string,
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});
const schemas = {
  ReadSessionContext: contextLookupSchema,
  Agent: z
    .object({
      subagent_type: string,
      prompt: string.max(8000),
      description: string.max(200).optional(),
      run_in_background: z.boolean().optional(),
    })
    .strict(),
  Bash: z.object({
    command: string,
    description: z.string().optional(),
    timeout: z.number().int().positive().max(600000).optional(),
  }),
  Read: z.object({
    file_path: string,
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().optional(),
  }),
  Write: z.object({ file_path: string, content: z.string() }),
  Edit: z.object({
    file_path: string,
    old_string: string.optional(),
    new_string: z.string().optional(),
    replace_all: z.boolean().optional(),
    edits: z.array(change).min(1).optional(),
  }),
  Skill: z
    .object({
      skill: z.string().optional(),
      name: z.string().optional(),
      args: z.string().max(8192).optional(),
      revision: z.string().optional(),
    })
    .strict(),
  TodoRead: z.object({}).strict(),
  EnterPlanMode: z.object({}).strict(),
  ExitPlanMode: z
    .object({
      plan: z.string().min(1).max(20000).regex(/\S/),
      allowedPrompts: z.array(z.object({ tool: z.literal("Bash"), prompt: string })).optional(),
    })
    .strict(),
  TodoWrite: z
    .object({
      todos: z.array(
        z.object({
          content: string,
          status: z.enum(["pending", "in_progress", "completed"]),
          priority: z.enum(["high", "medium", "low"]),
        }),
      ),
    })
    .strict(),
  AskUserQuestion: z
    .object({
      questions: z
        .array(
          z.object({
            question: string,
            header: string,
            options: z
              .array(
                z.object({
                  label: string,
                  description: z.string(),
                  preview: z.string().optional(),
                }),
              )
              .min(2)
              .max(4),
            multiSelect: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(4),
    })
    .strict(),
  Glob: z.object({ pattern: string, path: string.optional() }),
  Grep: z.object({
    pattern: string,
    path: string.optional(),
    glob: string.optional(),
    output_mode: z.enum(["content", "files_with_matches", "count"]).optional(),
    "-i": z.boolean().optional(),
    "-n": z.boolean().optional(),
    head_limit: z.number().int().nonnegative().optional(),
  }),
};
type ToolName = keyof typeof schemas;
const descriptions: Record<ToolName, string> = {
  ReadSessionContext:
    "Find earlier public user or assistant messages in the current session after context trimming. Returns verbatim excerpts and message references. Choose relevant for ranked matches, topic for chronological matches, or handoff for their adjacent dialogue.",
  Agent:
    'Delegate a focused workspace search to an independent, synchronous read-only subagent. Set subagent_type to "Explore"; include all needed context in prompt. The result contains a summary and observed tool receipts.',
  Bash: "Run a shell command in the current workspace after approval.",
  Read: "Read lines of a workspace UTF-8 file or inspect a workspace PNG, JPEG or WebP. Original images require user approval for the current vision model. A text-only model receives local OCR.",
  Write: "Create or replace the approved workspace file with its complete content.",
  Edit: "Replace a unique old_string with new_string or submit multiple edits, in a workspace file or current localagent-draft:// document.",
  Skill:
    "Discover workspace skills with {}. Load one skill by its returned skill name and optional revision and args. Use instructions in the current task subject to normal permissions.",
  TodoRead: "Read the current session checklist.",
  EnterPlanMode:
    "Enter read-only planning when the user wants a plan before implementation. Inspect the workspace, then present the plan using ExitPlanMode.",
  ExitPlanMode:
    "Request user approval of the full plan before returning to implementation. File changes and shell commands require separate approval.",
  TodoWrite: "Replace the current session checklist with the full updated list.",
  AskUserQuestion:
    "Ask the user to select one option in the workbench. Use one multiple-choice question at a time.",
  Glob: "List workspace paths matching a glob pattern.",
  Grep: "Find matching lines, filenames or counts using a regular expression.",
};
export const localGraphTools: GraphToolDefinition[] = Object.entries(schemas).map(
  ([name, schema]) => ({
    name,
    description: descriptions[name as ToolName],
    parameters: z.toJSONSchema(schema, { target: "draft-7" }),
  }),
);

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** A small window can load one full tool signature at a time and keep room for conversation. */
export function offeredGraphTools(
  tools: GraphToolDefinition[],
  window?: number,
  selected?: string,
) {
  if (!window || Buffer.byteLength(JSON.stringify(tools)) / 3 <= window * 0.4) return tools;
  const search: GraphToolDefinition = {
    name: "ToolSearch",
    description: "Choose one available tool to load its full signature for the next step.",
    parameters: {
      type: "object",
      properties: { name: { type: "string", enum: tools.map((t) => t.name) } },
      required: ["name"],
      additionalProperties: false,
    },
  };
  const found = tools.find((t) => t.name === selected);
  return found ? [found, search] : [search];
}
const planningTools = new Set([
  "ReadSessionContext",
  "Read",
  "Glob",
  "Grep",
  "Skill",
  "TodoRead",
  "TodoWrite",
  "AskUserQuestion",
  "ExitPlanMode",
]);
export function modeAllowsTool(
  planning: boolean | undefined,
  name: string,
  canReadSession = false,
) {
  if (name === "ReadSessionContext" && !canReadSession) return false;
  return planning ? planningTools.has(name) : name !== "ExitPlanMode";
}
const maxBytes = 16 * 1024 * 1024;
async function bytesFor(path: string): Promise<Buffer | null> {
  try {
    const st = await lstat(path);
    if (!st.isFile() || st.size > maxBytes) throw new Error("仅可处理 16 MiB 以内的普通文件。");
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function textOf(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
function edits(content: string, input: Record<string, unknown>): string {
  const parsed = schemas.Edit.parse(input);
  if (parsed.edits && (parsed.old_string !== undefined || parsed.new_string !== undefined))
    throw new Error("请采用一种编辑格式。");
  const changes = parsed.edits ?? [change.parse(parsed)];
  for (const diff of changes) {
    const parts = content.split(diff.old_string);
    if (parts.length < 2 || (parts.length !== 2 && !diff.replace_all))
      throw new Error("旧片段未唯一匹配，文件未修改。");
    content = parts.join(diff.new_string);
  }
  return content;
}
export function questionPermission(call: GraphToolCall): FrontendPermission {
  const { questions } = schemas.AskUserQuestion.parse(call.args);
  const select = questions.length === 1 && !questions[0]!.multiSelect;
  if (questions.some((q) => new Set(q.options.map((o) => o.label)).size !== q.options.length))
    throw new Error("问题选项名称重复。");
  const content = questions
    .map(
      (q) => q.question + "\n" + q.options.map((o) => o.label + " · " + o.description).join("\n"),
    )
    .join("\n\n");
  return {
    requestId: randomUUID(),
    toolCall: {
      title: select ? questions[0]!.question : "等待用户回答",
      kind: "userInput",
      content: select ? content : content + "\n当前面板支持单题单选，可取消后请模型拆分提问。",
    },
    options: select
      ? questions[0]!.options.map((o) => ({ optionId: o.label, name: o.label, kind: "custom" }))
      : [],
  };
}

export async function prepareTool(
  workspace: string,
  call: GraphToolCall,
  drafts: GraphDraft[],
): Promise<GraphPending> {
  if (!Object.hasOwn(schemas, call.name)) throw new Error("未提供此工具：" + call.name);
  if (
    call.name === "ReadSessionContext" &&
    (Object.hasOwn(call.args, "cursor") || Object.hasOwn(call.args, "attachment"))
  )
    throw Error("当前会话检索不支持游标翻页和附件下载。");
  const args = schemas[call.name as ToolName].parse(call.args) as Record<string, unknown>;
  if (call.name === "Agent" && (args.subagent_type !== "Explore" || args.run_in_background))
    throw new Error("本机 Agent 工具支持同步只读 Explore，请选择此前台子类型。");
  const effective = { ...call, args };
  if (call.name !== "Write" && call.name !== "Edit") return { call, effective };
  const requested = String(args.file_path);
  const draft =
    call.name === "Edit" && requested.startsWith("localagent-draft://")
      ? drafts.find((d) => d.uri === requested)
      : undefined;
  if (requested.startsWith("localagent-draft://") && !draft) throw new Error("草稿引用已失效。");
  const file = await scoped(workspace, draft?.baseline.file ?? requested);
  const bytes = await bytesFor(file);
  const baseline: GraphFileBaseline = { file, sha256: bytes ? digest(bytes) : null };
  if (draft && draft.baseline.sha256 !== baseline.sha256)
    throw new Error("目标文件版本已变化，旧草稿不能写回。");
  let content;
  if (call.name === "Write") content = schemas.Write.parse(args).content;
  else {
    if (!draft && !bytes) throw new Error("找不到要编辑的文件。");
    content = edits(draft?.content ?? textOf(bytes!), args);
  }
  if (Buffer.byteLength(content) > maxBytes) throw new Error("候选文件超过 16 MiB。");
  return {
    call,
    effective: {
      ...call,
      name: draft ? "Write" : call.name,
      args:
        draft || call.name === "Write" ? { file_path: draft?.target ?? requested, content } : args,
    },
    baseline,
    draftUri: draft?.uri,
  };
}

const writers = new Map<string, Promise<void>>();
async function publish(workspace: string, p: GraphPending, signal: AbortSignal) {
  const b = p.baseline!;
  const file = await scoped(workspace, b.file);
  const prior = writers.get(file) ?? Promise.resolve();
  const publishing = prior.then(async () => {
    signal.throwIfAborted();
    const current = await bytesFor(file);
    if ((current ? digest(current) : null) !== b.sha256)
      throw new Error("批准后文件版本已变化，未写盘。");
    const next =
      p.effective.name === "Edit"
        ? edits(textOf(current!), p.effective.args)
        : String(p.effective.args.content);
    await mkdir(dirname(file), { recursive: true });
    await scoped(workspace, file);
    const tmp = join(dirname(file), "." + basename(file) + "." + randomUUID() + ".tmp");
    const mode = current ? (await lstat(file)).mode & 0o777 : 0o644;
    const handle = await open(tmp, "wx", mode);
    try {
      try {
        await handle.writeFile(next);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // 人工编辑或并发回合在构建候选时仍可能改变目标，发布前重新核对。
      const latest = await bytesFor(file);
      if ((latest ? digest(latest) : null) !== b.sha256) throw new Error("发布时文件版本已变化。");
      signal.throwIfAborted();
      if (b.sha256 === null) await link(tmp, file);
      else await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  });
  const settled = publishing.catch(() => {});
  writers.set(file, settled);
  try {
    await publishing;
  } finally {
    if (writers.get(file) === settled) writers.delete(file);
  }
  return "已写入 " + file;
}

async function command(cwd: string, args: Record<string, unknown>, signal: AbortSignal) {
  const input = schemas.Bash.parse(args);
  signal.throwIfAborted();
  const subprocess = spawn("/bin/bash", ["-c", input.command], {
    cwd,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
    },
  });
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(input.timeout ?? 120000)]);
  let text = "",
    size = 0,
    truncated = false;
  for (const stream of [subprocess.stdout, subprocess.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      const part = chunk.slice(0, Math.max(0, 128000 - size));
      text += part;
      size += part.length;
      if (part.length < chunk.length) truncated = true;
    });
  }
  const stop = () => {
    if (subprocess.pid)
      try {
        process.kill(-subprocess.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
  };
  const done = new Promise<number | null>((yes, no) => {
    subprocess.once("error", no);
    subprocess.once("close", yes);
  });
  deadline.addEventListener("abort", stop, { once: true });
  if (deadline.aborted) stop();
  let code: number | null;
  try {
    code = await done;
  } finally {
    deadline.removeEventListener("abort", stop);
  }
  deadline.throwIfAborted();
  const output = text + (truncated ? "\n[输出已截短]" : "") + "\nexit_code: " + code;
  if (code !== 0) throw new Error(output);
  return output;
}

async function search(workspace: string, p: GraphToolCall, signal: AbortSignal) {
  const input = p.args;
  const canonicalWorkspace = await realpath(workspace);
  const root = await scoped(workspace, String(input.path ?? "."));
  const pattern = String((p.name === "Glob" ? input.pattern : input.glob) ?? "**/*");
  if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes(".."))
    throw new Error("搜索范围超出工作区。");
  const regexp =
    p.name === "Grep" ? new RegExp(String(input.pattern), input["-i"] ? "i" : "") : undefined;
  const rows: string[] = [];
  const limit = Math.min(Number(input.head_limit) || 200, 2000);
  const st = await lstat(root);
  const paths = st.isFile()
    ? [basename(root)]
    : glob(pattern, { cwd: root, exclude: ["**/.git", "**/node_modules"] });
  for await (const match of paths) {
    signal.throwIfAborted();
    const path = st.isFile() ? root : join(root, match);
    const info = await lstat(path);
    if (info.isSymbolicLink()) continue;
    if (!regexp) rows.push(relative(canonicalWorkspace, path));
    else if (info.isFile() && info.size <= 2 * 1024 * 1024) {
      const file = await scoped(workspace, path);
      const bytes = await readFile(file);
      if (bytes.includes(0)) continue;
      let count = 0;
      for (const [index, line] of bytes.toString("utf8").split(/\r?\n/).entries()) {
        if (!regexp.test(line)) continue;
        count++;
        if (input.output_mode === "content") {
          rows.push(
            relative(canonicalWorkspace, file) + ":" + (index + 1) + ":" + line.slice(0, 2000),
          );
          if (rows.length >= limit) break;
        } else if (input.output_mode !== "count") break;
      }
      if (count && input.output_mode !== "content")
        rows.push(
          relative(canonicalWorkspace, file) + (input.output_mode === "count" ? ":" + count : ""),
        );
    }
    if (rows.length >= limit) break;
  }
  return rows.join("\n") || "未找到匹配项。";
}
export async function executeGraphTool(
  workspace: string,
  p: GraphPending,
  signal: AbortSignal,
  previous: GraphTodo[],
  answer?: string,
): Promise<string> {
  signal.throwIfAborted();
  const call = p.effective;
  switch (call.name) {
    case "Skill":
      return workspaceSkill(workspace, call.args, signal);
    case "AskUserQuestion": {
      const { questions } = schemas.AskUserQuestion.parse(call.args);
      if (
        !answer ||
        questions.length !== 1 ||
        questions[0]!.multiSelect ||
        !questions[0]!.options.some((o) => o.label === answer)
      )
        throw new Error("尚未取得本题有效答复。");
      return JSON.stringify({ questions, answers: { [questions[0]!.question]: answer } });
    }
    case "TodoRead":
    case "TodoWrite": {
      if (call.name === "TodoRead") return JSON.stringify({ todos: previous });
      const todos: GraphTodo[] = schemas.TodoWrite.parse(call.args).todos;
      return JSON.stringify({
        oldTodos: previous,
        todos,
        summary: {
          total: todos.length,
          pending: todos.filter((t) => t.status === "pending").length,
          inProgress: todos.filter((t) => t.status === "in_progress").length,
          completed: todos.filter((t) => t.status === "completed").length,
        },
      });
    }
    case "Write":
    case "Edit":
      return publish(workspace, p, signal);
    case "Bash":
      return command(await realpath(workspace), call.args, signal);
    case "Glob":
    case "Grep":
      return search(workspace, call, signal);
    case "Read": {
      const a = schemas.Read.parse(call.args);
      const file = await scoped(workspace, a.file_path);
      const bytes = await bytesFor(file);
      if (!bytes) throw new Error("文件不存在：" + file);
      const start = Math.max(0, (a.offset ?? 1) - 1);
      return textOf(bytes)
        .split(/\r?\n/)
        .slice(start, start + (a.limit ?? 2000))
        .join("\n")
        .slice(0, 128000);
    }
    default:
      throw new Error("未提供此工具。");
  }
}
