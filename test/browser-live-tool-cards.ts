import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { FrontendState } from "../src/contract.js";

export async function verifyLiveToolCards(page: Page, state: FrontendState, emit: () => void) {
  const bash = {
    toolCallId: "bash-fixture", title: "Bash", kind: "Bash", status: "pending",
    rawInput: { command: "ls -la", description: "列出工作区文件" }, content: "",
  };
  bash.content = JSON.stringify(bash.rawInput);
  const chat = state.sessions[0];
  state.settings.codexSupervisionEnabled = true;
  chat.tools = [bash];
  emit();
  const feed = page.locator("#execution-tools");
  const card = feed.locator("[data-tool-id=bash-fixture]");
  await card.getByText("ls -la", { exact: true }).waitFor();
  assert.equal(await card.getByText("输出", { exact: true }).count(), 0);
  await card.locator("summary").focus();
  const output = Array.from({length: 70}, (_, index) => "file-" + index).join("\n");
  bash.status = "in_progress";
  bash.content = output;
  emit();
  const result = card.locator("pre").filter({ hasText: "file-69" });
  await result.waitFor();
  assert(await result.evaluate(e => e.clientHeight <= 200 && e.scrollHeight > e.clientHeight));
  assert(await card.locator("summary").evaluate(e => e === document.activeElement));
  assert.equal(await card.getByText("ls -la", { exact: true }).count(), 1);
  await result.evaluate(e => { e.scrollTop = 72; });
  bash.content += "\nfile-70";
  emit();
  await card.getByText(/file-70/).waitFor();
  assert.equal(await result.evaluate(e => e.scrollTop), 72);
  await card.locator("summary").click();
  bash.status = "failed";
  bash.content = "访问失败：<img src=x onerror=alert(1)>";
  emit();
  await card.getByText("失败", { exact: true }).waitFor();
  assert.equal(await card.getAttribute("open"), null);
  await card.locator("summary").click();
  await card.getByText(bash.content, {exact:true}).waitFor();
  assert.equal(await card.locator("img").count(), 0);
  await card.getByText("错误", {exact:true}).waitFor();

  chat.tools.push({ toolCallId: "write-fixture", title: "Write", kind: "Write", status: "completed",
    rawInput: { file_path: "case.py", content: "return x > y" }, content: "已写入 case.py" });
  emit();
  const write = feed.locator("[data-tool-id=write-fixture]");
  for (const value of ["case.py", "return x > y", "已写入 case.py"])
    await write.getByText(value, {exact:true}).waitFor();
  chat.tools.push({toolCallId: "custom-fixture", title: "Other", status: "pending", rawInput: { mode: "verify" }});
  emit();
  await feed.locator("[data-tool-id=custom-fixture] pre").getByText(/"mode": "verify"/).waitFor();
  const same = {toolCallId: "echo-fixture", title: "Echo", status: "completed", rawInput: "plain value", content: "plain value"};
  chat.tools.push(same);
  emit();
  const echo = feed.locator("[data-tool-id=echo-fixture]");
  await echo.getByText("记录（同输入）", {exact:true}).waitFor();
  assert.equal(await echo.locator('[data-field="output"] pre').innerText(), same.content);

  chat.tools.push({toolCallId: "draft-edit", title: "Edit", kind: "Edit", status: "pending",
    rawInput: {file_path: "localagent-draft://fixture", edits: [
      {old_string: "旧公式", new_string: "新公式"}, {old_string: "旧例\n第二行", new_string: "新例"},
    ]}});
  emit();
  const patch = feed.locator('[data-tool-id="draft-edit"]');
  await patch.getByText("本次改动（2 处）", {exact:true}).waitFor();
  assert.equal(await patch.locator('[data-field="edits"] pre').textContent(),
    "- 旧公式\n+ 新公式\n\n- 旧例\n- 第二行\n+ 新例");
}
