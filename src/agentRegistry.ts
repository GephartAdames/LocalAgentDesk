import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { checkCodexDesktopSession, normalizeDesktopThreadId } from "./codexDesktopSession.js";

const reviewer = z.object({
  agentId: z.string().min(1),
  name: z.string().trim().min(1).max(80),
  adapterId: z.literal("codex-desktop"),
  adapterVersion: z.literal(1),
  roleIntent: z.literal("auxiliary"),
  desktopThreadId: z.string().transform(normalizeDesktopThreadId),
  desktopSessionCheck: z.object({
    status: z.enum(["verified", "missing", "mismatch", "error"]),
    checkedAt: z.string(), detail: z.string(),
  }).optional(),
  configRevision: z.number().int().positive(),
  enabled: z.boolean(),
  archived: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type AgentProfile = z.infer<typeof reviewer>;
const container = z.object({version: z.literal(1), profiles: z.array(z.object({adapterId: z.string()}).passthrough())});
export interface ProfileInput {
  name?: string;
  adapterId?: string;
  roleIntent?: string;
  desktopThreadId?: string;
}
function invalid(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}
function validateFields(input: ProfileInput) {
  if (input.adapterId !== undefined && input.adapterId !== "codex-desktop") throw invalid("只支持登记 Codex 桌面审核会话");
  if (input.roleIntent !== undefined && input.roleIntent !== "auxiliary") throw invalid("Codex 桌面配置仅支持辅助审核角色");
  if (input.name !== undefined && (!input.name.trim() || input.name.trim().length > 80)) throw invalid("名称必填且不超过 80 字符");
}

export function createAgentRegistry({dataDir, codexSessionsRoot}: {dataDir: string; codexSessionsRoot?: string}) {
  const path = join(dataDir, "codex-reviewers.json");
  const oldPath = join(dataDir, "agent-registry.json");
  let cache: AgentProfile[] | undefined;
  let loading: Promise<void> | undefined;
  let writes = Promise.resolve();
  const probes = new Map<string, symbol>();

  async function read(pathname: string, legacy: boolean) {
    let raw: string;
    try { raw = await readFile(pathname, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    try {
      const {profiles} = container.parse(JSON.parse(raw));
      return (legacy ? profiles.filter(p => p.adapterId === "codex-desktop") : profiles).map(p => reviewer.parse(p));
    } catch { throw invalid("审核配置文件内容无效，请检查原文件。", 500); }
  }
  async function ready() {
    if (cache) return;
    loading ??= (async () => { cache = await read(path, false) ?? await read(oldPath, true) ?? []; })()
      .finally(() => { loading = undefined; });
    await loading;
  }
  function active(profiles: AgentProfile[], id: string) {
    const profile = profiles.find(p => p.agentId === id);
    if (!profile) throw invalid("未找到审核配置", 404);
    if (profile.archived) throw invalid("审核配置已归档", 409);
    return profile;
  }
  function change(edit: (profiles: AgentProfile[]) => AgentProfile) {
    const run = writes.then(async () => {
      await ready();
      const copy = structuredClone(cache!);
      const result = edit(copy);
      const temporary = path + ".tmp-" + randomUUID();
      await mkdir(dataDir, {recursive: true, mode: 0o700});
      try {
        await writeFile(temporary, JSON.stringify({version: 1, profiles: copy}, null, 2), {mode: 0o600, flag: "wx"});
        await rename(temporary, path);
      } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
      cache = copy;
      return structuredClone(result);
    });
    writes = run.then(() => undefined, () => undefined);
    return run;
  }
  function listProfiles() { return structuredClone((cache ?? []).filter(p => !p.archived)); }
  return {
    ready, listProfiles,
    snapshot: () => ({profiles: listProfiles()}),
    getProfile: (id: string) => structuredClone(cache?.find(p => p.agentId === id) ?? null),
    async createProfile(input: ProfileInput) {
      validateFields(input);
      if (!input.name?.trim()) throw invalid("请输入名称");
      const name = input.name.trim();
      const desktopThreadId = normalizeDesktopThreadId(input.desktopThreadId);
      return change(profiles => {
        if (profiles.some(p => !p.archived && p.desktopThreadId === desktopThreadId)) throw invalid("这个 Codex 桌面会话已经配置", 409);
        const now = new Date().toISOString();
        const profile: AgentProfile = {agentId: randomUUID(), name, adapterId: "codex-desktop", adapterVersion: 1,
          roleIntent: "auxiliary", desktopThreadId, configRevision: 1, archived: false, enabled: false, createdAt: now, updatedAt: now};
        profiles.push(profile);
        return profile;
      });
    },
    async updateProfile(id: string, patch: ProfileInput & {archived?: true}) {
      validateFields(patch);
      return change(profiles => {
        const profile = active(profiles, id);
        if (patch.desktopThreadId !== undefined && normalizeDesktopThreadId(patch.desktopThreadId) !== profile.desktopThreadId) throw invalid("桌面会话 UUID 已固定，请新增配置", 409);
        if (patch.name !== undefined) profile.name = patch.name.trim();
        if (patch.archived) { profile.archived = true; profile.enabled = false; }
        profile.updatedAt = new Date().toISOString();
        return profile;
      });
    },
    async checkDesktopSession(id: string) {
      await ready();
      const {desktopThreadId} = active(cache!, id);
      const ticket = Symbol();
      probes.set(id, ticket);
      try {
        const check = await checkCodexDesktopSession(desktopThreadId, codexSessionsRoot);
        return await change(profiles => {
          const profile = active(profiles, id);
          if (probes.get(id) !== ticket) throw invalid("已有更新的会话核对", 409);
          profile.desktopSessionCheck = check;
          profile.updatedAt = new Date().toISOString();
          return profile;
        });
      } finally { if (probes.get(id) === ticket) probes.delete(id); }
    },
  };
}
export type AgentRegistryContract = ReturnType<typeof createAgentRegistry>;
