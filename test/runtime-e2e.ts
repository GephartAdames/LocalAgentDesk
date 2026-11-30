import assert from "node:assert/strict";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rmdir,
  writeFile,
  readFile,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startLocalAgent } from "../src/entry.js";
import type { FrontendState, FrontendSession } from "../src/contract.js";

// 从工作台 HTTP 入口验证 LangGraph、本地文件与受控模型协议。
const evidenceDir = await mkdtemp(join(tmpdir(), "local-agent-runtime-e2e-"));
const workspace = join(evidenceDir, "workspace");
const inputPath = join(workspace, "sample.txt");
let modelRequests = 0;
let streamingResponses = 0;
const requestedToolNames = new Set<string>();
const pending = new Set<import("node:http").ServerResponse>();
const modelServer = createServer((req, res) => {
  void (async () => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          data: [{ id: "bridge-protocol-test", object: "model", owned_by: "local-e2e" }],
        }),
      );
      return;
    }
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404);
      res.end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body) as {
      stream?: boolean;
      model?: string;
      messages: Array<{ role: string; content?: unknown; tool_calls?: unknown[] }>;
      tools?: Array<{ function: { name: string } }>;
    };
    modelRequests++;
    const text = JSON.stringify(request.messages);
    for (const tool of request.tools ?? []) requestedToolNames.add(tool.function.name);
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const marker = JSON.stringify(lastUser?.content || "");
    const hasToolResult = request.messages.some((message) => message.role === "tool");
    if (marker.includes("BRIDGE_SLOW")) {
      pending.add(res);
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      res.write(": awaiting cancellation\n\n");
      res.on("close", () => pending.delete(res));
      return;
    }
    const callRead = marker.includes("BRIDGE_READ") && !hasToolResult;
    const callWrite = marker.includes("BRIDGE_PERMISSION") && !hasToolResult;
    const toolName = callRead ? "Read" : "Bash";
    const argumentsValue = callRead
      ? { file_path: inputPath }
      : {
          command: `printf bridge-approved > '${join(workspace, "approved.txt")}'`,
          description: "Create the test approval marker",
        };
    const shouldCall = callRead || callWrite;
    const answer = marker.includes("BRIDGE_READ")
      ? "BRIDGE_READ_COMPLETE"
      : marker.includes("BRIDGE_PERMISSION")
        ? "BRIDGE_PERMISSION_COMPLETE"
        : "BRIDGE_STREAM_COMPLETE";
    if (!request.stream) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-bridge",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: request.model,
          choices: [
            { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
        }),
      );
      return;
    }
    streamingResponses++;
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    const chunk = (delta: unknown, finish: string | null = null) =>
      res.write(
        `data: ${JSON.stringify({ id: "chatcmpl-bridge", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: request.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    chunk({ role: "assistant" });
    if (shouldCall) {
      assert(
        request.tools?.some((tool) => tool.function.name === toolName),
        `runtime must advertise ${toolName}`,
      );
      chunk({
        tool_calls: [
          {
            index: 0,
            id: `call-${modelRequests}`,
            type: "function",
            function: { name: toolName, arguments: JSON.stringify(argumentsValue) },
          },
        ],
      });
      chunk({}, "tool_calls");
    } else {
      for (const part of [answer.slice(0, 7), answer.slice(7)]) {
        chunk({ content: part });
        await delay(100);
      }
      chunk({}, "stop");
    }
    res.write(
      `data: ${JSON.stringify({ id: "chatcmpl-bridge", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: request.model, choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}\n\n`,
    );
    res.end("data: [DONE]\n\n");
    assert(text.length > 0);
  })().catch((error) => {
    res.destroy(error as Error);
  });
});
await new Promise<void>((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
const modelAddress = modelServer.address();
assert(modelAddress && typeof modelAddress !== "string");
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
const checks: string[] = [];
try {
  app = await startLocalAgent({ port: 0, dataDir: join(evidenceDir, "data"), workspace });
  await writeFile(inputPath, "BRIDGE_FILE_CONTENT\n");
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(
      app!.url + path,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    const value = (await response.json()) as Record<string, any>;
    assert(response.ok, `${path}: ${JSON.stringify(value)}`);
    return value;
  };
  const state = () => api("/api/state") as Promise<FrontendState>;
  const until = async (
    id: string,
    predicate: (session: FrontendSession) => boolean,
    seconds = 40,
  ) => {
    const deadline = Date.now() + seconds * 1000;
    let last: FrontendSession | undefined;
    while (Date.now() < deadline) {
      last = (await state()).sessions.find((session) => session.id === id);
      if (last && predicate(last)) return last;
      await delay(200);
    }
    throw new Error(`会话状态超时：${JSON.stringify(last)}`);
  };
  assert.equal((await state()).engine.status, "unconfigured");
  assert((await fetch(app.url)).ok);
  checks.push("无模型可直接进入；静态页面可用");
  const blocked = await fetch(app.url + "/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://unrelated.invalid" },
    body: "{}",
  });
  assert.equal(blocked.status, 403);
  const missing = await fetch(app.url + "/api/does-not-exist");
  assert.equal(missing.status, 404);
  checks.push("跨源写入拒绝；未知接口404");
  const sse = await fetch(app.url + "/api/events", { headers: { Accept: "text/event-stream" } });
  assert(sse.ok && (sse.headers.get("content-type") || "").includes("text/event-stream"));
  const reader = sse.body!.getReader();
  const firstChunk = Buffer.from((await reader.read()).value!).toString("utf8");
  assert(firstChunk.startsWith("retry:") && firstChunk.includes("event: state"));
  const sseState = JSON.parse(firstChunk.split("data: ")[1]!.split("\n")[0]!) as FrontendState;
  assert(Array.isArray(sseState.sessions) && sseState.engine);
  await reader.cancel();
  checks.push("SSE 初连即返回完整状态快照");
  const provider = {
    kind: "custom",
    preset: "custom",
    baseUrl: `http://127.0.0.1:${modelAddress.port}/v1`,
    model: "bridge-protocol-test",
    apiBackend: "chat_completions",
    contextWindow: 32768,
  };
  const connection = await api("/api/models/test", { modelProvider: provider });
  assert.equal(connection.models[0].id, provider.model);
  await api("/api/settings", {
    modelProvider: provider,
    apiKey: "BRIDGE_TEST_KEY_ONLY",
    cwd: workspace,
  });
  assert(!JSON.stringify(await state()).includes("BRIDGE_TEST_KEY_ONLY"));
  checks.push("模型列表与配置保存；state不回显密钥");
  const stream = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: stream.session.id,
    text: "BRIDGE_STREAM please return the test response",
  });
  const complete = await until(
    stream.session.id,
    (session) =>
      session.status === "idle" &&
      session.messages.some((message) => message.text.includes("BRIDGE_STREAM_COMPLETE")),
  );
  assert(complete.messages.some((message) => message.role === "user"));
  checks.push("真实 LangGraph 会话、模型 SSE 和完成投影");
  const pinnedModel = complete.modelProviderId;
  await api("/api/session/draft", { cwd: complete.cwd });
  assert.equal((await state()).activeSessionId, null);
  assert.equal((await state()).sessions.length, 1);
  await api("/api/session/select", { sessionId: complete.id });
  await api("/api/settings", {
    modelProvider: { ...provider, contextWindow: 65536 },
    apiKey: "BRIDGE_TEST_KEY_ONLY",
  });
  const replacementModel = (await state()).settings.modelProviderId!;
  assert(replacementModel && pinnedModel && replacementModel !== pinnedModel);
  const metadata = { sessionId: complete.id, cwd: complete.cwd };
  // 模型的自动命名在主任务完成后仍可更新；打开菜单时读取已经生成的标题。
  const generated = await until(complete.id, (chat) => chat.title === "BRIDGE_STREAM_COMPLETE");
  await api("/api/session/rename", {
    ...metadata,
    expectedTitle: generated.title,
    title: "短信签名分析",
  });
  await until(complete.id, (chat) => chat.title === "短信签名分析");
  const rejected = async (path: string, body: unknown) =>
    fetch(app!.url + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal(
    (
      await rejected("/api/session/rename", {
        ...metadata,
        expectedTitle: complete.title,
        title: "迟到的标题",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await rejected("/api/session/archive", {
        ...metadata,
        cwd: "/tmp/wrong-workspace",
        archived: true,
        expectedRevision: 0,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await rejected("/api/session/use-default-model", {
        ...metadata,
        expectedProviderId: pinnedModel,
        providerId: pinnedModel,
      })
    ).status,
    409,
  );
  assert.equal((await state()).sessions[0].modelProviderId, pinnedModel);
  await api("/api/session/use-default-model", {
    ...metadata,
    expectedProviderId: pinnedModel,
    providerId: replacementModel,
  });
  assert.equal((await state()).sessions[0].modelProviderId, replacementModel);
  const attachmentSession = (await api("/api/sessions", {})).session;
  const attachment = {
    name: "短信签名需求.docx",
    kind: "word",
    text: "整理签名的适用范围",
    images: [],
    tableCount: 0,
  };
  await api("/api/prompt", {
    sessionId: attachmentSession.id,
    text: "先分析本次签名需求",
    attachments: [attachment],
  });
  const attachmentResult = await until(
    attachmentSession.id,
    (chat) => chat.status === "idle" && chat.messages.some((m) => m.role === "assistant"),
  );
  assert.equal(attachmentResult.title, "先分析本次签名需求");
  assert.equal(
    attachmentResult.messages.find((m) => m.role === "user")?.attachments?.[0]?.name,
    attachment.name,
  );
  await api("/api/session/rename", {
    sessionId: attachmentSession.id,
    cwd: attachmentSession.cwd,
    expectedTitle: attachmentResult.title,
    title: "用户自定标题",
  });
  await until(attachmentSession.id, (chat) => chat.title === "用户自定标题");
  await api("/api/session/delete", { sessionId: attachmentSession.id, cwd: attachmentSession.cwd });
  const filesOnly = (await api("/api/sessions", {})).session;
  await api("/api/prompt", { sessionId: filesOnly.id, text: "", attachments: [attachment] });
  const withoutText = await until(
    filesOnly.id,
    (chat) => chat.status === "idle" && chat.messages.some((m) => m.role === "assistant"),
  );
  assert.equal(withoutText.title, "请阅读《短信签名需求.docx》。");
  await api("/api/session/delete", { sessionId: filesOnly.id, cwd: filesOnly.cwd });
  await api("/api/session/select", { sessionId: complete.id });
  checks.push("带附件的首发使用任务正文或附件名命名，后续用户命名优先");
  checks.push("选择新草稿不创建历史，重命名绑定目标，显式换模型保留会话");
  const tools = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: tools.session.id,
    text: "BRIDGE_READ read sample.txt with the Read tool",
  });
  const toolResult = await until(
    tools.session.id,
    (session) =>
      session.status === "idle" &&
      session.tools.some((tool) => tool.kind === "Read" && tool.status === "completed"),
  );
  assert(toolResult.tools.some((tool) => JSON.stringify(tool).includes("BRIDGE_FILE_CONTENT")));
  checks.push("真实文件Read执行与工具结果投影");
  const deleteSession = (id: string, cwd: string) =>
    fetch(app!.url + "/api/session/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: id, cwd }),
    });
  const slow = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: slow.session.id,
    text: "BRIDGE_SLOW wait for cancellation",
  });
  assert.equal(
    (await deleteSession(slow.session.id, slow.session.cwd)).status,
    409,
    "已接收的发送立即触发删除时，也必须保留进行中的回合",
  );
  const running = await until(
    slow.session.id,
    (session) => session.status === "running" && session.canStop === true,
  );
  const staleStop = await fetch(app.url + "/api/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: slow.session.id,
      expectedForegroundExecutionId: "different-execution",
    }),
  });
  assert.equal(staleStop.status, 400);
  assert.equal(
    (await state()).sessions.find((session) => session.id === slow.session.id)?.status,
    "running",
  );
  assert.equal((await deleteSession(slow.session.id, running.cwd)).status, 409);
  assert.equal(
    (await state()).sessions.find((session) => session.id === slow.session.id)?.canStop,
    true,
  );
  assert(running.foregroundExecutionId);
  await api("/api/cancel", {
    sessionId: slow.session.id,
    expectedForegroundExecutionId: running.foregroundExecutionId,
  });
  await until(
    slow.session.id,
    (session) => session.status === "cancelled" || session.status === "idle",
  );
  assert.equal(
    (await state()).sessions.find((session) => session.id === stream.session.id)?.status,
    "idle",
  );
  checks.push("拒绝迟到的停止；停止指定执行，其他会话完成记录保持");
  const permission = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: permission.session.id,
    text: "BRIDGE_PERMISSION ask before running the Bash tool",
  });
  const awaiting = await until(permission.session.id, (session) => session.permissions.length > 0);
  assert.equal((await deleteSession(permission.session.id, awaiting.cwd)).status, 409);
  const interaction = awaiting.permissions[0]!;
  const invalid = await fetch(app.url + "/api/permission", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: interaction.requestId, optionId: "nonexistent-option" }),
  });
  assert.equal(invalid.status, 400);
  const deny = interaction.options.find((option) => option.kind.startsWith("reject"));
  assert(deny, "approval has a deny option");
  await api("/api/permission", { requestId: interaction.requestId, optionId: deny.optionId });
  // 审批→工具执行→模型回话跨多个进程轮转；冷启动或系统高负载时 40 秒会误报超时（2026-11-08 重启后实测复现），放宽到 90 秒。
  await until(
    permission.session.id,
    (session) => session.status === "idle" || session.status === "error",
    90,
  );
  const staleApproval = await fetch(app.url + "/api/permission", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestId: interaction.requestId, optionId: deny.optionId }),
  });
  assert.equal(staleApproval.status, 400);
  await assert.rejects(access(join(workspace, "approved.txt")));
  checks.push("真实工具审批：错误选项与旧审批拒绝、拒绝无工具副作用");
  const cancelled = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: cancelled.session.id,
    text: "BRIDGE_PERMISSION ask before running the Bash tool",
  });
  const cancelAwaiting = await until(
    cancelled.session.id,
    (session) => session.permissions.length > 0,
  );
  await api("/api/permission", {
    requestId: cancelAwaiting.permissions[0]!.requestId,
    optionId: null,
  });
  const cancelledState = await until(
    cancelled.session.id,
    (session) =>
      session.status === "idle" || session.status === "cancelled" || session.status === "error",
    90,
  );
  assert(!cancelledState.tools.some((tool) => tool.kind === "Bash" && tool.status === "completed"));
  await assert.rejects(access(join(workspace, "approved.txt")));
  checks.push("真实工具审批：null 取消请求，工具未执行");
  const allowed = await api("/api/sessions", {});
  await api("/api/prompt", {
    sessionId: allowed.session.id,
    text: "BRIDGE_PERMISSION ask before running the Bash tool",
  });
  const allowAwaiting = await until(
    allowed.session.id,
    (session) => session.permissions.length > 0,
  );
  const waitingRequestId = allowAwaiting.permissions[0]!.requestId;
  await app.close();
  app = await startLocalAgent({port: 0, dataDir: join(evidenceDir, "data"), workspace});
  const reconnected = await until(allowed.session.id, (session) =>
    session.status === "waiting_permission" && session.permissions[0]?.requestId === waitingRequestId);
  await assert.rejects(access(join(workspace, "approved.txt")));
  checks.push("重启恢复同一审批请求，批准前无工具副作用");
  const allow = reconnected.permissions[0]!.options.find((option) => option.kind === "allowOnce");
  assert(allow, "approval has an allowOnce option");
  await api("/api/permission", {
    requestId: allowAwaiting.permissions[0]!.requestId,
    optionId: allow.optionId,
  });
  await until(
    allowed.session.id,
    (session) =>
      session.status === "idle" &&
      session.messages.some((message) => message.text.includes("BRIDGE_PERMISSION_COMPLETE")),
    90,
  );
  await access(join(workspace, "approved.txt"));
  checks.push("真实工具审批：allowOnce 接受后 Bash 真实执行");
  const secondWorkspace = join(evidenceDir, "second-workspace");
  await mkdir(secondWorkspace);
  const second = await api("/api/sessions", { cwd: secondWorkspace });
  await api("/api/prompt", {
    sessionId: second.session.id,
    text: "BRIDGE_STREAM second workspace",
  });
  await until(
    second.session.id,
    (session) =>
      session.status === "idle" &&
      session.messages.some((message) => message.text.includes("BRIDGE_STREAM_COMPLETE")),
  );
  const emptyDraft = await api("/api/sessions", { cwd: secondWorkspace });
  await api("/api/session/select", { sessionId: stream.session.id });
  const switched = await state();
  assert.equal(switched.activeSessionId, stream.session.id);
  assert(
    switched.sessions
      .find((session) => session.id === stream.session.id)!
      .messages.some((message) => message.text.includes("BRIDGE_STREAM_COMPLETE")),
  );
  checks.push("切换历史会话保留完整内容");
  const otherWorkspace = await realpath(secondWorkspace);
  const deletionTarget = await until(tools.session.id, (session) => session.status === "idle");
  assert.equal((await deleteSession(deletionTarget.id, otherWorkspace)).status, 409);
  assert.equal((await deleteSession("__proto__", deletionTarget.cwd)).status, 404);
  const preferencesPath = join(evidenceDir, "data", "frontend-langgraph.json");
  const snapshotBeforeDeletion = JSON.parse(await readFile(preferencesPath, "utf8"));
  // 用独立数据目录的临时路径模拟持久化失败，确认 Runtime 和持久记录都未被提前删除。
  const blockedWrite = preferencesPath + ".tmp";
  await mkdir(blockedWrite);
  assert.equal((await deleteSession(deletionTarget.id, deletionTarget.cwd)).status, 500);
  assert((await state()).sessions.some((s) => s.id === deletionTarget.id && s.canDelete));
  assert.deepEqual(JSON.parse(await readFile(preferencesPath, "utf8")), snapshotBeforeDeletion);
  await rmdir(blockedWrite);
  assert.equal((await deleteSession(deletionTarget.id, deletionTarget.cwd)).status, 200);
  const afterDeletion = await state();
  assert.equal(afterDeletion.activeSessionId, stream.session.id);
  assert.deepEqual(
    afterDeletion.sessions.map((s) => s.id).sort(),
    switched.sessions
      .filter((s) => s.id !== deletionTarget.id)
      .map((s) => s.id)
      .sort(),
  );
  assert.equal((await deleteSession(deletionTarget.id, deletionTarget.cwd)).status, 404);
  const unpersisted = (await api("/api/sessions", { cwd: otherWorkspace })).session;
  assert.equal((await deleteSession(unpersisted.id, otherWorkspace)).status, 200);
  assert.equal((await state()).activeSessionId, null);
  await api("/api/session/select", { sessionId: stream.session.id });
  const archivedTarget = await until(second.session.id, (chat) => !!chat.canDelete);
  const archival = {
    sessionId: archivedTarget.id,
    cwd: archivedTarget.cwd,
    archived: true,
    expectedRevision: 0,
  };
  await api("/api/session/archive", archival);
  const beforeRestart = await state();
  assert(beforeRestart.sessions.find((s) => s.id === archival.sessionId)?.archived);
  assert.equal(beforeRestart.activeSessionId, stream.session.id);
  await app.close();
  app = undefined;
  app = await startLocalAgent({port: 0, dataDir: join(evidenceDir, "data"), workspace});
  const restored = await state();
  assert(restored.sessions.some(session => session.messages.some(message => message.text.includes("BRIDGE_STREAM_COMPLETE"))));
  assert.equal(restored!.activeSessionId, beforeRestart.activeSessionId);
  assert(restored!.sessions.find((s) => s.id === archival.sessionId)?.archived);
  const organized = restored!.sessions.find((s) => s.id === complete.id)!;
  assert.equal(organized.title, "短信签名分析");
  assert.equal(organized.modelProviderId, replacementModel);
  await api("/api/session/archive", { ...archival, archived: false, expectedRevision: 1 });
  assert.equal((await rejected("/api/session/archive", archival)).status, 409);
  assert(!(await state()).sessions.find((s) => s.id === archival.sessionId)?.archived);
  checks.push("归档、标题和显式模型绑定重启后保留，可在原目录恢复");
  assert(!restored!.sessions.some((s) => s.id === deletionTarget.id || s.id === unpersisted.id));
  assert.equal(restored.sessions.find(session => session.id === emptyDraft.session.id)?.status, "idle");
  await api("/api/session/select", { sessionId: emptyDraft.session.id });
  assert.equal((await state()).activeSessionId, emptyDraft.session.id);
  await mkdir(blockedWrite);
  assert.equal((await deleteSession(emptyDraft.session.id, otherWorkspace)).status, 500);
  assert.equal((await state()).activeSessionId, emptyDraft.session.id);
  await rmdir(blockedWrite);
  assert.equal((await deleteSession(emptyDraft.session.id, otherWorkspace)).status, 200);
  assert.equal((await state()).activeSessionId, null);
  assert(!(await state()).sessions.some((s) => s.id === emptyDraft.session.id));
  checks.push(
    "拒绝运行中、待审批和错误工作区的删除；历史与草稿按 ID 删除、重启后不恢复，保留其他会话",
  );
  await api("/api/session/select", { sessionId: second.session.id });
  const resumed = await until(
    second.session.id,
    (session) =>
      session.status === "idle" &&
      session.messages.some((message) => message.text === "BRIDGE_STREAM second workspace"),
  );
  assert.equal(resumed.cwd, await realpath(secondWorkspace));
  await api("/api/prompt", {
    sessionId: second.session.id,
    text: "BRIDGE_STREAM follow-up after restart",
  });
  await until(
    second.session.id,
    (session) =>
      session.status === "idle" &&
      session.messages.some((message) => message.text === "BRIDGE_STREAM follow-up after restart"),
  );
  checks.push("真实进程重启恢复历史与当前选择");
  checks.push("空会话可恢复、第二工作区历史恢复后继续对话");

  await app.close();
  app = undefined;
  // 隔离前端配置模拟未选模型。变更一个工作区的目录，同时确认另一工作区可读。
  const preferences = JSON.parse(await readFile(preferencesPath, "utf8"));
  delete preferences.settings.modelProvider;
  delete preferences.settings.modelProviderId;
  await writeFile(preferencesPath, JSON.stringify(preferences));
  await rename(secondWorkspace, join(evidenceDir, "moved-workspace"));
  app = await startLocalAgent({ port: 0, dataDir: join(evidenceDir, "data"), workspace });
  assert.equal((await state()).engine.status, "unconfigured");
  const readable = await until(stream.session.id, (session) =>
    session.messages.some((message) => message.text.includes("BRIDGE_STREAM_COMPLETE")),
  );
  assert.equal(readable.status, "idle");
  const missingWorkspace = (await state()).sessions.find(
    (session) => session.id === second.session.id,
  );
  assert.equal(missingWorkspace?.status, "unavailable");
  assert.match(missingWorkspace.syncError ?? "", /工作区历史读取失败/);
  checks.push("未配模型且一个工作区不可达，仍可读取其他工作区历史");
  assert(modelRequests > 0 && streamingResponses > 0);
  console.log(
    JSON.stringify(
      {
        ok: true,
        checks,
        modelRequests,
        streamingResponses,
        requestedToolNames: [...requestedToolNames],
        evidenceDir,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        checks,
        modelRequests,
        evidenceDir,
        error: error instanceof Error ? error.stack : String(error),
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
} finally {
  await app?.close();
  for (const response of pending) response.destroy();
  modelServer.closeAllConnections();
  await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  // 保留隔离运行记录与失败证据，便于复查；不清理用户数据。
  await writeFile(
    join(evidenceDir, "checks.json"),
    JSON.stringify({ checks, modelRequests, streamingResponses }, null, 2),
  );
  await readFile(join(evidenceDir, "checks.json"));
}
