import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { marked } from "marked";
import type { FrontendState } from "./contract.js";

function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}

/** 点击来自当前回复的具体引用，重新核对工作区（含真实软链目标），再交系统预览。 */
export async function resolveReplyFile(
  view: FrontendState,
  sessionId: string,
  messageId: string,
  reference: string,
  format?: unknown,
): Promise<string> {
  const session = view.sessions.find((item) => item.id === sessionId);
  if (!session || view.activeSessionId !== sessionId) fail("请回到生成文件的会话", 409);
  const message = session.messages.find(
    (item) => item.id === messageId && item.role === "assistant",
  );
  let literalMatch = false;
  let linkMatch = false;
  if (message) {
    marked.walkTokens(marked.lexer(message.text), (token) => {
      if (token.type === "link" && token.href === reference) linkMatch = true;
      if (
        (token.type === "codespan" && token.text === reference) ||
        (token.type === "text" && token.text.trim() === reference)
      )
        literalMatch = true;
    });
  }
  const useLink = format === undefined ? !literalMatch : format === "link";
  if (!(useLink ? linkMatch : literalMatch)) fail("当前回复中没有这个文件引用", 403);
  let file = reference;
  if (useLink && /%[0-9a-f]{2}/i.test(file)) {
    try {
      file = decodeURIComponent(file);
    } catch {
      fail("文件路径编码无效", 400);
    }
  }
  if (file.includes("\0") || /^[a-z][\w+.-]*:|^\/\/|[\r\n]/i.test(file))
    fail("只支持工作区内的本地文件", 400);
  const root = await realpath(session.cwd);
  if (root !== session.cwd) fail("工作区目录已变化，请重新选择", 409);
  const target = await realpath(resolve(root, file)).catch(() => fail("文件不存在或无法读取", 404));
  const path = relative(root, target);
  if (!path || isAbsolute(path) || path === ".." || path.startsWith(".." + sep))
    fail("文件不在此会话工作区", 403);
  if (!(await stat(target)).isFile()) fail("只能打开工作区中的普通文件", 400);
  return target;
}

const previewable = new Set([
  ".txt",
  ".md",
  ".csv",
  ".tsv",
  ".pdf",
  ".docx",
  ".xlsx",
  ".pptx",
  ".ods",
  ".odt",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".tiff",
  ".heic",
]);

export async function openReplyFile(file: string): Promise<"preview" | "reveal"> {
  const preview = process.platform === "darwin" && previewable.has(extname(file).toLowerCase());
  let command: string;
  let args: string[];
  if (process.platform === "darwin") {
    command = preview ? "/usr/bin/qlmanage" : "/usr/bin/open";
    args = [preview ? "-p" : "-R", file];
  } else if (process.platform === "win32") {
    command = "explorer.exe";
    args = ["/select,", file];
  } else {
    command = "xdg-open";
    args = [resolve(file, "..")];
  }
  // 文件名作为单个参数，不根据文件扩展名启动关联程序或执行脚本。
  await new Promise<void>((yes, no) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", no);
    child.once("spawn", () => {
      child.unref();
      yes();
    });
  });
  return preview ? "preview" : "reveal";
}
