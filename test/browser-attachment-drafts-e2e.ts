import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalAgent } from "../src/entry.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

// 页面使用真实 HTTP / SSE。仅在逐图故障和回执乱序的场景替换解析响应。
const dataDir = await realpath(await mkdtemp(join(tmpdir(), "localagent-draft-files-")));
const app = await startLocalAgent({ port: 0, dataDir });
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(app.url);
  await page.locator("#new-chat:enabled").waitFor();

  for (const name of ["草稿乙", "草稿甲"]) {
    const cwd = join(dataDir, name);
    await mkdir(cwd);
    await page.locator("#add-workspace").click();
    await page.locator("#workspace-path").fill(cwd);
    await page.locator("#workspace-dialog").getByRole("button", { name: "添加工作区" }).click();
    await page.locator("#workspace-dialog").waitFor({state:"hidden"});
  }
  async function selectDraft(name: string) {
    await page.getByRole("button", {name:"在 " + name + " 新建会话",exact:true}).click();
    await page.waitForFunction(path => document.querySelector("#choose-workspace")?.getAttribute("title") === path, join(dataDir, name));
    await page.locator("#workspace-label").getByText(name, {exact:true}).waitFor();
    await page.locator("#new-chat:enabled").waitFor();
  }
  await selectDraft("草稿甲");
  const picker = page.locator("#attachment-input");
  const cards = page.locator("#draft-attachments");
  const attachmentSummary = page.locator("#draft-attachment-count");
  const prompt = page.locator("#prompt");
  const card = (name: string) => cards.locator(".attachment-card").filter({has:page.getByText(name, {exact:true})});
  const uploadText = (name: string, content: string) =>
    picker.setInputFiles({name, mimeType:"text/plain", buffer:Buffer.from(content)});
  await uploadText("context.md", "# 步骤\n核对版本 2.1.1");
  await card("context.md").getByText("文本已读取", {exact:true}).waitFor();
  assert.equal(await attachmentSummary.count(), 1);
  assert.equal(await attachmentSummary.innerText(), "已附加 1 个文件");
  await cards.getByRole("button", {name:"移除 context.md"}).click();
  assert.equal(await cards.locator(".attachment-card").count(),0);
  assert(await attachmentSummary.isHidden());

  await page.locator(".center").evaluate(el => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["实际拖入的正文"], "拖入.md", {type:"text/markdown"}));
    const init = {dataTransfer, bubbles:true, cancelable:true};
    el.dispatchEvent(new DragEvent("dragenter",init));
    el.dispatchEvent(new DragEvent("dragover",init));
    el.dispatchEvent(new DragEvent("drop",init));
  });
  await card("拖入.md").getByText("文本已读取").waitFor();
  await cards.getByRole("button", {name:"移除 拖入.md"}).click();

  await prompt.evaluate(async el => {
    const canvas = document.createElement("canvas");
    canvas.width = 520;
    canvas.height = 120;
    const graphics = canvas.getContext("2d")!;
    graphics.fillStyle = "white";
    graphics.fillRect(0,0,canvas.width,canvas.height);
    graphics.fillStyle = "black";
    graphics.font = "bold 58px Arial";
    graphics.fillText("TEST 128",25,82);
    const png = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("图片夹具创建失败")),"image/png"));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([png],"剪贴板.png",{type:"image/png"}));
    el.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  });
  await card("剪贴板.png").getByText("图片文字 1/1", {exact:false}).waitFor();
  await card("剪贴板.png").getByText("查看图片识别结果").click();
  await card("剪贴板.png").getByText("图片 · 已识别文字").click();
  await card("剪贴板.png").getByText("TEST 128", {exact:true}).waitFor();
  await cards.getByRole("button", {name:"移除 剪贴板.png"}).click();

  // 两份合法附件分别小于上限，合计超过 640 KiB。移除任一份后恢复可发送。
  for (const name of ["大甲.txt","大乙.txt"]) {
    await uploadText(name,"字".repeat(110 * 1024));
    await card(name).getByText("文本已读取").waitFor();
  }
  await page.locator("#attachment-size-error").waitFor();
  assert(await page.locator("#send").isDisabled());
  await cards.getByRole("button",{name:"移除 大甲.txt"}).click();
  await page.locator("#attachment-size-error").waitFor({state:"hidden"});
  assert(await page.locator("#send").isEnabled());
  await cards.getByRole("button",{name:"移除 大乙.txt"}).click();

  const parser = "**/api/attachments/read?**";
  const calls: Array<string | null> = [];
  await page.route(parser, async route => {
    const url = new URL(route.request().url());
    const imageId = url.searchParams.get("imageId");
    const name = url.searchParams.get("name");
    if (name === "prototype.docx") calls.push(imageId);
    const figure = {id:"figure-1",label:"图 1"};
    const data = imageId ? {image:{...figure,status:"ready",text:"筛选条件"}} : {
      name,kind:"word",text:name === "空占位.docx" ? "| [图 1] |" : "正文",tableCount:1,
      images:[{...figure,status:"failed",error:"未识别到文字"}],
    };
    await route.fulfill({json:data});
  });
  await picker.setInputFiles({name:"空占位.docx",mimeType:"application/octet-stream",buffer:Buffer.from("fixture")});
  await card("空占位.docx").getByText("图片文字 0/1", {exact:false}).waitFor();
  await prompt.fill("整理此需求");
  assert(await page.locator("#send").isDisabled());
  assert.equal(await card("空占位.docx").getByRole("checkbox").count(),0);
  await cards.getByRole("button",{name:"移除 空占位.docx"}).click();
  await picker.setInputFiles({name:"prototype.docx",mimeType:"application/octet-stream",buffer:Buffer.from("fixture")});
  await card("prototype.docx").getByText("图片文字 0/1", {exact:false}).waitFor();
  await prompt.fill("整理此需求");
  assert(await page.locator("#send").isDisabled());
  await cards.getByRole("checkbox").check();
  assert(await page.locator("#send").isEnabled());
  await cards.getByRole("button",{name:"重试 图 1"}).click();
  await card("prototype.docx").getByText("图片文字 1/1", {exact:false}).waitFor();
  assert.deepEqual(calls,[null,"figure-1"]);
  assert.equal(await cards.getByRole("checkbox").count(),0);
  await page.unroute(parser);

  const lateA = "后台读取.txt";
  const removed = "晚到.txt";
  const requests = new Map([lateA, removed].map(name => [name, {
    entered:Promise.withResolvers<void>(), release:Promise.withResolvers<void>(), finished:Promise.withResolvers<void>(),
  }]));
  await page.route(parser, async route => {
    const name = new URL(route.request().url()).searchParams.get("name")!;
    const pending = requests.get(name);
    if (!pending) return route.continue();
    pending.entered.resolve();
    await pending.release.promise;
    const body = {name,kind:"text",text:"迟到内容",images:[],tableCount:0};
    try { await route.fulfill({json:body}); } finally { pending.finished.resolve(); }
  });

  const readA = requests.get(lateA)!;
  await uploadText(lateA,"草稿甲的资料");
  await readA.entered.promise;
  await selectDraft("草稿乙");
  assert.equal(await prompt.inputValue(),"");
  assert.equal(await cards.locator(".attachment-card").count(),0);
  await prompt.fill("保留草稿乙的文字");
  await uploadText("乙.txt","草稿乙的资料");
  await card("乙.txt").getByText("文本已读取").waitFor();
  const lateResponse = page.waitForResponse(response =>
    new URL(response.url()).searchParams.get("name") === lateA);
  readA.release.resolve();
  assert.equal(await (await lateResponse).finished(),null);
  assert.equal(await cards.locator(".attachment-card").count(),1);
  assert.equal(await card("乙.txt").count(),1);
  assert.equal(await prompt.inputValue(),"保留草稿乙的文字");
  await selectDraft("草稿甲");
  await card(lateA).getByText("文本已读取").waitFor();
  assert.equal(await card("prototype.docx").count(),1);
  assert.equal(await cards.locator(".attachment-card").count(),2);
  assert.equal(await attachmentSummary.innerText(), "已附加 2 个文件");
  assert.equal(await prompt.inputValue(),"整理此需求");

  const readRemoved = requests.get(removed)!;
  await uploadText(removed,"应被移除");
  await readRemoved.entered.promise;
  const aborted = page.waitForEvent("requestfailed", {
    predicate: request => new URL(request.url()).searchParams.get("name") === removed,
  });
  await cards.getByRole("button",{name:"移除 "+removed}).click();
  readRemoved.release.resolve();
  await Promise.all([readRemoved.finished.promise,aborted]);
  await selectDraft("草稿乙");
  assert.equal(await card("乙.txt").count(),1);
  await selectDraft("草稿甲");
  assert.equal(await card(removed).count(),0);
  await cards.getByRole("button",{name:"移除 prototype.docx"}).click();
  await cards.getByRole("button",{name:"移除 "+lateA}).click();
  assert.equal(await cards.locator(".attachment-card").count(),0);
  assert.deepEqual(errors,[]);
  console.log("PASS 选择与拖入文件、粘贴图片 OCR、部分读取与逐图重试、跨工作区草稿与迟到回执、移除后回执");
} finally {
  await browser.close();
  await app.close();
  await rm(dataDir,{recursive:true,force:true});
}
