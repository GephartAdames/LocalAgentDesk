import { access, lstat, readdir, realpath, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { displayChatMessage } from "./chatAttachments.js";
import type { FrontendMessage, FrontendProvider, FrontendTool } from "./contract.js";
import type { GraphMessage, GraphTodo, GraphTurnState } from "./localGraphTypes.js";
import type { SessionBinding } from "./settings.js";

export const pendingLegacyToolNotice =
  "此旧会话的工具执行结果未确认，已保留历史。请核对实际文件或输出后在新会话继续。";

export interface GraphHistory {
  planning?: boolean;
  todos?: GraphTodo[];
  messages: FrontendMessage[];
  tools: FrontendTool[];
  context: GraphMessage[];
  status: "idle" | "running" | "waiting_permission" | "cancelled" | "error" | "unavailable";
  error?: string;
  turn?: GraphTurnState;
  turnModel?: {
    providerId: string;
    model: string;
    baseUrl: string;
    apiBackend: FrontendProvider["apiBackend"];
    supportsImage: boolean;
    contextWindow: number;
  };
  supervision?: { epoch: string; goal: string; context: string };
}

export const freshHistory = (): GraphHistory => ({
  messages: [],
  tools: [],
  context: [],
  status: "idle",
});

function originalImage(url: string, id: string) {
  const data = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\w+/=\s]+)$/i.exec(url);
  return data ? { id, mimeType: data[1], base64: data[2].replace(/\s/g, "") } : undefined;
}

async function importImage(dataDir: string, sessionId: string, reference: string, id: string) {
  const inline = originalImage(reference, id);
  if (inline) return inline;
  const prefix = "zcode-artifact://" + encodeURIComponent(sessionId) + "/";
  if (!reference.startsWith(prefix) || !/^([a-zA-Z0-9_-]+)$/.test(sessionId)) return;
  const key = reference.slice(prefix.length);
  if (!/^tool-result-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key))
    return;
  const root = join(await realpath(dataDir), ".zcode", "cli", "artifacts", sessionId);
  try {
    if ((await realpath(root)) !== root) return;
    const hits = (await readdir(root)).filter((name) => name.endsWith("-" + key + ".txt"));
    if (hits.length !== 1) return;
    const path = join(root, hits[0]),
      stat = await lstat(path);
    if (!stat.isFile() || stat.size > 28 * 1024 * 1024) return;
    return originalImage(await readFile(path, "utf8"), id);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function importGraphHistory(
  dataDir: string,
  bindings: SessionBinding[],
  save: (binding: SessionBinding, history: GraphHistory) => void,
) {
  const deleted: string[] = [];
  if (!bindings.length) return deleted;
  const file = join(dataDir, ".zcode", "cli", "db", "db.sqlite");
  let db: DatabaseSync | undefined;
  try {
    try {
      await access(file);
      db = new DatabaseSync(file, { readOnly: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const hasOutcome = db
      ?.prepare("SELECT 1 FROM pragma_table_info('session') WHERE name='last_outcome'")
      .get();
    const record = db?.prepare(
      "SELECT title," +
        (hasOutcome ? "last_outcome" : "NULL AS last_outcome") +
        " FROM session WHERE id=? AND directory=? AND time_deleted IS NULL",
    );
    const rows =
      db?.prepare(`SELECT m.id AS messageId,m.data AS message,p.id AS partId,p.data AS part FROM message m
      LEFT JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id WHERE m.session_id=? ORDER BY m.sequence,m.rowid,p.sequence,p.rowid`);
    for (const binding of bindings) {
      const history = freshHistory();
      const entry = record?.get(binding.id, binding.cwd);
      if (!entry) {
        // 仅在旧库可读并确认原记录不存在时，收尾已持久化的删除意图。
        if (db && binding.deletionRequested) {
          deleted.push(binding.id);
          continue;
        }
        history.status = "unavailable";
        history.error = "原运行时没有可恢复的会话历史；空会话可从工作区重新创建。";
        save(binding, history);
        continue;
      }
      let incomplete = false;
      const messages = new Map<string, GraphMessage>();
      for (const row of rows!.all(binding.id)) {
        if (!row.part) continue;
        const info = JSON.parse(String(row.message)),
          part = JSON.parse(String(row.part));
        const realUser =
          info.role === "user" && (!info.semantics || info.semantics.origin === "real_user");
        const id = String(row.messageId),
          partId = String(row.partId);
        if (info.semantics?.uiVisibility === "hidden" || info.semantics?.uiVisibility === "debug")
          continue;
        if (part.type === "tool") {
          const state = part.state;
          const complete = state?.status === "completed" || state?.status === "success";
          const failed = ["error", "failed"].includes(state?.status);
          if (!complete && !failed && state?.status !== "cancelled") incomplete = true;
          const content = state?.output ?? state?.error;
          history.tools.push({
            toolCallId: part.callID || partId,
            title: part.tool,
            kind: part.tool,
            rawInput: state?.input,
            status: complete ? "completed" : failed ? "failed" : "interrupted",
            content,
          });
          // 旧工具的副作用已经发生；仅作为历史观察传递，不能重建可执行的指令。
          if (typeof content === "string")
            history.context.push({
              role: "assistant",
              id: partId,
              text: "历史工具 " + part.tool + " 的实际结果\n" + content,
              internal: true,
            });
          continue;
        }
        if (part.type === "reasoning") {
          if (typeof part.text === "string")
            history.tools.push({
              toolCallId: partId,
              title: "思考过程",
              kind: "reasoning",
              status: "completed",
              content: part.text,
            });
          continue;
        }
        if (part.type !== "file" && part.type !== "text") continue;
        if (
          part.ignored ||
          part.synthetic ||
          (info.role !== "assistant" &&
            !realUser &&
            info.semantics?.providerVisibility === "hidden")
        )
          continue;
        let message = messages.get(id);
        if (!message) {
          message = {
            id,
            role: realUser ? "user" : info.role === "assistant" ? "assistant" : "user",
            text: "",
            ...(!realUser && info.role !== "assistant" && { internal: true }),
          };
          messages.set(id, message);
          history.context.push(message);
        }
        if (part.type === "file") {
          if (typeof part.mime === "string" && part.mime.startsWith("image/")) {
            const image = await importImage(
              dataDir,
              binding.id,
              String(part.metadata?.artifactUri || part.url),
              partId,
            );
            if (image) (message.images ??= []).push(image);
            else if (part.url)
              history.error = "部分历史图片只保留了旧运行时的引用，继续识图前请重新附图。";
          }
        } else if (typeof part.text === "string")
          message.text += (message.text ? "\n" : "") + part.text;
      }
      for (const message of messages.values())
        if (!message.internal && message.text)
          history.messages.push({
            id: message.id!,
            role: message.role,
            ...(message.role === "user"
              ? displayChatMessage(message.text)
              : { text: message.text }),
          });
      if (incomplete) {
        history.status = "unavailable";
        history.error = pendingLegacyToolNotice;
      } else if (history.error)
        history.messages.push({ id: "legacy-image-note", role: "system", text: history.error });
      if (!incomplete && (entry.last_outcome === "error" || entry.last_outcome === "interrupted")) {
        const failed = entry.last_outcome === "error";
        history.status = failed ? "error" : "cancelled";
        history.messages.push({
          id: "legacy-outcome",
          role: failed ? "error" : "system",
          text: failed
            ? "旧运行时记录本会话最后一轮执行失败。"
            : "旧运行时记录本会话最后一轮已中断。",
        });
      }
      const restored = {
        ...binding,
        title: (typeof entry.title === "string" && entry.title) || binding.title,
      };
      delete restored.deletionRequested;
      save(restored, history);
    }
  } finally {
    db?.close();
  }
  return deleted;
}

/** Keep complete user turns together when the active context exceeds the configured window. */
export function graphContext(history: GraphMessage[], user: GraphMessage, window: number) {
  const budget = Math.floor(window * 0.7);
  const size = (item: GraphMessage) =>
    8 +
    Math.ceil(Buffer.byteLength(item.text + JSON.stringify(item.calls ?? []), "utf8") / 3) +
    1024 * (item.images?.length ?? 0);
  if (size(user) > budget)
    throw new Error("本条消息超过当前模型的上下文窗口。请分批发送或选择更大窗口的模型。");
  const groups: GraphMessage[][] = [];
  for (const message of history) {
    if (!groups.length || (message.role === "user" && !message.internal)) groups.push([]);
    groups.at(-1)!.push(message);
  }
  let total = size(user);
  const keep: GraphMessage[] = [];
  let trimmed = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const n = groups[i].reduce((a, m) => a + size(m), 0);
    if (total + n > budget) {
      trimmed = i + 1;
      break;
    }
    total += n;
    keep.unshift(...groups[i]);
  }
  if (trimmed && total + 48 < budget) {
    const excerpt = groups
      .slice(0, trimmed)
      .flatMap((group) =>
        group
          .filter((m) => (m.role === "user" || m.role === "assistant") && !m.internal && m.text)
          .map((m) => m.role + " · " + m.text.slice(0, 300)),
      )
      .join("\n");
    const cap = Math.min(3000, Math.max(0, budget - total - 48));
    if (cap)
      keep.unshift({
        role: "user",
        internal: true,
        text: "此前对话节选（按时间排序，已结束的历史材料）\n" + excerpt.slice(-cap),
      });
  }
  return [...keep, user];
}
