import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalGraphModel } from "../src/localGraphModel.js";
import { maxAttachmentBytes } from "../src/chatAttachments.js";
import { prepareGraphImage } from "../src/localGraphImages.js";
import { newGraphTurn, runLocalGraphTurn } from "../src/localGraphEngine.js";
import type {
  GraphMessage,
  GraphRunOptions,
  GraphToolCall,
  GraphTurnState,
} from "../src/localGraphTypes.js";

const root = await mkdtemp(join(tmpdir(), "localagent-graph-pixels-"));
const imagePath = join(root, "sample.png");
const textPath = join(root, "notes.txt");
const read = (file: string, id = file): GraphToolCall => ({
  name: "Read",
  id,
  args: { file_path: file },
});
try {
  // Large dark text on a light background provides a stable OCR control on macOS.
  execFileSync("/usr/bin/python3", [
    "-c",
    [
      "import sys",
      "from PIL import Image,ImageDraw,ImageFont",
      "im=Image.new('RGB',(780,130),'white')",
      "font=ImageFont.truetype('/System/Library/Fonts/Helvetica.ttc',64)",
      "ImageDraw.Draw(im).text((18,18),'READ IMAGE 5027',font=font,fill='black')",
      "im.save(sys.argv[1])",
    ].join("\n"),
    imagePath,
  ]);
  const png = await readFile(imagePath);
  await writeFile(textPath, "旁注");
  const snapshots: GraphMessage[][] = [];
  const visible: string[] = [];
  let calls = [read("sample.png"), read("notes.txt")];
  const options: GraphRunOptions = {
    workspace: root,
    signal: new AbortController().signal,
    supportsImage: true,
    modelLabel: "local-vision",
    model: async (req) => {
      snapshots.push(req.messages);
      return req.messages.some((m) => m.role === "assistant" && m.calls)
        ? { text: "观察完成", calls: [] }
        : { text: "", calls };
    },
    onTool: (e) => visible.push(JSON.stringify(e)),
    review: async (e) => {
      visible.push(JSON.stringify(e));
      return { decision: "allow", reason: "" };
    },
  };
  const start = (messages: GraphMessage[] = [{ role: "user", text: "读取工作区图片" }]) =>
    newGraphTurn(crypto.randomUUID(), messages);
  const approve = (s: GraphTurnState, o = options, choice = "allow") => {
    const saved = JSON.parse(JSON.stringify(s)) as GraphTurnState;
    return runLocalGraphTurn(saved, o, {
      requestId: saved.pending!.permission!.requestId,
      optionId: choice,
    });
  };
  const toolResult = (s: GraphTurnState, id = calls[0]!.id) =>
    s.messages.find((m) => m.callId === id)?.text ?? "";
  const images = (s: GraphTurnState) => s.messages.flatMap((m) => m.images ?? []);
  const wait = async () => {
    const s = await runLocalGraphTurn(start(), options);
    assert.equal(s.phase, "waiting", "视觉模型读取图片应先在工作台申请发送原图");
    assert.match(s.pending!.permission!.toolCall.title!, /发送原图/);
    assert.match(JSON.stringify(s.pending!.permission!.toolCall), /sample.png/);
    assert.match(JSON.stringify(s.pending!.permission!.toolCall), /local-vision/);
    assert.equal(images(s).length, 0);
    assert(!JSON.stringify(s).includes(png.toString("base64")));
    return s;
  };
  const first = await wait();
  assert.equal(snapshots.length, 1);
  const done = await approve(first);
  const wire = snapshots.at(-1)!;
  assert.deepEqual(
    wire.map((m) => m.role),
    ["user", "assistant", "tool", "tool", "user"],
  );
  assert.deepEqual(
    wire.filter((m) => m.role === "tool").map((m) => m.callId),
    ["sample.png", "notes.txt"],
  );
  assert.equal(wire.at(-1)!.internal, true);
  assert.deepEqual(Buffer.from(images(done)[0]!.base64, "base64"), png);
  assert.equal(images(done)[0]!.mimeType, "image/png");
  const providerWire: string[] = [];
  const unreadable = "无法辨认这张图中的文字。";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    providerWire.push(body);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        req.url?.endsWith("/messages")
          ? {
              type: "message",
              stop_reason: "end_turn",
              content: [{ type: "text", text: unreadable }],
            }
          : { choices: [{ message: { content: unreadable }, finish_reason: "stop" }] },
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert(address && typeof address !== "string");
    for (const protocol of ["chat_completions", "anthropic_messages"] as const) {
      const model = createLocalGraphModel(
        {
          kind: "test",
          preset: "test",
          model: "local-vision",
          baseUrl: "http://127.0.0.1:" + address.port + "/v1",
          contextWindow: 32000,
          supportsImage: true,
          apiBackend: protocol,
        },
        "",
      );
      const before = providerWire.length;
      const result = await runLocalGraphTurn(newGraphTurn("http-" + protocol, wire), {
        ...options, model, review: undefined,
      });
      assert.equal(result.phase, "done");
      assert.equal(result.messages.at(-1)?.text, unreadable);
      assert.equal(providerWire.length, before + 1, "无法辨认的模型答复直接结束回合");
      const body = JSON.parse(providerWire.at(-1)!);
      if (protocol === "chat_completions") {
        assert.deepEqual(
          body.messages.map((m: { role: string }) => m.role),
          ["user", "assistant", "tool", "tool", "user"],
        );
        assert.equal(
          body.messages.at(-1).content[1].image_url.url,
          "data:image/png;base64," + png.toString("base64"),
        );
      } else {
        const content = body.messages.at(-1).content;
        assert.deepEqual(
          content.map((b: { type: string }) => b.type),
          ["tool_result", "tool_result", "text", "image"],
        );
        assert.deepEqual(content.at(-1).source, {
          type: "base64",
          media_type: "image/png",
          data: png.toString("base64"),
        });
      }
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  const denied = await approve(await wait(), options, "deny");
  assert.equal(images(denied).length, 0);
  assert.match(toolResult(denied), /拒绝/);

  // Previously approved pixels still reach the model after a sibling tool was denied.
  calls = [read("sample.png", "first"), read("sample.png", "second")];
  const nextWait = await approve(await wait());
  assert.equal(nextWait.phase, "waiting");
  const partial = await approve(nextWait, options, "deny");
  assert.equal(images(partial).length, 1);
  assert.deepEqual(
    snapshots.at(-1)!.map((m) => m.role),
    ["user", "assistant", "tool", "tool", "user"],
  );
  assert.match(toolResult(partial, "second"), /拒绝/);
  assert(!visible.join("").includes(png.toString("base64")));

  calls = [read("sample.png")];
  const stale = await wait();
  await writeFile(imagePath, "变更后的文件");
  assert.match(toolResult(await approve(stale)), /变化|变更/);
  assert.equal(snapshots.at(-1)!.flatMap((m) => m.images ?? []).length, 0);
  await writeFile(imagePath, png);
  const switched = await approve(await wait(), { ...options, modelLabel: "another-model" });
  assert.equal(images(switched).length, 0);
  assert.match(toolResult(switched), /模型/);
  await symlink(imagePath, join(root, "alias.png"));
  for (const file of ["alias.png", "../outside.png", "missing.png"]) {
    calls = [read(file)];
    const s = await runLocalGraphTurn(start(), options);
    assert.equal(s.phase, "done");
    assert.equal(images(s).length, 0);
    assert.match(toolResult(s), /链接|工作区|不存在|ENOENT/);
  }
  const selected = { id: "manual", mimeType: "image/png", base64: png.toString("base64") };
  calls = [read("sample.png")];
  const capped = await runLocalGraphTurn(
    start([{ role: "user", text: "多图", images: Array(8).fill(selected) }]),
    options,
  );
  assert.equal(capped.phase, "done");
  assert.match(toolResult(capped), /8 张/);
  assert.equal(images(capped).length, 8);
  const overBytes = start([
    {
      role: "user",
      text: "材料",
      images: [
        {
          ...selected,
          base64: Buffer.alloc(maxAttachmentBytes - png.length + 1).toString("base64"),
        },
      ],
    },
  ]);
  await assert.rejects(prepareGraphImage("sample.png", overBytes, options), /20 MiB/);
  const withoutVision = await runLocalGraphTurn(start(), {
    ...options,
    supportsImage: false,
    modelLabel: "text",
  });
  assert.equal(withoutVision.phase, "done");
  assert.equal(images(withoutVision).length, 0);
  assert.match(toolResult(withoutVision), /OCR/);
  assert.match(toolResult(withoutVision), /5027/);
  await writeFile(imagePath, "非图像");
  const brokenOCR = await runLocalGraphTurn(start(), { ...options, supportsImage: false });
  assert.equal(images(brokenOCR).length, 0);
  assert.match(toolResult(brokenOCR), /未能|失败|无效|无法/);
  const badVisual = await runLocalGraphTurn(start(), options);
  const broken = badVisual.phase === "waiting" ? await approve(badVisual) : badVisual;
  assert.equal(images(broken).length, 0);
  assert.match(toolResult(broken), /原图格式不受支持/);
  console.log(
    "PASS 工作区图片 Read：两种 HTTP 协议核对原图字节、一次性说明与拒绝、序列化恢复、同组回执顺序、后续拒绝、路径与模型变更、越界和链接、数量上限、模型无法辨认直接结束、文字模型真实 OCR、坏图、监督零原图",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
