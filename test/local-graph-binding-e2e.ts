import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import type { FrontendSession } from "../src/contract.js";

const dir = await realpath(await mkdtemp(join(tmpdir(), "graph-vision-binding-")));
const ws = join(dir, "work");
await mkdir(ws);
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+hP1sAAAAASUVORK5CYII=";
const image = { id: "figure-1", mimeType: "image/png", base64: png };
const imageFile = join(ws, "figure.png");
const output = join(ws, "result.txt");
await writeFile(imageFile, Buffer.from(png, "base64"));
interface WireMessage {
  role: string;
  content: string | Array<{ type: string; image_url?: { url: string } }>;
}
const requests: Array<{ model: string; messages: WireMessage[] }> = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  const input = JSON.parse(body) as (typeof requests)[number];
  requests.push(input);
  const prompt = input.messages.at(-1)?.content;
  const read = prompt === "请读工作区图像";
  const write = prompt === "请写结果";
  const call = read || write;
  const message = call
    ? {
        content: "",
        tool_calls: [
          {
            id: read ? "read-figure" : "write-output",
            type: "function",
            function: {
              name: read ? "Read" : "Write",
              arguments: JSON.stringify(
                read ? { file_path: imageFile } : { file_path: output, content: "done" },
              ),
            },
          },
        ],
      }
    : { content: "本轮完成" };
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      choices: [{ index: 0, finish_reason: call ? "tool_calls" : "stop", message }],
    }),
  );
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const address = server.address();
assert(address && typeof address !== "string");
const options = { dataDir: dir, defaultWorkspace: ws };
const endpoint = "http://127.0.0.1:" + address.port + "/v1";
const dbpath = join(dir, "localagent-graph.sqlite");
let backend = await createLocalGraphBackend(options);
async function configure(vision: boolean) {
  await backend.saveSettings({
    modelProvider: {
      baseUrl: endpoint,
      apiBackend: "chat_completions",
      model: vision ? "visual" : "text",
      contextWindow: 32768,
      imageInputMode: vision ? "enabled" : "disabled",
    },
  });
  return backend.getState().settings.modelProviderId!;
}
async function until(id: string, status: string): Promise<FrontendSession> {
  for (let i = 0; i < 250; i++) {
    const s = backend.getState().sessions.find((x) => x.id === id)!;
    if (s.status === status) return s;
    if (s.status === "error") throw Error(s.messages.at(-1)?.text || "graph failed");
    await delay(15);
  }
  throw Error("会话没有进入 " + status);
}
function images(i: number) {
  return requests[i].messages.flatMap((m) =>
    Array.isArray(m.content)
      ? m.content.filter((p) => p.type === "image_url").map((p) => p.image_url!.url)
      : [],
  );
}
const conflict = (err: unknown) => (err as { status?: number }).status === 409;
try {
  const visualId = await configure(true);
  const s = await backend.createSession();
  await backend.prompt(s.id, "记住这张图", {
    expectedProviderId: visualId,
    expectedModelId: "visual",
    images: [image],
  });
  await until(s.id, "idle");
  assert.deepEqual(images(0), ["data:image/png;base64," + png]);
  const textId = await configure(false);
  await backend.organization.useDefaultModel(s.id, ws, visualId, textId);
  await backend.prompt(s.id, "纯文字追问");
  await until(s.id, "idle");
  assert.equal(requests[1].model, "text");
  assert.deepEqual(images(1), []);
  assert(requests[1].messages.some((m) => m.content === "记住这张图"));
  await assert.rejects(
    backend.prompt(s.id, "明确选择了图片", {
      expectedProviderId: textId,
      expectedModelId: "text",
      images: [image],
    }),
    conflict,
  );
  assert.equal(requests.length, 2);
  const db = new DatabaseSync(dbpath, { readOnly: true });
  try {
    const record = db.prepare("SELECT history FROM graph_sessions WHERE id=?").get(s.id)!;
    assert.deepEqual(JSON.parse(String(record.history)).context[0].images, [image]);
  } finally {
    db.close();
  }
  const visualAgain = await configure(true);
  await backend.organization.useDefaultModel(s.id, ws, textId, visualAgain);
  await backend.prompt(s.id, "再看这张图");
  const history = await until(s.id, "idle");
  assert.deepEqual(images(2), images(0));
  assert(history.messages.some((m) => m.text === "记住这张图"));
  console.log(
    "PASS 图像→纯文字→图像切换，逐请求查像素，旧图保留，纯文字模型收到当轮选图则零请求拒绝",
  );

  await backend.prompt(s.id, "请写结果");
  const pending = (await until(s.id, "waiting_permission")).permissions[0].requestId;
  const before = requests.length;
  await backend.dispose();
  const damaged = new DatabaseSync(dbpath);
  try {
    damaged
      .prepare(
        "UPDATE graph_providers SET record=json_set(record,'$.provider.supportsImage',json('false')) WHERE id=?",
      )
      .run(visualAgain);
  } finally {
    damaged.close();
  }
  backend = await createLocalGraphBackend(options);
  await assert.rejects(backend.resolvePermission(pending, "allow"), conflict);
  assert.equal((await until(s.id, "waiting_permission")).permissions[0].requestId, pending);
  assert.equal(requests.length, before);
  await assert.rejects(access(output), { code: "ENOENT" });
  await backend.cancel(s.id);
  await until(s.id, "cancelled");
  console.log("PASS 冷启动后同一模型能力发生变化，旧审批 409，编号保留、零模型请求、零写盘操作");

  // 新建视觉配置后用全新会话验证 Read，排除第一张聊天图片碰巧出现在历史中的假阳性。
  await configure(false);
  await configure(true);
  const read = await backend.createSession();
  const start = requests.length;
  await backend.prompt(read.id, "请读工作区图像");
  const wait = await until(read.id, "waiting_permission");
  const { requestId, toolCall } = wait.permissions[0];
  assert.match(toolCall.title!, /发送原图/);
  assert.equal((toolCall.rawInput as { model: string }).model, "visual");
  assert.equal(requests.length, start + 1);
  assert.deepEqual(images(start), []);
  await backend.dispose();
  backend = await createLocalGraphBackend(options);
  assert.equal((await until(read.id, "waiting_permission")).permissions[0].requestId, requestId);
  await backend.resolvePermission(requestId, "allow");
  await until(read.id, "idle");
  assert.deepEqual(images(start + 1), ["data:image/png;base64," + png]);
  assert.equal((await readFile(imageFile)).toString("base64"), png);
  console.log("PASS 工作区 Read 在用户确认后将原始 PNG 字节送达当前会话视觉模型");
} finally {
  await backend.dispose();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
}
