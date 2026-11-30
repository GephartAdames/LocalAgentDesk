import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalAgent } from "../src/entry.js";

const root = await mkdtemp(join(tmpdir(), "local-agent-startup-e2e-"));
try {
  const dataDir = join(root, "data");
  const identity = join(dataDir, "server-id.json");
  await mkdir(dataDir);
  const damaged = '{ "serverId":';
  await writeFile(identity, damaged);
  await assert.rejects(async () => {
    const app = await startLocalAgent({ port: 0, dataDir });
    await app.close();
  }, /server-id\.json/);
  assert.equal(await readFile(identity, "utf8"), damaged);

  await rm(identity);
  const start = () => startLocalAgent({ port: 0, dataDir });
  const first = await start();
  await first.close();
  const original = await readFile(identity, "utf8");
  assert.match(JSON.parse(original).serverId, /^local-agent-[0-9a-f-]{36}$/);
  const reopened = await start();
  await reopened.close();
  assert.equal(await readFile(identity, "utf8"), original);
  console.log("PASS 启动身份损坏保留、首次创建与重启复用");
} finally {
  await rm(root, { recursive: true, force: true });
}
