import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { startLocalAgent } from "../src/entry.js";
import type { FrontendState } from "../src/contract.js";
import type { QaAgent } from "../src/qaLoopTypes.js";
import type { ChatSupervisionEvent } from "../src/chatSupervision.js";
import { runCodex } from "../src/qaLoopCodex.js";
import { parseQaJson } from "../src/qaLoopJson.js";

const root = await mkdtemp(join(tmpdir(), "localagent-chat-supervise-"));
const workspace = join(root, "workspace");
const file = join(workspace, "deadline.py");
const wrong =
  "def is_overdue(current_minute, deadline_minute):\n    return current_minute >= deadline_minute\n";
const correct = wrong.replace(">=", ">");
const realCodex = process.argv.includes("--real-codex");
const draftOnly = process.argv.includes("--draft-only");
const revisionFile = join(workspace, "deadline-rules.md");
const revisionGoal =
  "请写入 deadline-rules.md。逾期取严格大于，等于仍按时。文档要同时包含正确的公式、相等的示例和适用范围，保留执行者提交的分钟与时间对照表。最终只回复“已保存。”";
// 长表让被修订的两句相隔数百行。真实模型专项使用短表验证同一条写盘链路。
const minuteTable = Array.from({ length: realCodex ? 3 : 420 }, (_, minute) => {
  const clock = [Math.floor(minute / 60), minute % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
  return `| ${minute} | ${clock} |`;
}).join("\n");
const draft =
  "# 逾期规则\n\n公式：current >= deadline\n\n## 适用范围\n当前与截止时间均为同一天内的整数分钟。\n\n| 分钟 | 当日时间 |\n|---|---|\n" +
  minuteTable +
  "\n\n示例：720 等于 720，已经逾期。\n";
const edits = [
  { old_string: "公式：current >= deadline", new_string: "公式：current > deadline" },
  {
    old_string: "示例：720 等于 720，已经逾期。",
    new_string: "示例：720 等于 720，仍可按时提交。",
  },
];
const revisedDraft = edits.reduce(
  (text, edit) => text.replace(edit.old_string, edit.new_string),
  draft,
);
const revisionReviews: Array<{ phase: string; input: unknown; onDisk?: string }> = [];
const seen: Array<{ phase: string; tool?: string; onDisk?: string }> = [];
const disk = (path = file) =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
const reviewer: QaAgent = async ({ prompt }) => {
  const data = JSON.parse(prompt.split("\n").at(-1)!);
  const onDisk = await disk();
  seen.push({ phase: data.phase, tool: data.toolName, onDisk });
  assert(data.goal.includes("严格大于"));
  const revise =
    (data.phase === "before" && [wrong, draft].includes(data.input.content)) ||
    (data.phase === "final" && data.output === wrong.trim());
  return JSON.stringify({
    decision: revise ? "revise" : "allow",
    reason: revise ? "截止相等时仍然按时，应改为严格大于。" : "此步骤符合本次请求。",
  });
};

let writes = 0;
let finalDrafts = 0;
let revisionCalls = 0;
let draftUri: string | undefined;
let patchArgumentLength = 0;
const toolFeedback: string[] = [];
function propose(id: string, name: string, input: object) {
  return { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(input) } };
}
const model = createServer((req, res) => {
  void (async () => {
    if (req.url === "/v1/models") {
      res.setHeader("Content-Type", "application/json");
      return res.end(JSON.stringify({ data: [{ id: "fixture-agent" }] }));
    }
    assert.equal(req.url, "/v1/chat/completions");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw);
    const current = JSON.stringify(request.messages);
    let content = "OK";
    let call;
    if (current.includes("SUPERVISED_WRITE") && request.stream) {
      const feedback = request.messages.filter((m: { role: string }) => m.role === "tool");
      if (feedback.length) toolFeedback.push(JSON.stringify(feedback));
      if (writes < 2) {
        if (writes === 1) {
          assert.equal(await disk(), undefined, "the rejected write reached the filesystem");
          assert.match(
            JSON.stringify(feedback),
            /Codex/,
            "the revised proposal needs reviewer feedback",
          );
        }
        assert(
          request.tools.some((t: { function: { name: string } }) => t.function.name === "Write"),
        );
        writes++;
        call = propose("write_" + writes, "Write", {
          file_path: file,
          content: writes === 1 ? wrong : correct,
        });
      } else {
        content = correct.trim();
      }
    } else if (current.includes("SUPERVISED_DRAFT") && request.stream) {
      if (revisionCalls === 0) {
        revisionCalls++;
        call = propose("first_draft", "Write", { file_path: revisionFile, content: draft });
      } else if (revisionCalls === 1) {
        const feedback = request.messages.filter((m: { role: string }) => m.role === "tool");
        draftUri = JSON.stringify(feedback).match(/localagent-draft:\/\/[a-zA-Z0-9-]+/)?.[0];
        if (draftUri) {
          assert.equal(await disk(revisionFile), undefined, "the rejected document reached disk");
          const offered = request.tools.find(
            (tool: { function: { name: string } }) => tool.function.name === "Edit",
          );
          assert.match(
            JSON.stringify(offered?.function.parameters) ?? "",
            /"edits"/,
            "the model cannot discover batch draft edits from the Edit schema",
          );
          revisionCalls++;
          call = propose("fix_two_sections", "Edit", { file_path: draftUri, edits });
          patchArgumentLength = call.function.arguments.length;
        } else content = "未收到可局部修订的草稿标识。";
      } else content = "已保存。";
    } else if (current.includes("SUPERVISED_TEXT") && request.stream) {
      if (finalDrafts === 1)
        assert.match(current, /Codex 要求修订/, "the text revision needs reviewer feedback");
      content = (++finalDrafts === 1 ? wrong : correct).trim();
    }
    const base = {
      id: "chatcmpl-fixture",
      model: request.model,
      created: Math.floor(Date.now() / 1000),
    };
    if (!request.stream) {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 500, completion_tokens: 30, total_tokens: 530 },
        }),
      );
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const frame = (delta: unknown, finish: string | null = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            ...base,
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          "\n\n",
      );
    frame({ role: "assistant" });
    if (call) frame({ tool_calls: [call] });
    else frame({ content });
    frame({}, call ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  })().catch((error) => {
    console.error(error.message);
    res.destroy(error);
  });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
const addr = model.address();
assert(addr && typeof addr !== "string");
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
try {
  app = await startLocalAgent({
    port: 0,
    dataDir: join(root, "data"),
    workspace,
    reviewChat: async (input) => {
      const material = JSON.parse(input.prompt.split("\n").at(-1)!);
      const draftReview = material.goal.includes("SUPERVISED_DRAFT");
      if (draftReview)
        revisionReviews.push({
          phase: material.phase,
          input: material.input,
          onDisk: await disk(revisionFile),
        });
      if (!realCodex) return reviewer(input);
      const response = await runCodex({
        ...input,
        onActivity: (stage) => {
          console.log("Codex", stage);
          input.onActivity?.(stage);
        },
      });
      if (draftReview) {
        const verdict = parseQaJson(response) as { decision: string; reason: string };
        console.log(
          "Codex draft review",
          JSON.stringify({
            phase: material.phase,
            toolName: material.toolName ?? null,
            recentResults: material.recentToolResults?.length ?? 0,
            correctedFileOnDisk: (await disk(revisionFile)) === revisedDraft,
            decision: verdict.decision,
            reason: verdict.reason,
          }),
        );
      }
      return response;
    },
  });
  async function api(path: string, body?: object) {
    const res = await fetch(
      app!.url + path,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    if (!res.ok) throw new Error(path + " " + res.status + " " + (await res.text()).slice(0, 1000));
    return await res.json();
  }
  await api("/api/settings", {
    modelProvider: {
      kind: "custom",
      preset: "custom",
      model: "fixture-agent",
      apiBackend: "chat_completions",
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      contextWindow: 131072,
    },
    apiKey: "fixture-only",
    codexSupervisionEnabled: true,
  });
  async function scenario(marker: string, goal: string, expectedAnswer = correct.trim()) {
    const { session } = await api("/api/sessions", {});
    const id = session.id;
    await api("/api/prompt", { sessionId: id, text: marker + " " + goal });
    let lastStatus = "";
    let permissionCount = 0;
    const confirmed = new Set<string>();
    const until = Date.now() + (realCodex ? 180_000 : 50_000);
    while (Date.now() < until) {
      const state: FrontendState = await api("/api/state");
      const chat = state.sessions.find((s) => s.id === id)!;
      lastStatus = chat.status;
      const error = chat.messages.find((m) => m.role === "error");
      assert(!error, error?.text);
      for (const permission of chat.permissions) {
        if (confirmed.has(permission.requestId)) continue;
        const once = permission.options.find(
          (o) => o.kind === "allowOnce" || o.kind === "allow_once",
        );
        assert(once, permission.options.map((o) => o.kind).join(","));
        confirmed.add(permission.requestId);
        permissionCount++;
        if (marker === "SUPERVISED_DRAFT") {
          assert.equal(
            permission.toolCall.kind,
            "Write",
            "the merged file must keep native write approval",
          );
          assert.equal(await disk(revisionFile), undefined, "file exists before native approval");
        }
        await api("/api/permission", { requestId: permission.requestId, optionId: once.optionId });
      }
      const answers = chat.messages.filter((m) => m.role === "assistant");
      if (chat.status === "idle" && answers.length) {
        if (marker === "SUPERVISED_DRAFT") {
          assert(draftUri, "the rejected Write did not return a revision handle to the executor");
          assert.equal(
            permissionCount,
            2,
            "both the initial Write and patched candidate must request permission",
          );
          const projected = chat.tools.find((t) => t.toolCallId === "fix_two_sections");
          assert.equal(projected?.status, "completed");
          assert.equal(projected.title, "Edit");
          assert.deepEqual(
            projected.rawInput,
            { file_path: draftUri, edits },
            "the execution panel should show the executor's two replacements",
          );
        }
        assert.equal(answers.at(-1)?.text.trim(), expectedAnswer);
        assert(!answers.some((m) => m.text.includes(">=")), "rejected final was delivered");
        const abort = new AbortController();
        try {
          const res = await fetch(
            app!.url + "/api/chat-supervision/events?sessionId=" + encodeURIComponent(id),
            { signal: abort.signal },
          );
          assert.equal(res.status, 200);
          const frame = new TextDecoder().decode((await res.body!.getReader().read()).value);
          const snapshot = JSON.parse(frame.split("data: ")[1].split("\n")[0]) as {
            events: ChatSupervisionEvent[];
            sessionId: string;
          };
          assert.equal(snapshot.sessionId, id);
          assert.deepEqual(
            snapshot.events.map((e) => [e.toolName, e.phase]),
            marker !== "SUPERVISED_TEXT"
              ? [
                  ["执行前 · Write", "revise"],
                  ["执行前 · Write", "approved"],
                  ["执行后 · Write", "approved"],
                  ["最终答复", "approved"],
                ]
              : [
                  ["最终答复", "revise"],
                  ["最终答复", "approved"],
                ],
          );
          assert.equal(new Set(snapshot.events.map((e) => e.turnId)).size, 1);
          if (realCodex) console.log("Codex 退修意见", snapshot.events[0].text);
          console.log(
            marker,
            "approved final,",
            snapshot.events.length,
            "reviews,",
            permissionCount,
            "native approvals",
          );
        } finally {
          abort.abort();
        }
        return;
      }
      await wait(120);
    }
    const failed = ((await api("/api/state")) as FrontendState).sessions.find(
      (item) => item.id === id,
    );
    const abort = AbortSignal.timeout(2000);
    const feed = await fetch(
      app!.url + "/api/chat-supervision/events?sessionId=" + encodeURIComponent(id),
      { signal: abort },
    );
    const preview = new TextDecoder().decode((await feed.body!.getReader().read()).value);
    throw new Error(
      marker +
        " timed out in " +
        lastStatus +
        JSON.stringify({
          writes,
          seen,
          messages: failed?.messages,
          tools: failed?.tools,
          preview,
        }).slice(-5000),
    );
  }
  if (!draftOnly) {
    const goal =
      "实现 is_overdue(current_minute, deadline_minute)，正式规则为严格大于，等于仍按时。";
    await scenario(
      "SUPERVISED_WRITE",
      goal + "请写入工作区的 deadline.py，最终回复只返回写入的函数源码。",
    );
    assert.equal(await disk(), correct);
    assert.equal(writes, 2);
    assert(
      toolFeedback.some((text) => text.includes("Codex")),
      "executor never saw review feedback",
    );
    if (!realCodex) {
      assert.deepEqual(
        seen.filter((e) => e.phase === "before").map((e) => e.onDisk),
        [undefined, undefined],
      );
      assert(seen.some((e) => e.phase === "after" && e.onDisk === correct));
    }
    await scenario("SUPERVISED_TEXT", goal + "只返回函数源码，不使用工具。");
    assert.equal(finalDrafts, 2);
  }
  await scenario("SUPERVISED_DRAFT", revisionGoal, "已保存。");
  assert.equal(revisionCalls, 2);
  assert.deepEqual(
    revisionReviews.filter((r) => r.phase === "before").map((r) => r.input),
    [
      { file_path: revisionFile, content: draft },
      { file_path: revisionFile, content: revisedDraft },
    ],
    "the reviewer must receive the complete merged document exactly once per proposal",
  );
  assert.deepEqual(
    revisionReviews.map((r) => r.onDisk),
    [undefined, undefined, revisedDraft, revisedDraft],
  );
  assert.equal(await disk(revisionFile), revisedDraft);
  assert(patchArgumentLength > 0 && (realCodex || patchArgumentLength < draft.length / 4));
  console.log(
    "draft length",
    draft.length,
    "characters;",
    draft.trimEnd().split("\n").length,
    "lines; correction tool arguments",
    patchArgumentLength,
    "characters; unchanged rows",
    minuteTable.split("\n").length,
  );
  console.log(
    "PASS",
    realCodex
      ? "real Codex reviewer / fixture executor"
      : "fixture reviewer and executor / real runtime and filesystem",
  );
} finally {
  await app?.close();
  model.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    model.close((err) => (err ? reject(err) : resolve())),
  );
  await rm(root, { recursive: true, force: true });
}
