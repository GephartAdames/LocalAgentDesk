import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { scoped } from "./localGraphWorkspace.js";

const skillsRoot = ".agents/skills";
const headerLimit = 16384;
const bodyLimit = 100000;
const validName = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,127}$/u;

function version(file: string, stat: BigIntStats) {
  return createHash("sha256")
    .update(JSON.stringify([file, ...[stat.dev, stat.ino, stat.size, stat.ctimeNs].map(String)]))
    .digest("hex");
}

function parts(folder: string, text: string) {
  const opening = /^---[^\S\r\n]*(?:\r?\n|$)/.exec(text);
  if (!opening) return { name: folder, description: "", start: 0 };
  const header = text.slice(opening[0].length, headerLimit);
  const closing = /^---[^\S\r\n]*(?:\r?\n|$)/m.exec(header);
  if (!closing) throw Error("技能的 YAML 头未完整结束。");
  const yaml = parseDocument(header.slice(0, closing.index));
  if (yaml.errors.length || yaml.warnings.length) throw Error("技能的 YAML 头无效。");
  const metadata = yaml.toJS({ maxAliasCount: 0 });
  if (
    !validName.test(typeof metadata?.name === "string" ? metadata.name : "") ||
    typeof metadata.description !== "string" ||
    !metadata.description.trim()
  ) {
    throw Error("技能的名称或说明无效。");
  }
  return {
    name: metadata.name as string,
    description: metadata.description.trim() as string,
    start: opening[0].length + closing.index + closing[0].length,
  };
}

async function snapshot(workspace: string, folder: string, loadBody: boolean, signal: AbortSignal) {
  const relative = join(skillsRoot, folder, "SKILL.md");
  const file = await scoped(workspace, relative);
  const initial = await lstat(file, { bigint: true });
  if (!initial.isFile()) throw Error("技能说明必须是普通文件。");
  const revision = version(file, initial);
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    signal.throwIfAborted();
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || version(file, opened) !== revision) throw Error("技能文件已变化。");
    const budget = loadBody ? headerLimit + bodyLimit : headerLimit;
    const bytes = Buffer.alloc(Math.min(budget, Number(initial.size)));
    let size = 0;
    while (size < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) throw Error("技能文件已变化。");
      size += bytesRead;
    }
    if (
      (await scoped(workspace, relative)) !== file ||
      version(file, await lstat(file, { bigint: true })) !== revision
    ) {
      throw Error("技能文件已变化。");
    }
    signal.throwIfAborted();
    const partial = initial.size > BigInt(size);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial });
    if (text.includes("\0")) throw Error("技能说明包含二进制数据。");
    const { name, description, start } = parts(folder, text);
    const baseDirectory = dirname(file);
    let content = "";
    let truncated = false;
    if (loadBody) {
      const body = text
        .slice(start)
        .replace(/\$\{(?:ZCODE|CLAUDE)_SKILL_DIR\}/g, () => baseDirectory);
      const bodyBytes = Buffer.from(body);
      truncated = partial || bodyBytes.length > bodyLimit;
      content = new TextDecoder().decode(bodyBytes.subarray(0, bodyLimit), { stream: truncated });
    }
    return { name, description, revision, baseDirectory, content, truncated };
  } finally {
    await handle.close();
  }
}

export async function workspaceSkill(
  workspace: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const requested = args.skill ?? args.name;
  if (
    (args.skill !== undefined && args.name !== undefined && args.skill !== args.name) ||
    (requested !== undefined && (typeof requested !== "string" || !validName.test(requested))) ||
    (requested === undefined && (args.args !== undefined || args.revision !== undefined))
  ) {
    throw Error("请提供有效且一致的技能名称。");
  }
  const directory = await scoped(workspace, skillsRoot);
  const before = await lstat(directory, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (before && !before.isDirectory()) throw Error("工作区技能路径必须是普通目录。");
  type Entry = { folder: string; name: string; description: string; revision: string };
  const entries: Entry[] = [];
  const unavailable: string[] = [];
  let count = 0;
  if (before) {
    const dir = await opendir(directory);
    for await (const item of dir) {
      signal.throwIfAborted();
      if (++count > 256) throw Error("本工作区技能目录超过 256 项，请缩小范围。");
      if (!item.isDirectory() || !validName.test(item.name)) continue;
      try {
        const { name, description, revision } = await snapshot(workspace, item.name, false, signal);
        entries.push({ folder: item.name, name, description, revision });
      } catch {
        signal.throwIfAborted();
        // Only report an unavailable name if that folder still belongs to this workspace.
        const folder = await scoped(workspace, join(skillsRoot, item.name));
        if ((await lstat(folder)).isDirectory()) unavailable.push(item.name);
      }
    }
    if (
      (await scoped(workspace, skillsRoot)) !== directory ||
      version(directory, before) !== version(directory, await lstat(directory, { bigint: true }))
    ) {
      throw Error("技能目录已变化，请重新发现。");
    }
  }
  signal.throwIfAborted();
  const names = new Map<string, Entry[]>();
  for (const entry of entries) names.set(entry.name, [...(names.get(entry.name) ?? []), entry]);
  if (typeof requested === "string") {
    const matches = names.get(requested);
    if (!matches?.length) throw Error("未找到可用的工作区技能：" + requested);
    if (matches.length !== 1) throw Error("工作区技能名称重复：" + requested);
    const selected = matches[0]!;
    const current = await snapshot(workspace, selected.folder, true, signal);
    if (
      current.revision !== selected.revision ||
      (args.revision !== undefined && current.revision !== args.revision)
    ) {
      throw Error("技能修订已变化，请重新查询可用技能。");
    }
    return JSON.stringify({ ...current, args: args.args });
  }
  const skills = [];
  for (const [name, group] of names) {
    if (group.length > 1) unavailable.push(...group.map((s) => s.folder));
    else {
      const { description, revision } = group[0]!;
      skills.push({ name, description, revision });
    }
  }
  skills.sort((a, b) => a.name.localeCompare(b.name, "en"));
  return JSON.stringify({ skills, unavailable: unavailable.sort() });
}
