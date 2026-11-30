import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import type { FrontendProvider } from "./contract.js";
import {
  LocalSettings,
  canonicalWorkspace,
  parseProvider,
  reusableCredential,
  parseKey,
  providerApiTypeFor,
  listProviderModels,
} from "./settings.js";

interface Profile {
  providerId: string;
  provider: FrontendProvider;
  apiKey: string;
  executable: boolean;
}
interface OldProvider {
  providerId: string;
  config: {
    api?: { baseUrl?: string; type?: string };
    enabled?: boolean;
    access?: { type: string; apiKey?: string };
    personalModelIds?: string[];
  };
}
interface OldModel {
  providerId: string;
  modelId: string;
  config: { enabled?: boolean; properties?: { inputFormat?: { supportsImage?: boolean } } };
}
const local = (url: string) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
export class GraphModels {
  constructor(
    readonly metadata: LocalSettings,
    private readonly database: DatabaseSync,
  ) {}
  private store(profile: Profile) {
    this.database
      .prepare(
        "INSERT INTO graph_providers(id,model,record) VALUES(?,?,?) ON CONFLICT(id,model) DO UPDATE SET record=excluded.record",
      )
      .run(profile.providerId, profile.provider.model, JSON.stringify(profile));
  }
  private profile(id?: string, model?: string): Profile | undefined {
    if (!id || !model) return;
    const row = this.database
      .prepare("SELECT record FROM graph_providers WHERE id=? AND model=?")
      .get(id, model);
    return row ? JSON.parse(String(row.record)) : undefined;
  }
  async initialize(dataDir: string) {
    this.database.exec(
      "CREATE TABLE IF NOT EXISTS graph_providers(id TEXT,model TEXT,record TEXT NOT NULL,PRIMARY KEY(id,model))",
    );
    const saved = this.metadata.data;
    const bindings = [saved.settings, ...Object.values(saved.bindings)].filter(
      (x) => x.modelProvider && x.modelProviderId,
    );
    const missing = bindings.filter(
      (x) => !this.profile(x.modelProviderId, x.modelProvider!.model),
    );
    if (missing.length) {
      let old: {
        providerConfigRules?: { providerRules?: OldProvider[] };
        modelConfigRules?: {
          providerModelRules?: OldModel[];
          manualProviderModelRules?: OldModel[];
        };
      } = {};
      try {
        old = JSON.parse(
          await readFile(join(dataDir, ".zcode", "v2", "provider_config.json"), "utf8"),
        ).config;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("旧模型配置读取失败，请保留原件后核对。", { cause: error });
      }
      for (const item of missing) {
        const model = item.modelProvider!,
          id = item.modelProviderId!;
        const provider = old.providerConfigRules?.providerRules?.find(
          (p) => p.providerId === id,
        )?.config;
        if (
          !provider?.api?.baseUrl ||
          provider.api.baseUrl.replace(/\/+$/, "") !== model.baseUrl.replace(/\/+$/, "") ||
          provider.api.type !== providerApiTypeFor(model.apiBackend)
        )
          continue;
        const configured = [
          ...(old.modelConfigRules?.providerModelRules ?? []),
          ...(old.modelConfigRules?.manualProviderModelRules ?? []),
        ].filter((x) => x.providerId === id && x.modelId === model.model);
        if (!configured.length && !provider.personalModelIds?.includes(model.model)) continue;
        const oldKey = provider.access?.type === "api-key" ? provider.access.apiKey : undefined;
        const apiKey = oldKey === "local-agent-local-service-no-key" ? "" : oldKey || "";
        const support = configured
          .map((x) => x.config.properties?.inputFormat?.supportsImage)
          .filter((s) => s !== undefined)
          .at(-1);
        this.store({
          providerId: id,
          apiKey,
          executable:
            provider.enabled !== false &&
            configured.at(-1)?.config.enabled !== false &&
            (!!apiKey || local(model.baseUrl)),
          provider: {
            ...model,
            supportsImage: model.imageInputMode
              ? model.imageInputMode === "enabled"
              : (support ?? model.supportsImage ?? false),
          },
        });
      }
    }
    for (const item of bindings) {
      item.modelProvider!.supportsImage =
        this.profile(item.modelProviderId, item.modelProvider!.model)?.provider.supportsImage ===
        true;
    }
    saved.settings.hasApiKey = Boolean(
      this.profile(saved.settings.modelProviderId, saved.settings.modelProvider?.model)?.apiKey,
    );
    saved.settings.credentialStorage = "localagent-config";
  }
  readiness() {
    const { modelProviderId, modelProvider } = this.metadata.data.settings;
    if (!modelProvider) return { status: "unconfigured", message: "请在设置中配置模型服务。" };
    return this.profile(modelProviderId, modelProvider.model)?.executable
      ? { status: "ready", message: "模型配置已就绪，实际调用结果以对话执行为准。" }
      : { status: "auth-needed", message: "请在设置中补充有效的模型配置或密钥。" };
  }
  resolve(sessionId?: string) {
    const data = this.metadata.data;
    const binding =
      sessionId === undefined
        ? data.settings
        : Object.hasOwn(data.bindings, sessionId)
          ? data.bindings[sessionId]
          : undefined;
    const profile = this.profile(binding?.modelProviderId, binding?.modelProvider?.model);
    if (
      !profile?.executable ||
      profile.provider.baseUrl !== binding?.modelProvider?.baseUrl ||
      profile.provider.apiBackend !== binding.modelProvider.apiBackend
    )
      throw new Error("请在设置中补充有效的模型配置或密钥。");
    return { provider: profile.provider, providerId: profile.providerId, apiKey: profile.apiKey };
  }
  private keyFor(input: Record<string, unknown>, model: FrontendProvider) {
    const { settings } = this.metadata.data;
    const key = parseKey(input.apiKey);
    return key === undefined && reusableCredential(model, settings.modelProvider)
      ? (this.profile(settings.modelProviderId, settings.modelProvider?.model)?.apiKey ?? "")
      : (key ?? "");
  }
  test(input: Record<string, unknown>) {
    const provider = parseProvider(input.modelProvider, true);
    return listProviderModels(provider, this.keyFor(input, provider));
  }
  async configure(input: Record<string, unknown>) {
    const data = this.metadata.data;
    const next = structuredClone(data);
    const cfg = next.settings;
    if (input.codexSupervisionEnabled !== undefined) {
      if (typeof input.codexSupervisionEnabled !== "boolean")
        throw new Error("Codex 逐步监督设置须为布尔值");
      cfg.codexSupervisionEnabled = input.codexSupervisionEnabled;
    }
    if (input.reaEnabled === true) throw new Error("此集成尚未接入 REA 工具，请关闭 REA 后保存");
    if (input.theme !== undefined) {
      if (!["system", "light", "dark"].includes(String(input.theme))) throw new Error("主题值无效");
      cfg.theme = String(input.theme);
    }
    if (input.cwd) {
      cfg.cwd = await canonicalWorkspace(String(input.cwd));
      if (!next.projects.some((p) => p.path === cfg.cwd))
        next.projects.push({ id: cfg.cwd, path: cfg.cwd, name: basename(cfg.cwd) || cfg.cwd });
    }
    if (input.modelProvider !== undefined) {
      const model = parseProvider(input.modelProvider),
        apiKey = this.keyFor(input, model);
      if (!apiKey && !local(model.baseUrl) && input.apiKey !== null)
        throw new Error("远程模型服务请填写 API Key");
      const previous = this.profile(cfg.modelProviderId, cfg.modelProvider?.model);
      if (
        !previous ||
        apiKey !== previous.apiKey ||
        JSON.stringify(parseProvider(previous.provider)) !== JSON.stringify(model)
      ) {
        const id = "local-" + randomUUID();
        model.supportsImage = model.imageInputMode === "enabled";
        // 先落盘不可变配置；元数据保存失败时，新配置未绑定，原会话照旧。
        this.store({
          providerId: id,
          provider: model,
          apiKey,
          executable: !!apiKey || local(model.baseUrl),
        });
        cfg.modelProviderId = id;
        cfg.modelProvider = model;
      }
      cfg.hasApiKey = !!apiKey;
    } else if (input.apiKey !== undefined) throw new Error("修改密钥需要同时提供模型配置");
    cfg.credentialStorage = "localagent-config";
    await this.metadata.persist(next);
    Object.assign(data, next);
  }
}
