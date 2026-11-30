/**
 * runner HTTP 路由：挂在既有本地前端服务器上（同源、127.0.0.1）。
 *
 * 边界：所有写操作都进 RunnerController，路由本身不修改任务状态；文件类响应只返回证据目录
 * 与报告目录内的路径，防止越权读取。
 */
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunnerController } from "./controller.js";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".txt": "text/plain; charset=utf-8",
  ".zip": "application/zip",
};

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw Object.assign(new Error("请求内容过大"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  if (!chunks.length) return {};
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请求需要 JSON 对象");
  return value as Record<string, unknown>;
}

function inside(root: string, candidate: string): boolean {
  const base = resolve(root) + sep;
  return resolve(candidate).startsWith(base);
}

async function sendFile(res: ServerResponse, path: string, roots: string[]): Promise<void> {
  if (!roots.some((root) => inside(root, path))) {
    json(res, 403, { error: "路径超出允许目录" });
    return;
  }
  const bytes = await readFile(path);
  res.writeHead(200, {
    "Content-Type": MIME[extname(path)] ?? "application/octet-stream",
    "Content-Length": bytes.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(bytes);
}

/** 处理 /api/runner/*；返回 true 表示已响应。 */
export async function handleRunnerRequest(
  controller: RunnerController,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  const parts = pathname.replace(/^\/api\/runner\/?/, "").split("/").filter(Boolean);
  const method = req.method ?? "GET";
  const [head, second, third] = parts;

  try {
    if (method === "GET" && parts.length === 0) {
      json(res, 200, { ok: true, workerId: controller.workerId });
      return true;
    }
    if (head === "settings") {
      if (method === "GET" && parts.length === 1) {
        const settings = await controller.getSettings();
        json(res, 200, {
          ...settings,
          browser: await (async () => {
            try {
              const { resolveBrowserExecutable } = await import("./exec-ui.js");
              const path = resolveBrowserExecutable(settings.browserExecutable);
              return { available: true, path };
            } catch (error) {
              return { available: false, error: error instanceof Error ? error.message : "不可用" };
            }
          })(),
        });
        return true;
      }
      if (method === "POST" && parts.length === 1) {
        await controller.saveSettings(await readJson(req));
        json(res, 200, { ok: true });
        return true;
      }
      if (method === "POST" && second === "test") {
        json(res, 200, await controller.testModel(await readJson(req)));
        return true;
      }
    }
    if (head === "mobile" && second === "preflight" && method === "GET") {
      const { preflightMobileEnvironment, formatPreflight } = await import("./mobile-preflight.js");
      const preflight = await preflightMobileEnvironment();
      json(res, 200, { ...preflight, text: formatPreflight(preflight) });
      return true;
    }
    if (head === "environments") {
      if (method === "GET" && parts.length === 1) {
        json(res, 200, { environments: controller.listEnvironments() });
        return true;
      }
      if (method === "POST" && parts.length === 1) {
        json(res, 200, { id: controller.createEnvironment(await readJson(req)) });
        return true;
      }
    }
    if (head === "accounts") {
      if (method === "GET" && parts.length === 1) {
        const environmentId = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("environmentId") ?? undefined;
        json(res, 200, { accounts: controller.listAccounts(environmentId) });
        return true;
      }
      if (method === "POST" && parts.length === 1) {
        const body = await readJson(req);
        const created = controller.createAccount(body);
        if (typeof body.password === "string" && body.password) {
          await controller.saveAccountPassword(created.id, body.password);
        }
        json(res, 200, created);
        return true;
      }
      if (method === "POST" && second && third === "password") {
        const body = await readJson(req);
        await controller.saveAccountPassword(second, String(body.password ?? ""));
        json(res, 200, { ok: true });
        return true;
      }
    }
    if (head === "tasks") {
      if (method === "GET" && parts.length === 1) {
        json(res, 200, { tasks: controller.listTasks() });
        return true;
      }
      if (method === "POST" && parts.length === 1) {
        // 单一入口：创建后立即排队，Worker 自动领取。
        json(res, 200, await controller.createTask(await readJson(req)));
        return true;
      }
      if (method === "GET" && second && parts.length === 2) {
        json(res, 200, controller.detail(second));
        return true;
      }
      if (method === "POST" && second && third) {
        if (parts.length === 3 && (third === "confirm-review" || third === "renew-review")) {
          if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
            throw Object.assign(new Error("审核操作需要 application/json"), {status:415});
          }
          const body = await readJson(req);
          if (typeof body.requestId !== "string" || typeof body.planHash !== "string") {
            throw Object.assign(new Error("需要审核请求 ID 和计划指纹"), {status:400});
          }
          const target = {requestId:body.requestId, planHash:body.planHash};
          if (third === "confirm-review") await controller.confirmCodexReview(second,target);
          else await controller.renewCodexReview(second,target);
          json(res, 200, {ok:true});
          return true;
        }
        if (third === "pause") {
          await controller.pauseTask(second);
          json(res, 200, { ok: true });
          return true;
        }
        if (third === "cancel") {
          await controller.cancelTask(second);
          json(res, 200, { ok: true });
          return true;
        }
        if (third === "resume") {
          await controller.resumeTask(second);
          json(res, 200, { ok: true });
          return true;
        }
        if (third === "run" && parts.length === 3) {
          controller.requireRunnableReviewTask(second);
          void controller.runTaskNow(second).catch(() => {});
          json(res, 200, { ok: true, message: "已触发执行" });
          return true;
        }
      }
      if (method === "GET" && second && third === "report") {
        const report = controller.report(second);
        if (parts[3] === "json") {
          json(res, 200, report.json);
          return true;
        }
        if (!report.htmlPath) throw new Error("报告文件不存在");
        await sendFile(res, report.htmlPath, [controller.paths.reportsRoot]);
        return true;
      }
      if (method === "GET" && second && third === "export") {
        const report = controller.report(second);
        json(res, 200, report.json);
        return true;
      }
    }
    if (head === "evidence" && second && method === "GET") {
      const file = controller.evidenceFile(second);
      await sendFile(res, file.path, [controller.paths.evidenceRoot]);
      return true;
    }
    if (head === "interactions" && second && third === "answer" && method === "POST") {
      json(res, 200, await controller.answerInteraction(second, await readJson(req)));
      return true;
    }
    if (head === "events" && method === "GET") {
      // SSE：按 taskId 推送任务详情，否则推送任务列表；页面可据此实时刷新。
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      const taskId = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("taskId");
      const publish = () => {
        try {
          const payload = taskId
            ? { task: controller.detail(taskId) }
            : { tasks: controller.listTasks() };
          res.write(`event: state\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          res.write(`event: error\ndata: {}\n\n`);
        }
      };
      res.write("retry: 1500\n\n");
      publish();
      const unsubscribe = controller.subscribe(publish);
      const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
      res.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
      });
      return true;
    }
    json(res, 404, { error: "runner 接口不存在" });
    return true;
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error ? Number(error.status) : 400;
    json(res, Number.isInteger(status) && status >= 400 && status < 600 ? status : 400, {
      error: error instanceof Error ? error.message : "请求失败",
    });
    return true;
  }
}
