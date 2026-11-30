import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import type { FrontendState } from "../src/contract.js";

export async function verifyAttachmentVision(page: Page, state: FrontendState, emit: () => void) {
  const provider = state.settings.modelProvider;
  assert(provider);
  const chat = state.sessions[0];
  const vision = { ...provider, model: "fixture-vision", supportsImage: true };
  state.settings.modelProvider = vision;
  emit();
  const images = Array.from({ length: 9 }, (_, index) => ({
    id: `figure-${index + 1}`, label: `图 ${index + 1}`, status: "ready", text: "共同文字",
    assetRef: crypto.randomUUID(), assetBytes: 1024,
  }));
  await page.route("**/api/attachments/read?**", route => {
    const name = new URL(route.request().url()).searchParams.get("name");
    const material = name === "箭头.png"
      ? { kind: "image", text: "", images: [{ ...images[0], text: undefined, label: "图片", status: "failed", error: "未识别到文字" }] }
      : { kind: "word", text: "正文", images };
    return route.fulfill({ json: { ...material, name, tableCount: 0 } });
  });
  const upload = (name: string) => page.locator("#attachment-input").setInputFiles({
    name, mimeType: "application/octet-stream", buffer: Buffer.from("fixture"),
  });
  const cards = page.locator("#draft-attachments");
  await upload("流程.docx");
  await cards.getByText("本次仅读取文字", { exact: false }).waitFor();
  assert.equal(await cards.locator('input[type="checkbox"]').count(), 0);
  chat.modelProvider = vision;
  chat.modelProviderId = "bound-vision";
  emit();
  await cards.getByText(/将发送原图.*图 8/).waitFor();
  await cards.locator("summary").first().click();
  const box = (index: number) => cards.getByRole("checkbox", { name: "发送图 " + index + "原图", exact: true });
  assert(await box(9).isDisabled());
  await box(1).uncheck();
  await box(9).check();
  for (const index of [2,3,4,5,6,7,8]) await box(index).uncheck();
  await page.route("**/api/prompt", route => route.fulfill({ json: { ok: true } }));
  const request = page.waitForRequest("**/api/prompt");
  await page.locator("#send").click();
  const sent = (await request).postDataJSON();
  assert.equal(sent.expectedProviderId, "bound-vision");
  assert.equal(sent.expectedModelId, "fixture-vision");
  assert.deepEqual(sent.attachments[0].images.flatMap((item: { assetRef?: string }) => item.assetRef ? [item.assetRef] : []), [images[8].assetRef]);
  await cards.waitFor({ state: "hidden" });
  await upload("箭头.png");
  await cards.getByText(/将发送原图.*图片/).waitFor();
  assert(await page.locator("#send").isEnabled());
  chat.modelProvider = provider;
  emit();
  await cards.getByText("本次仅读取文字", { exact: false }).waitFor();
  assert(await page.locator("#send").isDisabled());
  await cards.getByRole("button", { name: "移除 箭头.png" }).click();
  await upload("流程.docx");
  await cards.getByText("本次仅读取文字", { exact: false }).waitFor();
  const textOnlyRequest = page.waitForRequest("**/api/prompt");
  await page.locator("#send").click();
  const textOnly = (await textOnlyRequest).postDataJSON();
  assert(!("expectedProviderId" in textOnly));
  assert(textOnly.attachments[0].images.every((item: object) => !("assetRef" in item) && !("assetBytes" in item)));
  await cards.waitFor({ state: "hidden" });
  chat.modelProvider = vision;
  for (const image of images) image.assetBytes = 11 * 1024 * 1024;
  emit();
  await upload("流程.docx");
  await cards.getByText(/将发送原图.*已选 1\/9/).waitFor();
  await cards.locator("summary").first().click();
  assert(await box(2).isDisabled());
  await box(1).uncheck();
  assert(await box(2).isEnabled());
  await cards.getByRole("button", { name: "移除 流程.docx" }).click();

  const overflowReads: string[] = [];
  const damagedReads: Array<string | null> = [];
  await page.route("**/api/attachments/read?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const name = params.get("name"), id = params.get("imageId");
    if (name === "损坏原图.png") {
      damagedReads.push(params.get("images"));
      const failed = { id: "figure-1", label: "图片", status: "failed", error: "无法解码原图" };
      return route.fulfill({ json: id ? { image: failed } : { name, kind: "image", text: "", tableCount: 0, images: [failed] } });
    }
    if (name !== "九张原图.docx") return route.fallback();
    if (id) {
      overflowReads.push(id);
      return route.fulfill({ json: {image:{...images[8], status:"ready", text:"未经选择的 OCR"}} });
    }
    return route.fulfill({ json: {name,kind:"word",text:"正文",tableCount:0,images:images.map(({text:_,...img})=>({...img,status:"original",assetBytes:32}))} });
  });
  await upload("损坏原图.png");
  const retry = cards.getByRole("button", {name:"重试 图片"});
  await retry.click();
  await retry.waitFor();
  assert.deepEqual(damagedReads, ["original","original"], "重试坏原图也须走原图读取");
  assert(await page.locator("#send").isDisabled());
  await cards.getByRole("button",{name:"移除 损坏原图.png"}).click();
  await upload("九张原图.docx");
  await cards.getByText(/将发送原图.*已选 8\/9/).waitFor();
  const omit = cards.getByRole("checkbox", {name:"仅发送已读取的内容"});
  await omit.check();
  const limitedRequest = page.waitForRequest("**/api/prompt");
  await page.locator("#send").click();
  const limited = (await limitedRequest).postDataJSON().attachments[0].images;
  assert.equal(limited.filter((row:{assetRef?:string})=>row.assetRef).length,8);
  assert.equal(limited[8].assetRef,undefined);
  assert.equal(limited[8].status,"failed");
  assert.match(limited[8].error,/原图未选/);
  assert.deepEqual(overflowReads,[],"超出限额的原图应保持未发送，不自动补 OCR");
  await cards.waitFor({state:"hidden"});

  let primaryReads = 0, textReads = 0;
  const pixel = { id: "figure-1", label: "图片", assetRef: crypto.randomUUID(), assetBytes: 4096 };
  await page.route("**/api/attachments/read?**", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("name") !== "模型优先.png") return route.fallback();
    if (params.get("imageId")) {
      assert.equal(params.get("images"), null);
      textReads++;
      return route.fulfill({json:{image:{...pixel,status:"ready",text:"本地回退文字"}}});
    }
    assert.equal(params.get("images"),"original");
    primaryReads++;
    return route.fulfill({json:{name:"模型优先.png",kind:"image",text:"",tableCount:0,images:[{...pixel,status:"original"}]}});
  });
  await upload("模型优先.png");
  await cards.getByText(/将发送原图.*图片/).waitFor();
  assert.equal(primaryReads,1);
  assert.equal(textReads,0);
  await cards.locator("summary").first().click();
  const original = cards.getByRole("checkbox", {name:"发送图片原图",exact:true});
  await original.uncheck();
  await cards.getByText("图片 · 已识别文字").waitFor();
  assert.equal(textReads,1);
  assert.equal(await original.isChecked(),false,"OCR 回执不能擅自重新勾选原图");
  const fallbackSending = page.waitForRequest("**/api/prompt");
  await page.locator("#send").click();
  const textFallback = (await fallbackSending).postDataJSON();
  assert.equal(textFallback.attachments[0].images[0].text,"本地回退文字");
  assert.equal(textFallback.attachments[0].images[0].assetRef,undefined);
  await cards.waitFor({state:"hidden"});
  await upload("模型优先.png");
  await cards.getByText(/将发送原图.*图片/).waitFor();
  chat.modelProvider = provider;
  emit();
  await cards.getByText("图片文字 1/1",{exact:true}).waitFor();
  assert.equal(textReads,2,"切换纯文字模型应自动补当前图的 OCR");
  await cards.getByRole("button", {name:"移除 模型优先.png"}).click();
  chat.modelProvider = vision;
  emit();
  await page.locator("#model-picker-label").filter({hasText:"fixture-vision"}).waitFor();
  const chooser = page.waitForEvent("filechooser");
  await page.locator("#attach-files").click();
  const openPicker = await chooser;
  state.activeSessionId = state.sessions[1].id;
  emit();
  await page.getByText("会话乙已恢复历史").waitFor();
  const oldDraftRead = page.waitForRequest(req => req.url().includes("/api/attachments/read?"));
  await openPicker.setFiles({name:"模型优先.png",mimeType:"image/png",buffer:Buffer.from("fixture")});
  assert.equal(new URL((await oldDraftRead).url()).searchParams.get("images"),"original","切到文字会话不能改变已打开选择器的原图意图");

}
