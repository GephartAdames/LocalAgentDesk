import assert from "node:assert/strict";
import { ChildProcess, execFile } from "node:child_process";
import { mock } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { LocalAgentBackend } from "../src/contract.js";
import { ChatAttachmentAssets } from "../src/chatAttachmentAssets.js";
import { displayChatMessage, parseLocalAttachment, prepareChatMessage } from "../src/chatAttachments.js";
import { readQaRequirementDocument } from "../src/qaLoopDocument.js";
import { startFrontendServer } from "../src/http.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const dir = await mkdtemp(join(tmpdir(), "localagent-chat-files-e2e-"));
let lastText = "";
const backend = {
  subscribe: () => () => {},
  prompt: async (id: string, text: string) => {
    assert.equal(id, "test-session");
    lastText = text;
  },
} as unknown as LocalAgentBackend;
const server = await startFrontendServer({
  backend,
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
});
const browser = await launchBrowser(resolveBrowserExecutable(""));
const read = (name: string, data: Buffer, retry = "") =>
  fetch(
    server.url +
      "/api/attachments/read?" +
      new URLSearchParams({ name, ...(retry ? { imageId: retry } : {}) }),
    {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: new Uint8Array(data),
    },
  );
const send = (attachments: unknown, text = "整理用例") =>
  fetch(server.url + "/api/prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "test-session", text, attachments }),
  });
try {
  const p = await browser.newPage({ viewport: { width: 750, height: 180 } });
  await p.setContent('<div style="font: bold 48px sans-serif">省公司 查看面板  ZIP 128</div>');
  const image = await p.screenshot();
  const pdf = await p.pdf();
  const documentXml =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>材料开头</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>省级</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>可查看</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><a:blip r:embed="r1"/></w:p><w:p><a:blip r:embed="r2"/></w:p><w:p><w:r><w:t>材料结尾</w:t></w:r></w:p></w:body></w:document>';
  await writeFile(join(dir, "document.xml"), documentXml);
  await writeFile(join(dir, "image.png"), image);
  const xmlZip = [
    "import sys,pathlib,zipfile",
    "p=pathlib.Path(sys.argv[1])",
    "with zipfile.ZipFile(p/'test.docx','w') as f:",
    " f.write(p/'document.xml','word/document.xml')",
    ' f.writestr(\'word/_rels/document.xml.rels\',\'<Relationships><Relationship Id="r1" Target="media/image1.png"/><Relationship Id="r2" Target="media/image2.png"/></Relationships>\')',
    " f.write(p/'image.png','word/media/image1.png')",
    " f.writestr('word/media/image2.png',b'broken image')",
  ].join("\n");
  await promisify(execFile)("python3", ["-c", xmlZip, dir]);
  const docBytes = await readFile(join(dir, "test.docx"));
  const pixelFirst = await fetch(server.url + "/api/attachments/read?name=image.png&images=original", {
    method: "POST", headers: {"content-type":"application/octet-stream"}, body: new Uint8Array(image),
  });
  assert.equal(pixelFirst.status,200);
  const original = (await pixelFirst.json()).images[0];
  assert.equal(original.status,"original","视觉会话读取附件时应先保留原图，推迟本地 OCR");
  assert.equal(original.text,undefined);
  assert(original.assetRef);
  // 以实际的原图准备函数为入口，统计错误路径是否偷跑本机文字识别。
  const helper = fileURLToPath(new URL("../src/attachment-reader.py", import.meta.url));
  await promisify(execFile)("python3", ["-B", "-c", [
    "import pathlib,runpy,sys",
    "reader=runpy.run_path(sys.argv[1])['visual_reader']; root=pathlib.Path(sys.argv[2]); calls=[]",
    "reader.__globals__['image_result']=lambda path, fid, label: calls.append(fid) or dict(id=fid,label=label,status='ready',text='unexpected OCR')",
    "read=reader(root,True); source=root/'malformed.img'",
    "for i,data in enumerate([b'unknown', b'\\x89PNG\\r\\n\\x1a\\ninvalid']):",
    " source.write_bytes(data); assert read(source,'bad'+str(i),'坏图')['status']=='failed', calls",
    "source.write_bytes((root/'image.png').read_bytes()); f=source.open('ab'); f.truncate(17*1024*1024); f.close()",
    "for i in range(3): assert read(source,'large'+str(i),'大图')['status']=='original'",
    "assert read(source,'cumulative','预览总量超限')['status']=='failed'",
    "f=source.open('ab'); f.truncate(21*1024*1024); f.close()",
    "assert read(source,'over','单图超限')['status']=='failed'",
    "assert not calls,calls",
  ].join("\n"), helper, dir]);
  const classified = await readQaRequirementDocument("图文.docx",docBytes,undefined,async () => async (picture) => {
    assert.deepEqual(Buffer.from(picture.base64,"base64"),image);
    assert.match(picture.context,/材料开头/);
    assert.equal(picture.label,"图 1");
    return "箭头从左指向右，目标为 ZIP 128";
  });
  assert.match(classified,/图 1（模型读图）\n箭头从左指向右/);
  // 记录真实附件读取器启动参数，验证失败路径没有第二次 OCR 读取。
  const childPrototype = ChildProcess.prototype as unknown as {spawn(options: {args: string[]}): number};
  const spawns = mock.method(childPrototype, "spawn");
  try {
    const failed = await readQaRequirementDocument("图文.docx", docBytes, undefined, async () => async () => {
      throw new Error("synthetic service unavailable");
    });
    assert.match(failed, /图 1（模型读图请求失败）/);
    assert.match(classified, /图 2（原图无法读取/);
    const unreadable = await readQaRequirementDocument("图文.docx", docBytes, undefined, async () => async () => "IMAGE_UNREADABLE");
    assert.match(unreadable, /图 1（模型未能辨认）/);
    const unavailable = await readQaRequirementDocument("图文.docx", docBytes, undefined, async () => {
      throw new Error("fixture model binding unavailable");
    });
    assert.match(unavailable, /图 1（模型配置不可用）/);
    const overlong = await readQaRequirementDocument("图文.docx", docBytes, undefined, async () => async () => "过".repeat(64_001));
    assert.match(overlong, /图 1（模型读图结果过长）/);
    for (const row of [failed, unreadable, unavailable, overlong]) {
      assert.match(row, /材料开头[\s\S]*材料结尾/);
      assert.doesNotMatch(row, /128|OCR|过{100}/);
    }
    const readers = spawns.mock.calls.map(c => c.arguments[0].args).filter(x => x.some(arg => arg.endsWith("/attachment-reader.py")));
    assert.equal(readers.length, 4);
    assert(readers.every(args => args.includes("--prefer-original")));
  } finally {
    spawns.mock.restore();
  }
  const textOnly = await readQaRequirementDocument("图文.docx", docBytes, undefined, async () => undefined);
  assert.match(textOnly, /图 1（识别文字）[\s\S]*128/);
  console.log("PASS Word 视觉失败、未辨认、绑定失败、超限均只启动一次原图解析；纯文字对照通过本机 OCR 识别 ZIP 128");
  const wordRes = await read("验证材料.docx", docBytes);
  assert.equal(wordRes.status, 200);
  const word = await wordRes.json();
  assert.equal(word.kind, "word");
  assert.equal(word.tableCount, 1);
  assert.match(word.text, /材料开头[\s\S]*省级 \| 可查看[\s\S]*图 1[\s\S]*图 2[\s\S]*材料结尾/);
  assert.equal(word.images.length, 2);
  assert.match(word.images[0].text, /128/);
  assert.equal(word.images[0].status, "ready");
  assert.equal(word.images[0].assetBytes, image.byteLength);
  assert.equal(typeof word.images[0].assetRef, "string");
  assert.equal(word.images[1].status, "failed");
  assert.equal(word.images[1].assetRef, undefined);
  assert.ok(word.images[1].error);
  const retry = await (await read("验证材料.docx", docBytes, "figure-2")).json();
  assert.deepEqual(retry, { image: word.images[1] });
  assert.equal((await read("验证材料.docx", docBytes, "figure-3")).status, 422);
  const imageDoc = await (await read("截图.png", image)).json();
  assert.match(imageDoc.images[0].text, /128/);
  const pdfDoc = await (await read("文字.pdf", pdf)).json();
  assert.match(pdfDoc.text, /128/);
  assert.deepEqual(pdfDoc.images, []);
  await p.setContent('<img alt="" src="data:image/png;base64,' + image.toString("base64") + '">');
  const scannedPdf = await p.pdf();
  const scan = await (await read("扫描.pdf", scannedPdf)).json();
  assert.equal(scan.images.length, 1);
  assert.equal(scan.images[0].status, "ready", scan.images[0].error);
  assert.ok(scan.images[0].assetBytes > 0);
  assert.match(scan.images[0].text, /128/);
  const scanRetry = await (await read("扫描.pdf", scannedPdf, "page-1")).json();
  assert.deepEqual(scanRetry, { image: scan.images[0] });
  await p.setContent(
    '<p style="break-after:page">Native first page</p><img src="data:image/png;base64,' +
      image.toString("base64") +
      '">',
  );
  const mixedPdf = await p.pdf();
  const mixed = await (await read("混合页面.pdf", mixedPdf)).json();
  assert.match(mixed.text, /第 1 页\nNative first page/);
  assert(!mixed.text.includes("128"));
  assert.deepEqual(
    mixed.images.map((page: { id: string }) => page.id),
    ["page-2"],
  );
  assert.match(mixed.images[0].text, /128/);
  assert.equal((await read("混合页面.pdf", mixedPdf, "page-1")).status, 422);
  const selectedScan = await (await read("混合页面.pdf", mixedPdf, "page-2")).json();
  assert.deepEqual(selectedScan, { image: mixed.images[0] });
  const textDoc = await (await read("说明.md", Buffer.from("第一个规则"))).json();
  assert.equal(textDoc.text, "第一个规则");
  assert.equal((await read("../invalid.txt", image)).status, 400);
  assert.equal((await read("unsupported.bin", image)).status, 415);
  assert.equal((await read("broken.docx", image)).status, 422);
  assert.equal((await read("bad.txt", Buffer.from([255, 254, 1]))).status, 400);
  assert.equal((await read("oversize.txt", Buffer.alloc(20 * 1024 * 1024 + 1))).status, 413);
  assert.equal((await send([word])).status, 200);
  assert.match(lastText, /材料结尾/);
  assert.match(lastText, /128/);
  assert.match(lastText, /failed/);
  assert.deepEqual(displayChatMessage(lastText), {
    text: "整理用例",
    attachments: [{ name: "验证材料.docx", kind: "word" }],
  });
  assert.deepEqual(displayChatMessage(lastText + "篡改"), { text: lastText + "篡改" });
  assert.equal((await send([word], "")).status, 200);
  assert.equal(displayChatMessage(lastText).text, "请阅读《验证材料.docx》。");
  await p.setContent("<div></div>");
  const blankScan = await (await read("空扫描页.pdf", await p.pdf())).json();
  assert.equal(blankScan.text, "");
  assert.equal(blankScan.images[0].status, "failed");
  assert.ok(blankScan.images[0].assetRef, "无文字的可读扫描页须保留图像");
  assert.equal((await send([blankScan])).status, 400);
  const unreadable = await (await read("空截图.png", Buffer.from("broken"))).json();
  assert.equal(unreadable.images[0].assetRef, undefined);
  assert.equal((await send([unreadable])).status, 400);
  assert.equal((await send([{ ...word, name: "../改写" }])).status, 400);
  const assets = new ChatAttachmentAssets();
  try {
    const local = await parseLocalAttachment("图文.docx", [docBytes], "", undefined, assets);
    assert("text" in local && local.images?.length === 2);
    const prompt = prepareChatMessage("看图", [local], true, assets);
    assert.equal(prompt.images.length, 1);
    assert.equal(prompt.images[0].label, "图 1");
    assert.equal(prompt.images[0].mimeType, "image/png");
    assert.deepEqual(Buffer.from(prompt.images[0].base64, "base64"), image);
    assert.match(prompt.text, /"modelImageIndex":1/);
    assert.match(prompt.text, /标明无法辨认的内容，勿自行调用本机 OCR/);
    assert.equal(displayChatMessage(prompt.text).text, "看图");
    assert.doesNotMatch(prompt.text, /ZIP|128/, "已选择原图时不把同图 OCR 混入提示");
    assert.doesNotMatch(prompt.text, /assetRef|sourceId|base64/);
    assert.deepEqual(displayChatMessage(prompt.text).attachments, [{ name: "图文.docx", kind: "word" }]);
    const textOnly = prepareChatMessage("读字", [local], false, assets);
    assert.deepEqual(textOnly.images, []);
    assert.doesNotMatch(textOnly.text, /modelImageIndex|assetRef|sourceId|imageReading/);
    assert.match(textOnly.text, /128/);
    assert.throws(() => prepareChatMessage("看图", [{ ...local, sourceId: "0".repeat(64) }], true, assets), /不符/);
    assert.throws(() => prepareChatMessage("看图", Array(9).fill(local), true, assets), /最多发送 8 张/);
    const graph = await parseLocalAttachment("无字图.pdf", [await p.pdf()], "", undefined, assets);
    assert("text" in graph && graph.images?.[0]?.status === "failed");
    const visualOnly = prepareChatMessage("看布局", [graph], true, assets);
    assert.equal(visualOnly.images.length, 1);
    assert.equal(visualOnly.images[0].label, "第 1 页");
    assert.throws(() => prepareChatMessage("看布局", [graph], false, assets), /没有可发送/);
    assets.clear();
    assert.throws(() => prepareChatMessage("看图", [local], true, assets), /重新添加/);
  } finally {
    assets.clear();
  }
  const business = process.env.LOCAL_AGENT_ACCEPTANCE_DOCX;
  if (business) {
    const given = await readFile(business);
    const res = await read("需求.docx", given);
    assert.equal(res.status, 200);
    const m = await res.json();
    assert.equal(m.tableCount, 4);
    assert.equal(m.images.length, 4);
    assert.ok(
      m.images.every(
        (i: { status: string; text: string }) => i.status === "ready" && i.text.length > 100,
      ),
    );
    assert.match(m.text, /跨月/);
    assert.match(m.text, /角色配置/);
    console.log("真实 Word 本机读取", m.tableCount, "张表", m.images.length, "张图片文字识别成功");
  }
  // 可选的实机回归使用本机原件，附件及 OCR 全文均不写入仓库。
  const rewardDocument = process.env.LOCAL_AGENT_REWARD_OCR_DOCX;
  if (rewardDocument) {
    const bytes = await readFile(rewardDocument);
    const name = "OCR验收.docx";
    const response = await read(name, bytes);
    assert.equal(response.status, 200);
    const material = await response.json();
    assert.equal(material.tableCount, 4);
    assert.equal(material.images.length, 16);
    assert(material.images.every((figure: { status: string }) => figure.status === "ready"));
    assert(material.images.every((figure: { assetRef?: string; assetBytes?: number }) =>
      typeof figure.assetRef === "string" && (figure.assetBytes ?? 0) > 0));
    const figure = (index: number) => {
      const entry = material.images[index - 1];
      assert.equal(entry.id, "figure-" + index);
      return entry;
    };
    const lines = (value: string): string[] =>
      value.split(/\r?\n/).map((line) => line.replace(/\s/gu, ""));
    assert(lines(figure(2).text).includes("12月31日前领取每月限领1份"), "领取上限必须与原图一致");
    assert(lines(figure(3).text).includes("一键登录"), "弹窗缺少一键登录按钮");
    assert(lines(figure(3).text).includes("登录"), "弹窗缺少独立的登录按钮");
    assert(lines(figure(15).text).includes("本月已领取"), "首选 OCR 空结果后须保留按钮文字");
    for (const index of [3, 15]) {
      const expected = figure(index);
      const retryResponse = await read(name, bytes, expected.id);
      assert.equal(retryResponse.status, 200);
      assert.deepEqual(await retryResponse.json(), { image: expected });
    }
    // 原件内的同一图像作为独立附件重读，须得到同一份文字。
    const { stdout: loginImage } = await promisify(execFile)(
      "python3",
      [
        "-c",
        "import sys,zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read('word/media/image3.png'))",
        rewardDocument,
      ],
      { encoding: "buffer" },
    );
    const standalone = await read("登录素材.png", loginImage);
    assert.equal(standalone.status, 200);
    assert.equal((await standalone.json()).images[0].text, figure(3).text);
    assert.equal(figure(3).assetBytes, loginImage.byteLength);
    const requirement = await readQaRequirementDocument(name, bytes);
    for (const index of [2, 3, 15]) {
      const { label, text } = figure(index);
      assert(
        requirement.includes(label + "（识别文字）\n" + text),
        "任务文档缺少 " + label + " 的同源结果",
      );
    }
    console.log(
      "PASS 实机 OCR：16 张 Word 原图、限领数量、两个登录按钮、空结果回退、单图重读及任务文档读取",
    );
  }
  console.log(
    "PASS 附件入口：Word 文表与图顺序、局部失败和重试、图片文字和 PDF、格式/大小、发送内容和会话显示",
  );
} finally {
  await browser.close();
  await server.close();
  await rm(dir, { recursive: true, force: true });
}
