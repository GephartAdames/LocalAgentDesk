import assert from "node:assert/strict";
import {
  mkdtemp,
  chmod,
  mkdir,
  readFile,
  writeFile,
  appendFile,
  rm,
  rename,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodexReviewChannel } from "../src/codexReviewChannel.js";
import type { AgentProfile } from "../src/agentRegistry.js";

const root = await mkdtemp(join(tmpdir(), "local-codex-review-"));
try {
  const thread = randomUUID();
  const sessionsRoot = join(root, "sessions");
  const dir = join(sessionsRoot, "2026/11/20");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "rollout-2026-11-20T00-01-00-" + thread + ".jsonl");
  const meta =
    JSON.stringify({ type: "session_meta", payload: { id: thread, originator: "Codex Desktop" } }) +
    "\n";
  await writeFile(file, meta);
  const args = join(root, "args.json");
  const cli = join(root, "codex");
  await writeFile(
    cli,
    "#!/usr/bin/env node\nconst a=process.argv.slice(2);require('node:fs').writeFileSync(" +
      JSON.stringify(args) +
      ", JSON.stringify(a));console.log('Queued message " +
      randomUUID() +
      " for thread ' + a[2] + '.')\n",
  );
  await chmod(cli, 0o700);
  const profile: AgentProfile = {
    agentId: randomUUID(),
    name: "test",
    adapterId: "codex-desktop",
    adapterVersion: 1,
    roleIntent: "auxiliary",
    enabled: false,
    archived: false,
    configRevision: 1,
    desktopThreadId: thread,
    desktopSessionCheck: {
      status: "verified",
      detail: "fixture",
      checkedAt: new Date().toISOString(),
    },
    createdAt: "",
    updatedAt: "",
  };
  const channel = createCodexReviewChannel({
    getProfile: (id) => (id === profile.agentId ? profile : null),
    codexExecutable: cli,
    sessionsRoot,
  });
  const input = {
    reviewAgentId: profile.agentId,
    decisionRequestId: randomUUID(),
    reviewRunId: randomUUID(),
    taskRevision: 2,
    snapshotId: "fixture-snapshot",
    ruleVersion: "f1",
    reviewText: "合成只读测试计划。两个断言，零写操作。",
  };
  const prepared = await channel.prepare(input);
  assert((await channel.send(prepared)).messageId);
  const sent = JSON.parse(await readFile(args, "utf8")) as string[];
  assert.equal(sent.length, 5);
  assert.deepEqual(sent.slice(0, 4), ["queue", "--thread", thread, "--message"]);
  assert(sent[4].includes(input.reviewText));
  assert.equal(
    createHash("sha256").update(sent[4]).digest("hex"),
    prepared.request.deliveredMessageSha256,
  );
  const turnId = randomUUID();
  const event = (payload: unknown) =>
    JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload }) + "\n";
  const deliver = (turn: string, message: string, target = thread) =>
    event({
      type: "item_completed",
      turn_id: turn,
      thread_id: target,
      item: { type: "UserMessage", content: [{ type: "text", text: message }] },
    });
  const start = (turn: string, trigger = "queue") =>
    event({
      type: "task_started",
      turn_id: turn,
      turn_attribution: { turn_id: turn, turn_trigger: trigger },
    });
  const reply = JSON.stringify({
    schemaVersion: "wp08-decision-channel/0.2",
    decisionRequestId: input.decisionRequestId,
    echo: prepared.request.expectedEcho,
    decision: "approve",
    summary: "合成计划可执行",
    findings: [],
    coverage: { reviewedFiles: [], limitations: ["仅核对摘要"] },
  });
  const complete = (turn: string, text: string) =>
    event({ type: "task_complete", turn_id: turn, root_turn_id: turn, last_agent_message: text });
  const base = (await readFile(file)).length;
  assert.equal((await channel.observe(prepared, 2)).status, "queued");
  await appendFile(file, deliver(turnId, sent[4], randomUUID()) + deliver(turnId, "different"));
  assert.equal((await channel.observe(prepared, 2)).status, "queued");
  await writeFile(file, meta + deliver(turnId, sent[4]));
  assert.equal((await channel.observe(prepared, 2)).status, "delivered");
  await appendFile(file, start(turnId));
  assert.equal((await channel.observe(prepared, 2)).status, "processing");
  const last = complete(turnId, reply);
  await appendFile(file, last.slice(0, -1));
  assert.equal((await channel.observe(prepared, 2)).status, "processing");
  await appendFile(file, "\n");
  const observed = await channel.observe(prepared, 2);
  assert.equal(observed.status, "validated");
  assert.equal(observed.receipt.classification, "auxiliary");
  assert.equal(observed.receipt.turnId, turnId);
  assert.equal(observed.receipt.decision.decision, "approve");
  assert.deepEqual(await channel.observe(JSON.parse(JSON.stringify(prepared)), 2), observed);
  assert.equal((await channel.observe(prepared, 3)).status, "stale");
  console.log("PASS 隔离 CLI 投递、乱序、半行、同线程三类事件、重启可复验");
  await writeFile(file, meta + start(turnId, "user") + deliver(turnId, sent[4]) + last);
  assert.equal((await channel.observe(prepared, 2)).status, "conflict");
  await writeFile(
    file,
    meta +
      start(turnId) +
      deliver(turnId, sent[4]) +
      complete(turnId, reply.replace(input.decisionRequestId, "wrong")),
  );
  assert.equal((await channel.observe(prepared, 2)).status, "invalid_echo");
  await appendFile(file, deliver(randomUUID(), sent[4]));
  assert.equal((await channel.observe(prepared, 2)).status, "conflict");
  await writeFile(file, meta + start(turnId));
  await assert.rejects(channel.prepare(input), /回合|忙/);
  await writeFile(file, meta);
  profile.archived = true;
  assert.equal((await channel.observe(prepared, 2)).status, "conflict");
  await assert.rejects(channel.send(prepared));
  profile.archived = false;
  const expired = structuredClone(prepared);
  expired.request.expiresAtMs = Date.now() - 1;
  assert.equal((await channel.observe(expired, 2)).status, "closed");
  await assert.rejects(channel.send(expired));
  profile.configRevision++;
  assert.equal((await channel.observe(prepared, 2)).status, "conflict");
  profile.configRevision--;
  await writeFile(cli, "#!/usr/bin/env node\nconsole.error('unexpected stdout')\n");
  await assert.rejects(channel.send(prepared), { delivery: "unknown" });
  const missingCli = createCodexReviewChannel({
    getProfile: () => profile,
    sessionsRoot,
    codexExecutable: join(root, "missing-cli"),
  });
  await assert.rejects(missingCli.send(prepared), { delivery: "not_sent" });
  await rename(file, file + ".old");
  await writeFile(file, meta + last);
  assert.equal((await channel.observe(prepared, 2)).status, "conflict");
  await assert.rejects(channel.prepare({ ...input, reviewText: "a".repeat(9 * 1024) }));
  assert.equal(Buffer.byteLength(meta), base);
  console.log("PASS 错绑、人工回合、伪造回显、重复投递、忙线程、归档、文件替换均未放行");
} finally {
  await rm(root, { recursive: true, force: true });
}
