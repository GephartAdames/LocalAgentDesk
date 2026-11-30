/**
 * 模型适配器：只负责「发一次结构化请求并取回 JSON」，不决定业务流程。
 *
 * 依据：模型服务可能是 OpenAI Chat Completions 或 Anthropic Messages 兼容口；两者都支持
 * 一次性 JSON 输出。调用结果（含 token 用量与失败）写入 model_calls，供预算与报告使用。
 * 密钥只从 runner 的受控配置读取，不进入提示词、日志或报告。
 */
import { setTimeout as delay } from "node:timers/promises";
import type { ModelSettings } from "./types.js";

export interface ModelCredentials {
  settings: ModelSettings;
  apiKey: string | null;
}

export interface ModelCallResult<T> {
  ok: boolean;
  data?: T;
  rawText: string;
  error: string;
  usage: { promptTokens: number; completionTokens: number };
  durationMs: number;
  attempts: number;
}

export class ModelError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

function requireSafeBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("模型地址必须是 HTTP(S) 根地址，且不能包含凭据");
  }
  return baseUrl.replace(/\/+$/, "");
}

function headersFor(settings: ModelSettings, apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (!apiKey) return headers;
  if (settings.apiBackend === "anthropic_messages") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    headers.authorization = `Bearer ${apiKey}`;
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function extractJson(text: string): { ok: boolean; value?: unknown; error: string } {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate), error: "" };
    } catch {
      /* 继续尝试下一个候选片段。 */
    }
  }
  return { ok: false, error: "模型未返回可解析的 JSON" };
}

interface ChatReply {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

export interface ModelImagePart {
  mimeType?: string;
  base64: string;
}

function userContent(user: string, images?: ModelImagePart[], anthropic = false): unknown {
  if (!images?.length) return user;
  if (anthropic) {
    return [
      { type: "text", text: user },
      ...images.map((image) => ({
        type: "image",
        source: { type: "base64", media_type: image.mimeType || "image/png", data: image.base64 },
      })),
    ];
  }
  return [
    { type: "text", text: user },
    ...images.map((image) => ({
      type: "image_url",
      image_url: { url: `data:${image.mimeType || "image/png"};base64,${image.base64}` },
    })),
  ];
}

async function callOnce(
  credentials: ModelCredentials,
  system: string,
  user: string,
  signal: AbortSignal,
  images?: ModelImagePart[],
): Promise<ChatReply> {
  const { settings, apiKey } = credentials;
  const baseUrl = requireSafeBaseUrl(settings.baseUrl);
  const anthropic = settings.apiBackend === "anthropic_messages";
  const url = anthropic ? `${baseUrl}/v1/messages` : `${baseUrl}/chat/completions`;
  const body = anthropic
    ? {
        model: settings.model,
        max_tokens: settings.maxOutputTokens,
        system,
        messages: [{ role: "user", content: userContent(user, images, true) }],
      }
    : {
        model: settings.model,
        max_tokens: settings.maxOutputTokens,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system },
          { role: "user", content: userContent(user, images, false) },
        ],
      };
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: headersFor(settings, apiKey),
      body: JSON.stringify(body),
      signal: AbortSignal.any([timeout, signal]),
    });
  } catch (error) {
    // fetch 的 "fetch failed" 不说明原因（DNS、连接重置、TLS 都可能），
    // 把 cause.code 一并带出，报告与日志才能定位是环境问题还是配置错误。
    const detail = error instanceof Error ? error : new Error(String(error));
    const cause = (detail as { cause?: { code?: string; message?: string } }).cause;
    const reason = [cause?.code, cause?.message].filter(Boolean).join(" ");
    throw new ModelError(
      `模型请求连接失败：${detail.message}${reason ? `（${reason}）` : ""} ${url}`,
      true,
    );
  }
  if (!response.ok) {
    const text = (await response.text()).slice(0, 400);
    // 429/5xx 属于可重试的临时服务故障；4xx 其余是配置或请求问题，直接失败。
    const retryable = response.status === 429 || response.status >= 500;
    throw new ModelError(`模型请求失败：HTTP ${response.status} ${text}`, retryable);
  }
  const payload = (await response.json()) as Record<string, unknown>;
  if (anthropic) {
    const content = Array.isArray(payload.content) ? payload.content : [];
    const text = content
      .filter((item): item is { type?: string; text?: string } => typeof item === "object" && item !== null)
      .map((item) => (item.type === "text" ? String(item.text ?? "") : ""))
      .join("")
      .trim();
    const usage = (payload.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    return {
      text,
      promptTokens: Number(usage.input_tokens ?? 0),
      completionTokens: Number(usage.output_tokens ?? 0),
    };
  }
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = choices[0] as
    | { message?: { content?: unknown }; finish_reason?: string }
    | undefined;
  const content = first?.message?.content;
  const text = typeof content === "string" ? content.trim() : "";
  const usage = (payload.usage ?? {}) as { prompt_tokens?: number; completion_tokens?: number };
  if (!text && first?.finish_reason === "length") {
    throw new ModelError("模型输出被 max_tokens 截断，未产生 JSON 内容", true);
  }
  return {
    text,
    promptTokens: Number(usage.prompt_tokens ?? 0),
    completionTokens: Number(usage.completion_tokens ?? 0),
  };
}

export async function callModelJson(
  credentials: ModelCredentials,
  options: {
    system: string;
    user: string;
    images?: ModelImagePart[];
    signal: AbortSignal;
    retries?: number;
  },
): Promise<ModelCallResult<unknown>> {
  const started = Date.now();
  const retries = options.retries ?? 2;
  let attempts = 0;
  let lastError = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let lastText = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    attempts += 1;
    if (options.signal.aborted) {
      return {
        ok: false,
        rawText: lastText,
        error: "模型调用已取消",
        usage: { promptTokens, completionTokens },
        durationMs: Date.now() - started,
        attempts,
      };
    }
    try {
      const reply = await callOnce(credentials, options.system, options.user, options.signal, options.images);
      promptTokens += reply.promptTokens;
      completionTokens += reply.completionTokens;
      lastText = reply.text;
      const parsed = extractJson(reply.text);
      if (!parsed.ok) {
        lastError = parsed.error;
        continue;
      }
      return {
        ok: true,
        data: parsed.value,
        rawText: reply.text,
        error: "",
        usage: { promptTokens, completionTokens },
        durationMs: Date.now() - started,
        attempts,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      const retryable = error instanceof ModelError ? error.retryable : true;
      if (!retryable || attempt === retries) break;
      // 连接超时/连接重置需要更长的恢复窗口：600ms 递增对断网抖动不够。
      const backoff = Math.min(8000, 800 * 2 ** attempt);
      await delay(backoff);
    }
  }
  return {
    ok: false,
    rawText: lastText,
    error: lastError,
    usage: { promptTokens, completionTokens },
    durationMs: Date.now() - started,
    attempts,
  };
}

/** 连通性检查只读模型列表，不发起推理；真实调用由任务验证。 */
export async function testModelConnection(
  credentials: ModelCredentials,
): Promise<{ ok: boolean; models: string[]; message: string }> {
  const baseUrl = requireSafeBaseUrl(credentials.settings.baseUrl);
  const anthropic = credentials.settings.apiBackend === "anthropic_messages";
  const url = anthropic
    ? baseUrl.endsWith("/v1")
      ? `${baseUrl}/models`
      : `${baseUrl}/v1/models`
    : `${baseUrl}/models`;
  try {
    const response = await fetch(url, {
      headers: headersFor(credentials.settings, credentials.apiKey),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      return { ok: false, models: [], message: `模型列表请求失败：HTTP ${response.status}` };
    }
    const payload = (await response.json()) as { data?: Array<{ id?: unknown }> };
    const models = (payload.data ?? [])
      .map((item) => (typeof item.id === "string" ? item.id : ""))
      .filter(Boolean);
    return { ok: true, models, message: `已读取 ${models.length} 个模型；未运行推理` };
  } catch (error) {
    return { ok: false, models: [], message: error instanceof Error ? error.message : "连接失败" };
  }
}
