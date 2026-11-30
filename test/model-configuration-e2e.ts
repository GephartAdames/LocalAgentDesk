import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rename, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { FrontendState } from "../src/contract.js";
import type { QaAgent, QaView } from "../src/qaLoopTypes.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";
import { startLocalAgent } from "../src/entry.js";

// 使用实际启动的聊天引擎、HTTP 与本地文件，模型端只回放确定的协议响应。
const chatModel = "local-e2e-chat";
const anthropicModel = "local-e2e-anthropic";
const testKey = "local-agent-e2e-key-only";
const seen: Array<{ path: string; authorization?: string; apiKey?: string; version?: string }> = [];
const lastRequest = (path: string) => seen.findLast((request) => request.path === path);
const inference: Array<{ path: string; model: string }> = [];
const qaProtocol: string[][] = [];
const fixtureErrors: Error[] = [];
const cancelReached = Promise.withResolvers<void>();
const imageDeliveries: Array<{ path: string; text: string; originals: string[] }> = [];
const historyDeliveries: Array<{ path: string; model: string; priorImages: string[]; currentImages: string[] }> = [];
type WireContent = string | Array<{
  type: string; text?: string; image_url?: { url: string }; source?: { data: string };
}>;
const messageText = (content: WireContent) => typeof content === "string"
  ? content : content.map((part) => part.text || "").join("");
const originalImages = (content: WireContent) => typeof content === "string" ? [] : content.flatMap((part) => {
  if (part.type === "image_url") return [part.image_url!.url.split(",")[1]!];
  if (part.type === "image") return [part.source!.data];
  return [];
});
const probeStarted = Promise.withResolvers<void>();
const releaseProbe = Promise.withResolvers<void>();
const server = createServer((req, res) => {
  void (async () => {
    const path = req.url?.split("?")[0] || "";
    seen.push({
      path,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"] as string | undefined,
      version: req.headers["anthropic-version"] as string | undefined,
    });
    if (path === "/redirect/v1/models") {
      res.writeHead(302, { Location: "/unexpected/models" }).end();
      return;
    }
    if (path === "/slow/v1/models") {
      probeStarted.resolve();
      await releaseProbe.promise;
    }
    if (path.endsWith("/models") && path !== "/anthropic/V1/v1/models") {
      const id = path.startsWith("/anthropic") ? anthropicModel : chatModel;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id }] }));
      return;
    }
    if (path !== "/v1/chat/completions" && path !== "/anthropic/V1/messages") {
      res.writeHead(404).end();
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { model, stream, messages } = JSON.parse(raw) as {
      model: string;
      stream?: boolean;
      messages: Array<{ role: string; content: WireContent }>;
    };
    const content = messages.findLast((message) => message.role === "user")?.content;
    if (stream && content) {
      const text = messageText(content);
      if (text.includes("VISUAL_DELIVERY_CHECK")) {
        imageDeliveries.push({ path, text, originals: originalImages(content) });
      }
      if (text.includes("VISUAL_HISTORY_CHECK")) {
        const priorImages = messages.slice(0, -1)
          .filter((message) => message.role === "user" && messageText(message.content).includes("VISUAL_DELIVERY_CHECK"))
          .flatMap((message) => originalImages(message.content));
        historyDeliveries.push({ path, model, priorImages, currentImages: originalImages(content) });
      }
    }
    if (!stream) {
      // Runtime 会额外发出标题等后台请求，回复合法格式，对话流单独核对。
      const body =
        path === "/v1/chat/completions"
          ? {
              id: "chatcmpl-title",
              model,
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "Protocol check" },
                  finish_reason: "stop",
                },
              ],
            }
          : {
              id: "msg_title",
              type: "message",
              model,
              role: "assistant",
              content: [{ type: "text", text: "Protocol check" }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 4 },
            };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body));
      return;
    }
    inference.push({ path, model });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (path === "/v1/chat/completions") {
      const frame = (content: string, reason: string | null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-config-e2e",
          object: "chat.completion.chunk",
          created: 1,
          model,
          choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: reason }],
        })}\n\n`;
      let answer = "CHAT_CONFIGURATION_OK";
      if (content && messageText(content).includes("QA_EXECUTOR_PROBE")) {
        qaProtocol.push(messages.map(m => m.role));
        assert.equal(req.headers.authorization, "Bearer " + testKey);
        if (messageText(content).includes("CANCEL_FIXTURE")) {cancelReached.resolve(); return;}
        answer = messageText(content).includes("[ROUTE]") ? '{"kind":"general","execute":false}' : "QA_EXECUTOR_RESULT";
      }
      res.end(frame(answer, null) + frame("", "stop") + "data: [DONE]\n\n");
      return;
    }
    const frame = (type: string, payload: object = {}) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
    res.end(
      frame("message_start", {
        message: {
          id: "msg_config_e2e",
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      }) +
        frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
        frame("content_block_delta", {
          index: 0,
          delta: { type: "text_delta", text: "ANTHROPIC_CONFIGURATION_OK" },
        }) +
        frame("content_block_stop", { index: 0 }) +
        frame("message_delta", {
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 8 },
        }) +
        frame("message_stop"),
    );
  })().catch((error: Error) => {fixtureErrors.push(error); res.destroy(error);});
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const address = server.address();
assert(address && typeof address !== "string");
const base = `http://127.0.0.1:${address.port}`;
const chat = { imageInputMode: "enabled", apiBackend: "chat_completions", baseUrl: `${base}/v1`, model: chatModel };
const anthropic = {
  imageInputMode: "enabled",
  apiBackend: "anthropic_messages",
  baseUrl: `${base}/anthropic/V1/`,
  model: anthropicModel,
};
const evidenceDir = await mkdtemp(join(tmpdir(), "local-agent-model-e2e-"));
const dataDir = join(evidenceDir, "data");
const reviewStarted = Promise.withResolvers<AbortSignal>();
const releaseReview = Promise.withResolvers<void>();
const lateReviewer: QaAgent = async ({ signal }) => {
  reviewStarted.resolve(signal);
  // 模拟不配合取消的远端：直到关闭再开启监督后才返回旧的同意。
  await releaseReview.promise;
  return '{"decision":"allow","reason":"上一版设置的迟到确认"}';
};
const options = {
  port: 0,
  dataDir,
  workspace: join(evidenceDir, "workspace"),
  reviewChat: lateReviewer,
  reviewTask: async ({prompt}: Parameters<QaAgent>[0]) => {
    assert.match(prompt, /\[TASK_REVIEW\]/);
    assert.match(prompt, /QA_EXECUTOR_RESULT/);
    return '{"decision":"approve","reason":"已核对对应测试交付"}';
  },
};
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
const state = async () => (await (await fetch(`${app!.url}/api/state`)).json()) as FrontendState;
const post = async <T>(path: string, input: object, status = 200, signal?: AbortSignal) => {
  const res = await fetch(`${app!.url}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal,
  });
  const payload = await res.json();
  assert.equal(res.status, status, `${path}: ${JSON.stringify(payload)}`);
  return payload as T;
};
const expectReply = async (sessionId: string, expected: string, count = 1) => {
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    const session = (await state()).sessions.find(({ id }) => id === sessionId);
    if (
      session?.status === "idle" &&
      session.messages.filter(({ role, text }) => role === "assistant" && text === expected)
        .length >= count
    )
      return;
    assert.notEqual(session?.status, "error", JSON.stringify(session));
    await delay(100);
  }
  assert.fail(`未收到 ${expected}：${JSON.stringify((await state()).sessions)}`);
};
const createSession = () => post<{ session: { id: string } }>("/api/sessions", {});
try {
  app = await startLocalAgent(options);
  assert.equal((await state()).engine.status, "unconfigured");
  const {active: runtime} = await (await fetch(app.url + "/api/chat-runtime")).json();
  assert.equal(runtime, "langgraph");
  const metadataPath = join(dataDir, "frontend-langgraph.json");

  const pending = post("/api/models/test", {
    modelProvider: { ...chat, baseUrl: `${base}/slow/v1` },
  });
  try {
    await probeStarted.promise;
    // 模型服务保持不响应，其他设置操作仍须在探测结束前完成。
    await post("/api/settings", { theme: "dark" }, 200, AbortSignal.timeout(5000));
    assert.equal((await state()).settings.theme, "dark");
  } finally {
    releaseProbe.resolve();
    await pending;
  }

  await post("/api/settings", { modelProvider: chat, apiKey: testKey });
  const defaultProvider = (await state()).settings.modelProviderId;
  assert.equal((await state()).engine.status, "ready");
  assert.equal(JSON.stringify(await state()).includes(testKey), false);
  assert.equal(
    (await readFile(metadataPath, "utf8")).includes(testKey),
    false,
  );
  await post("/api/settings", { modelProvider: chat });
  assert.equal((await state()).settings.modelProviderId, defaultProvider);
  const listed = await post<{ message: string }>("/api/models/test", {
    modelProvider: { ...chat, model: "not-in-list" },
  });
  assert.match(listed.message, /未在列表中找到/);
  assert.equal(lastRequest("/v1/models")?.authorization, `Bearer ${testKey}`);
  await post("/api/models/test", {
    modelProvider: { ...chat, baseUrl: `${base}/different/v1` },
  });
  assert.equal(lastRequest("/different/v1/models")?.authorization, undefined);

  const { session: first } = await createSession();
  await post("/api/prompt", { sessionId: first.id, text: "Check the Chat Completions model" });
  await expectReply(first.id, "CHAT_CONFIGURATION_OK");
  assert.equal(
    seen.find(({ path }) => path === "/v1/chat/completions")?.authorization,
    `Bearer ${testKey}`,
  );

  await post("/api/models/test", {
    modelProvider: { ...chat, apiBackend: "anthropic_messages" },
  });
  assert.equal(lastRequest("/v1/models")?.apiKey, undefined);
  assert.equal(lastRequest("/v1/models")?.authorization, undefined);
  assert.equal(lastRequest("/v1/models")?.version, "2023-06-01");
  await post(
    "/api/models/test",
    {
      modelProvider: { ...anthropic, baseUrl: `${base}/redirect` },
      apiKey: testKey,
    },
    400,
  );
  assert.equal(
    seen.some(({ path }) => path === "/unexpected/models"),
    false,
  );

  const detection = await post<{ models: Array<{ id: string }> }>("/api/models/test", {
    modelProvider: anthropic,
    apiKey: testKey,
  });
  assert.deepEqual(detection.models, [{ id: anthropicModel }]);
  assert.equal(lastRequest("/anthropic/V1/models")?.apiKey, testKey);
  await post("/api/settings", { modelProvider: anthropic, apiKey: testKey });
  const { session: second } = await createSession();
  await post("/api/prompt", { sessionId: second.id, text: "Check the Anthropic Messages model" });
  await expectReply(second.id, "ANTHROPIC_CONFIGURATION_OK");
  assert.equal(seen.find(({ path }) => path === "/anthropic/V1/messages")?.apiKey, testKey);
  assert.deepEqual(inference.slice(0, 2), [
    { path: "/v1/chat/completions", model: chatModel },
    { path: "/anthropic/V1/messages", model: anthropicModel },
  ]);

  // 默认配置切到 Anthropic 后，原会话仍发送至自己的 Chat Completions 路由。
  await post("/api/prompt", { sessionId: first.id, text: "Continue the original chat model" });
  await expectReply(first.id, "CHAT_CONFIGURATION_OK", 2);
  assert.deepEqual(inference.at(-1), { path: "/v1/chat/completions", model: chatModel });
  // 两张图的文字和 OCR 上下文相同，仅箭头方向不同。必须从真实 Runtime 到达相应模型端。
  const prepared: Array<{ base64: string; material: { images: Array<{ assetRef: string }> } }> = [];
  const browser = await launchBrowser(resolveBrowserExecutable(""));
  try {
    const page = await browser.newPage({ viewport: { width: 320, height: 100 } });
    for (const direction of ["left", "right"]) {
      await page.setContent(`<svg width="300" height="80" xmlns="http://www.w3.org/2000/svg">
        <g font-family="sans-serif" font-size="25"><text x="12" y="50">START</text><text x="225" y="50">END</text></g>
        <path d="M115 41 H205 ${direction === "right" ? "M195 31 L205 41 L195 51" : "M125 31 L115 41 L125 51"}" stroke="black" stroke-width="3" fill="none"/>
      </svg>`);
      const bytes = await page.screenshot();
      const uploaded: Response = await fetch(app.url + "/api/attachments/read?name=diagram.png", {
        method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes),
      });
      assert.equal(uploaded.status, 200);
      const material = await uploaded.json();
      assert.ok(material.images[0].assetRef);
      prepared.push({ base64: bytes.toString("base64"), material });
    }
    assert.notEqual(prepared[0]!.base64, prepared[1]!.base64);
    const homepage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    homepage.setDefaultTimeout(15_000);
    const sendFromComposer = async (question: string, targetId: string) => {
      await homepage.locator("#prompt").fill(question);
      const [reply] = await Promise.all([
        homepage.waitForResponse((res) => new URL(res.url()).pathname === "/api/prompt" && res.request().method() === "POST"),
        homepage.locator("#send").click(),
      ]);
      assert.equal(reply.status(), 200, await reply.text());
      const body = reply.request().postDataJSON();
      assert.equal(body.sessionId, targetId);
      assert.equal(body.text, question);
      return body;
    };
    const snapshot = await state();
    const sessions = [first, second];
    for (const [index, target] of sessions.entries()) {
      const source = prepared[index]!;
      const bound = snapshot.sessions.find(({ id }) => id === target.id)!;
      const input = {
        sessionId: target.id, text: "VISUAL_DELIVERY_CHECK", attachments: [source.material],
        expectedProviderId: bound.modelProviderId, expectedModelId: bound.modelProvider!.model,
      };
      const before = inference.length;
      await post("/api/prompt", { ...input, expectedProviderId: "different-provider" }, 409);
      await post("/api/prompt", { ...input, expectedModelId: "different-model" }, 409);
      assert.equal(inference.length, before);
      await post("/api/session/select", { sessionId: target.id });
      await homepage.goto(app.url, { waitUntil: "domcontentloaded" });
      await homepage.locator("#new-chat:enabled").waitFor();
      const [chooser] = await Promise.all([
        homepage.waitForEvent("filechooser"),
        homepage.locator("#attach-files").click(),
      ]);
      await chooser.setFiles({
        name: "diagram.png", mimeType: "image/png", buffer: Buffer.from(source.base64, "base64"),
      });
      await homepage.locator("#draft-attachments .attachment-delivery").filter({ hasText: "将发送原图" }).waitFor();
      const sent = await sendFromComposer(input.text, target.id);
      assert.equal(sent.expectedProviderId, input.expectedProviderId);
      assert.equal(sent.expectedModelId, input.expectedModelId);
      assert.equal(sent.attachments.length, 1);
      assert.equal(sent.attachments[0].name, "diagram.png");
      assert.equal(sent.attachments[0].images[0].status, "original");
      assert.equal(sent.attachments[0].images[0].text, undefined);
      const expectedAnswer = index ? "ANTHROPIC_CONFIGURATION_OK" : "CHAT_CONFIGURATION_OK";
      const initialReplyCount = index ? 2 : 3;
      await expectReply(target.id, expectedAnswer, initialReplyCount);
      const delivery = imageDeliveries[index];
      assert.equal(delivery?.path, index ? "/anthropic/V1/messages" : "/v1/chat/completions");
      assert.deepEqual(delivery?.originals, [source.base64]);
      assert.match(delivery!.text, /diagram\.png/);
      assert.doesNotMatch(delivery!.text, /START|END/, "原图模型直接读箭头，不预填同图文字");
      assert(!delivery!.text.includes(source.material.images[0].assetRef));
      assert(!delivery!.text.includes(source.base64));

      await homepage.locator("#draft-attachments .attachment-card").waitFor({ state: "detached" });
      const followup = await sendFromComposer("VISUAL_HISTORY_CHECK 查看刚才那张图", target.id);
      assert.equal(followup.attachments, undefined);
      await expectReply(target.id, expectedAnswer, initialReplyCount + 1);
      assert.deepEqual(historyDeliveries[index], {
        path: delivery!.path, model: input.expectedModelId, priorImages: [source.base64], currentImages: [],
      });
    }
    assert.equal(imageDeliveries.length, 2);
    assert.equal(historyDeliveries.length, 2);
  } finally {
    await browser.close();
  }
  const beforeSwitch = await state();
  const original = beforeSwitch.sessions.find((s) => s.id === first.id)!;
  await post("/api/session/use-default-model", {
    sessionId: first.id,
    cwd: original.cwd,
    expectedProviderId: original.modelProviderId,
    providerId: beforeSwitch.settings.modelProviderId,
  });
  await post("/api/prompt", {
    sessionId: first.id,
    text: "Continue this chat on the selected model",
  });
  await expectReply(first.id, "ANTHROPIC_CONFIGURATION_OK");
  assert.deepEqual(inference.at(-1), { path: "/anthropic/V1/messages", model: anthropicModel });
  assert.equal((await state()).sessions.length, 2);

  // 当前模型明确只接收文字。伪造全套选图字段也不能令 Runtime 收到图片。
  await post("/api/settings", { modelProvider: { ...chat, imageInputMode: "disabled" }, apiKey: testKey });
  const { session: plain } = await createSession();
  const plainFixture = prepared[0]!;
  const plainRequest = {
    sessionId: plain.id, text: "VISUAL_DELIVERY_CHECK OCR", attachments: [plainFixture.material],
  };
  const countBefore = inference.length;
  await post("/api/prompt", {
    ...plainRequest,
    expectedProviderId: (await state()).settings.modelProviderId,
    expectedModelId: chatModel,
  }, 409);
  assert.equal(inference.length, countBefore);
  await post("/api/prompt", plainRequest);
  await expectReply(plain.id, "CHAT_CONFIGURATION_OK");
  assert.match(imageDeliveries.at(-1)!.text, /START/);
  assert.deepEqual(imageDeliveries.at(-1)?.originals, []);
  assert.equal(imageDeliveries.length, 3);
  await post("/api/settings", { modelProvider: anthropic, apiKey: testKey });
  await post("/api/settings", { codexSupervisionEnabled: true });
  const { session: supervised } = await createSession();
  await post("/api/prompt", { sessionId: supervised.id, text: "Check a late settings review." });
  const reviewSignal = await Promise.race([
    reviewStarted.promise,
    delay(30_000, undefined, { ref: false }).then(() => {
      throw new Error("监督审核没有开始");
    }),
  ]);
  const admission = () => app!.backend.supervisionSession(supervised.id)!;
  const originalEpoch = admission().epoch;
  await post("/api/settings", { codexSupervisionEnabled: true });
  assert.equal(admission().epoch, originalEpoch, "保存相同设置不能作废有效审核");
  const path = metadataPath;
  await rename(path, path + ".saved");
  await mkdir(path);
  try {
    await post("/api/settings", { codexSupervisionEnabled: false }, 400);
    assert.equal(admission().epoch, originalEpoch, "保存失败不能改变有效审核的版本");
    assert.equal(reviewSignal.aborted, false);
  } finally {
    await rmdir(path);
    await rename(path + ".saved", path);
  }
  await post("/api/settings", { codexSupervisionEnabled: false });
  assert.equal(reviewSignal.aborted, true, "关闭成功后须立即取消在途审核");
  const disabledEpoch = admission().epoch;
  assert.notEqual(disabledEpoch, originalEpoch);
  await post("/api/settings", { codexSupervisionEnabled: true });
  assert.notEqual(admission().epoch, disabledEpoch);
  assert.notEqual(admission().epoch, originalEpoch, "同一会话重新开启也不能复用旧凭据");
  releaseReview.resolve();
  const abort = new AbortController();
  try {
    const stream = await fetch(
      app.url + "/api/chat-supervision/events?sessionId=" + encodeURIComponent(supervised.id),
      { signal: abort.signal },
    );
    assert.equal(stream.status, 200);
    const first = await stream.body!.getReader().read();
    const snapshot = JSON.parse(
      new TextDecoder().decode(first.value).split("data: ")[1].split("\n")[0],
    );
    assert.equal(snapshot.sessionId, supervised.id);
    assert(
      snapshot.events.some((e: { phase: string }) => e.phase === "error"),
      "已取消的审核应留下失败证据",
    );
    assert(
      !snapshot.events.some((e: { phase: string }) => e.phase === "approved"),
      "旧同意不能放行",
    );
  } finally {
    abort.abort();
  }

  // 真实 LangGraph 控制器执行、审核、幂等与关闭恢复，使用隔离的协议端点。
  await post("/api/settings", { modelProvider: chat, apiKey: testKey });
  const agents = await (await fetch(app.url + "/api/qa-loops")).json();
  assert.deepEqual(agents.executors, ["langgraph"]);
  const task = { title: "执行器验证", requirement: "概括 QA_EXECUTOR_PROBE。" };
  {
    const create = {...task, requestId: randomUUID()};
    const offset = qaProtocol.length;
    const run = await post<QaView>("/api/qa-loops", create, 201);
    assert.equal(run.executorRuntime, "langgraph");
    let view = run;
    const until = Date.now() + 45_000;
    while (view.status === "running" && Date.now() < until) {
      if (fixtureErrors.length) throw fixtureErrors[0];
      await delay(100);
      view = await (await fetch(app.url + "/api/qa-loops/" + run.id)).json();
    }
    assert.equal(view.status, "reviewed", view.error);
    assert.equal(view.deliverable, "QA_EXECUTOR_RESULT");
    assert.equal(qaProtocol.length - offset, 2);
    for (const roles of qaProtocol.slice(offset)) assert.deepEqual(roles, ["user"]);
    assert.equal((await post<QaView>("/api/qa-loops", create, 201)).id, run.id);
    await post("/api/qa-loops", {...create, executorRuntime: "zcode"}, 409);
    await post("/api/qa-loops", {...create, requestId:randomUUID(), executorRuntime: "zcode"}, 409);
  }
  const cancel = await post<QaView>("/api/qa-loops", {...task, requirement:"概括 QA_EXECUTOR_PROBE CANCEL_FIXTURE。", requestId:randomUUID()}, 201);
  await Promise.race([cancelReached.promise, delay(40000, undefined, {ref:false}).then(() => {throw Error("未到达步骤取消检查点");})]);
  await app.close();
  app = await startLocalAgent(options);
  assert.equal((await (await fetch(app.url + "/api/qa-loops/" + cancel.id)).json()).status, "blocked");
  // .invalid 仅用于保存未就绪配置，测试不会访问该地址。
  await post("/api/settings", {
    modelProvider: { ...chat, baseUrl: "https://model.invalid/v1" },
    apiKey: null,
  });
  assert.equal((await state()).engine.status, "auth-needed");
  assert.equal((await state()).settings.hasApiKey, false);
  await app.close();
  app = undefined;
  app = await startLocalAgent(options);
  assert.equal((await state()).engine.status, "auth-needed");
  const unavailable = await post<{ error: string }>("/api/sessions", {}, 400);
  assert.match(unavailable.error, /模型配置或密钥/);
  await expectReply(first.id, "CHAT_CONFIGURATION_OK");
  await expectReply(second.id, "ANTHROPIC_CONFIGURATION_OK");

  console.log(JSON.stringify({ ok: true, runtime, inference, imageMessages: imageDeliveries.length, imageFollowups: historyDeliveries.length,
    taskExecutors:agents.executors, cancellation:"blocked", evidenceDir }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, evidenceDir }));
  throw error;
} finally {
  releaseReview.resolve();
  await app?.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
