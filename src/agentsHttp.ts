import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentRegistryContract, ProfileInput } from "./agentRegistry.js";

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw Object.assign(new Error("请求需要 application/json"), { status: 415 });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw Object.assign(new Error("请求内容过大"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("bad");
    return value as Record<string, unknown>;
  } catch {
    throw Object.assign(new Error("JSON 格式错误"), { status: 400 });
  }
}

function readProfileFields(body: Record<string, unknown>): ProfileInput {
  const fields: ProfileInput = {};
  for (const [key, value] of Object.entries(body)) {
    if (!(key === "name" || key === "adapterId" || key === "desktopThreadId" || key === "roleIntent") || typeof value !== "string") {
      throw Object.assign(new Error("配置字段不支持或格式无效：" + key), {status: 400});
    }
    fields[key] = value;
  }
  return fields;
}

export function createAgentsHttpHandler(registry: AgentRegistryContract): {
  handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
} {
  async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!(pathname === "/api/agents" || pathname.startsWith("/api/agents/"))) return false;

    try {
      await registry.ready();
      // GET /api/agents → 全量快照
      if (req.method === "GET" && pathname === "/api/agents") {
        json(res, 200, { ok: true, ...registry.snapshot() });
        return true;
      }

      const segments = pathname.split("/").filter(Boolean); // ["api","agents",id?,action?]
      const agentId = segments[2];

      // POST /api/agents → 创建配置
      if (req.method === "POST" && pathname === "/api/agents") {
        const fields = readProfileFields(await readBody(req));
        const profile = await registry.createProfile({ ...fields, name: fields.name ?? "" });
        json(res, 200, { ok: true, profile });
        return true;
      }

      if (!agentId) {
        json(res, 404, { error: "接口不存在" });
        return true;
      }

      if (req.method === "POST" && pathname === `/api/agents/${agentId}/check-session`) {
        const profile = await registry.checkDesktopSession(agentId);
        json(res, 200, { ok: true, profile });
        return true;
      }

      if (req.method === "PATCH" && pathname === `/api/agents/${agentId}`) {
        const profile = await registry.updateProfile(agentId, readProfileFields(await readBody(req)));
        json(res, 200, {ok: true, profile});
        return true;
      }

      // POST /api/agents/:id/archive
      if (req.method === "POST" && pathname === `/api/agents/${agentId}/archive`) {
        const updated = await registry.updateProfile(agentId, { archived: true });
        json(res, 200, { ok: true, profile: updated });
        return true;
      }

      json(res, 404, { error: "接口不存在" });
      return true;
    } catch (error) {
      const status = typeof error === "object" && error !== null && "status" in error
        ? Number(error.status)
        : 500;
      json(res, Number.isInteger(status) && status >= 400 && status < 600 ? status : 400, {
        error: error instanceof Error ? error.message : "请求失败",
      });
      return true;
    }
  }

  return { handle };
}
