import { readFile, writeFile, mkdir, rename, realpath, stat, link } from "node:fs/promises";
import { join, basename, isAbsolute } from "node:path";
import type { FrontendProvider, FrontendState } from "./contract.js";

export interface SessionBinding {
  id: string;
  cwd: string;
  title?: string;
  /** Runtime 确认与前端写盘分属两端，冷启动据此核对中断的删除请求。 */
  deletionRequested?: true;
  archived?: boolean;
  customTitle?: boolean;
  archiveRevision?: number;
  explicitProvider?: true;
  createdAt?: string;
  updatedAt?: string;
  modelProviderId?: string;
  modelProvider?: FrontendProvider;
}
interface SavedMetadata {
  version: 1;
  legacyIndexReconciled?: true;
  clientId: string;
  settings: FrontendState["settings"];
  projects: FrontendState["projects"];
  activeSessionId: string | null;
  bindings: Record<string, SessionBinding>;
}

export async function canonicalWorkspace(value: string): Promise<string> {
  if (!value || !isAbsolute(value)) throw new Error("工作区必须是绝对目录路径");
  const path = await realpath(value);
  if (!(await stat(path)).isDirectory()) throw new Error("工作区必须是目录");
  return path;
}

export const API_BACKENDS = ["chat_completions", "anthropic_messages"] as const;
export type ApiBackend = (typeof API_BACKENDS)[number];

const PROVIDER_API_TYPE = {
  chat_completions: "openai-chat-completions",
  anthropic_messages: "anthropic-messages",
} as const;

export function providerApiTypeFor(apiBackend: ApiBackend): (typeof PROVIDER_API_TYPE)[ApiBackend] {
  return PROVIDER_API_TYPE[apiBackend];
}

export function parseApiBackend(value: unknown, preset?: string): ApiBackend {
  // 兼容旧配置里的 ollama / lm-studio 预设：无 UI 后仍强制 Chat Completions。
  if (preset === "ollama" || preset === "lm-studio") return "chat_completions";
  if (value === undefined || value === null || value === "") return "chat_completions";
  if (value === "chat_completions" || value === "anthropic_messages") return value;
  throw new Error("API 协议仅支持 OpenAI Chat Completions 或 Anthropic Messages");
}

export function modelsListUrl(baseUrl: string, apiBackend: ApiBackend): string {
  const root = baseUrl.replace(/\/+$/, "");
  if (apiBackend === "anthropic_messages") {
    // 与 Runtime 的 Anthropic 适配一致，已填写的 /v1 前缀无须再次追加。
    const versioned = new URL(root).pathname.toLowerCase().endsWith("/v1");
    return versioned ? `${root}/models` : `${root}/v1/models`;
  }
  return `${root}/models`;
}

function modelsListHeaders(apiBackend: ApiBackend, key?: string): Record<string, string> {
  if (apiBackend === "anthropic_messages") {
    return {
      "anthropic-version": "2023-06-01",
      // 部分 Anthropic 兼容网关同时认 Bearer。
      ...(key ? { "x-api-key": key, Authorization: `Bearer ${key}` } : {}),
    };
  }
  return key ? { Authorization: `Bearer ${key}` } : {};
}

export function reusableCredential(model: FrontendProvider, saved?: FrontendProvider): boolean {
  return model.baseUrl === saved?.baseUrl && model.apiBackend === saved?.apiBackend;
}

export function parseKey(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== "string") throw new Error("API Key 格式无效");
  return value.trim() || null;
}

export function parseProvider(value: unknown, allowEmptyModel = false): FrontendProvider {
  if (!value || typeof value !== "object") throw new Error("模型配置无效");
  const source = value as Record<string, unknown>;
  if (typeof source.baseUrl !== "string" || typeof source.model !== "string")
    throw new Error("请填写接口地址与模型 ID");
  const url = new URL(source.baseUrl.trim());
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new Error("模型地址须为 HTTP(S) 根地址，不能含密码、查询参数或片段");
  }
  const model = source.model.trim();
  if ((!model && !allowEmptyModel) || model.length > 256) throw new Error("模型 ID 无效");
  // 旧存档可能仍带 ollama / lm-studio；解析时用于协议兼容，持久化一律记为 custom。
  const legacyPreset = String(source.preset || "custom");
  const apiBackend = parseApiBackend(source.apiBackend, legacyPreset);
  const contextWindow = Number(source.contextWindow ?? 32768);
  const imageInputMode = source.imageInputMode;
  if (imageInputMode !== undefined && imageInputMode !== "enabled" && imageInputMode !== "disabled")
    throw new Error("图片输入配置无效");
  if (!Number.isSafeInteger(contextWindow) || contextWindow < 1024 || contextWindow > 4000000)
    throw new Error("上下文窗口须在 1024–4000000 之间");
  return {
    kind: "custom",
    preset: "custom",
    baseUrl: url.href.replace(/\/+$/, ""),
    model,
    apiBackend,
    contextWindow,
    ...(imageInputMode ? { imageInputMode } : {}),
  };
}

async function readMetadata(path: string): Promise<SavedMetadata | undefined> {
  let bytes: string;
  try {
    bytes = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const saved = JSON.parse(bytes) as SavedMetadata;
  if (
    saved?.version !== 1 ||
    !saved.settings ||
    !Array.isArray(saved.projects) ||
    !saved.bindings ||
    typeof saved.clientId !== "string" ||
    (saved.settings.codexSupervisionEnabled !== undefined &&
      typeof saved.settings.codexSupervisionEnabled !== "boolean")
  ) {
    throw new Error("本地前端配置格式无效，请保留文件后检查");
  }
  return saved;
}

async function reconcileLegacyIndex(
  dataDir: string,
  saved: SavedMetadata,
  originalPath: string,
  nativePath: string,
) {
  const legacy = await readMetadata(originalPath);
  if (!legacy) return;
  // 每次保存都会替换索引文件；会话库从首次启用原生入口起持续存在。
  // 之前的版本没有删除墓碑。创建时间足以证明是分流后新建时才补入，已存在的原生绑定始终优先。
  const graphSince = (await stat(join(dataDir, "localagent-graph.sqlite"))).birthtimeMs;
  if (!(graphSince > 0)) return;
  try {
    // Preserve the exact pre-migration index across the first atomic replacement and crash retries.
    await link(nativePath, nativePath + ".before-langgraph-only");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const additions: Record<string, SessionBinding> = Object.create(null);
  for (const [id, binding] of Object.entries(legacy.bindings)) {
    if (
      id !== binding.id ||
      Object.hasOwn(saved.bindings, id) ||
      !binding.createdAt ||
      !(Date.parse(binding.createdAt) > graphSince)
    )
      continue;
    additions[id] = binding;
    if (!saved.projects.some((p) => p.path === binding.cwd)) {
      const project = legacy.projects.find((p) => p.path === binding.cwd);
      saved.projects.push(
        project ?? { id: binding.cwd, name: basename(binding.cwd), path: binding.cwd },
      );
    }
  }
  saved.bindings = { ...saved.bindings, ...additions };
}

export class LocalSettings {
  private constructor(
    readonly path: string,
    readonly data: SavedMetadata,
  ) {}

  static async load(dataDir: string, defaultWorkspace?: string): Promise<LocalSettings> {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const originalPath = join(dataDir, "frontend-settings.json");
    const path = join(dataDir, "frontend-langgraph.json");
    const native = await readMetadata(path);
    const saved: SavedMetadata = native ??
      (await readMetadata(originalPath)) ?? {
        version: 1,
        clientId: `local-agent-${crypto.randomUUID()}`,
        settings: {
          cwd: "",
          theme: "system",
          reaEnabled: false,
          codexSupervisionEnabled: false,
          hasApiKey: false,
          credentialStorage: "localagent-config",
        },
        projects: [],
        bindings: {},
        activeSessionId: null,
      };
    if (native && !native.legacyIndexReconciled)
      await reconcileLegacyIndex(dataDir, saved, originalPath, path);
    saved.legacyIndexReconciled = true;
    // 老版本设置没有监督偏好，已有用户显式启用后才开始投递审核。
    saved.settings.codexSupervisionEnabled ??= false;
    const store = new LocalSettings(path, saved);
    if (!saved.settings.cwd && defaultWorkspace) await store.selectWorkspace(defaultWorkspace);
    return store;
  }

  async forgetSession(id: string): Promise<void> {
    const bindings = { ...this.data.bindings };
    delete bindings[id];
    const activeSessionId = this.data.activeSessionId === id ? null : this.data.activeSessionId;
    await this.persist({ ...this.data, bindings, activeSessionId });
    delete this.data.bindings[id];
    this.data.activeSessionId = activeSessionId;
  }

  async persist(data = this.data): Promise<void> {
    const temporary = `${this.path}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
      await rename(temporary, this.path);
    } catch (cause) {
      throw Object.assign(new Error("工作台索引写入失败，请检查资料目录后重试。", { cause }), {
        status: 500,
      });
    }
  }

  async updateBinding(
    binding: SessionBinding,
    activeSessionId = this.data.activeSessionId,
  ): Promise<void> {
    const bindings = { ...this.data.bindings, [binding.id]: binding };
    await this.persist({ ...this.data, bindings, activeSessionId });
    this.data.bindings = bindings;
    this.data.activeSessionId = activeSessionId;
  }

  async beginDraft(cwd: string): Promise<void> {
    const path = await canonicalWorkspace(cwd);
    const settings = { ...this.data.settings, cwd: path };
    const projects = this.data.projects.some((p) => p.path === path)
      ? this.data.projects
      : [...this.data.projects, { id: path, path, name: basename(path) || path }];
    await this.persist({ ...this.data, activeSessionId: null, settings, projects });
    this.data.activeSessionId = null;
    this.data.settings = settings;
    this.data.projects = projects;
  }

  async selectWorkspace(value: string): Promise<string> {
    const path = await canonicalWorkspace(value);
    const projects = this.data.projects.some((project) => project.path === path)
      ? this.data.projects
      : [...this.data.projects, { id: path, path, name: basename(path) || path }];
    const settings = { ...this.data.settings, cwd: path };
    await this.persist({ ...this.data, settings, projects });
    Object.assign(this.data, { settings, projects });
    return path;
  }
}

export async function listProviderModels(model: FrontendProvider, key?: string) {
  const apiBackend = model.apiBackend;
  const response = await fetch(modelsListUrl(model.baseUrl, apiBackend), {
    headers: modelsListHeaders(apiBackend, key),
    // 模型探测仅对表单填写的地址发送凭据，重定向需由用户核对最终地址。
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`模型地址发生重定向（HTTP ${response.status}），请填写最终服务地址`);
    }
    throw new Error(`模型列表请求失败：HTTP ${response.status}`);
  }
  const data = (await response.json()) as { data?: Array<{ id?: unknown } | null> } | null;
  if (!Array.isArray(data?.data)) throw new Error("模型服务没有返回兼容的模型列表");
  const models = data.data.flatMap((item) =>
    typeof item?.id === "string" && item.id.trim() ? [{ id: item.id }] : [],
  );
  const selectedMissing = model.model && !models.some((item) => item.id === model.model);
  const note = selectedMissing ? "，所填模型未在列表中找到" : "";
  return { ok: true, models, message: `已读取 ${models.length} 个模型${note}；未运行推理` };
}
