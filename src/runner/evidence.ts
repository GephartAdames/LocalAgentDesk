/**
 * 证据落盘：文件写入 `<dataDir>/runner/evidence/<taskId>/`，库里只存元数据。
 *
 * 约束：证据只写本次任务目录，不覆盖既有文件；敏感字段在摘要层脱敏，原始密钥不落证据。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

const SECRET_KEYS = /^(password|passwd|(?:x[-_])?api[-_]?key|(?:proxy[-_])?authorization|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|(?:client[-_]?)?secret|(?:set[-_])?cookie|captcha|otp)$/i;

function redactUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return value; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return value;
  if (url.password) url.password = "<redacted>";
  for (const key of new Set(url.searchParams.keys())) {
    if (SECRET_KEYS.test(key)) url.searchParams.set(key, "<redacted>");
  }
  return url.href;
}

/** 证据正文只脱敏；用于摘要的长度和深度限制不适用于持久证据。 */
export function serializeEvidence(value: unknown): string {
  return JSON.stringify(value, (key, item: unknown) => {
    if (SECRET_KEYS.test(key)) return "<redacted>";
    return key === "url" && typeof item === "string" ? redactUrl(item) : item;
  });
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return "…";
  if (Array.isArray(value)) return value.slice(0, 200).map((item) => redact(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        SECRET_KEYS.test(key) ? "<redacted>" : redact(item, depth + 1),
      ]),
    );
  }
  if (typeof value === "string" && value.length > 4000) return `${value.slice(0, 4000)}…（截断）`;
  return value;
}

export class EvidenceWriter {
  constructor(
    readonly root: string,
    readonly taskId: string,
  ) {}

  private dir(): string {
    return resolve(this.root, this.taskId);
  }

  async writeText(name: string, text: string): Promise<string> {
    const safe = name.replace(/[^\w.-]/g, "_");
    const path = resolve(this.dir(), safe);
    if (!path.startsWith(this.dir() + sep)) throw new Error("证据路径越界");
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeFile(path, text, { mode: 0o600 });
    return path;
  }

  async writeJson(name: string, data: unknown): Promise<string> {
    return this.writeText(name, JSON.stringify(redact(data), null, 2));
  }

  async writeBytes(name: string, bytes: Uint8Array): Promise<string> {
    const safe = name.replace(/[^\w.-]/g, "_");
    const path = resolve(this.dir(), safe);
    if (!path.startsWith(this.dir() + sep)) throw new Error("证据路径越界");
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { mode: 0o600 });
    return path;
  }

  /** 供报告引用的相对路径（相对证据根），便于整体打包。 */
  relative(path: string): string {
    return path.startsWith(this.root) ? path.slice(this.root.length + 1) : path;
  }
}

export function summarizeRequest(method: string, url: string, body: unknown): string {
  const payload =
    body === undefined || body === null
      ? ""
      : ` body=${JSON.stringify(redact(body)).slice(0, 600)}`;
  return `${method} ${redactUrl(url)}${payload}`;
}

export function summarizeResponse(status: number, body: unknown): string {
  return `HTTP ${status} ${JSON.stringify(redact(body)).slice(0, 800)}`;
}
