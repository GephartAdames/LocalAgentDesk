import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentRegistry } from "../src/agentRegistry.js";
import { createAgentsHttpHandler } from "../src/agentsHttp.js";

const dataDir = await mkdtemp(join(tmpdir(), "local-agent-codex-e2e-"));
const codexSessionsRoot = join(dataDir, "sessions");
const options = { dataDir, codexSessionsRoot };
const legacyId = randomUUID();
const oldBytes = JSON.stringify({version:1,profiles:[{agentId:legacyId,adapterId:"zcode-desktop",name:"历史执行者"}]});
const oldPath = join(dataDir, "agent-registry.json");
await writeFile(oldPath, oldBytes);
let routes = createAgentsHttpHandler(createAgentRegistry(options));
const server = createServer((req, res) => {
  void routes.handle(req, res, req.url ?? "/").then((handled) => {
    if (!handled) res.writeHead(404).end();
  });
});

try {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/agents`;
  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    return { status: res.status, data: await res.json() };
  };
  const desktopThreadId = randomUUID();
  const codex = { name: "Codex 测试", roleIntent: "auxiliary", adapterId: "codex-desktop", desktopThreadId };
  const zcode = await request("POST", "", { name: "已有 ZCode" });
  assert.equal(zcode.status, 400);
  const create = await request("POST", "", codex);
  assert.equal(create.status, 200, JSON.stringify(create.data));
  const target = create.data.profile;
  const path = "/" + target.agentId;
  assert.equal(target.desktopThreadId, desktopThreadId);
  assert.equal(target.roleIntent, "auxiliary");
  assert.equal(target.enabled, false);

  assert(!target.desktopSessionCheck);
  const registryPath = join(dataDir, "codex-reviewers.json");
  const saved = await readFile(registryPath, "utf8");
  assert.equal((await request("POST", "", codex)).status, 409);
  for (const body of [
    { ...codex, desktopThreadId: "../test" },
    { ...codex, roleIntent: "supervisor", desktopThreadId: randomUUID() },
    { name: "bad", roleIntent: "auxiliary", adapterId: "zcode-desktop" },
  ]) assert.equal((await request("POST", "", body)).status, 400);
  for (const [action, body] of [
    ["discover", {}], ["verify-binding", {}], ["bind", { mainInstanceId: "another" }], ["enable", { enabled: true }],
  ] as const) assert((await request("POST", path + "/" + action, body)).status >= 400, action);
  for (const body of [{ desktopThreadId: randomUUID() }, { roleIntent: "executor" }, { discoveryRoots: ["/"] }]) {
    assert((await request("PATCH", path, body)).status >= 400);
  }
  assert.equal(await readFile(registryPath, "utf8"), saved);
  console.log("PASS 配置持久化、重复防护及跨适配器拒绝均无额外写入");

  const dateDir = join(codexSessionsRoot, "2026", "11", "19");
  const filename = `rollout-2026-11-19T00-06-17-${desktopThreadId}.jsonl`;
  const rollout = join(dateDir, filename);
  await mkdir(dateDir, { recursive: true });
  const metadata = (id: string, originator: string) =>
    JSON.stringify({ type: "session_meta", payload: { id, originator, source: "vscode" } }) + "\n" +
    JSON.stringify({ type: "response_item", contents: "private-fixture-body" }) + "\n";
  async function expectCheck(status: string) {
    const res = await request("POST", path + "/check-session");
    assert.equal(res.status, 200);
    const check = res.data.profile.desktopSessionCheck;
    assert.equal(check.status, status);
    assert(Number.isFinite(Date.parse(check.checkedAt)));
    assert(!JSON.stringify(res.data).includes("private-fixture-body"));
    return check;
  }
  await expectCheck("missing");
  await writeFile(rollout, metadata(randomUUID(), "Codex Desktop"));
  await expectCheck("mismatch");
  await writeFile(rollout, metadata(desktopThreadId, "codex_cli_rs"));
  await expectCheck("mismatch");
  await writeFile(rollout, metadata(desktopThreadId, "Codex Desktop"));
  const verified = await expectCheck("verified");
  routes = createAgentsHttpHandler(createAgentRegistry(options));
  const restored = (await request("GET", "")).data.profiles;
  assert.deepEqual(restored.find((p: { agentId: string }) => p.agentId === target.agentId).desktopSessionCheck, verified);
  assert.equal(restored.some((p: { agentId: string }) => p.agentId === legacyId), false);
  assert.equal(await readFile(oldPath, "utf8"), oldBytes);
  console.log("PASS 桌面来源、UUID、元数据最小返回及冷启动恢复");

  await unlink(rollout);
  const archivedFile = join(dataDir, "archived_sessions", filename);
  await mkdir(join(dataDir, "archived_sessions"));
  await writeFile(archivedFile, metadata(desktopThreadId, "Codex Desktop"));
  await expectCheck("missing");
  await symlink(archivedFile, rollout);
  const linked = await request("POST", path + "/check-session");
  assert.equal(linked.status, 200);
  assert.notEqual(linked.data.profile.desktopSessionCheck.status, "verified");
  await unlink(rollout);
  await writeFile(rollout, metadata(desktopThreadId, "Codex Desktop"));
  await writeFile(join(dateDir, filename.replace("00-06-17", "00-06-18")), metadata(desktopThreadId, "Codex Desktop"));
  const ambiguous = await request("POST", path + "/check-session");
  assert.notEqual(ambiguous.data.profile.desktopSessionCheck.status, "verified");
  assert.equal((await request("POST", path + "/archive")).status, 200);
  assert((await request("POST", path + "/check-session")).status >= 400);
  assert.equal((await request("POST", "", codex)).status, 200);
  console.log("PASS 归档分区、符号链接、重复来源和已归档配置均无法核对通过");
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dataDir, { recursive: true, force: true });
}
