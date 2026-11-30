/**
 * 材料读取与结构化：文本 / Markdown / OpenAPI（JSON 或 YAML）。
 *
 * 职责边界：本模块只做「把文件变成可送进模型的文本 + 可核对的规则候选」，
 * 不判断业务正确性。规则是否成立由模型归纳，再由程序校验引用是否存在。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parse as parseYaml } from "yaml";

export interface LoadedMaterial {
  name: string;
  kind: "text" | "markdown" | "openapi";
  hash: string;
  contentText: string;
  sourcePath: string | null;
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function kindFor(name: string): LoadedMaterial["kind"] {
  const extension = extname(name).toLowerCase();
  if (extension === ".md" || extension === ".markdown") return "markdown";
  if (extension === ".json" || extension === ".yaml" || extension === ".yml") return "openapi";
  return "text";
}

interface OpenApiLike {
  openapi?: unknown;
  swagger?: unknown;
  info?: { title?: unknown; version?: unknown };
  paths?: Record<string, Record<string, unknown>>;
}

function isOpenApi(value: unknown): value is OpenApiLike {
  return typeof value === "object" && value !== null && "paths" in value;
}

/** 把 OpenAPI 压成「方法 路径 → 参数/请求体/响应码」的清单，避免超长原文占用上下文。 */
export function summarizeOpenApi(document: OpenApiLike, budget = 12_000): string {
  const lines: string[] = [];
  const title = typeof document.info?.title === "string" ? document.info.title : "";
  const version = typeof document.info?.version === "string" ? document.info.version : "";
  lines.push(`# OpenAPI ${title} ${version}`.trim());
  for (const [path, operations] of Object.entries(document.paths ?? {})) {
    if (!operations || typeof operations !== "object") continue;
    for (const [method, raw] of Object.entries(operations)) {
      if (!["get", "post", "put", "patch", "delete"].includes(method.toLowerCase())) continue;
      const operation = (raw ?? {}) as {
        summary?: unknown;
        parameters?: Array<{ name?: unknown; in?: unknown; required?: unknown; schema?: unknown }>;
        requestBody?: unknown;
        responses?: Record<string, unknown>;
      };
      const params = (operation.parameters ?? [])
        .map((item) => `${String(item.in ?? "query")}.${String(item.name ?? "?")}${item.required ? "*" : ""}`)
        .join(", ");
      const responses = Object.keys(operation.responses ?? {}).join("/");
      lines.push(
        `- ${method.toUpperCase()} ${path}${operation.summary ? ` — ${String(operation.summary)}` : ""}` +
          `${params ? ` [params: ${params}]` : ""}${responses ? ` [responses: ${responses}]` : ""}`,
      );
      if (lines.join("\n").length > budget) {
        lines.push("- …（其余端点省略，已超出摘要预算）");
        return lines.join("\n");
      }
    }
  }
  return lines.join("\n");
}

export async function loadMaterialFile(path: string): Promise<LoadedMaterial> {
  const text = await readFile(path, "utf8");
  const kind = kindFor(path);
  if (kind === "openapi") {
    const parsed: unknown = path.toLowerCase().endsWith(".json") ? JSON.parse(text) : parseYaml(text);
    const summarized = isOpenApi(parsed) ? summarizeOpenApi(parsed) : text;
    return {
      name: basename(path),
      kind: "openapi",
      hash: hashText(summarized),
      contentText: summarized,
      sourcePath: path,
    };
  }
  return { name: basename(path), kind, hash: hashText(text), contentText: text, sourcePath: path };
}

export function materialFromText(name: string, content: string): LoadedMaterial {
  return { name, kind: kindFor(name), hash: hashText(content), contentText: content, sourcePath: null };
}

/** 截断长材料，保证单次提示可预期；被截断的事实写入提示，避免模型误以为材料完整。 */
export function clipMaterials(materials: LoadedMaterial[], budget = 24_000): string {
  const parts: string[] = [];
  let used = 0;
  for (const material of materials) {
    const header = `\n<<<材料 ${material.name}（${material.kind}，sha256:${material.hash.slice(0, 12)}）>>>\n`;
    const room = budget - used - header.length;
    if (room <= 200) {
      parts.push(`\n<<<材料 ${material.name} 因上下文预算被省略>>>\n`);
      break;
    }
    const body =
      material.contentText.length > room
        ? `${material.contentText.slice(0, room)}\n…（材料被截断，剩余 ${material.contentText.length - room} 字符）`
        : material.contentText;
    parts.push(header + body);
    used += header.length + body.length;
  }
  return parts.join("\n");
}

/** 从材料文本里抽取候选规则行，供模型参考并作为程序比对基线（不作为规则事实）。 */
export function candidateRuleLines(materials: LoadedMaterial[], limit = 60): string[] {
  const lines: string[] = [];
  for (const material of materials) {
    for (const rawLine of material.contentText.split(/\r?\n/)) {
      const line = rawLine.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
      if (line.length < 6 || line.length > 240) continue;
      if (/^(#|\||```)/.test(line)) continue;
      if (!/(必须|不得|禁止|应当|应该|至少|最多|不超过|等于|返回|拒绝|失败|成功|仅|只能|需要|不允许|允许)/.test(line)) continue;
      lines.push(`${material.name}: ${line}`);
      if (lines.length >= limit) return lines;
    }
  }
  return lines;
}
