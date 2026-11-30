import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import { sessionContextReader } from "../src/localGraphSessionContext.js";

const dir = await realpath(await mkdtemp(join(tmpdir(), "localgraph-import-")));
try {
  const ws = join(dir, "workspace");
  await mkdir(ws);
  const id = "legacy-chat",
    providerId = "old-provider";
  const model = {
    kind: "custom",
    preset: "custom",
    model: "fixture",
    baseUrl: "http://127.0.0.1:1/v1",
    apiBackend: "chat_completions",
    contextWindow: 32768,
    supportsImage: true,
  };
  const binding = { id, cwd: ws, modelProviderId: providerId, modelProvider: model };
  const meta = {
    version: 1,
    clientId: "fixture",
    settings: {
      cwd: ws,
      modelProvider: model,
      modelProviderId: providerId,
      hasApiKey: true,
      theme: "dark",
      reaEnabled: false,
    },
    projects: [{ id: ws, name: "workspace", path: ws }],
    activeSessionId: id,
    bindings: {
      [id]: { ...binding, deletionRequested: true },
      deleted: { ...binding, id: "deleted", deletionRequested: true },
      pending: { ...binding, id: "pending" },
      interrupted: { ...binding, id: "interrupted" },
      failed: { ...binding, id: "failed" },
      draft: { ...binding, id: "draft" },
    },
  };
  await writeFile(join(dir, "frontend-settings.json"), JSON.stringify(meta));
  const oldDb = join(dir, ".zcode/cli/db/db.sqlite");
  await mkdir(join(dir, ".zcode/cli/db"), { recursive: true });
  await mkdir(join(dir, ".zcode/v2"), { recursive: true });
  const db = new DatabaseSync(oldDb);
  db.exec(
    "CREATE TABLE session(id TEXT,directory TEXT,title TEXT,time_deleted INTEGER);CREATE TABLE message(id TEXT,session_id TEXT,data TEXT,sequence INTEGER);CREATE TABLE part(id TEXT,session_id TEXT,message_id TEXT,data TEXT,sequence INTEGER);",
  );
  db.prepare("INSERT INTO session VALUES (?,?,?,NULL)").run(id, ws, "历史标题");
  db.exec("ALTER TABLE session ADD COLUMN last_outcome TEXT");
  const extra = db.prepare("INSERT INTO session VALUES (?,?,?,?,?)");
  extra.run("deleted", ws, "已删", 17, "completed");
  extra.run("pending", ws, "待确认工具", null, null);
  db.prepare("INSERT INTO message VALUES (?,?,?,0)").run(
    "mp",
    "pending",
    JSON.stringify({ role: "assistant" }),
  );
  db.prepare("INSERT INTO part VALUES (?,?,?,?,0)").run(
    "pp",
    "pending",
    "mp",
    JSON.stringify({ type: "tool", tool: "Write", state: { status: "running" } }),
  );
  extra.run("interrupted", ws, "已中止", null, "interrupted");
  extra.run("failed", ws, "已失败", null, "error");
  for (const [seq, role, text] of [
    [1, "user", "原提问"],
    [2, "assistant", "原答复"],
  ] as const) {
    db.prepare("INSERT INTO message VALUES (?,?,?,?)").run(
      "m" + seq,
      id,
      JSON.stringify({ role }),
      seq,
    );
    db.prepare("INSERT INTO part VALUES (?,?,?,?,0)").run(
      "p" + seq,
      id,
      "m" + seq,
      JSON.stringify({ type: "text", text }),
    );
  }
  const artifact = "tool-result-99d4e42b-7dc1-4480-a2fb-24a8286a5a2c";
  const uri = "zcode-artifact://" + id + "/" + artifact;
  const folder = join(dir, ".zcode", "cli", "artifacts", id);
  await mkdir(folder, { recursive: true });
  const encoded = Buffer.from("test image bytes").toString("base64");
  await writeFile(
    join(folder, "attachment-1-" + artifact + ".txt"),
    "data:image/png;base64," + encoded,
  );
  db.prepare("INSERT INTO part VALUES (?,?,?,?,1)").run(
    "p1-image",
    id,
    "m1",
    JSON.stringify({
      type: "file",
      mime: "image/png",
      url: uri,
      metadata: { artifactUri: uri, storageKind: "artifact" },
    }),
  );
  db.close();
  const oldBytes = await readFile(oldDb);
  const key = "test-secret";
  await writeFile(
    join(dir, ".zcode/v2/provider_config.json"),
    JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId,
              config: {
                access: { type: "api-key", apiKey: key },
                api: { baseUrl: model.baseUrl, type: "openai-chat-completions" },
                personalModelIds: [model.model],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [{ providerId, modelId: model.model, config: { enabled: true } }],
        },
      },
    }),
  );
  const oldProviders = await readFile(join(dir, ".zcode/v2/provider_config.json"));
  for (let i = 0; i < 2; i++) {
    const backend = await createLocalGraphBackend({ dataDir: dir });
    try {
      const state = backend.getState(),
        session = state.sessions.find((s) => s.id === id)!;
      assert.equal(state.activeSessionId, id);
      assert.equal(state.engine.status, "ready");
      assert.equal(state.sessions.find((s) => s.id === "failed")?.status, "error");
      assert.equal(state.sessions.find((s) => s.id === "interrupted")?.status, "cancelled");
      assert.equal(state.sessions.find((s) => s.id === "draft")?.status, "unavailable");
      assert(!state.sessions.some((s) => s.id === "deleted"), "旧库已确认删除的记录不应重新出现");
      assert.equal(state.sessions.length, 5);
      const pending = state.sessions.find((s) => s.id === "pending")!;
      assert.equal(pending.status, "unavailable");
      assert.equal(pending.tools[0]?.status, "interrupted");
      assert.match(pending.syncError ?? "", /请核对实际文件/);
      assert.equal(pending.permissions.length, 0);
      assert.equal(session.status, "idle");
      assert.equal(session.title, "历史标题");
      assert.deepEqual(
        session.messages.map((m) => m.text),
        ["原提问", "原答复"],
      );
      const transcript = [
        ...session.messages,
        { id: "new-turn", role: "user", text: "继续当前会话" },
      ];
      const lookup = sessionContextReader(id, transcript, "new-turn")!;
      const found = JSON.parse(
        await lookup(
          { query: "原提问", strategy: "handoff", sessionId: id },
          AbortSignal.timeout(2000),
        ),
      );
      assert.deepEqual(
        found.references.map((r: { messageId: string }) => r.messageId),
        ["m1", "m2"],
      );
      assert.equal(found.content, "原提问\n\n原答复");
      assert(!JSON.stringify(found).includes(encoded));
      assert.equal((await backend.resolveModel(id)).apiKey, key);
      assert.equal(session.modelProvider?.supportsImage, true);
      assert(!JSON.stringify(state).includes(key));
    } finally {
      await backend.dispose();
    }
  }
  const persisted = new DatabaseSync(join(dir, "localagent-graph.sqlite"), { readOnly: true });
  try {
    const row = persisted.prepare("SELECT history FROM graph_sessions WHERE id=?").get(id)!;
    assert.equal(JSON.parse(String(row.history)).context[0].images[0].base64, encoded);
  } finally {
    persisted.close();
  }
  assert.deepEqual(await readFile(oldDb), oldBytes);
  assert.deepEqual(await readFile(join(dir, ".zcode/v2/provider_config.json")), oldProviders);
  assert.equal(
    await readFile(join(folder, "attachment-1-" + artifact + ".txt"), "utf8"),
    "data:image/png;base64," + encoded,
  );
  assert.equal(await readFile(join(dir, "frontend-settings.json"), "utf8"), JSON.stringify(meta));
  // 旧版在两个引擎间切换过：一个会话只在旧入口创建，另一个已从原生入口删除。
  const graphIndex = join(dir, "frontend-langgraph.json");
  const firstGraphAt = (await stat(join(dir, "localagent-graph.sqlite"))).birthtimeMs;
  const native = await createLocalGraphBackend({ dataDir: dir });
  await native.deleteSession("failed", ws);
  await native.dispose();
  const existing = JSON.parse(await readFile(graphIndex, "utf8"));
  delete existing.legacyIndexReconciled;
  await writeFile(graphIndex, JSON.stringify(existing));
  const old = JSON.parse(await readFile(join(dir, "frontend-settings.json"), "utf8"));
  old.bindings.failed.createdAt = new Date(firstGraphAt - 86400000).toISOString();
  old.bindings.later = {
    ...binding,
    id: "later",
    createdAt: new Date(firstGraphAt + 1000).toISOString(),
  };
  await writeFile(join(dir, "frontend-settings.json"), JSON.stringify(old));
  const oldSource = new DatabaseSync(oldDb);
  oldSource
    .prepare("INSERT INTO session VALUES (?,?,?,?,?)")
    .run("later", ws, "旧入口后建的会话", null, null);
  oldSource.close();
  const frozenOld = await readFile(oldDb);
  const upgraded = await createLocalGraphBackend({ dataDir: dir });
  try {
    assert.equal(upgraded.getState().activeSessionId, id);
    assert.equal(
      upgraded.getState().sessions.find((item) => item.id === "later")?.title,
      "旧入口后建的会话",
    );
    assert(!upgraded.getState().sessions.some((item) => item.id === "failed"));
    assert.equal((await upgraded.resolveModel("later")).apiKey, key);
    await upgraded.deleteSession("later", ws);
  } finally {
    await upgraded.dispose();
  }
  const afterDelete = await createLocalGraphBackend({ dataDir: dir });
  try {
    assert(!afterDelete.getState().sessions.some((item) => ["later", "failed"].includes(item.id)));
    assert.deepEqual(await readFile(oldDb), frozenOld);
    assert.equal(
      await readFile(graphIndex + ".before-langgraph-only", "utf8"),
      JSON.stringify(existing),
    );
    assert.equal(await readFile(join(dir, "frontend-settings.json"), "utf8"), JSON.stringify(old));
  } finally {
    await afterDelete.dispose();
  }
  console.log(
    "PASS 旧模型与历史原 ID 导入、双索引一次性合并、两份原件保留、删除不复活、密钥隔离与图像能力",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}
