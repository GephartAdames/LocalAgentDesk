import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveReplyFile } from "../src/replyFiles.js";
import type { Locator, Page } from "playwright-core";
import type { FrontendSession, FrontendState, LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";
import { verifyAttachmentVision } from "./browser-attachment-vision.js";
import { verifyRuntimeSettings, verifyModelForm, verifyVisualModelSetting } from "./browser-model-settings.js";
import { verifyChatSupervision, verifyComposerSupervision } from "./browser-chat-supervision.js";
import { verifyLiveToolCards } from "./browser-live-tool-cards.js";
import { draftHeading, selectedSessionName, verifyExecutionDetails, verifyStudioHome } from "./browser-studio-home.js";

const provider = {
  kind: "custom",
  preset: "custom",
  baseUrl: "https://example.test/v1",
  model: "fixture",
  apiBackend: "chat_completions" as const,
  contextWindow: 32768,
};

function session(id: string, title: string): FrontendSession {
  return {
    id,
    title,
    cwd: "/tmp/local-agent-browser-fixture",
    createdAt: "",
    updatedAt: "",
    status: "idle",
    canDelete: true,
    modelProviderId: "fixture",
    modelProvider: provider,
    messages: [{ id: `${id}-history`, role: "assistant", text: `${title}已恢复历史` }],
    permissions: [],
    tools: [],
  };
}

const fixture = () => ({
  activeSessionId: "a",
  engine: { status: "ready", message: "", version: "fixture" },
  projects: [],
  sessions: [session("a", "会话甲"), session("b", "会话乙")],
  settings: {
    cwd: "/tmp/local-agent-browser-fixture",
    theme: "system",
    credentialStorage: "zcode-config",
    modelProviderId: "fixture",
    modelProvider: provider,
    hasApiKey: true,
    reaEnabled: false,
    codexSupervisionEnabled: false,
  },
}) satisfies FrontendState;

let state: FrontendState = fixture();
const listeners = new Set<(state: FrontendState) => void>();
const emit = () => { for (const listener of listeners) listener(state); };
let saveSettings: LocalAgentBackend["saveSettings"] = async () => assert.fail("意外保存设置");
let submitPrompt: LocalAgentBackend["prompt"] = async () => assert.fail("意外发送");
let resolvePermission: LocalAgentBackend["resolvePermission"] = async () =>
  assert.fail("意外审批");
let createSession: LocalAgentBackend["createSession"] = async () => assert.fail("意外新建");
let selectWorkspace: LocalAgentBackend["selectWorkspace"] = async () => assert.fail("意外切换工作区");
const unexpectedDelete = async () => assert.fail("意外删除会话");
let deleteSession: LocalAgentBackend["deleteSession"] = unexpectedDelete;
let stopExecution: (id: string, expectedExecutionId?: string) => Promise<void> = async () =>
  assert.fail("意外停止");

const backend: LocalAgentBackend = {
  getState: () => state,
  subscribe: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  saveSettings: (input) => saveSettings(input),
  async testModels() { return { ok: true, models: [], message: "受控连接测试" }; },
  selectWorkspace: (cwd) => selectWorkspace(cwd),
  organization: {
  async beginDraft(cwd) { state.activeSessionId = null; state.settings.cwd = cwd; emit(); },
  async renameSession(id, cwd, expected, title) {
    const chat = state.sessions.find(item => item.id === id && item.cwd === cwd && item.title === expected);
    assert(chat); chat.title = title; emit();
  },
  async setArchived(id, cwd, archived, expectedRevision) {
    const chat = state.sessions.find(item => item.id === id && item.cwd === cwd);
    assert(chat); assert.equal(chat.archiveRevision ?? 0,expectedRevision); chat.archived = archived; chat.archiveRevision = expectedRevision + 1;
    if (archived && state.activeSessionId === id) state.activeSessionId = null;
    emit();
  },
  async useDefaultModel(id, cwd, expectedId, nextId) {
    const chat = state.sessions.find(item => item.id === id && item.cwd === cwd);
    assert(chat && chat.modelProviderId === expectedId && nextId === state.settings.modelProviderId);
    chat.modelProviderId = nextId; emit();
  },
  },
  createSession: (cwd) => createSession(cwd),
  deleteSession: (id, cwd) => deleteSession(id, cwd),
  async selectSession(id) {
    state.activeSessionId = id;
    emit();
  },
  prompt: (id, text) => submitPrompt(id, text),
  resolvePermission: (id, option) => resolvePermission(id, option),
  cancel: (id: string, expectedExecutionId?: string) => stopExecution(id, expectedExecutionId),
  async dispose() {},
};

const publicRoot = fileURLToPath(new URL("../public", import.meta.url));
const startServer = (port: number) => startFrontendServer({ backend, port, publicRoot });
let server = await startServer(0);
const port = Number(new URL(server.url).port);
const browser = await launchBrowser(resolveBrowserExecutable(""));
const pageErrors: Error[] = [];
let failures = 0;

async function run(name: string, test: (page: Page) => Promise<void>): Promise<void> {
  state = fixture();
  saveSettings = async () => assert.fail("意外保存设置");
  deleteSession = unexpectedDelete;
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  page.on("pageerror", (error) => pageErrors.push(error));
  try {
    await page.goto(server.url);
    await page.getByText("会话甲已恢复历史").waitFor();
    await test(page);
    console.log(`PASS ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`FAIL ${name}`, error);
  } finally {
    await page.close();
  }
}

try {
  await run("附件预览按绑定模型决定原图，发送与勾选一致，纯图识字失败也能提交", page => verifyAttachmentVision(page, state, emit));
  await run("空会话居中显示提问，侧栏搜索、模型设置与收起展开均保留草稿", verifyStudioHome);

  await run("空白对话右侧监督开关保存同一偏好，失败保留状态、在途防重且草稿保留",
    page => verifyComposerSupervision(page, state, emit, handler => { saveSettings = handler; }));

  await run("普通聊天逐步监督保存后显示真实审核流，切换会话丢弃旧帧，关闭恢复原布局",
    page => verifyChatSupervision(page, state, emit, handler => { saveSettings = handler; }));

  await run("有工具记录的会话可打开执行详情，查看调用与工作区后关闭",
    page => verifyExecutionDetails(page, state, emit));

  await run("监督执行栏分开显示工具参数与结果，并保留键盘焦点、折叠和输出滚动位置",
    page => verifyLiveToolCards(page, state, emit));

  await run("桌面标题栏可拖动，设置弹窗可点击关闭且不提交配置", async (page) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await page.evaluate(() => document.documentElement.classList.add("is-electron"));
    const settings = page.locator("#settings-dialog");
    const openSettings = page.getByRole("button", { name: "设置", exact: true });
    const closeSettings = page.getByRole("button", { name: "关闭设置" });
    const titlebar = page.locator(".app-titlebar");
    const settingsWrites: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") settingsWrites.push(new URL(request.url()).pathname);
    });

    await openSettings.click();
    const closeBounds = await closeSettings.boundingBox();
    assert(closeBounds);
    const x = closeBounds.x + closeBounds.width / 2;
    const y = closeBounds.y + closeBounds.height / 2;
    assert(await closeSettings.evaluate((element, point) =>
      element.contains(document.elementFromPoint(point.x, point.y)), {x, y}));
    const appRegion = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).getPropertyValue("-webkit-app-region"));
    assert.equal(await appRegion(titlebar), "drag");
    assert.equal(await appRegion(settings), "no-drag");
    await page.mouse.click(x, y);
    await settings.waitFor({ state: "hidden" });

    await openSettings.click();
    await settings.getByRole("button", { name: "取消" }).click();
    await settings.waitFor({ state: "hidden" });
    await openSettings.click();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "hidden" });
    assert.deepEqual(settingsWrites, []);
  });

  await run("桌面导航按当前会话与工作区切换，折叠的旧历史仍可找回", async (page) => {
    const first = state.sessions[0].cwd;
    const other = "/tmp/local-agent-second-workspace";
    const prompt = page.locator("#prompt");
    const picker = page.locator("#workspace-picker");
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
    });
    state.projects = [{ id:other, name:"资料目录", path:other }];
    for (let i = 1; i <= 6; i++) {
      const older = session("prior-" + i, "任务 " + i);
      older.updatedAt = new Date(1730000000000 - i * 1000).toISOString();
      state.sessions.push(older);
    }
    emit();
    await prompt.fill("当前聊天的草稿");
    await page.locator("#nav-chat").click();
    assert(await prompt.evaluate(el => el === document.activeElement));
    await page.locator("#nav-models").click();
    await page.locator("#settings-dialog[open]").waitFor();
    assert(await page.locator("#setting-model").evaluate(el => el === document.activeElement));
    await page.keyboard.press("Escape");
    await page.locator("#nav-workspaces").click();
    await picker.waitFor();
    assert.equal(await picker.locator('[aria-current="true"]').getAttribute("data-workspace-choice"), first);
    await page.keyboard.press("Escape");
    assert.equal(await prompt.inputValue(), "当前聊天的草稿");
    assert.equal(await page.locator('[data-session-id="prior-6"]').count(), 0);
    await page.getByRole("button", {name:/查看全部.*会话/}).click();
    await page.locator('[data-session-id="prior-6"]').waitFor();
    await page.locator("#session-search").fill("任务 6");
    assert.equal(await page.locator(".session-source").innerText(), "local-agent-browser-fixture");
    await page.locator("#session-search").fill("");
    assert.deepEqual(writes, []);
    await page.locator("#choose-workspace").click();
    await picker.locator(`[data-workspace-choice="${other}"]`).click();
    await draftHeading(page).waitFor();
    assert.equal(state.activeSessionId,null);
    assert.equal(state.settings.cwd,other);
    assert.equal(state.sessions.length,8);
    assert.equal(await prompt.inputValue(),"");
    assert.deepEqual(writes,["/api/session/draft"]);
    await page.locator('[data-session-id="a"]').click();
    await page.getByText("会话甲已恢复历史").waitFor();
    assert.equal(await prompt.inputValue(),"当前聊天的草稿");
  });

  await run("窄屏输入区占满宽度，打开导航后选择聊天会收回抽屉", async page => {
    const sidebar = page.locator("#sidebar");
    const opener = page.locator("#expand-sidebar");
    await page.setViewportSize({width:390,height:844});
    await sidebar.waitFor({state:"hidden"});
    const center = page.locator("main.center");
    assert((await center.boundingBox())!.width >= 388);
    const prompt = page.locator("#prompt");
    await prompt.fill("窄屏草稿");
    await opener.click();
    await sidebar.waitFor();
    assert(await center.evaluate(el => (el as HTMLElement).inert));
    await page.keyboard.press("Escape");
    await sidebar.waitFor({state:"hidden"});
    await opener.click();
    await page.locator("#drawer-scrim").click({position:{x:365,y:70}});
    await sidebar.waitFor({state:"hidden"});
    await opener.click();
    await page.locator('[data-session-id="b"]').click();
    await page.getByText("会话乙已恢复历史").waitFor();
    await sidebar.waitFor({state:"hidden"});
    await opener.click();
    await page.locator('[data-session-id="a"]').click();
    await sidebar.waitFor({state:"hidden"});
    await page.getByText("会话甲已恢复历史").waitFor();
    assert.equal(await prompt.inputValue(),"窄屏草稿");
    const other = "/tmp/narrow-second";
    state.projects = [{id:other,name:"移动端工作区",path:other}];
    emit();
    await opener.click();
    await page.locator("#nav-workspaces").click();
    await page.locator(`[data-workspace-choice="${other}"]`).click();
    await draftHeading(page).waitFor();
    await sidebar.waitFor({state:"hidden"});
    assert.equal(state.settings.cwd,other);
    assert.equal(state.sessions.length,2);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth),390);
    await page.setViewportSize({width:640,height:480});
    await sidebar.waitFor();
    await opener.waitFor({state:"hidden"});
  });

  await run("展开工作区复用既有会话，保留当前草稿，只有明确新建才创建", async (page) => {
    const first = state.sessions[0].cwd;
    const other = "/tmp/second/local-agent-browser-fixture";
    const empty = "/tmp/empty";
    state.sessions[1].cwd = other;
    state.projects = [other, empty].map((path) => ({ id: path, name: path.split("/").at(-1)!, path }));
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
    });
    selectWorkspace = async (cwd) => {
      state.settings.cwd = cwd;
      if (!state.projects.some((p) => p.path === cwd)) state.projects.push({ id: cwd, name: "新增目录", path: cwd });
      emit();
    };
    createSession = async (cwd) => {
      const chat = { ...session("created", "新建的会话"), cwd: cwd! };
      state.sessions.push(chat);
      state.activeSessionId = chat.id;
      emit();
      return chat;
    };
    emit();
    const folder = (path: string) => page.locator(`[data-project-path="${path}"]`);
    const child = page.locator('[data-session-id="b"]');
    const prompt = page.locator("#prompt");
    await prompt.fill("甲的未发送草稿");
    await folder(other).click();
    await page.waitForFunction((path) => document.querySelector(`[data-project-path="${path}"]`)?.getAttribute("aria-expanded") === "true", other);
    assert.deepEqual(writes, []);
    assert.equal(await selectedSessionName(page).textContent(), "会话甲");
    assert.equal(await folder(other).getAttribute("aria-expanded"), "true");
    const childrenId = await folder(other).getAttribute("aria-controls");
    assert(childrenId && await child.evaluate((el, id) => document.getElementById(id)?.contains(el), childrenId));
    await folder(other).press("Space");
    assert(await child.isHidden());
    state.sessions[0].title = "甲更新";
    emit();
    await selectedSessionName(page).getByText("甲更新", {exact:true}).waitFor();
    assert.equal(await folder(other).getAttribute("aria-expanded"), "false");
    assert(await folder(other).evaluate((el) => el === document.activeElement));
    await page.locator("#session-search").fill("会话乙");
    await child.waitFor();
    await page.locator("#session-search").fill("");
    assert(await child.isHidden());
    await folder(empty).click();
    await page.getByText("暂无会话", { exact: true }).waitFor();
    await folder(other).press("Enter");
    assert.equal(await prompt.inputValue(), "甲的未发送草稿");
    assert.deepEqual(writes, []);
    await child.click();
    await page.getByText("会话乙已恢复历史").waitFor();
    assert.deepEqual(writes, ["/api/session/select"]);
    await page.locator('[data-session-id="a"]').click();
    await page.getByText("会话甲已恢复历史").waitFor();
    assert.equal(await prompt.inputValue(), "甲的未发送草稿");
    assert.equal(await folder(first).getAttribute("aria-expanded"), "true");
    await page.locator("#add-workspace").click();
    await page.locator("#workspace-path").fill("/tmp/added");
    await page.locator("#workspace-form button[type=submit]").click();
    await folder("/tmp/added").waitFor();
    assert.equal(await selectedSessionName(page).textContent(), "甲更新");
    assert.equal(await prompt.inputValue(), "甲的未发送草稿");
    assert.equal(await page.locator("#choose-workspace").getAttribute("title"), first);
    submitPrompt = async (id, text) => {
      assert.equal(id, "a");
      assert.equal(text, "甲的未发送草稿");
      assert.equal(state.settings.cwd, "/tmp/added");
      assert.equal(state.sessions.find((chat) => chat.id === id)?.cwd, first);
    };
    const sent = page.waitForResponse("**/api/prompt");
    await page.locator("#send").click();
    assert((await sent).ok());
    await page.locator(`[data-new-session-path="${empty}"]`).click();
    await draftHeading(page).waitFor();
    assert.equal(state.activeSessionId, null);
    assert.equal(state.sessions.length, 2);
    assert.equal(await prompt.inputValue(), "");
    await prompt.fill("发到新目录的第一条消息");
    submitPrompt = async (id, text) => {
      assert.equal(id, "created");
      assert.equal(text, "发到新目录的第一条消息");
    };
    const firstSend = page.waitForResponse("**/api/prompt");
    await page.locator("#send").click();
    assert((await firstSend).ok());
    await page.getByText("新建的会话已恢复历史").waitFor();
    assert.deepEqual(writes, ["/api/session/select", "/api/session/select", "/api/workspace", "/api/prompt", "/api/session/draft", "/api/sessions", "/api/prompt"]);
    assert.equal(state.sessions.length, 3);
    assert.equal(state.sessions[2].cwd, empty);
  });

  await run("搜索结果的删除需确认；取消或 Escape 保留状态，确认只删除目标会话", async (page) => {
    await page.setViewportSize({ width: 640, height: 480 });
    const other = state.sessions[1];
    other.cwd = "/tmp/another-project";
    other.title = state.sessions[0].title;
    emit();
    const writes: string[] = [];
    deleteSession = async (id, cwd) => {
      assert.equal(id, other.id);
      assert.equal(cwd, other.cwd);
      writes.push(id);
      state.sessions = state.sessions.filter((chat) => chat.id !== id);
      emit();
    };
    const prompt = page.locator("#prompt");
    await prompt.fill("会话甲的未发送草稿");
    await page.locator("#session-search").fill(other.cwd);
    const button = page.locator('[data-delete-session-id="b"]');
    const dialog = page.locator("#delete-session-dialog");
    await page.locator('[data-session-actions="b"]').click();
    await button.press("Enter");
    await dialog.waitFor();
    const summary = await dialog.innerText();
    assert(summary.includes(other.title) && summary.includes(other.cwd), "同名会话应按名称和目录确认目标");
    const cancel = dialog.getByRole("button", { name: "取消" });
    assert(await cancel.evaluate((button) => button === document.activeElement), "回车进入确认时默认聚焦取消");
    await cancel.click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator('[data-session-actions="b"]').click();
    await button.click();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    assert.deepEqual(writes, []);
    assert.equal(state.activeSessionId, "a");
    await page.locator('[data-session-actions="b"]').click();
    await button.click();
    await dialog.locator("#confirm-delete-session").click();
    await dialog.waitFor({ state: "hidden" });
    await button.waitFor({ state: "detached" });
    assert.deepEqual(writes, ["b"]);
    assert.deepEqual(state.sessions.map((chat) => chat.id), ["a"]);
    assert.equal(await prompt.inputValue(), "会话甲的未发送草稿");
    await page.reload();
    await page.getByText("会话甲已恢复历史").waitFor();
    assert.equal(await page.locator('[data-session-id="b"]').count(), 0);
  });

  await run("删除失败留在确认框，可重试；删除当前会话后显示空会话且保留其余历史", async (page) => {
    const a = state.sessions[0];
    let attempts = 0;
    deleteSession = async (id, cwd) => {
      assert.equal(id, a.id);
      assert.equal(cwd, a.cwd);
      if (++attempts === 1) throw new Error("受控的删除失败");
      state.sessions = state.sessions.filter((chat) => chat.id !== id);
      state.activeSessionId = null;
      emit();
    };
    const prompt = page.locator("#prompt");
    await prompt.fill("甲的待删除草稿");
    const confirm = page.locator("#confirm-delete-session");
    const dialog = page.locator("#delete-session-dialog");
    await page.locator('[data-session-actions="a"]').click();
    await page.locator('[data-delete-session-id="a"]').click();
    await confirm.click();
    await dialog.getByText(/受控的删除失败/).waitFor();
    assert.equal(await prompt.inputValue(), "甲的待删除草稿");
    assert.equal(state.sessions.length, 2);
    await confirm.click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator('[data-session-id="a"]').waitFor({ state: "detached" });
    await draftHeading(page).waitFor();
    assert.equal(await selectedSessionName(page).count(), 0);
    assert.equal(await prompt.inputValue(), "");
    assert.equal(attempts, 2);
    await page.locator('[data-session-id="b"]').click();
    await page.getByText("会话乙已恢复历史").waitFor();
  });

  await run("运行中的会话不可删除，删除回执迟到也不会关闭其他会话的确认框", async (page) => {
    const a = state.sessions[0];
    a.status = "running";
    a.canDelete = false;
    emit();
    const removeA = page.locator('[data-delete-session-id="a"]');
    await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('[data-delete-session-id="a"]')?.disabled);
    a.status = "idle";
    a.canDelete = true;
    emit();
    const complete = Promise.withResolvers<void>();
    const writes: string[] = [];
    deleteSession = async (id, cwd) => {
      assert.equal(id, a.id);
      assert.equal(cwd, a.cwd);
      writes.push(id);
      await complete.promise;
      state.sessions = state.sessions.filter((chat) => chat.id !== id);
      if (state.activeSessionId === id) state.activeSessionId = null;
      emit();
    };
    try {
      await page.locator('[data-session-actions="a"]').click();
      await removeA.click();
      const confirm = page.locator("#confirm-delete-session");
      const dialog = page.locator("#delete-session-dialog");
      const request = page.waitForRequest("**/api/session/delete");
      await confirm.click();
      await request;
      assert(await confirm.isDisabled());
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      await page.locator('[data-session-id="b"]').click();
      await page.getByText("会话乙已恢复历史").waitFor();
      await page.locator("#prompt").fill("乙的新草稿");
      await page.locator('[data-session-actions="b"]').click();
      await page.locator('[data-delete-session-id="b"]').click();
      const response = page.waitForResponse("**/api/session/delete");
      complete.resolve();
      assert((await response).ok());
      await removeA.waitFor({ state: "detached" });
      assert(await dialog.isVisible());
      assert((await dialog.innerText()).includes("会话乙"));
      assert.equal(await page.locator("#prompt").inputValue(), "乙的新草稿");
      assert.equal(state.activeSessionId, "b");
      assert.deepEqual(writes, ["a"]);
    } finally {
      complete.resolve();
    }
  });

  await run("会话切换后迟到的发送确认只清理原草稿", async (page) => {
    const complete = Promise.withResolvers<void>();
    submitPrompt = async (id, text) => {
      assert.equal(id, "a");
      assert.equal(text, "甲的任务");
      await complete.promise;
    };
    try {
      const prompt = page.locator("#prompt");
      await prompt.fill("甲的任务");
      const submitted = page.waitForRequest("**/api/prompt");
      await prompt.press("Enter");
      await submitted;
      assert(await page.locator("#stop").isHidden(), "提交响应未到达时不能冒充可停止的执行");
      await page.locator('[data-session-id="b"]').click();
      await page.getByText("会话乙已恢复历史").waitFor();
      await prompt.fill("乙的未发送草稿");
      const response = page.waitForResponse((value) => value.url().endsWith("/api/prompt"));
      complete.resolve();
      assert((await response).ok());
      await page.locator('[data-session-id="a"]').click();
      await page.getByText("会话甲已恢复历史").waitFor();
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>("#prompt")?.value === "");
      await page.locator('[data-session-id="b"]').click();
      await page.getByText("会话乙已恢复历史").waitFor();
      assert.equal(await prompt.inputValue(), "乙的未发送草稿");
    } finally {
      complete.resolve();
    }
  });

  await run("首发创建期间继续输入，新文字留在同一会话，只有提交的原文发出", async (page) => {
    const releaseCreate = Promise.withResolvers<void>();
    const chat = session("first-send", "短信签名");
    createSession = async () => {
      await releaseCreate.promise;
      state.sessions.push(chat);
      state.activeSessionId = chat.id;
      emit();
      return chat;
    };
    const sends: string[] = [];
    submitPrompt = async (id, text) => { assert.equal(id, chat.id); sends.push(text); };
    try {
      await page.locator("#new-chat").click();
      await draftHeading(page).waitFor();
      const prompt = page.locator("#prompt");
      await prompt.fill("第一问");
      const submitted = page.waitForRequest("**/api/sessions");
      await prompt.press("Enter");
      await submitted;
      await prompt.fill("补充的第二问");
      const sent = page.waitForResponse("**/api/prompt");
      releaseCreate.resolve();
      assert((await sent).ok());
      await page.getByText("短信签名已恢复历史").waitFor();
      assert.deepEqual(sends, ["第一问"]);
      assert.equal(await prompt.inputValue(), "补充的第二问");
      await page.locator("#new-chat").click();
      await draftHeading(page).waitFor();
      assert.equal(await prompt.inputValue(), "");
    } finally { releaseCreate.resolve(); }
  });

  await run("工具审批提交时即使 SSE 重绘也不会开放第二个写入口", async (page) => {
    const complete = Promise.withResolvers<void>();
    const a = state.sessions[0];
    a.status = "waiting_permission";
    a.permissions = [{
      requestId: "fixture-permission",
      toolCall: { title: "工作区操作待审批", kind: "Bash" },
      options: [
        { optionId: "allow-id", name: "批准一次", kind: "allow_once" },
        { optionId: "deny-id", name: "拒绝", kind: "reject_once" },
      ],
    }];
    resolvePermission = async (id, option) => {
      assert.equal(id, "fixture-permission");
      assert.equal(option, "allow-id");
      await complete.promise;
    };
    try {
      emit();
      const submitted = page.waitForRequest("**/api/permission");
      await page.getByRole("button", { name: "批准一次" }).click();
      await submitted;
      a.title = "执行中更新";
      emit();
      await selectedSessionName(page).getByText("执行中更新", {exact:true}).waitFor();
      for (const button of await page.locator("#permissions button").all()) {
        assert(await button.isDisabled(), "审批写入在途时所有该卡按钮都应禁用");
      }
      const response = page.waitForResponse("**/api/permission");
      complete.resolve();
      assert((await response).ok());
      await page.getByText("已提交，等待运行时确认…").waitFor();
      assert(await page.getByRole("button", { name: "拒绝" }).isDisabled());
      a.permissions = [];
      a.status = "idle";
      emit();
      await page.locator("#permissions button").first().waitFor({ state: "detached" });
    } finally {
      complete.resolve();
    }
  });

  await run("停止绑定快照中的会话和执行", async (page) => {
    const a = state.sessions[0] as FrontendSession & {
      canStop: boolean;
      foregroundExecutionId?: string;
    };
    const complete = Promise.withResolvers<void>();
    stopExecution = async (id, expectedExecutionId) => {
      assert.equal(id, "a");
      assert.equal(expectedExecutionId, "run-a-1");
      await complete.promise;
      a.status = "cancelled";
      a.canStop = false;
      delete a.foregroundExecutionId;
      emit();
    };
    try {
      const stop = page.locator("#stop");
      a.status = "connecting";
      a.canStop = false;
      emit();
      await page.getByText("正在同步会话…").waitFor();
      assert(await stop.isHidden());
      a.status = "running";
      a.canStop = true;
      a.foregroundExecutionId = "run-a-1";
      emit();
      await stop.waitFor();
      const response = page.waitForResponse("**/api/cancel");
      await stop.click();
      assert(await stop.isDisabled());
      await page.getByText("正在停止任务…").waitFor();
      complete.resolve();
      assert((await response).ok());
      await page.getByText("任务已停止").waitFor();
      assert(await stop.isHidden());
    } finally {
      complete.resolve();
    }
  });

  await run("事件流断开时停发，重连快照保留草稿", async (page) => {
    const prompt = page.locator("#prompt");
    await prompt.fill("断线前草稿");
    await server.close();
    try {
      await page.locator("#run-status").getByText("连接已中断", { exact: false }).waitFor();
      await page.locator("#sidebar-engine-label").getByText("引擎不可用", {exact:true}).waitFor();
      assert(await page.locator("#send").isDisabled(), "离线会话不能发送");
      assert(await page.locator('[data-delete-session-id="a"]').isDisabled(), "断线时不能发起删除");
      assert(await page.getByText("会话甲已恢复历史").isVisible());
    } finally {
      state.sessions[0].messages[0].text = "重连后的新快照";
      server = await startServer(port);
    }
    await page.getByText("重连后的新快照").waitFor();
    await page.locator("#sidebar-engine-label").getByText("引擎就绪", {exact:true}).waitFor();
    assert.equal(await prompt.inputValue(), "断线前草稿");
    assert(await page.locator("#send").isEnabled());
  });

  await run("默认模型变更仍在原会话续聊，失败保留草稿并可显式更换同一会话的模型", async (page) => {
    state.settings.modelProviderId = "configured-new-model";
    createSession = async () => assert.fail("续聊不创建会话");
    submitPrompt = async (id) => { assert.equal(id, "a"); throw new Error("受控的提交失败"); };
    emit();
    await page.locator("#use-default-model").waitFor();
    await page.locator("#prompt").fill("失败后应保留的内容");
    await page.locator("#send").click();
    await page.locator("#toast").getByText("受控的提交失败").waitFor();
    assert.equal(await page.locator("#prompt").inputValue(), "失败后应保留的内容");
    assert.equal(state.sessions[0].modelProviderId, "fixture");
    await page.locator("#use-default-model").click();
    await page.locator("#use-default-model").waitFor({state:"hidden"});
    assert.equal(state.activeSessionId, "a");
    assert.equal(state.sessions[0].modelProviderId, "configured-new-model");
    assert.equal(await page.locator("#prompt").inputValue(), "失败后应保留的内容");
  });

  await run("菜单按目标会话重命名与归档，从已归档恢复并保留原历史", async (page) => {
    await page.locator('[data-session-actions="a"]').click();
    await page.locator('[data-rename-session-id="a"]').click();
    await page.locator("#rename-session-title").fill("短信签名边界");
    await page.locator("#rename-session-form button[type=submit]").click();
    await selectedSessionName(page).getByText("短信签名边界", {exact:true}).waitFor();
    await page.locator('[data-session-actions="a"]').click();
    await page.locator('[data-archive-session-id="a"]').click();
    await draftHeading(page).waitFor();
    assert.equal(state.sessions.length, 2);
    await page.reload();
    await page.getByRole("button", {name:/已归档/}).click();
    await page.locator('[data-session-actions="a"]').click();
    await page.locator('[data-archive-session-id="a"]').click();
    await page.locator('[data-session-id="a"]').click();
    await page.getByText("会话甲已恢复历史").waitFor();
    assert.equal(state.sessions[0].archived, false);
  });

  await run("回复渲染表格和代码，原会话表格逐行核对，复制 TSV 或手动复制", async (page) => {
    const base = "| 编号 | 验证点 |\n| :--- | --- |\n| T1 | A\\|B |";
    const extended = base + "\n| T2 | [跨月](跨月.md) |";
    state.sessions[0].messages = [
      {id:"first",role:"assistant",text:base},
      {id:"question",role:"user",text:"补充边界"},
      {id:"second",role:"assistant",text:extended + "\n\n```bash\nprintf hello\n```\n\n<img src=x onerror=alert(1)> [假链接](javascript:void)"},
    ];
    emit();
    const second = page.locator('[data-message-id="second"]');
    await second.getByRole("table").waitFor();
    assert.deepEqual(await second.locator("tbody tr:last-child td").allTextContents(),["T2","跨月"]);
    assert.equal(await second.locator("tr[data-added]").count(),1);
    assert.equal(await second.locator("img,[href^='javascript:']").count(),0);
    await second.getByText("bash",{exact:true}).waitFor();
    const copied:string[] = [];
    await page.exposeFunction("recordCopy", (value:string) => copied.push(value));
    await page.evaluate("Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText:window.recordCopy}})");
    await second.getByRole("button",{name:"复制表格"}).click();
    await second.getByRole("button",{name:"复制代码"}).click();
    assert.deepEqual(copied, ["编号\t验证点\nT1\tA|B\nT2\t跨月","printf hello"]);
    await page.evaluate("Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText(){return Promise.reject(Error('denied'))}}})");
    await second.getByRole("button",{name:"复制表格"}).click();
    await page.getByRole("dialog",{name:"手动复制"}).waitFor();
    assert.equal(await page.getByRole("textbox",{name:"复制内容"}).inputValue(),copied[0]);
    await page.keyboard.press("Escape");
    state.sessions[0].messages.push({id:"delta",role:"assistant",text:"| 编号 | 验证点 |\n| --- | --- |\n| T3 | 新规则 |"});
    emit();
    const delta = page.locator('[data-message-id="delta"]');
    await delta.getByRole("button",{name:"合并到上表"}).click();
    assert.equal(await delta.locator("tbody tr").count(),3);
    assert.equal(await delta.locator("tr[data-added]").count(),1);
    assert.equal(await delta.getByRole("button",{name:"跨月"}).getAttribute("data-file-message"),"second");
    await delta.getByRole("button",{name:"查看原表"}).click();
    assert.equal(await delta.locator("tbody tr").count(),1);
  });

  await run("回复文件作用域和磁盘核对，附件名作为文本展示", async (page) => {
    const root=await realpath(await mkdtemp(join(tmpdir(),"reply-file-")));
    const outside=await realpath(await mkdtemp(join(tmpdir(),"reply-outside-")));
    const workspaceFile=join(root,"用例 草稿.md");
    try {
      await writeFile(workspaceFile,"fixture");
      await writeFile(join(root,"literal%20name.md"),"literal");
      await writeFile(join(root,"literal name.md"),"encoded link");
      await writeFile(join(outside,"private.md"),"outside");
      await symlink(join(outside,"private.md"),join(root,"outside.md"));
      const chat = state.sessions[0];
      chat.cwd=root;
      const user = {id:"material",role:"user",text:"分析需求",attachments:[{name:"材料<img>.docx",kind:"word" as const}]};
      chat.messages = [user,{id:"files",role:"assistant",text:"[用例](<用例 草稿.md>)，附 `outside.md` 和 `lost.md`。\n\n`literal%20name.md` 和 [带空格的文件](literal%20name.md)"}];emit();
      const message=page.locator('[data-message-id="files"]');
      await page.getByText("材料<img>.docx",{exact:true}).waitFor();
      assert.equal(await page.locator('[data-message-id="material"] img').count(),0);
      await message.getByRole("button",{name:"用例",exact:true}).waitFor();
      assert.equal(await resolveReplyFile(state,"a","files","用例 草稿.md"),workspaceFile);
      assert.equal(await resolveReplyFile(state,"a","files","literal%20name.md","path"),join(root,"literal%20name.md"));
      assert.equal(await resolveReplyFile(state,"a","files","literal%20name.md","link"),join(root,"literal name.md"));
      const attempt=(id:string,messageId:string,reference:string)=>fetch(server.url+"/api/reply/open-file",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:id,messageId,reference})});
      assert.equal((await attempt("b","files","用例 草稿.md")).status,409);
      assert.equal((await attempt("a","material","用例 草稿.md")).status,403);
      assert.equal((await attempt("a","files","other.md")).status,403);
      assert.equal((await attempt("a","files","outside.md")).status,403);
      await message.getByRole("button",{name:"lost.md"}).click();
      await page.locator("#toast").getByText("文件不存在或无法读取").waitFor();
    } finally {
      await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});
    }
  });

  await run("普通聊天引擎单独设置，旧服务隐藏选择，普通设置保存与关闭保持原选择",
    page => verifyRuntimeSettings(page, handler => { saveSettings = handler; }));
  await run("模型配置的多模态勾选项沿用旧能力，选新模型须确认，并保存到对应模型",
    page => verifyVisualModelSetting(page, state, emit, handler => { saveSettings = handler; }));
  await run("模型表单按地址与协议提示已存密钥", page => verifyModelForm(page, provider.baseUrl));

  assert.deepEqual(pageErrors, []);
  assert.equal(failures, 0);
} finally {
  await browser.close();
  await server.close();
}
