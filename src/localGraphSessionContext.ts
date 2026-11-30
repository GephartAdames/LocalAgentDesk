import { setImmediate as yieldThread } from "node:timers/promises";
import { z } from "zod";
import type { FrontendMessage } from "./contract.js";

export const contextLookupSchema = z
  .object({
    query: z.string().min(1).max(4000),
    strategy: z.enum(["relevant", "handoff", "topic"]).optional(),
    sessionId: z.string().max(256).optional().describe("Omit to read only this session."),
    maxTokens: z.number().int().positive().max(12000).optional(),
  })
  .strict();
export type ContextLookup = z.infer<typeof contextLookupSchema>;
type PublicMessage = Pick<FrontendMessage, "id" | "role" | "text">;
type Match = { index: number; score: number; excerpt: string; clipped: boolean };
const maxRows = 2000,
  scanBytes = 4 * 1024 * 1024,
  rowChars = 128 * 1024,
  maxMatches = 12;

function searchTerms(query: string) {
  const all = new Set<string>();
  for (const [token] of query.toLowerCase().matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}_-]+/gu)) {
    if (/\p{Script=Han}/u.test(token)) {
      const chars = Array.from(token);
      if (chars.length === 1) all.add(token);
      for (let i = 0; i < chars.length - 1; i++) all.add(chars[i]! + chars[i + 1]!);
    } else all.add(token);
    if (all.size >= 64) break;
  }
  return [...all].slice(0, 64);
}

function excerpt(text: string, hit: number) {
  const start = Math.max(0, hit - 120),
    end = Math.min(text.length, start + 600);
  return { excerpt: text.slice(start, end), clipped: start > 0 || end < text.length };
}

// The only source is the visible transcript belonging to this backend's session binding.
// Capture the current user-message boundary; later streamed text never enters this reader.
export function sessionContextReader(
  sessionId: string,
  messages: PublicMessage[],
  boundaryId: string | undefined,
) {
  const boundary = boundaryId
    ? messages.findLastIndex((m) => m.id === boundaryId && m.role === "user")
    : -1;
  if (boundary < 0) return undefined;
  const offset = Math.max(0, boundary - maxRows);
  const snapshot = messages
    .slice(offset, boundary)
    .map(({ id, role, text }) => ({ id, role, text }));
  return async (args: ContextLookup, signal: AbortSignal): Promise<string> => {
    signal.throwIfAborted();
    const input = contextLookupSchema.parse(args);
    if (
      input.sessionId !== undefined &&
      input.sessionId !== "current" &&
      input.sessionId !== sessionId
    )
      throw Error("只能检索当前会话的公开文字。");
    const query = input.query.trim(),
      normalized = query.toLowerCase(),
      strategy = input.strategy ?? "relevant";
    if (!query) throw Error("检索词不能为空。");
    const terms = searchTerms(query);
    const found: Match[] = [];
    const scanned = new Map<number, string>();
    let bytes = 0,
      limited = offset > 0,
      rows = 0;
    for (let index = snapshot.length - 1; index >= 0; index--) {
      if ((snapshot.length - 1 - index) % 32 === 0) await yieldThread(undefined, { signal });
      if (bytes >= scanBytes) {
        limited = true;
        break;
      }
      const message = snapshot[index]!;
      if ((message.role !== "user" && message.role !== "assistant") || !message.text) continue;
      const prefix = message.text.slice(0, rowChars);
      const remaining = scanBytes - bytes;
      const encoded = Buffer.from(prefix);
      const text =
        encoded.length > remaining
          ? new TextDecoder().decode(encoded.subarray(0, remaining), { stream: true })
          : prefix;
      // Original attachments are separate fields. Do not expose a pasted inline image either.
      const safe = text.replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, "[内嵌图片]");
      const lower = safe.toLowerCase();
      limited ||= text.length < message.text.length;
      bytes += Math.min(remaining, encoded.length);
      rows++;
      scanned.set(index, safe);
      const exact = lower.indexOf(normalized);
      let hit = exact,
        score = exact >= 0 ? 2 + terms.length : 0;
      if (exact < 0) {
        for (const term of terms) {
          const at = lower.indexOf(term);
          if (at < 0) continue;
          score++;
          if (hit < 0) hit = at;
        }
      }
      if (hit >= 0) found.push({ index, score, ...excerpt(safe, hit) });
    }
    signal.throwIfAborted();
    found.sort((a, b) => b.score - a.score || b.index - a.index);
    let truncated = limited || found.length > maxMatches;
    const chosen = found.slice(0, maxMatches);
    if (strategy === "handoff") {
      const chosenIds = new Set(chosen.map((item) => item.index));
      for (const m of chosen.slice()) {
        const neighbor = m.index + (snapshot[m.index]!.role === "user" ? 1 : -1);
        const text = scanned.get(neighbor);
        if (
          !text ||
          chosenIds.has(neighbor) ||
          snapshot[neighbor]!.role === snapshot[m.index]!.role
        )
          continue;
        if (chosen.length >= maxMatches) {
          truncated = true;
          break;
        }
        chosenIds.add(neighbor);
        chosen.push({ index: neighbor, score: 0, ...excerpt(text, 0) });
      }
    }
    if (strategy !== "relevant") chosen.sort((a, b) => a.index - b.index);
    const chunks: string[] = [];
    const references: Array<{ messageId: string; role: string; index: number }> = [];
    let available = (input.maxTokens ?? 6000) * 3;
    for (const selected of chosen) {
      if (chunks.length) available -= 2;
      if (available <= 0) {
        truncated = true;
        break;
      }
      const { id, role } = snapshot[selected.index]!;
      const content = Buffer.from(selected.excerpt);
      const cut = content.byteLength > available;
      const part = new TextDecoder().decode(content.subarray(0, available), { stream: cut });
      truncated ||= cut || selected.clipped;
      if (!part) break;
      chunks.push(part);
      references.push({ messageId: id, role, index: offset + selected.index });
      available -= Buffer.byteLength(part);
    }
    return JSON.stringify({
      status: references.length ? "success" : found.length ? "failed" : "not_found",
      ...(found.length && !references.length ? { error: "当前返回上限不足以包含原文。" } : {}),
      sessionId,
      strategy,
      query,
      source: "local",
      content: chunks.join("\n\n"),
      messageCount: rows,
      selectedMessageCount: references.length,
      truncated,
      references,
    });
  };
}

// For a very small provider window, retain one quoted passage with its actual citation.
export function fitSessionContextReceipt(text: string, byteBudget: number): string | undefined {
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    return;
  }
  if (
    result?.source !== "local" ||
    typeof result.content !== "string" ||
    !Array.isArray(result.references) ||
    !result.references.length
  )
    return;
  const first = Array.from(result.content.split("\n\n", 1)[0] ?? "");
  const partial = {
    ...result,
    references: result.references.slice(0, 1),
    selectedMessageCount: 1,
    truncated: true,
  };
  // JSON quoting and UTF-8 both affect wire size. Fit on code-point boundaries.
  let lo = 1,
    hi = first.length,
    best: string | undefined;
  while (lo <= hi) {
    const n = Math.floor((hi + lo) / 2);
    const candidate = JSON.stringify({ ...partial, content: first.slice(0, n).join("") });
    if (Buffer.byteLength(candidate) <= byteBudget) {
      best = candidate;
      lo = n + 1;
    } else {
      hi = n - 1;
    }
  }
  return best;
}
