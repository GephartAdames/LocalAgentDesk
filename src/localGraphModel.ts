import { setTimeout as delay } from "node:timers/promises";
import { createParser } from "eventsource-parser";
import type { FrontendProvider } from "./contract.js";
import type {
  GraphMessage,
  GraphModel,
  GraphModelRequest,
  GraphToolCall,
} from "./localGraphTypes.js";

export interface GraphBinding {
  provider: FrontendProvider;
  providerId: string;
  apiKey: string;
}

function payload(provider: FrontendProvider, { messages, tools }: GraphModelRequest) {
  const anthropic = provider.apiBackend === "anthropic_messages";
  const chatMessage = (m: GraphMessage) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.callId, content: m.text };
    const content = m.images?.length
      ? [
          { type: "text", text: m.text },
          ...m.images.map((image) => ({
            type: "image_url",
            image_url: { url: "data:" + image.mimeType + ";base64," + image.base64 },
          })),
        ]
      : m.text;
    return {
      role: m.role,
      content,
      ...(m.calls?.length && {
        tool_calls: m.calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        })),
      }),
    };
  };
  if (!anthropic)
    return {
      model: provider.model,
      stream: true,
      messages: messages.map(chatMessage),
      ...(tools.length && { tools: tools.map((t) => ({ type: "function", function: t })) }),
    };
  const turns: Array<{ role: string; content: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === "system") continue;
    const role = m.role === "tool" ? "user" : m.role;
    let turn = turns.at(-1);
    if (!turn || turn.role !== role) {
      turn = { role, content: [] };
      turns.push(turn);
    }
    if (m.role === "tool") {
      turn.content.push({ type: "tool_result", tool_use_id: m.callId, content: m.text });
      continue;
    }
    if (m.text) turn.content.push({ type: "text", text: m.text });
    for (const image of m.images || [])
      turn.content.push({
        type: "image",
        source: { type: "base64", media_type: image.mimeType, data: image.base64 },
      });
    for (const call of m.calls || [])
      turn.content.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
  }
  const system = messages
    .filter((m) => m.role === "system")
    .map((m) => m.text)
    .join("\n\n");
  return {
    model: provider.model,
    max_tokens: Math.min(8192, Math.floor(provider.contextWindow / 4)),
    stream: true,
    messages: turns,
    ...(system && { system }),
    ...(tools.length && {
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      })),
    }),
  };
}

interface ToolFragment {
  id?: string;
  name?: string;
  raw: string;
  args?: unknown;
}
interface Wire {
  error?: unknown;
  type?: string;
  index?: number;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    message?: WireDelta;
    delta?: WireDelta;
  }>;
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  content_block?: Block;
  content?: Block[];
  stop_reason?: string;
}
interface Block {
  type: string;
  id?: string;
  name?: string;
  text?: string;
  input?: unknown;
}
interface WireDelta {
  content?: string | null;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
}

type OnRetry = (retry: { attempt: number; maxAttempts: number }) => void;

// Replay only before accepting a response stream. A partially streamed tool call must never run twice.
async function connect(url: string, init: RequestInit, signal: AbortSignal, onRetry?: OnRetry) {
  const maxAttempts = 3;
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    let waitMs = 250 * 2 ** (attempt - 1);
    try {
      const response = await fetch(url, init);
      if (![429, 502, 503, 504].includes(response.status) || attempt === maxAttempts)
        return response;
      const hint = response.headers.get("retry-after");
      if (hint) {
        const requested = /^\d+$/.test(hint) ? Number(hint) * 1000 : Date.parse(hint) - Date.now();
        if (requested > 10000) return response;
        if (Number.isFinite(requested)) waitMs = Math.max(waitMs, requested);
      }
      await response.body?.cancel();
    } catch (error) {
      const code = (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
      if (
        signal.aborted ||
        attempt === maxAttempts ||
        !code ||
        ![
          "ECONNRESET",
          "ECONNREFUSED",
          "EAI_AGAIN",
          "ETIMEDOUT",
          "UND_ERR_CONNECT_TIMEOUT",
          "UND_ERR_SOCKET",
        ].includes(code)
      )
        throw error;
    }
    onRetry?.({ attempt: attempt + 1, maxAttempts });
    await delay(waitMs, undefined, { signal });
  }
}

export function createLocalGraphModel(
  provider: FrontendProvider,
  apiKey: string,
  onRetry?: OnRetry,
): GraphModel {
  const anthropic = provider.apiBackend === "anthropic_messages";
  const base = provider.baseUrl.replace(/\/+$/, "");
  const url = anthropic
    ? base + (/\/v1$/i.test(new URL(base).pathname) ? "/messages" : "/v1/messages")
    : base + "/chat/completions";
  return async (request) => {
    request.signal.throwIfAborted();
    if (!provider.supportsImage && request.messages.some((m) => m.images?.length))
      throw new Error("当前绑定模型不支持所选原图。");
    const response = await connect(
      url,
      {
        method: "POST",
        redirect: "error",
        signal: request.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          ...(apiKey && { Authorization: "Bearer " + apiKey }),
          ...(anthropic && {
            "anthropic-version": "2023-06-01",
            ...(apiKey && { "x-api-key": apiKey }),
          }),
        },
        body: JSON.stringify(payload(provider, request)),
      },
      request.signal,
      onRetry,
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw Object.assign(new Error("模型服务返回 HTTP " + response.status + "。"), {
        status: response.status,
      });
    }
    const fragments = new Map<number, ToolFragment>();
    let text = "",
      finish = "",
      ended = false;
    const push = (s?: string | null) => {
      if (s) {
        text += s;
        request.onText(s);
      }
    };
    function slot(index: number) {
      if (!Number.isSafeInteger(index) || index < 0 || index > 255)
        throw Error("模型返回无效工具序号。");
      let fragment = fragments.get(index);
      if (!fragment) {
        fragment = { raw: "" };
        fragments.set(index, fragment);
      }
      return fragment;
    }
    function readBlock(b: Block, index: number) {
      if (b.type === "text") push(b.text);
      if (b.type === "tool_use")
        Object.assign(slot(index), { id: b.id, name: b.name, args: b.input });
    }
    function ingest(w: Wire) {
      if (w.error || w.type === "error") throw Error("模型服务在输出过程中返回错误。");
      if (!anthropic) {
        const c = w.choices?.find((c) => (c.index ?? 0) === 0);
        if (!c) return;
        const delta = c.delta || c.message;
        push(delta?.content);
        for (const [i, t] of (delta?.tool_calls || []).entries()) {
          const f = slot(t.index ?? i);
          if (t.id) {
            if (f.id && t.id !== f.id) throw Error("模型工具编号发生变化。");
            f.id = t.id;
          }
          if (t.function?.name) f.name = (f.name || "") + t.function.name;
          f.raw += t.function?.arguments || "";
        }
        if (c.finish_reason) finish = c.finish_reason;
        return;
      }
      if (w.type === "content_block_start" && w.content_block)
        readBlock(w.content_block, w.index ?? 0);
      if (w.type === "content_block_delta") {
        if (w.delta?.type === "text_delta") push(w.delta.text);
        if (w.delta?.type === "input_json_delta")
          slot(w.index ?? 0).raw += w.delta.partial_json || "";
      }
      if (w.type === "message_delta" && w.delta?.stop_reason) finish = w.delta.stop_reason;
      if (w.type === "message_stop") ended = true;
      if (w.type === "message") {
        w.content?.forEach(readBlock);
        finish = w.stop_reason || "";
        ended = true;
      }
    }
    if (response.headers.get("content-type")?.includes("application/json")) {
      ingest((await response.json()) as Wire);
    } else {
      const parser = createParser({
        maxBufferSize: 16 * 1024 * 1024,
        onError: (e) => {
          if (e.type === "max-buffer-size-exceeded") throw Error("模型单个输出事件过大。");
        },
        onEvent: ({ data }) => {
          if (data === "[DONE]") {
            ended = true;
            return;
          }
          ingest(JSON.parse(data) as Wire);
        },
      });
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          parser.feed(decoder.decode(chunk.value, { stream: true }));
        }
        parser.feed(decoder.decode());
        parser.reset({ consume: true });
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    if (
      !(anthropic ? ["end_turn", "tool_use", "stop_sequence"] : ["stop", "tool_calls"]).includes(
        finish,
      ) ||
      (anthropic && !ended)
    )
      throw Error("模型回复中断或未完整结束，本轮结果未采纳。");
    const calls: GraphToolCall[] = [];
    for (const [, f] of [...fragments].sort((a, b) => a[0] - b[0])) {
      const args = f.raw ? JSON.parse(f.raw) : f.args;
      if (
        !f.id ||
        !f.name ||
        !args ||
        typeof args !== "object" ||
        Array.isArray(args) ||
        calls.some((c) => c.id === f.id)
      )
        throw Error("模型返回的工具调用不完整。");
      calls.push({ id: f.id, name: f.name, args: args as Record<string, unknown> });
    }
    if (
      (finish === "tool_calls" || finish === "tool_use") !== Boolean(calls.length) ||
      (!text.trim() && !calls.length)
    )
      throw Error("模型没有返回完整内容或工具请求。");
    return { text, calls };
  };
}
