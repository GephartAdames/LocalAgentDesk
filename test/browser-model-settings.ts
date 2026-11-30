import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { FrontendState, LocalAgentBackend, FrontendProvider } from "../src/contract.js";

export async function verifyRuntimeSettings(
  page: Page,
  setSaveHandler: (handler: LocalAgentBackend["saveSettings"]) => void,
) {
  const runtimeRequests: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/chat-runtime")) runtimeRequests.push(request.method());
  });
  await page.locator("#settings-open").click();
  assert.equal(await page.getByRole("combobox", {name:"普通聊天引擎"}).count(), 0);
  let otherSettings: Record<string,unknown> | undefined;
  setSaveHandler(async (changes) => { otherSettings = changes; });
  await page.locator("#save-settings").click();
  await page.locator("#settings-dialog").waitFor({state:"hidden"});
  assert(otherSettings && !("next" in otherSettings) && !("chatRuntime" in otherSettings));
  assert.deepEqual(runtimeRequests, []);

}

export async function verifyModelForm(page: Page, configuredUrl: string) {
  await page.locator("#model-picker").click();
  const keyControl = page.locator("#clear-api-key");
  const baseUrl = page.locator("#setting-base-url");
  const protocol = page.locator("#setting-api-backend");
  const contextWindow = page.locator("#setting-context-window");
  assert(await keyControl.isVisible());
  assert.equal(await contextWindow.getAttribute("max"), "4000000");
  await baseUrl.fill("https://different.example.test/v1");
  assert(await keyControl.isHidden());
  await page.getByText("地址或协议已变更", { exact: false }).waitFor();
  await baseUrl.fill(`${configuredUrl}/`);
  assert(await keyControl.isVisible());
  await protocol.selectOption("anthropic_messages");
  assert(await keyControl.isHidden());
  await protocol.selectOption("chat_completions");
  assert(await keyControl.isVisible());
}


export async function verifyVisualModelSetting(
  page: Page, state: FrontendState, emit: () => void,
  setSaveHandler: (handler: LocalAgentBackend["saveSettings"]) => void,
) {
  const saved: string[] = [];
  const old = state.settings.modelProvider!;
  state.settings.modelProvider = { ...old, supportsImage: true };
  setSaveHandler(async (changes) => {
    if (changes.modelProvider) {
      const model = changes.modelProvider as FrontendProvider;
      assert(["enabled","disabled"].includes(model.imageInputMode!));
      assert.equal(model.model, old.model);
      assert.equal(model.baseUrl, old.baseUrl);
      assert.equal(changes.apiKey, undefined);
      saved.push(model.imageInputMode!);
      state.settings.modelProvider = {...model, supportsImage: model.imageInputMode === "enabled"};
    }
    emit();
  });
  const open = () => page.locator("#settings-open").click();
  const save = async () => {
    await page.locator("#save-settings").click();
    await page.locator("#settings-dialog").waitFor({state:"hidden"});
  };
  const reloaded = async () => {
    await page.reload();
    await page.getByText("会话甲已恢复历史").waitFor();
    await open();
  };
  const checkbox = page.getByRole("checkbox", {name:"多模态模型",exact:true});
  await reloaded();
  assert(await checkbox.isVisible(), "默认模型设置中应能直接看到多模态复选框");
  assert(await checkbox.isChecked(), "旧模型的有效图片能力为真");
  await save();
  assert.deepEqual(saved, [], "未编辑模型时保留旧配置与绑定");
  await open();
  await page.locator("#setting-model").fill("another-model");
  assert(!(await checkbox.isChecked()), "新模型需要单独确认图片能力");
  await page.locator("#setting-model").fill(old.model);
  assert(await checkbox.isChecked(), "还原所选模型后显示其保存的能力");
  await page.locator("#setting-base-url").fill("https://different.example.test/v1");
  assert(!(await checkbox.isChecked()), "另一服务不能继承发送原图的选择");
  await page.locator("#setting-base-url").fill(old.baseUrl);
  assert(await checkbox.isChecked());
  await page.locator("#setting-api-backend").selectOption("anthropic_messages");
  assert(!(await checkbox.isChecked()), "变更协议后须再次确认原图能力");
  await page.locator("#setting-api-backend").selectOption(old.apiBackend);
  assert(await checkbox.isChecked());
  await checkbox.uncheck();
  await save();
  assert.deepEqual(saved, ["disabled"]);
  await reloaded();
  assert(!(await checkbox.isChecked()));
  await checkbox.check();
  await page.getByRole("button", {name:"取消",exact:true}).click();
  await open();
  assert(!(await checkbox.isChecked()), "取消修改应保留上一次保存的值");
  await checkbox.check();
  await save();
  assert.deepEqual(saved, ["disabled", "enabled"]);
  await reloaded();
  assert(await checkbox.isChecked());
}
