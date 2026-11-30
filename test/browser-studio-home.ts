import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { FrontendState } from "../src/contract.js";

export function draftHeading(page: Page) {
  return page.locator("#welcome").getByRole("heading", { name: "想做什么？", exact: true });
}

export function selectedSessionName(page: Page) {
  return page.locator('#sessions [data-session-id][aria-current="true"] .session-name');
}

export async function verifyStudioHome(page: Page) {
  const titlebar = page.locator(".app-titlebar");
  assert.match((await titlebar.innerText()).trim(), /^Local\s*Agent\s*Desk$/i);
  await page.locator("#new-chat").click();
  const heading = draftHeading(page);
  await heading.waitFor();
  const home = page.locator("#welcome");
  assert.equal((await home.innerText()).trim(), "想做什么？");
  assert.equal(await home.getByRole("button").count(), 0);
  assert(await page.locator("#toggle-details").isHidden());
  assert.equal(await selectedSessionName(page).count(), 0);
  assert.match((await titlebar.innerText()).trim(), /^Local\s*Agent\s*Desk$/i);

  const bounds = await home.boundingBox();
  const headline = await home.evaluate(element => {
    // 对齐整组标题（含相邻的应用图标）。
    const range = document.createRange();
    range.selectNodeContents(element);
    const { x, y, width, height } = range.getBoundingClientRect();
    return {x, y, width, height};
  });
  const composer = await page.locator("#composer").boundingBox();
  assert(bounds && headline.width > 0 && headline.height > 0 && composer);
  assert(composer.width <= 760);
  assert(Math.abs(composer.x + composer.width / 2 - bounds.x - bounds.width / 2) <= 1);
  assert(Math.abs(headline.x + headline.width / 2 - bounds.x - bounds.width / 2) <= 12);
  assert(Math.abs(headline.y + headline.height / 2 - bounds.y - bounds.height / 2) <= 12);
  assert(composer.y >= headline.y + headline.height);
  const sidebar = page.locator("#sidebar");
  assert.equal(await sidebar.locator('a[href="/collaboration.html"]').count(), 0);
  const [agent, loop] = await Promise.all([
    sidebar.getByRole("button", {name:"Agent 连接"}).boundingBox(),
    sidebar.getByRole("link", {name:"任务监管"}).boundingBox(),
  ]);
  assert(agent && loop);
  assert(Math.abs(agent.y - loop.y) < 2 && Math.abs(agent.width - loop.width) < 2);
  assert(agent.x + agent.width <= loop.x + 1);
  assert(agent.y > (await page.locator("#session-search").boundingBox())!.y);

  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST") writes.push(new URL(request.url()).pathname);
  });
  const prompt = page.locator("#prompt");
  const viewport = page.viewportSize()!;
  const emptyHeight = (await prompt.boundingBox())!.height;
  await prompt.fill("一\n二\n三");
  assert.equal((await prompt.boundingBox())!.height, emptyHeight);
  assert(await prompt.evaluate(el => el.scrollHeight === el.clientHeight));
  await prompt.fill("需求分析与测试用例".repeat(12));
  const wideHeight = (await prompt.boundingBox())!.height;
  await page.setViewportSize({width: 640, height: viewport.height});
  assert((await prompt.boundingBox())!.height > wideHeight);
  assert(await prompt.evaluate(el => el.scrollHeight === el.clientHeight));
  await page.setViewportSize(viewport);
  assert.equal((await prompt.boundingBox())!.height, wideHeight);
  await prompt.fill(Array(20).fill("长草稿").join("\n"));
  assert.equal((await prompt.boundingBox())!.height, 220);
  assert(await prompt.evaluate(el => el.scrollHeight > el.clientHeight));
  const original = "保留这一条手写验收要求。";
  await prompt.fill(original);
  assert.equal((await prompt.boundingBox())!.height, emptyHeight);
  const search = page.locator("#sidebar").getByRole("searchbox", {name:"搜索会话"});
  assert.equal(await page.getByRole("searchbox").count(), 1);
  assert.equal(await page.getByRole("button", {name:/搜索.*会话/}).count(), 0);
  await page.keyboard.press("Control+k");
  assert(await search.evaluate(el => el === document.activeElement));
  await search.fill("会话乙");
  await page.locator('#sessions [data-session-id="b"]').waitFor();
  assert.equal(await page.locator('#sessions [data-session-id="a"]').count(), 0);
  await search.fill("");
  await page.getByRole("button", {name:"模型配置", exact:true}).click();
  await page.locator("#settings-dialog[open]").waitFor();
  assert(await page.locator("#setting-model").evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");

  await page.locator("#collapse-sidebar").click();
  await sidebar.waitFor({state:"hidden"});
  await heading.waitFor();
  await page.locator("#expand-sidebar").click();
  await sidebar.waitFor();
  assert.equal(await prompt.inputValue(), original);
  assert.deepEqual(writes, []);
}

export async function verifyExecutionDetails(page: Page, state: FrontendState, emit: () => void) {
  state.sessions[0].tools = [{
    toolCallId: "read-fixture", title: "读取任务文档", status: "completed", content: "规则版本 2.1.1",
  }];
  emit();
  const opener = page.locator("#toggle-details");
  const details = page.locator("#details");
  await opener.click();
  await details.waitFor();
  assert.equal(await opener.getAttribute("aria-expanded"), "true");
  const tool = details.locator('[data-tool-id="read-fixture"]');
  await tool.getByText("读取任务文档", {exact:true}).click();
  await tool.getByText("已完成", {exact:true}).waitFor();
  await tool.locator("pre").getByText("规则版本 2.1.1").waitFor();
  await details.getByRole("tab", {name:"工作区"}).click();
  await details.locator("code").getByText("/tmp/local-agent-browser-fixture", {exact:true}).waitFor();
  await page.locator("#close-details").click();
  await details.waitFor({state:"hidden"});
  assert.equal(await opener.getAttribute("aria-expanded"), "false");
}
