import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import type { checkAuxiliaryReviewReceipt } from "./auxiliaryReviewReceipt.js";

type ObservedEvent = Parameters<typeof checkAuxiliaryReviewReceipt>[0]["events"][number];
export interface ReviewRolloutCursor {
  dev: number;
  ino: number;
  offset: number;
  boundarySha256: string;
}
export const reviewHash = (text: string | Buffer): string =>
  createHash("sha256").update(text).digest("hex");

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function bytesAt(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset);
    if (bytesRead === 0) throw new Error("会话文件在读取期间缩短。");
    offset += bytesRead;
  }
  return bytes;
}

function completeLines(bytes: Buffer, windowStartsMidFile = false): string[] {
  const first = windowStartsMidFile ? bytes.indexOf(10) + 1 : 0;
  const last = bytes.lastIndexOf(10);
  return last < first || (windowStartsMidFile && first === 0)
    ? []
    : bytes.toString("utf8", first, last).split("\n").filter(Boolean);
}

function payloadOf(record: Record<string, unknown> | null) {
  return record?.type === "event_msg" ? object(record.payload) : null;
}

const boundaryLength = 512;
async function boundary(file: FileHandle, offset: number) {
  const length = Math.min(boundaryLength, offset);
  return reviewHash(await bytesAt(file, offset - length, length));
}

export async function startReviewCursor(file: FileHandle): Promise<ReviewRolloutCursor> {
  const { dev, ino, size } = await file.stat();
  const tailBytes = Math.min(size, 8 * 1024 * 1024);
  const tail = await bytesAt(file, size - tailBytes, tailBytes);
  if (tail.at(-1) !== 10) throw new Error("会话正在写入，请稍后再试。");
  // 有界尾部无法证明空闲时拒绝入队，避免忙碌的大回合被误判为空闲。
  let settled = size === tailBytes;
  for (const line of completeLines(tail, size > tailBytes).reverse()) {
    const payload = payloadOf(object(JSON.parse(line)));
    if (!payload) continue;
    if (payload.type === "task_started")
      throw new Error("桌面会话有进行中的回合，请完成后再发送。");
    if (payload.type === "task_complete" || payload.type === "turn_aborted") {
      settled = true;
      break;
    }
  }
  if (!settled) throw new Error("无法确认桌面会话空闲。");
  return { dev, ino, offset: size, boundarySha256: await boundary(file, size) };
}

function parseTurnEvent(
  record: Record<string, unknown> | null,
  threadId: string,
): ObservedEvent | null {
  const p = payloadOf(record);
  if (!p || typeof p.turn_id !== "string" || !p.turn_id) return null;
  if (p.thread_id !== undefined && p.thread_id !== threadId) return null;
  if (p.root_turn_id !== undefined && p.root_turn_id !== p.turn_id) return null;
  const anchor = { threadId, turnId: p.turn_id };
  if (p.type === "task_started") {
    const attr = object(p.turn_attribution);
    if (attr?.turn_id !== p.turn_id || typeof attr.turn_trigger !== "string") return null;
    return { ...anchor, kind: "started", trigger: attr.turn_trigger };
  }
  if (p.type === "task_complete") {
    if (typeof p.last_agent_message !== "string" || typeof record?.timestamp !== "string")
      return null;
    return {
      ...anchor,
      kind: "completed",
      endedAtMs: Date.parse(record.timestamp),
      finalText: p.last_agent_message,
    };
  }
  if (p.type !== "item_completed" || p.thread_id !== threadId) return null;
  const item = object(p.item);
  if (item?.type !== "UserMessage" || !Array.isArray(item.content) || item.content.length !== 1)
    return null;
  const content = object(item.content[0]);
  if (content?.type !== "text" || typeof content.text !== "string") return null;
  return { ...anchor, kind: "delivered", messageSha256: reviewHash(content.text) };
}

export async function reviewEvents(
  file: FileHandle,
  cursor: ReviewRolloutCursor,
  threadId: string,
): Promise<ObservedEvent[]> {
  const { dev, ino, size } = await file.stat();
  const length = size - cursor.offset;
  if (
    dev !== cursor.dev ||
    ino !== cursor.ino ||
    length < 0 ||
    length > 16 * 1024 * 1024 ||
    (await boundary(file, cursor.offset)) !== cursor.boundarySha256
  ) {
    throw new Error("桌面会话记录发生替换、截断或超出当前请求的观测范围。");
  }
  const bytes = await bytesAt(file, cursor.offset, length);
  const events: ObservedEvent[] = [];
  for (const line of completeLines(bytes)) {
    const event = parseTurnEvent(object(JSON.parse(line)), threadId);
    if (event) events.push(event);
  }
  return events;
}
