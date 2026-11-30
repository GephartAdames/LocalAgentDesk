import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { startLocalAgent } from "../src/entry.js";
import type { QaRun, QaAgent } from "../src/qaLoopTypes.js";

const preflight = process.argv.includes("--candidate");
const entry: typeof startLocalAgent =
  preflight || process.argv.includes("--bundled")
    ? (
        await import(
          new URL(
            preflight ? "../dist/langgraph-candidate.mjs" : "../dist/entry-bundle.mjs",
            import.meta.url,
          ).href
        )
      ).startLocalAgent
    : startLocalAgent;
const dir = await mkdtemp(join(tmpdir(), "localagent-graph-app-"));
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+lmGQAAAAASUVORK5CYII=";
const stages: string[] = [];
let inspected = false;
const mark = "GRAPH_FIGURE_ARROW_X7";
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, "Bearer only-local-fixture");
    const wire = JSON.parse(body);
    assert.equal(wire.model, "local-multimodal");
    assert.equal(wire.tools, undefined);
    const content = wire.messages.at(-1).content;
    let result = "";
    if (Array.isArray(content)) {
      assert.equal(
        content.find((p: { type: string }) => p.type === "image_url").image_url.url,
        "data:image/png;base64," + png,
      );
      assert.match(content[0].text, /图 1/);
      result = mark;
      stages.push("figure");
    } else if (content.startsWith("[ROUTE]")) {
      result = JSON.stringify({ kind: "general", execute: false });
      stages.push("route");
    } else {
      assert.match(content, /\[TASK_EXECUTE\]/);
      assert(content.includes(mark));
      result = "交付 " + mark;
      stages.push("execute");
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, reason] of [
      [result.slice(0, 2), null],
      [result.slice(2), "stop"],
    ])
      res.write(
        "data: " +
          JSON.stringify({
            choices: [{ index: 0, delta: { content: part }, finish_reason: reason }],
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  } catch (error) {
    res.destroy(error as Error);
  }
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const address = server.address();
assert(address && typeof address !== "string");
const review: QaAgent = async ({ prompt }) => {
  assert(prompt.includes(mark));
  inspected = true;
  return JSON.stringify({ decision: "approve", reason: "已比对冻结的识读结果" });
};
let app: Awaited<ReturnType<typeof entry>> | undefined;
try {
  const doc = join(dir, "fixture.docx");
  await promisify(execFile)("python3", [
    "-c",
    [
      "import zipfile,sys,base64",
      "with zipfile.ZipFile(sys.argv[1],'w') as z:",
      ` z.writestr('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body><w:p><w:r><w:t>文档夹具</w:t></w:r></w:p><w:p><a:blip r:embed="r1"/></w:p></w:body></w:document>')`,
      ` z.writestr('word/_rels/document.xml.rels','<Relationships><Relationship Id="r1" Target="media/diagram.png"/></Relationships>')`,
      " z.writestr('word/media/diagram.png',base64.b64decode(sys.argv[2]))",
    ].join("\n"),
    doc,
    png,
  ]);
  const dataDir = join(dir, "profile");
  await mkdir(dataDir);
  await writeFile(
    join(dataDir, "chat-runtime.json"),
    JSON.stringify({ version: 1, next: "compatibility" }),
  );
  process.env.LOCAL_AGENT_CHAT_RUNTIME = "compatibility";
  app = await entry({ port: 0, dataDir, reviewTask: review });
  const json = async (path: string, body?: unknown) => {
    const r = await fetch(
      app!.url + path,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
    const v = await r.json();
    assert(r.ok, JSON.stringify(v));
    return v;
  };
  assert.equal((await json("/healthz")).backend, "langgraph");
  assert.equal((await json("/healthz")).runtimePolicy, "langgraph-only");
  {
    const ps = (await promisify(execFile)("ps", ["-axo", "ppid=,command="])).stdout;
    assert(
      !ps
        .split("\n")
        .some(
          (line) =>
            Number(line.trim().split(/\s+/)[0]) === process.pid &&
            /entry-desk\.js|zcode\.cjs app-server/.test(line),
        ),
    );
  }
  await json("/api/settings", {
    modelProvider: {
      baseUrl: "http://127.0.0.1:" + address.port + "/v1",
      model: "local-multimodal",
      imageInputMode: "enabled",
      apiBackend: "chat_completions",
    },
    apiKey: "only-local-fixture",
  });
  const form = new FormData();
  form.set("requestId", randomUUID());
  form.set("title", "读图");
  form.set("instruction", "概括这份文档及图示");
  form.set("document", new Blob([new Uint8Array(await readFile(doc))]), "说明.docx");
  const sent = await fetch(app.url + "/api/qa-loops", { method: "POST", body: form });
  assert.equal(sent.status, 201, await sent.clone().text());
  let row: QaRun = await sent.json();
  const limit = Date.now() + 30000;
  while (row.status === "running" && Date.now() < limit) {
    await delay(60);
    row = await json("/api/qa-loops/" + row.id);
  }
  assert.equal(row.status, "reviewed", row.error);
  assert.equal(row.executorRuntime, "langgraph");
  assert(row.deliverable?.includes(mark));
  assert(inspected);
  assert.deepEqual(stages, ["figure", "route", "execute"]);
  assert.deepEqual(await json("/api/chat-runtime"), { active: "langgraph", next: "langgraph" });
  const switching = await fetch(app.url + "/api/chat-runtime", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ next: "compatibility" }),
  });
  assert.equal(switching.status, 405);
  await app.close();
  app = await entry({ port: 0, dataDir, reviewTask: review });
  assert.equal((await json("/healthz")).backend, "langgraph");
  assert.equal((await json("/api/qa-loops/" + row.id)).deliverable, row.deliverable);
  console.log(
    "PASS · LangGraph 唯一入口与冷启动 · 旧偏好不可切换 · Word 原图字节比对 · 受控监督读取同版材料",
  );
} finally {
  await app?.close();
  server.closeAllConnections();
  await new Promise<void>((ok) => server.close(() => ok()));
  await rm(dir, { recursive: true, force: true });
}
