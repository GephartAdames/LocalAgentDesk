import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { GraphMessage } from "./localGraphTypes.js";

async function rootRules(workspace: string, budget: number): Promise<string> {
  const file = join(workspace, "AGENTS.md");
  try {
    const initial = await lstat(file);
    if (!initial.isFile()) return "根目录 AGENTS.md 不是普通文件，已跳过。";
    // 只读取绑定根下同一个普通文件。非阻塞打开避免普通文件在检查期间被替换成管道。
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const current = await handle.stat();
      if (
        !current.isFile() ||
        initial.dev !== current.dev ||
        initial.ino !== current.ino ||
        (await realpath(file)) !== file
      )
        return "根目录 AGENTS.md 的位置已变化，已跳过。";
      const bytes = Buffer.alloc(Math.min(current.size, budget));
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const truncated = current.size > budget;
      const rules = new TextDecoder().decode(bytes.subarray(0, length), { stream: truncated });
      if (rules.includes("\0")) return "根目录 AGENTS.md 含二进制内容，已跳过。";
      if (!rules.trim()) return "";
      return (
        "本轮工作区根目录 AGENTS.md\n" +
        rules +
        (truncated
          ? "\n[已截取前 " + budget + " 字节。涉及未读规则时，请用 Read 分段核对 AGENTS.md。]"
          : "")
      );
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    return "根目录 AGENTS.md 未能读取，涉及项目约定时请说明读取结果。";
  }
}

/** Ordinary chat owns this snapshot for the life of one turn, including permission recovery. */
export async function workspaceInstructions(
  workspace: string,
  contextWindow: number,
  supportsImage: boolean,
): Promise<GraphMessage> {
  const budget = Math.min(100 * 1024, Math.floor(contextWindow * 3 * 0.15));
  const rules = await rootRules(workspace, budget);
  return {
    role: "system",
    internal: true,
    text: [
      "你是 LocalAgent，在用户选定的本地工作区中协助完成当前任务。",
      "会话工作区：" + JSON.stringify(workspace),
      "结合会话历史和工具实际返回作答。需要操作时使用本轮提供的工具，并遵守实际权限、用户授权和已生效的监督意见。只有观察到结果才报告成功。",
      "项目规则适用于对应目录，不能扩大工具权限。操作子目录前，用可用的文件工具核对该子目录适用的 AGENTS.md。",
      supportsImage &&
        "直接根据原图作答，标明无法辨认的部分。只有用户明确要求时才调用本机 OCR。",
      rules,
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}
