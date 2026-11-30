import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { FrontendState, LocalAgentBackend } from "../src/contract.js";
import { draftHeading } from "./browser-studio-home.js";

export async function verifyComposerSupervision(
  page: Page,
  state: FrontendState,
  emit: () => void,
  onSave: (save: LocalAgentBackend["saveSettings"]) => void,
) {
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.locator("#new-chat").click();
  await draftHeading(page).waitFor();
  const prompt = page.locator("#prompt");
  const draft = "只保留在输入框中的草稿";
  await prompt.fill(draft);
  const context = page.locator("#composer .composer-context");
  const quick = context.getByRole("switch", { name: "Codex 监督", exact: true });
  await quick.waitFor();
  const bounds = await context.boundingBox();
  const model = await context.locator("#model-picker").boundingBox();
  const switchBounds = await quick.boundingBox();
  assert(bounds && model && switchBounds);
  assert(
    switchBounds.x >= model.x + model.width &&
      switchBounds.x + switchBounds.width > bounds.x + bounds.width - 32,
  );
  assert(Math.abs(switchBounds.y + switchBounds.height / 2 - model.y - model.height / 2) < 5);
  assert.equal(await quick.getAttribute("aria-checked"), "false");

  const release = Promise.withResolvers<void>();
  const submitted: Record<string, unknown>[] = [];
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
  });
  onSave(async (input) => {
    submitted.push(input);
    await release.promise;
    state.settings.codexSupervisionEnabled = true;
    emit();
  });
  try {
    const sent = page.waitForRequest("**/api/settings");
    await quick.press("Space");
    await sent;
    assert(await quick.isDisabled());
    assert(await page.locator("#send").isDisabled());
    assert.equal(await quick.getAttribute("aria-checked"), "false");
    await prompt.press("Enter");
    await quick.evaluate((element: HTMLButtonElement) => element.click());
    const response = page.waitForResponse("**/api/settings");
    release.resolve();
    assert((await response).ok());
    await page.locator('#composer-supervision[aria-checked="true"]:enabled').waitFor();
    assert.deepEqual(writes, ["/api/settings"]);
    assert.deepEqual(submitted, [{ codexSupervisionEnabled: true }]);
  } finally {
    release.resolve();
  }
  assert.equal(state.activeSessionId, null);
  assert.equal(state.sessions.length, 2);
  assert.equal(await prompt.inputValue(), draft);
  assert(await page.locator("#chat-supervisor").isHidden(), "空草稿不应分栏");

  const settings = page.getByRole("button", { name: "设置", exact: true });
  const detail = page.getByRole("switch", { name: "Codex 逐步监督", exact: true });
  await settings.click();
  assert(await detail.isChecked());
  await page.keyboard.press("Escape");
  onSave(async () => {
    throw new Error("本次监督偏好保存失败");
  });
  await quick.click();
  await page.getByText("本次监督偏好保存失败", { exact: true }).waitFor();
  assert.equal(await quick.getAttribute("aria-checked"), "true");
  assert(await quick.isEnabled());

  onSave(async (input) => {
    assert.equal(input.codexSupervisionEnabled, false);
    state.settings.codexSupervisionEnabled = false;
  });
  await settings.click();
  await detail.uncheck();
  await page.getByRole("button", { name: "保存设置" }).click();
  await page.locator("#settings-dialog").waitFor({ state: "hidden" });
  // 回执可以早于 SSE 快照，此时仍然展示最后一次观察到的状态。
  assert(await quick.isDisabled());
  assert.equal(await quick.getAttribute("aria-checked"), "true");
  emit();
  await page.locator('#composer-supervision[aria-checked="false"]').waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await quick.scrollIntoViewIfNeeded();
  assert(
    await quick.evaluate((el) => {
      const bounds = el.getBoundingClientRect();
      return (
        bounds.width > 0 &&
        bounds.left >= 0 &&
        bounds.right <= innerWidth &&
        el.contains(
          document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2),
        ) &&
        document.documentElement.scrollWidth <= innerWidth
      );
    }),
  );
  assert.equal(await prompt.inputValue(), draft);
}

export async function verifyChatSupervision(
  page: Page,
  state: FrontendState,
  emit: () => void,
  onSave: (save: LocalAgentBackend["saveSettings"]) => void,
) {
  await page.setViewportSize({ width: 1280, height: 820 });
  const panel = page.locator("#chat-supervisor");
  const toggle = page.getByRole("switch", { name: "Codex 逐步监督" });
  assert(await panel.isHidden());
  const saved: boolean[] = [];
  onSave(async (input) => {
    assert.equal(typeof input.codexSupervisionEnabled, "boolean");
    state.settings.codexSupervisionEnabled = input.codexSupervisionEnabled as boolean;
    saved.push(state.settings.codexSupervisionEnabled);
    emit();
  });
  // 只替换审核 SSE 的传输；首页状态和设置保存仍走本地 HTTP，允许强制递送旧订阅的迟到帧。
  await page.evaluate(() => {
    const nativeSource = window.EventSource;
    const subscriptions = new Map<string, EventTarget & { onerror: (() => void) | null }>();
    window.EventSource = new Proxy(nativeSource, {
      construct(target, args) {
        const url = new URL(String(args[0]), location.href);
        if (url.pathname !== "/api/chat-supervision/events") return Reflect.construct(target, args);
        const feed = Object.assign(new EventTarget(), { onerror: null, close() {} });
        subscriptions.set(url.searchParams.get("sessionId")!, feed);
        return feed;
      },
    });
    Object.assign(window, {
      reviewFrame(id: string, text: string | string[], phase: string) {
        const feed = subscriptions.get(id)!;
        if (phase === "disconnect") return feed.onerror?.();
        feed.dispatchEvent(
          new MessageEvent("snapshot", {
            data: JSON.stringify({
              sessionId: id,
              events: (Array.isArray(text) ? text : [text]).map((message, i) => ({
                seq: i + 1,
                at: 123 + i,
                toolName: "Write",
                phase,
                text: message,
                callId: "tool-" + (i + 1),
              })),
            }),
          }),
        );
      },
    });
  });
  const reviewFrame = (id: string, text: string | string[], phase = "reviewing") =>
    page.evaluate(
      ({ id, text, phase }) => {
        (
          window as unknown as {
            reviewFrame(id: string, text: string | string[], phase: string): void;
          }
        ).reviewFrame(id, text, phase);
      },
      { id, text, phase },
    );
  await page.getByRole("button", { name: "设置", exact: true }).click();
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await page.getByRole("button", { name: "保存设置" }).click();
  await panel.waitFor();
  await reviewFrame("a", "正在核对第一个比较式");
  await panel.getByText("正在核对第一个比较式").waitFor();
  await reviewFrame("a", "请使用严格大于", "revise");
  await panel.getByText("请使用严格大于").waitFor();
  assert.equal(await panel.getByText("正在核对第一个比较式").count(), 0);
  state.sessions[0].tools = [
    {
      toolCallId: "tool-1",
      title: "写入 Python 脚本",
      status: "completed",
      content: "return current > deadline",
    },
  ];
  emit();
  await page.locator("#execution-tools").getByText("return current > deadline").waitFor();
  const left = await panel.boundingBox(),
    right = await page.locator("#messages-scroll").boundingBox();
  const composer = await page.locator("#composer").boundingBox();
  const main = await page.locator("main.center").boundingBox();
  assert(left && right && composer && main);
  assert(left.x + left.width <= right.x + 1);
  assert(
    left.y + left.height >= composer.y + composer.height,
    `审核栏底 ${left.y + left.height} 应延伸至右侧输入框底部 ${composer.y + composer.height}`,
  );
  assert(
    composer.x >= right.x - 1 && composer.x + composer.width <= right.x + right.width + 1,
    "输入框应位于执行栏内",
  );
  assert(
    Math.abs(composer.x + composer.width / 2 - (right.x + right.width / 2)) < 24,
    "输入框应在执行栏内水平居中",
  );
  assert(
    right.y + right.height <= composer.y + 1 &&
      main.y + main.height - composer.y - composer.height < 86,
    "输入框应固定在消息区域下方",
  );

  const samples = Array.from({ length: 40 }, (_, index) => "第 " + (index + 1) + " 次操作");
  state.sessions[0].messages = samples.map((text, index) => ({
    id: "report-" + index,
    role: "assistant",
    text,
  }));
  emit();
  await page.locator("#messages").getByText(samples.at(-1)!, { exact: true }).waitFor();
  await reviewFrame("a", samples, "approved");
  await panel.getByText(samples.at(-1)!, { exact: true }).waitFor();
  const scroll = await page.evaluate(() => {
    const reviews = document.getElementById("chat-supervision-events")!;
    const messages = document.getElementById("messages-scroll")!;
    const form = document.getElementById("composer")!;
    const initialY = form.getBoundingClientRect().y;
    reviews.scrollTo({ top: 0, behavior: "instant" });
    messages.scrollTo({ top: 0, behavior: "instant" });
    reviews.scrollTo({ top: 90, behavior: "instant" });
    const messagesAfterReviewScroll = messages.scrollTop;
    messages.scrollTo({ top: 180, behavior: "instant" });
    return {
      review: reviews.scrollTop,
      messages: messages.scrollTop,
      messagesAfterReviewScroll,
      composerMoved: form.getBoundingClientRect().y - initialY,
      pageScrolled: window.scrollY,
    };
  });
  assert.deepEqual(
    scroll,
    { review: 90, messages: 180, messagesAfterReviewScroll: 0, composerMoved: 0, pageScrolled: 0 },
    "两栏应可独立滚动，输入框位置应保持稳定",
  );
  await page.locator('[data-session-id="b"]').click();
  await page.getByText("会话乙已恢复历史").waitFor();
  await reviewFrame("b", "核对乙的参数");
  await reviewFrame("a", "迟到的甲意见", "approved");
  await panel.getByText("核对乙的参数").waitFor();
  assert.equal(await panel.getByText(/迟到的甲意见|请使用严格大于/).count(), 0);
  await reviewFrame("b", "", "disconnect");
  await panel.getByText(/正在重连/).waitFor();
  assert(await panel.getByText("核对乙的参数").isVisible());
  await page.setViewportSize({ width: 390, height: 844 });
  state.sessions[1].status = "waiting_permission";
  state.sessions[1].permissions = [
    {
      requestId: "narrow-permission",
      toolCall: {
        title: "工作区操作待审批",
        kind: "Bash",
        rawInput: { command: "pwd", description: "核对目录" },
      },
      options: [{ optionId: "once", name: "批准一次", kind: "allow_once" }],
    },
  ];
  emit();
  await page.getByRole("button", { name: "批准一次" }).click({ trial: true });
  assert(
    await page.locator("#prompt").evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        rect.height > 0 &&
        rect.top >= 0 &&
        rect.bottom <= innerHeight &&
        el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
      );
    }),
    "窄屏输入区应在视口内且可点按",
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  assert(await toggle.isChecked());
  await toggle.uncheck();
  await page.getByRole("button", { name: "保存设置" }).click();
  await panel.waitFor({ state: "hidden" });
  const centers = await page.evaluate(() => {
    const form = document.getElementById("composer")!.getBoundingClientRect();
    const area = document.querySelector("main.center")!.getBoundingClientRect();
    return [form.x + form.width / 2, area.x + area.width / 2];
  });
  assert(
    Math.abs(centers[0] - centers[1]) < 2,
    `关闭监督后输入框与聊天区域应居中 (${centers.join(" / ")})`,
  );
  assert.deepEqual(saved, [true, false]);
  assert(await page.getByText("会话乙已恢复历史").isVisible());
}
