import assert from "node:assert/strict";
import { startChatSupervision, type ChatSupervisionSession } from "../src/chatSupervision.js";
import type { QaAgent } from "../src/qaLoopTypes.js";

const session: ChatSupervisionSession = {
  cwd: process.cwd(),
  epoch: "epoch-1",
  goal: "只有超过截止时间才算逾期",
  enabled: true,
};
const prompts: string[] = [];
let implementation: QaAgent = async ({ prompt, onText }) => {
  prompts.push(prompt);
  const decision = prompt.includes("current_minute >= deadline_minute") ? "revise" : "allow";
  const reason = decision === "revise" ? "刚好到期仍可提交，请使用 >" : "符合要求";
  const json = JSON.stringify({ decision, reason });
  onText(json);
  return json;
};
const api = await startChatSupervision({
  getSession: (id) => (id === "chat-1" ? { ...session } : undefined),
  review: (args) => implementation(args),
});
const headers = { "content-type": "application/json", authorization: "Bearer " + api.token };
const send = (route: string, body: object, options: RequestInit = {}) =>
  fetch(api.url + route, { method: "POST", headers, body: JSON.stringify(body), ...options });
const decision = async (body: object) => (await (await send("/review", body)).json()).decision;
const policy = { sessionId: "chat-1", cwd: session.cwd, turnId: "turn-1" };
const args = {
  ...policy,
  epoch: session.epoch,
  callId: "call-1",
  phase: "before",
  toolName: "Write",
};
try {
  assert.equal((await send("/policy", policy, { headers: {} })).status, 401);
  assert.equal(
    (await send("/policy", policy, { headers: { ...headers, origin: "https://example.com" } }))
      .status,
    403,
  );
  assert.equal((await (await send("/policy", { sessionId: "qa-only" })).json()).enabled, false);
  assert.deepEqual(await (await send("/policy", policy)).json(), {
    enabled: true,
    epoch: "epoch-1",
  });
  assert.equal(
    (await (await send("/review", { ...args, cwd: "/elsewhere", input: {} })).json()).decision,
    "block",
  );
  assert.equal(prompts.length, 0);
  assert.equal(
    (
      await (
        await send("/review", { ...args, input: { content: "current_minute >= deadline_minute" } })
      ).json()
    ).decision,
    "revise",
  );
  assert.equal(
    (
      await (
        await send("/review", {
          ...args,
          callId: "call-2",
          input: {
            content: "current_minute > deadline_minute",
            authorization: "wont-send-credential-a",
            cmd: "export OPENAI_API_KEY=wont-send-credential-b",
          },
        })
      ).json()
    ).decision,
    "allow",
  );
  assert(!prompts.at(-1)?.includes("wont-send"));
  assert(prompts.at(-1)?.includes("只有超过截止时间"));
  assert.deepEqual(
    api.events("chat-1").map((event) => event.phase),
    ["revise", "approved"],
  );
  assert.deepEqual(api.events("other"), []);
  assert.equal(
    await decision({
      ...args,
      phase: "after",
      output: { stdout: "tool-observed-value", exitCode: 0 },
    }),
    "allow",
  );
  assert.equal(await decision({ ...args, phase: "final", output: "任务完成" }), "allow");
  assert(prompts.at(-1)?.includes("tool-observed-value"));
  const writeReceipt = {
    ...args,
    phase: "after",
    callId: "revised-write",
    input: { file_path: "deadline.md", content: "公式为 current > deadline" },
    output: { status: "success", text: "File created" },
  };
  assert.equal(await decision(writeReceipt), "allow");
  assert.equal(await decision({ ...args, phase: "final", output: "已保存。" }), "allow");
  const readReceipts = () => JSON.parse(prompts.at(-1)!.split("\n").at(-1)!).recentToolResults;
  const written = readReceipts().at(-1);
  assert.deepEqual(written.review, { decision: "allow", reason: "符合要求" });
  assert.equal(written.callId, "revised-write");
  assert.deepEqual(written.proposal, {
    file_path: "deadline.md",
    content: "公式为 current > deadline",
  });
  assert.equal(
    await decision({
      ...writeReceipt,
      callId: "failed-write",
      output: { status: "failure", error: "EACCES" },
    }),
    "allow",
  );
  assert.equal(await decision({ ...args, phase: "final", output: "写入失败" }), "allow");
  assert.equal(readReceipts().at(-1).proposal, undefined);
  assert.equal(readReceipts().at(-1).status, "failure");
  const longDraft = "保留表格原文\n".repeat(1000);
  assert.equal(
    await decision({
      ...writeReceipt,
      callId: "long-write",
      input: { file_path: "table.md", content: longDraft },
    }),
    "allow",
  );
  assert.equal(await decision({ ...args, phase: "final", output: "已保存。" }), "allow");
  assert.deepEqual(readReceipts().at(-1).proposal, {
    file_path: "table.md",
    contentLength: longDraft.length,
    contentOmitted: true,
  });
  assert.equal(readReceipts().at(-1).review.reason, "符合要求");
  assert.equal(
    await decision({ ...args, turnId: "other-turn", phase: "final", output: "已保存。" }),
    "allow",
  );
  assert.deepEqual(readReceipts(), []);
  let next!: (value: string) => void;
  let started!: () => void;
  let ready = new Promise<void>((resolve) => (started = resolve));
  implementation = ({ onText }) =>
    new Promise((resolve) => {
      next = resolve;
      onText('{"decision":"allow","reason":"正在核对');
      started();
    });
  const late = send("/review", { ...args, callId: "late", phase: "final", output: "答案" });
  await ready;
  assert.equal(api.events("chat-1").at(-1)?.phase, "reviewing");
  assert.equal(api.events("chat-1").at(-1)?.text, "正在核对");
  session.epoch = "epoch-2";
  next('{"decision":"allow","reason":"旧请求"}');
  assert.equal((await (await late).json()).decision, "block");
  ready = new Promise<void>((resolve) => (started = resolve));
  const pending = send("/review", { ...args, epoch: session.epoch, callId: "cancel", input: {} });
  await ready;
  api.cancel("chat-1");
  assert.equal((await (await pending).json()).decision, "block");
  next('{"decision":"allow","reason":"已取消"}');
  assert.equal(
    (await (await send("/review", { ...args, epoch: session.epoch, input: {} })).json()).decision,
    "block",
  );
  session.epoch = "epoch-3";
  const abort = new AbortController();
  const began = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  implementation = ({ signal }) =>
    new Promise((_, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          ended.resolve();
          reject(signal.reason);
        },
        { once: true },
      );
      began.resolve();
    });
  const disconnected = send(
    "/review",
    { ...args, epoch: session.epoch, input: {} },
    { signal: abort.signal },
  );
  await began.promise;
  abort.abort();
  await assert.rejects(disconnected);
  await ended.promise;
  implementation = async () => "invalid json";
  assert.equal(
    (
      await (
        await send("/review", {
          ...args,
          epoch: session.epoch,
          phase: "after",
          output: { exitCode: 1 },
        })
      ).json()
    ).decision,
    "block",
  );
  implementation = async () => '{"decision":"revise","reason":"修复后重提"}';
  for (let i = 0; i < 3; i++)
    assert.equal(
      await decision({ ...args, epoch: session.epoch, callId: "fix-" + i, input: {} }),
      "revise",
    );
  assert.equal(
    await decision({ ...args, epoch: session.epoch, callId: "fix-4", input: {} }),
    "block",
  );
  session.epoch = "epoch-4";
  assert.equal(await decision({ ...args, epoch: session.epoch, input: {} }), "revise");
  const fileRequest = (file: string, callId: string) => ({
    ...args,
    callId,
    epoch: session.epoch,
    input: { file_path: file, content: "draft" },
  });
  let previousFileReview: unknown;
  implementation = async ({ prompt }) => {
    previousFileReview = JSON.parse(prompt.split("\n").at(-1)!).previousFileReview;
    return JSON.stringify({ decision: "revise", reason: "修正表 2 的边界值" });
  };
  assert.equal(await decision(fileRequest("report.md", "report-one")), "revise");
  assert.equal(previousFileReview, undefined);
  assert.equal(await decision(fileRequest("tests.md", "tests-one")), "revise");
  assert.equal(previousFileReview, undefined);
  assert.equal(await decision(fileRequest("./report.md", "report-two")), "revise");
  assert.deepEqual(previousFileReview, { callId: "report-one", reason: "修正表 2 的边界值" });
  implementation = async () => '{"decision":"allow","reason":"通过"}';
  assert.equal(await decision(fileRequest("tests.md", "tests-two")), "allow");
  implementation = async () => '{"decision":"revise","reason":"仍需修订"}';
  assert.equal(await decision(fileRequest("report.md", "report-three")), "revise");
  assert.equal(await decision(fileRequest("report.md", "report-four")), "block");
  api.forget("chat-1");
  assert.deepEqual(api.events("chat-1"), []);
  console.log("ordinary-chat supervision IPC: passed");
} finally {
  await api.close();
}
