import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { FrontendProvider } from "../src/contract.js";
import { createLocalGraphModel } from "../src/localGraphModel.js";

let status = 200,
  body = "",
  type = "application/json",
  retryAfter = "",
  requests = 0;
let lastMaxTokens: number | undefined;
const server = createServer(async (req, res) => {
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(Buffer.from(part));
  lastMaxTokens = JSON.parse(Buffer.concat(parts).toString()).max_tokens;
  const code = requests++ === 0 ? status : 200;
  res.writeHead(code, { "content-type": type, ...(retryAfter && { "retry-after": retryAfter }) });
  res.end(code === 200 ? body : "");
});
await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
const address = server.address();
assert(address && typeof address !== "string");
const provider: FrontendProvider = {
  kind: "openai-compatible",
  preset: "custom",
  model: "fixture",
  baseUrl: "http://127.0.0.1:" + address.port + "/v1",
  apiBackend: "chat_completions",
  contextWindow: 8192,
};
const args = (signal = new AbortController().signal) => ({
  messages: [{ role: "user" as const, text: "tool" }],
  tools: [],
  signal,
  onText: () => {},
});
const model = createLocalGraphModel(provider, "");
const wire = (values: unknown[]) =>
  values.map((value) => "data: " + JSON.stringify(value) + "\n\n").join("");
try {
  const retries: number[] = [];
  body = JSON.stringify({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] });
  status = 503;
  assert.equal(
    (await createLocalGraphModel(provider, "", (r) => retries.push(r.attempt))(args())).text,
    "done",
  );
  assert.equal(requests, 2);
  assert.deepEqual(retries, [2]);
  requests = 0;
  status = 401;
  await assert.rejects(model(args()), /401/);
  assert.equal(requests, 1);
  requests = 0;
  status = 429;
  retryAfter = "60";
  await assert.rejects(model(args()), /429/);
  assert.equal(requests, 1);
  requests = 0;
  retryAfter = "3";
  const cancel = new AbortController();
  await assert.rejects(
    createLocalGraphModel(provider, "", () => cancel.abort())(args(cancel.signal)),
    { name: "AbortError" },
  );
  assert.equal(requests, 1);
  requests = 0;
  status = 200;
  retryAfter = "";
  type = "text/event-stream";
  const chunks = [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, id: "r1", function: { name: "Read", arguments: '{"file_' } }],
          },
        },
      ],
    },
    {
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: 'path":"a.txt"}' } }] },
          finish_reason: "tool_calls",
        },
      ],
    },
  ];
  body = wire(chunks);
  const expected = [{ id: "r1", name: "Read", args: { file_path: "a.txt" } }];
  assert.deepEqual((await model(args())).calls, expected);
  requests = 0;
  body = wire(chunks.slice(0, 1));
  await assert.rejects(model(args()), /中断/);
  assert.equal(requests, 1);
  const anthropic = createLocalGraphModel({ ...provider, apiBackend: "anthropic_messages" }, "");
  const events = [
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "r1", name: "Read", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"file_path":"a.txt"}' },
    },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
    { type: "message_stop" },
  ];
  body = wire(events);
  assert.deepEqual((await anthropic(args())).calls, expected);
  const small = createLocalGraphModel(
    { ...provider, apiBackend: "anthropic_messages", contextWindow: 1024 },
    "",
  );
  assert.deepEqual((await small(args())).calls, expected);
  assert.equal(lastMaxTokens, 256, "小窗口仍须给输入与工具结果留足空间");
  requests = 0;
  body = wire(events.slice(0, -1));
  await assert.rejects(anthropic(args()), /中断/);
  assert.equal(requests, 1);
  console.log(
    "PASS both streaming tool protocols; truncated tool responses rejected without retry; bounded pre-output retry, throttling, cancellation and authentication",
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((ok) => server.close(() => ok()));
}
