import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalGraphBackend } from "../src/localGraphBackend.js";
import type { FrontendSession } from "../src/contract.js";

if (process.argv[2] === "--worker") {
  const [, , , dataDir, defaultWorkspace, baseUrl] = process.argv;
  const backend = await createLocalGraphBackend({
    dataDir: dataDir!,
    defaultWorkspace: defaultWorkspace!,
  });
  await backend.saveSettings({
    modelProvider: {
      model: "crash-fixture",
      baseUrl,
      contextWindow: 32768,
      apiBackend: "chat_completions",
    },
    apiKey: "fixture",
  });
  const session = await backend.createSession();
  backend.subscribe((state) => {
    const current = state.sessions.find((s) => s.id === session.id);
    if (current?.tools.some((t) => t.kind === "Read" && t.status === "completed"))
      process.send!(current);
  });
  await backend.prompt(session.id, "委派只读查询");
} else {
  const fixture = await mkdtemp(join(tmpdir(), "localagent-crash-tools-"));
  const dataDir = join(fixture, "data"),
    defaultWorkspace = join(fixture, "work");
  await mkdir(defaultWorkspace);
  const canary = randomUUID();
  await writeFile(join(defaultWorkspace, "inventory.txt"), canary);
  let requests = 0;
  const provider = createServer(async (req, res) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const writeProbe = body.messages.some(
      (m: { content: unknown }) => m.content === "审批恢复检查",
    );
    if (writeProbe && body.messages.at(-1).role === "tool") {
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            choices: [{ index: 0, finish_reason: "stop", message: { content: "已结束" } }],
          }),
        );
      return;
    }
    const parent = body.tools.some(
      (t: { function: { name: string } }) => t.function.name === "Agent",
    );
    if (!parent && body.messages.some((m: { role: string }) => m.role === "tool")) return;
    const call = writeProbe
      ? { name: "Write", args: { file_path: "never.txt", content: "denied" } }
      : parent
        ? { name: "Agent", args: { subagent_type: "Explore", prompt: "核对 inventory.txt" } }
        : { name: "Read", args: { file_path: "inventory.txt" } };
    const message = {
      content: "",
      tool_calls: [
        {
          id: randomUUID(),
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        },
      ],
    };
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ choices: [{ index: 0, finish_reason: "tool_calls", message }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const addr = provider.address();
  assert(addr && typeof addr !== "string");
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      process.argv[1]!,
      "--worker",
      dataDir,
      defaultWorkspace,
      "http://127.0.0.1:" + addr.port,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const exited = once(child, "exit");
  let restored: Awaited<ReturnType<typeof createLocalGraphBackend>> | undefined;
  try {
    const [visible] = (await once(child, "message", { signal: AbortSignal.timeout(10000) })) as [
      FrontendSession,
    ];
    const read = visible.tools.find((t) => t.kind === "Read" && t.status === "completed");
    assert(read && read.content === canary);
    child.kill("SIGKILL");
    await exited;
    const beforeRecovery = requests;
    restored = await createLocalGraphBackend({ dataDir, defaultWorkspace });
    const session = restored.getState().sessions.find((s) => s.id === visible.id)!;
    assert.equal(session.status, "cancelled");
    assert.deepEqual(
      session.tools.find((t) => t.toolCallId === read.toolCallId),
      read,
      "工作台可见的真实子回执必须已经落盘",
    );
    assert.equal(session.tools.find((t) => t.kind === "Agent")?.status, "interrupted");
    assert(!session.tools.some((t) => t.status === "pending" || t.status === "in_progress"));
    assert.equal(session.permissions.length, 0);
    assert.equal(requests, beforeRecovery, "恢复不能重放委派");
    const fresh = await restored.createSession();
    const observer = new DatabaseSync(join(dataDir, "localagent-graph.sqlite"), { readOnly: true });
    let recordedPhase: string | undefined;
    const unsubscribe = restored.subscribe((state) => {
      const s = state.sessions.find((row) => row.id === fresh.id);
      if (recordedPhase || !s?.tools.some((t) => t.kind === "Write" && t.status === "failed"))
        return;
      const row = observer.prepare("SELECT history FROM graph_sessions WHERE id=?").get(fresh.id)!;
      recordedPhase = JSON.parse(String(row.history)).turn?.phase ?? "finished";
    });
    try {
      await restored.prompt(fresh.id, "审批恢复检查");
      const current = () => restored!.getState().sessions.find((s) => s.id === fresh.id)!;
      for (let i = 0; i < 250 && !current().permissions.length; i++) await delay(10);
      await restored.resolvePermission(current().permissions[0]!.requestId, "deny");
      for (let i = 0; i < 250 && !recordedPhase; i++) await delay(10);
      assert(recordedPhase);
      assert.notEqual(
        recordedPhase,
        "waiting",
        "已消费的拒绝审批不可被保存工具结果的动作重新放回持久状态",
      );
    } finally {
      unsubscribe();
      observer.close();
    }
    console.log(
      "PASS SIGKILL after visible child read: recovered exact child receipt, interrupted parent, no replays or stale approvals",
    );
  } finally {
    if (child.exitCode === null && !child.signalCode) {
      child.kill("SIGKILL");
      await exited;
    }
    await restored?.dispose();
    provider.closeAllConnections();
    await new Promise<void>((ok) => provider.close(() => ok()));
    await rm(fixture, { recursive: true, force: true });
  }
}
