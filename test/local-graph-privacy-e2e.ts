import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { GraphRunOptions } from "../src/localGraphTypes.js";

let traces = 0,
  modelRequests = 0;
const routes: string[] = [];
const probe = createServer(async (req, res) => {
  let body = "";
  for await (const part of req) body += part;
  if (req.url === "/model") {
    modelRequests++;
    assert.match(body, /图像消息/);
    res.end("收到");
    return;
  }
  routes.push(req.url ?? "");
  traces++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
});
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const address = probe.address();
assert(address && typeof address !== "string");
const base = "http://127.0.0.1:" + address.port;
process.env.LANGSMITH_ENDPOINT = base;
process.env.LANGCHAIN_ENDPOINT = base;
process.env.LANGSMITH_API_KEY = "local-test-token";
process.env.LANGCHAIN_CALLBACKS_BACKGROUND = "false";
process.env.LANGSMITH_TRACING = process.argv.includes("--host-tracing") ? "true" : "false";
process.env.LANGCHAIN_TRACING_V2 = process.env.LANGSMITH_TRACING;
const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, init) => {
  const host = new URL(url instanceof Request ? url.url : url).origin;
  if (host !== base) throw new Error("Unexpected destination in offline test: " + host);
  return nativeFetch(url, init);
};
try {
  const { runLocalGraphTurn, newGraphTurn } = await import("../src/localGraphEngine.js");
  const options: GraphRunOptions = {
    workspace: process.cwd(),
    signal: new AbortController().signal,
    model: async ({ messages }) => {
      const res = await fetch(base + "/model", { method: "POST", body: JSON.stringify(messages) });
      return { text: await res.text(), calls: [] };
    },
  };
  const turn = newGraphTurn(crypto.randomUUID(), [
    {
      role: "user",
      text: "图像消息",
      images: [{ id: "image-1", mimeType: "image/png", base64: "iVBORw0KGgo=" }],
    },
  ]);
  assert.equal((await runLocalGraphTurn(turn, options)).phase, "done");
  await delay(800);
  assert.equal(modelRequests, 1);
  assert.equal(traces, 0, "宿主 tracing 设置不应导致发送图状态 " + routes.join(","));
  console.log("PASS 本机模型请求 1、追踪请求 0，宿主 tracing=" + process.env.LANGSMITH_TRACING);
} finally {
  globalThis.fetch = nativeFetch;
  probe.closeAllConnections();
  probe.close();
}
