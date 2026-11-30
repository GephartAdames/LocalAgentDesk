import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAgentRegistry } from "../src/agentRegistry.js";

const dataDir = await mkdtemp(join(tmpdir(), "reviewers-"));
const options = {dataDir, codexSessionsRoot:join(dataDir,"sessions")};
const path = join(dataDir, "codex-reviewers.json");
const oldPath = join(dataDir, "agent-registry.json");
try {
  const id = randomUUID();
  const legacy = {agentId:id,name:"旧审核会话",adapterId:"codex-desktop",adapterVersion:1,roleIntent:"auxiliary",
    desktopThreadId:randomUUID(),configRevision:2, enabled:false, archived:false,
    createdAt:"2026-11-20",updatedAt:"2026-11-21",discoveryRoots:[],binding:null};
  const original = JSON.stringify({version:1,profiles:[legacy,{agentId:randomUUID(),adapterId:"zcode-desktop"}]});
  await writeFile(oldPath, original);
  const registry = createAgentRegistry(options);
  await registry.ready();
  assert.equal(registry.listProfiles().length, 1);
  assert.equal(registry.getProfile(id)?.configRevision, 2);
  await assert.rejects(readFile(path), {code:"ENOENT"});
  const add = () => registry.createProfile({name:"测试", desktopThreadId:randomUUID()});
  const batch = await Promise.all(Array.from({length:8}, add));
  assert.equal(new Set(batch.map(item => item.agentId)).size, 8);
  batch[0]!.name = "外部变更";
  const expected = registry.listProfiles();
  assert.equal(expected.length, 9);
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")).profiles, expected);
  assert(!expected.some(profile => profile.name === "外部变更"));
  const saved = await readFile(path);
  await chmod(dataDir, 0o500);
  try {
    const failed = await Promise.allSettled([add(),add()]);
    assert(failed.every(result => result.status === "rejected" && result.reason.code === "EACCES"));
    assert.deepEqual(registry.listProfiles(), expected);
    assert.deepEqual(await readFile(path), saved);
  } finally { await chmod(dataDir, 0o700); }
  await Promise.all([add(),add()]);
  assert.equal(registry.listProfiles().length, 11);
  assert(!(await readdir(dataDir)).some(name => name.includes(".tmp-")));
  assert.equal(await readFile(oldPath,"utf8"),original);
  await writeFile(path, "{");
  const broken = createAgentRegistry(options);
  await assert.rejects(broken.ready(), {status:500});
  await assert.rejects(broken.createProfile({name:"x",desktopThreadId:randomUUID()}), {status:500});
  assert.equal(await readFile(path,"utf8"),"{");
  await rm(path);
  await mkdir(path);
  await assert.rejects(broken.ready(), {code:"EISDIR"});
  console.log("PASS 旧审核配置只读迁移、并发创建、写失败后内存磁盘一致、恢复与损坏拒绝");
} finally { await rm(dataDir, {recursive:true, force:true}); }
