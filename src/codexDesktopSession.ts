import { constants } from "node:fs";
import { lstat, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface CodexDesktopSessionCheck {
  status: "verified" | "missing" | "mismatch" | "error";
  checkedAt: string;
  detail: string;
}

export function normalizeDesktopThreadId(value: unknown): string {
  const id = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
    throw Object.assign(new Error("请输入有效的 Codex 桌面会话 UUID（v4 或 v7）。"), {
      status: 400,
    });
  }
  return id;
}

const dateParts = [/^\d{4}$/, /^(?:0[1-9]|1[0-2])$/, /^(?:0[1-9]|[12]\d|3[01])$/];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function findRollouts(root: string, threadId: string): Promise<string[]> {
  const matches: string[] = [];
  async function visit(dir: string, parts: string[]): Promise<void> {
    if ((await realpath(dir)) !== dir) throw new Error("Linked session directory");
    const entries = await readdir(dir, { withFileTypes: true });
    if (parts.length === dateParts.length) {
      const filename = new RegExp(
        `^rollout-${parts.join("-")}T(?:[01]\\d|2[0-3])-[0-5]\\d-[0-5]\\d-${threadId}\\.jsonl$`,
        "i",
      );
      for (const entry of entries) {
        // 同名的非普通文件也算候选，交给调用者拒绝，避免歧义被忽略。
        if (filename.test(entry.name)) matches.push(join(dir, entry.name));
      }
      return;
    }
    for (const entry of entries) {
      if (matches.length > 1) break;
      if (entry.isDirectory() && dateParts[parts.length].test(entry.name)) {
        await visit(join(dir, entry.name), [...parts, entry.name]);
      }
    }
  }
  await visit(root, []);
  return matches;
}

async function readSessionMeta(file: FileHandle): Promise<unknown> {
  // session_meta 可含较长的桌面初始化信息；只解析首行，拒绝过大的记录。
  const limit = 256 * 1024;
  const buffer = Buffer.allocUnsafe(limit + 1);
  let offset = 0;
  while (offset <= limit) {
    const { bytesRead } = await file.read(
      buffer,
      offset,
      Math.min(4096, buffer.length - offset),
      offset,
    );
    const end = offset + bytesRead;
    const newline = buffer.subarray(offset, end).indexOf(10);
    if (newline >= 0 || bytesRead === 0) {
      return JSON.parse(buffer.toString("utf8", 0, newline >= 0 ? offset + newline : end));
    }
    offset = end;
  }
  throw new Error("Oversized session metadata");
}

class SessionMetadataError extends Error {
  constructor(
    readonly result: "missing" | "mismatch",
    message: string,
  ) {
    super(message);
  }
}

/** 在同一个经身份核验的文件描述符上读取。调用方不能提供任意 rollout 路径。 */
export async function withCodexDesktopRollout<T>(
  threadId: string,
  sessionsRoot: string | undefined,
  read: (file: FileHandle) => Promise<T>,
): Promise<T> {
  const id = normalizeDesktopThreadId(threadId);
  const logicalRoot = resolve(
    sessionsRoot ?? join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions"),
  );
  const root = join(await realpath(dirname(logicalRoot)), basename(logicalRoot));
  const matches = await findRollouts(root, id);
  if (!matches.length) throw new SessionMetadataError("missing", "活动会话目录中未找到该 UUID。");
  if (matches.length !== 1)
    throw new SessionMetadataError("mismatch", "同一 UUID 对应多份记录，无法确认桌面会话。");
  const path = matches[0];
  const stat = await lstat(path);
  if (!stat.isFile() || (await realpath(path)) !== path) {
    throw new SessionMetadataError("mismatch", "会话记录须为活动目录内的普通文件。");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat();
    if (
      !opened.isFile() ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      (await realpath(path)) !== path
    ) {
      throw new SessionMetadataError("mismatch", "检查期间会话记录已变化，请重新核验。");
    }
    const meta = await readSessionMeta(file);
    if (
      !isRecord(meta) ||
      meta.type !== "session_meta" ||
      !isRecord(meta.payload) ||
      meta.payload.id !== id ||
      meta.payload.originator !== "Codex Desktop"
    ) {
      throw new SessionMetadataError("mismatch", "会话元数据的类型、UUID 或桌面来源不匹配。");
    }
    return await read(file);
  } finally {
    await file.close();
  }
}

export async function checkCodexDesktopSession(
  threadId: string,
  sessionsRoot?: string,
): Promise<CodexDesktopSessionCheck> {
  const id = normalizeDesktopThreadId(threadId);
  const result = (
    status: CodexDesktopSessionCheck["status"],
    detail: string,
  ): CodexDesktopSessionCheck => ({ status, detail, checkedAt: new Date().toISOString() });
  try {
    return await withCodexDesktopRollout(id, sessionsRoot, async () =>
      result("verified", "已核对本机 Codex 桌面会话记录及 UUID。"),
    );
  } catch (error) {
    if (error instanceof SessionMetadataError) return result(error.result, error.message);
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return result("missing", "活动会话目录或记录已不存在。");
    return result("error", "无法安全读取活动会话元数据，请检查本机会话目录后重试。");
  }
}
