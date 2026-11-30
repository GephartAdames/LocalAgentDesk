import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { inspectWorkspace } from "./workspaceInspector.js";
import { openReplyFile, resolveReplyFile } from "./replyFiles.js";
import type { QaLoops } from "./qaLoops.js";
import type { QaEvent, QaView } from "./qaLoopTypes.js";
import { renderQaCaseExecutionReport } from "./qaCaseExecutionReport.js";
import { readQaUpload } from "./qaLoopUpload.js";
import type { FrontendState, LocalAgentBackend } from "./contract.js";
import { ChatAttachmentAssets } from "./chatAttachmentAssets.js";
import { prepareChatMessage, readChatAttachment } from "./chatAttachments.js";
import { streamChatSupervision, type ChatSupervisionFeed } from "./chatSupervisionStream.js";

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

function json(res: ServerResponse, code: number, data: unknown): void {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function sendPng(res: ServerResponse, png: Buffer): void {
  res.writeHead(200, {
    "Content-Type": "image/png",
    "Content-Length": png.byteLength,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(png);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
    throw Object.assign(new Error("请求需要 application/json"), { status: 415 });
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Object.assign(new Error("请求内容过大"), { status: 413 });
    chunks.push(Buffer.from(chunk));
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("JSON 格式错误"), { status: 400 });
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("请求需要 JSON 对象");
  return value as Record<string, unknown>;
}

function requiredText(body: Record<string, unknown>, name: string): string {
  const value = body[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`缺少 ${name}`);
  return value;
}

export async function startFrontendServer(options: {
  backend: LocalAgentBackend;
  publicRoot: string;
  port: number;
  /** 可选：测试任务运行器。未提供时 /api/runner/* 返回 404。 */
  runner?: {
    handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
  };
  /** 可选：Agent 连接页接口（WP-02 发现适配器）。未提供时 /api/agents* 返回 404。 */
  agents?: {
    handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean>;
  };
  qaLoops?: QaLoops;
  supervision?: ChatSupervisionFeed;
  collaboration?: (method: string, url: URL, body: Record<string, unknown>) => Promise<unknown>;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const { backend } = options;
  const attachmentAssets = new ChatAttachmentAssets();
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new Error("前端端口必须是 0–65535 之间的整数");
  }
  const publicRoot = await realpath(options.publicRoot);
  const eventClients = new Set<ServerResponse>();
  const scopedEventClients = new Set<ServerResponse>();
  let eventId = 0;
  const publish = (state: FrontendState) => {
    const payload = `id: ${++eventId}\nevent: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const client of eventClients) {
      // 慢页面重连后获取完整快照，避免无限积累包含会话内容的发送缓冲。
      if (client.writableLength > 2 * 1024 * 1024) {
        client.destroy();
        eventClients.delete(client);
      } else client.write(payload);
    }
  };
  const unsubscribe = backend.subscribe(publish);
  let origin = "";
  const server = createServer((req, res) => {
    void (async () => {
      const host = req.headers.host;
      const allowedHosts = new Set([
        new URL(origin).host,
        new URL(origin).host.replace("127.0.0.1", "localhost"),
      ]);
      if (!host || !allowedHosts.has(host)) {
        json(res, 403, { error: "不允许的 Host" });
        return;
      }
      const requestUrl = new URL(req.url || "/", origin);
      if (requestUrl.origin !== origin) {
        json(res, 403, { error: "不接受外部请求地址" });
        return;
      }
      const pathname = requestUrl.pathname;
      if (req.headers.origin && req.headers.origin !== `http://${host}`) {
        json(res, 403, { error: "只接受本地同源请求" });
        return;
      }
      if (pathname === "/vendor/marked.esm.js" && req.method === "GET") {
        const script = await readFile(createRequire(import.meta.url).resolve("marked"));
        res.writeHead(200, { "Content-Type": mime[".js"], "X-Content-Type-Options": "nosniff" });
        res.end(script);
        return;
      }
      if (pathname === "/api/attachments/read" && req.method === "POST") {
        json(res, 200, await readChatAttachment(req, requestUrl, attachmentAssets));
        return;
      }
      if (pathname === "/api/qa-loops" || pathname.startsWith("/api/qa-loops/")) {
        const loops = options.qaLoops;
        if (!loops) {
          json(res, 404, { error: "测试闭环未启用" });
          return;
        }
        if (pathname === "/api/qa-loops") {
          if (req.method === "GET") json(res, 200, { runs: loops.list(), executors: loops.executors });
          else if (req.method === "POST") {
            if (/^multipart\/form-data(?:\s*;|$)/i.test(req.headers["content-type"] ?? "")) {
              const { fields, document } = await readQaUpload(req);
              json(res, 201, loops.create(fields, document));
            } else {
              json(res, 201, loops.create(await readBody(req)));
            }
          }
          else json(res, 405, { error: "不支持此方法" });
          return;
        }
        const issuePath = /^\/api\/qa-loops\/([a-f0-9-]{36})\/case-execution\/issues(?:\/(QA-[1-9]\d*)(?:\/(repair|screenshot))?)?$/.exec(pathname);
        if (issuePath) {
          const [, runId, key, action] = issuePath;
          if (req.method === "GET" && !key) json(res, 200, await loops.issues.list(runId));
          else if (req.method === "POST" && !key) json(res, 200, await loops.issues.file(runId, await readBody(req)));
          else if (req.method === "GET" && !action) json(res, 200, await loops.issues.detail(runId, key));
          else if (req.method === "GET" && action === "screenshot") sendPng(res, loops.issues.screenshot(runId, key));
          else if (req.method === "POST" && action === "repair") json(res, 200, await loops.issues.repair(runId, key, await readBody(req)));
          else json(res, 405, {error: "不支持此方法"});
          return;
        }
        const match = /^\/api\/qa-loops\/([a-f0-9-]{36})(\/events|\/case-execution(?:\/(?:report|run|browser|regression|environments|browser-environments|screenshots\/([a-f0-9-]{36})))?)?$/.exec(pathname);
        if (!match) {
          json(res, 404, { error: "接口不存在" });
          return;
        }
        if (match[3]) {
          if (req.method !== "GET") { json(res, 405, {error:"不支持此方法"}); return; }
          sendPng(res, loops.caseExecution.screenshot(match[1],match[3]));
          return;
        }
        if (["/case-execution/run","/case-execution/regression","/case-execution/environments","/case-execution/browser","/case-execution/browser-environments"].includes(match[2] ?? "")) {
          if (match[2] === "/case-execution/regression" && req.method === "POST")
            json(res, 200, await loops.caseExecution.runRegression(match[1], await readBody(req)));
          else if (match[2] === "/case-execution/run" && req.method === "POST")
            json(res, 200, await loops.caseExecution.run(match[1], await readBody(req)));
          else if (match[2] === "/case-execution/browser" && req.method === "POST")
            json(res,200,await loops.caseExecution.runBrowser(match[1],await readBody(req)));
          else if (match[2] === "/case-execution/browser-environments" && req.method === "GET")
            json(res,200,await loops.caseExecution.listBrowserEnvironments(match[1]));
          else if (match[2] === "/case-execution/environments" && req.method === "GET")
            json(res, 200, await loops.caseExecution.listEnvironments(match[1]));
          else json(res, 405, {error:"不支持此方法"});
          return;
        }
        if (match[2] === "/case-execution/report" && req.method === "GET") {
          const run = loops.get(match[1]);
          const result = await loops.caseExecution.get(run.id);
          if (result.readOnlyReason) { json(res, 409, {error: result.readOnlyReason}); return; }
          if (result.activeApiRuns?.length) {
            json(res, 409, {error:"本次自动运行尚未产生完整结果，请在结束后导出报告。"});
            return;
          }
          const report = renderQaCaseExecutionReport(run, result, id => loops.caseExecution.screenshot(run.id,id));
          res.writeHead(200, {
            "Content-Type": mime[".html"], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Content-Disposition": `attachment; filename="test-report-${run.id}.html"`,
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
          });
          res.end(report);
          return;
        }
        if (match[2] === "/case-execution") {
          if (req.method === "GET") json(res, 200, await loops.caseExecution.get(match[1]));
          else if (req.method === "POST") json(res, 200, await loops.caseExecution.append(match[1], await readBody(req)));
          else json(res, 405, { error: "不支持此方法" });
          return;
        }
        if (req.method !== "GET") {
          json(res, 405, { error: "不支持此方法" });
          return;
        }
        const runId = match[1];
        if (!match[2]) {
          json(res, 200, loops.get(runId));
          return;
        }
        let needsSnapshot = false;
        const send = (name: "delta" | "snapshot", seq: number, value: QaView | { id: string; event: QaEvent }) => {
          if (res.destroyed) return;
          if (res.writableNeedDrain) {
            // 慢窗口恢复时从同一任务的有序历史补齐，不堆积或覆盖未送达的文字片段。
            needsSnapshot = true;
            return;
          }
          if (!res.headersSent) res.writeHead(200, {
            "Content-Type": "text/event-stream", "Cache-Control": "no-store",
            Connection: "keep-alive", "X-Accel-Buffering": "no",
          });
          res.write(`id: ${seq}\nevent: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
        };
        const snapshot = (view: QaView) => send("snapshot", view.events.at(-1)?.seq ?? 0, view);
        const delta = (event: QaEvent) => send("delta", event.seq, { id: runId, event });
        const stop = loops.subscribe(runId, snapshot, requestUrl.searchParams.get("stream") === "delta" ? delta : undefined);
        scopedEventClients.add(res);
        res.on("drain", () => {
          if (needsSnapshot && !res.destroyed) {
            needsSnapshot = false;
            try {
              snapshot(loops.get(runId));
            } catch {
              // 服务正在退出等读取失败交给客户端重连，不推送缺字的后续分片。
              res.destroy();
            }
          }
        });
        const heartbeat = setInterval(() => {
          if (!res.writableNeedDrain) res.write(": heartbeat\n\n");
        }, 15000);
        res.on("close", () => {
          clearInterval(heartbeat);
          stop();
          scopedEventClients.delete(res);
        });
        return;
      }
      if (pathname === "/api/collaboration" || pathname.startsWith("/api/collaboration/")) {
        if (!options.collaboration) {
          json(res, 404, { error: "协作看板未启用" });
          return;
        }
        const data = req.method === "POST" ? await readBody(req) : {};
        json(res, 200, await options.collaboration(req.method ?? "GET", requestUrl, data));
        return;
      }
      if (req.method === "GET" && pathname === "/api/state") {
        const state = backend.getState();
        // 任务页和首页使用同一份设置，只把需要的主题字段发给任务页。
        const appearanceOnly = requestUrl.searchParams.get("view") === "appearance";
        json(res, 200, appearanceOnly ? { settings: { theme: state.settings.theme } } : state);
        return;
      }
      if (pathname === "/api/chat-runtime") {
        if (req.method === "GET") json(res, 200, { active: "langgraph", next: "langgraph" });
        else {
          res.setHeader("Allow", "GET");
          json(res, 405, { error: "LocalAgent 使用 LangGraph，运行引擎为只读信息。" });
        }
        return;
      }
      if (req.method === "GET" && pathname === "/healthz") {
        json(res, 200, { ok: true, product: "localagent", backend: "langgraph", runtimePolicy: "langgraph-only", version: backend.getState().engine.version });
        return;
      }
      // 测试任务接口与聊天接口同源同端口：单一本地入口，权限与 Host 校验共用。
      if (pathname === "/api/runner" || pathname.startsWith("/api/runner/")) {
        if (!options.runner) {
          json(res, 404, { error: "测试任务运行器未启用" });
          return;
        }
        await options.runner.handle(req, res, pathname);
        return;
      }
      // 管理 Codex 桌面审核会话。
      if (pathname === "/api/agents" || pathname.startsWith("/api/agents/")) {
        if (!options.agents) {
          json(res, 404, { error: "Agent 连接接口未启用" });
          return;
        }
        await options.agents.handle(req, res, pathname);
        return;
      }
      if (req.method === "GET" && pathname === "/api/chat-supervision/events") {
        const sessionId = requestUrl.searchParams.get("sessionId");
        if (!options.supervision || !sessionId || !backend.getState().sessions.some(session => session.id === sessionId)) {
          json(res, 404, { error: "未找到该普通会话" });
          return;
        }
        streamChatSupervision(options.supervision, sessionId, res, scopedEventClients);
        return;
      }
      if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`retry: 1000\nevent: state\ndata: ${JSON.stringify(backend.getState())}\n\n`);
        eventClients.add(res);
        const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
        res.on("close", () => {
          clearInterval(heartbeat);
          eventClients.delete(res);
        });
        return;
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        switch (pathname) {
          case "/api/reply/open-file": {
            const sessionId = requiredText(body, "sessionId");
            const file = await resolveReplyFile(backend.getState(), sessionId, requiredText(body, "messageId"), requiredText(body, "reference"), body.format);
            if (backend.getState().activeSessionId !== sessionId)
              throw Object.assign(new Error("会话已切换，请在原会话重新打开文件"), { status: 409 });
            json(res, 200, { action: await openReplyFile(file) });
            return;
          }
          case "/api/settings":
            await backend.saveSettings(body);
            break;
          case "/api/models/test":
            json(res, 200, await backend.testModels(body));
            return;
          case "/api/workspace/changes":
          case "/api/workspace/diff":
          case "/api/workspace/reveal": {
            const action = pathname === "/api/workspace/changes" ? "changes" : pathname === "/api/workspace/diff" ? "diff" : "reveal";
            json(res, 200, await inspectWorkspace(action, backend.getState, body));
            return;
          }
          case "/api/workspace":
            await backend.selectWorkspace(requiredText(body, "path"));
            break;
          case "/api/sessions": {
            const session = await backend.createSession(
              typeof body.cwd === "string" ? body.cwd : undefined,
            );
            json(res, 200, { session });
            return;
          }
          case "/api/session/select":
            await backend.selectSession(requiredText(body, "sessionId"));
            break;
          case "/api/session/draft":
            await backend.organization.beginDraft(requiredText(body,"cwd"));
            break;
          case "/api/session/rename":
            await backend.organization.renameSession(requiredText(body,"sessionId"), requiredText(body,"cwd"),
              requiredText(body,"expectedTitle"), requiredText(body,"title"));
            break;
          case "/api/session/archive":
            if (typeof body.archived !== "boolean") throw new Error("archived 须为布尔值");
            if (typeof body.expectedRevision !== "number" || !Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0)
              throw new Error("缺少有效的归档修订");
            await backend.organization.setArchived(requiredText(body,"sessionId"),requiredText(body,"cwd"),body.archived,body.expectedRevision);
            break;
          case "/api/session/use-default-model":
            if (typeof body.expectedProviderId !== "string") throw new Error("缺少原模型绑定");
            await backend.organization.useDefaultModel(requiredText(body,"sessionId"),requiredText(body,"cwd"),
              body.expectedProviderId,requiredText(body,"providerId"));
            break;
          case "/api/session/delete":
            await backend.deleteSession(requiredText(body, "sessionId"), requiredText(body, "cwd"));
            break;
          case "/api/prompt": {
            const sessionId = requiredText(body, "sessionId");
            // 旧客户端回传整份材料，缺少预览时的接收方表示只发送文字。
            const recipient = body.expectedProviderId !== undefined || body.expectedModelId !== undefined
              ? {
                  expectedProviderId: requiredText(body, "expectedProviderId"),
                  expectedModelId: requiredText(body, "expectedModelId"),
                }
              : undefined;
            const message = prepareChatMessage(body.text, body.attachments, Boolean(recipient), attachmentAssets);
            await backend.prompt(sessionId, message.text, recipient && { ...recipient, images: message.images });
            break;
          }
          case "/api/permission":
            if (body.optionId !== null && typeof body.optionId !== "string")
              throw new Error("optionId 必须是字符串或 null");
            await backend.resolvePermission(requiredText(body, "requestId"), body.optionId);
            break;
          case "/api/cancel":
            await backend.cancel(
              requiredText(body, "sessionId"),
              body.expectedForegroundExecutionId === undefined
                ? undefined
                : requiredText(body, "expectedForegroundExecutionId"),
            );
            break;
          default:
            json(res, 404, { error: "接口不存在" });
            return;
        }
        json(res, 200, { ok: true });
        return;
      }
      if (pathname.startsWith("/api/")) {
        json(res, 404, { error: "接口不存在" });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        json(res, 405, { error: "不支持此方法" });
        return;
      }
      const staticPath = decodeURIComponent(pathname);
      // /runner 是测试任务的独立页面；其余路径按文件解析。
      const mapped =
        staticPath === "/" ? "/index.html" : staticPath === "/runner" ? "/runner.html" : staticPath;
      const candidate = resolve(publicRoot, `.${mapped}`);
      if (!candidate.startsWith(publicRoot + sep)) {
        json(res, 403, { error: "路径超出静态目录" });
        return;
      }
      let file: string;
      try {
        file = await realpath(candidate);
        if (!file.startsWith(publicRoot + sep) || !(await stat(file)).isFile())
          throw new Error("not a file");
      } catch {
        json(res, 404, { error: "文件不存在" });
        return;
      }
      const bytes = await readFile(file);
      res.writeHead(200, {
        "Content-Type": mime[extname(file)] || "application/octet-stream",
        "Content-Length": bytes.length,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
      });
      res.end(req.method === "HEAD" ? undefined : bytes);
    })().catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? Number(error.status)
          : 400;
      json(res, Number.isInteger(status) && status >= 400 && status < 600 ? status : 400, {
        error: error instanceof Error ? error.message : "请求失败",
        ...(error instanceof Error && "code" in error && error.code === "API_REQUEST_IN_PROGRESS" && {code: error.code}),
      });
    });
  });
  try {
    await new Promise<void>((yes, no) => {
      server.once("error", no);
      server.listen(options.port, "127.0.0.1", () => {
        server.off("error", no);
        yes();
      });
    });
  } catch (error) {
    unsubscribe();
    // 端口被占是本地最常见的启动失败；给出可操作的提示而不是裸系统错误码。
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      throw new Error(
        `前端端口 ${options.port} 已被其他程序占用；请结束占用该端口的程序，或设置 LOCAL_AGENT_PORT 换端口后重试`,
      );
    }
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法确定前端端口");
  origin = `http://127.0.0.1:${address.port}`;
  let closing: Promise<void> | undefined;
  return {
    url: origin,
    close: () =>
      (closing ??= (async () => {
        unsubscribe();
        for (const client of eventClients) client.end();
        for (const client of scopedEventClients) client.end();
        // 设置/模型请求可能仍在等待远端；退出不能无限等待活跃 HTTP 连接。
        const forceClose = setTimeout(() => server.closeAllConnections(), 1000);
        try {
          await new Promise<void>((yes, no) => {
            server.close((error) => (error ? no(error) : yes()));
            server.closeIdleConnections();
          });
        } finally {
          clearTimeout(forceClose);
          attachmentAssets.clear();
        }
      })()),
  };
}
