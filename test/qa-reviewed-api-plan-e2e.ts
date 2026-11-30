import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { executeReviewedApiPlan, reviewedApiPlanSchema } from "../src/qaReviewedApiPlan.js";

const plan = {
  steps: [
    {
      method: "GET" as const,
      path: "/orders?day=2",
      assertions: [
        { target: "status" as const, expected: 200 },
        { target: "json" as const, path: "data[0].total", expected: 21 },
        { target: "json" as const, path: "data[0].open", expected: false },
        { target: "json" as const, path: "result", expected: "exists" },
      ],
    },
  ],
};
let mode = "good";
let label = "";
let redirected = 0;
const received: string[] = [];
const server = createServer((req, res) => {
  assert.equal(req.method, "GET");
  assert.equal(req.headers.authorization, undefined);
  assert.equal(req.headers.cookie, undefined, "前一请求返回的会话 Cookie 不可进入后续请求");
  res.setHeader("Set-Cookie", "fixture_session=sample; Path=/");
  received.push(req.url || "");
  if (req.url === "/offsite") redirected++;
  if (mode === "redirect") {
    res.writeHead(302, { Location: "/offsite" });
    res.end();
    return;
  }
  if (mode === "denied" || mode === "down") {
    res.writeHead(mode === "denied" ? 403 : 503);
    res.end("PRIVATE-BODY");
    return;
  }
  if (mode === "absent") {
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  res.writeHead(200, { "content-type": "application/json", "X-Secret": "PRIVATE-HEADER" });
  if (mode === "invalid") {
    res.end("<html>PRIVATE-BODY</html>");
    return;
  }
  if (mode === "large") {
    res.end(JSON.stringify({ data: "v".repeat(2 * 1024 * 1024) }));
    return;
  }
  res.end(
    JSON.stringify({
      signatureCount: 3,
      label,
      data: [
        mode === "missing"
          ? {}
          : { total: mode === "wrong" ? "21" : mode === "null" ? null : 21, open: false },
      ],
      result: mode === "wrong" ? "present" : "exists",
      other: "PRIVATE-BODY",
    }),
  );
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/service";
try {
  const run = () => executeReviewedApiPlan(plan, base, new AbortController().signal);
  const good = await run();
  assert.equal(good.outcome, "passed", good.actual);
  assert(received.includes("/service/orders?day=2"));
  assert.match(good.evidence, /data\[0\]\.total/);
  assert.match(good.evidence, /21/);
  assert(!JSON.stringify(good).includes("PRIVATE"));
  for (const [setting, status] of [
    ["wrong", "failed"],
    ["missing", "failed"],
    ["null", "failed"],
    ["absent", "failed"],
    ["denied", "blocked"],
    ["down", "blocked"],
    ["invalid", "blocked"],
    ["large", "blocked"],
    ["redirect", "blocked"],
  ]) {
    mode = setting;
    const result = await run();
    assert.equal(result.outcome, status, setting + ": " + result.actual);
    if (setting === "missing") assert.match(result.evidence, /实际 字段缺失/);
    if (setting === "null") assert.match(result.evidence, /实际 null/);
    if (setting === "wrong") assert.match(result.evidence, /实际 "21"/);
    assert(!JSON.stringify(result).includes("PRIVATE"));
    assert(result.evidence.length <= 8000);
  }
  assert.equal(redirected, 0);
  const metricPlan = {
    steps: [
      {
        ...plan.steps[0]!,
        assertions: [
          { target: "status" as const, expected: 200 },
          { target: "json" as const, path: "signatureCount", expected: 3 },
        ],
      },
    ],
  };
  assert(reviewedApiPlanSchema.safeParse(metricPlan).success, "签名总数是可断言的业务计数");
  mode = "good";
  const prefix = "🟦" + "名".repeat(81);
  const expectedLabel = prefix + "1";
  const labelPlan = {
    steps: [
      {
        ...plan.steps[0]!,
        assertions: [
          { target: "status" as const, expected: 200 },
          { target: "json" as const, path: "label", expected: expectedLabel },
        ],
      },
    ],
  };
  for (const [actual, outcome, difference] of [
    [prefix + "2", "failed", /第 83 个字符/],
    [expectedLabel + "后缀", "failed", /第 84 个字符/],
    [prefix + " Bearer SENSITIVE_TEST_ONLY", "failed", /实际 已遮盖/],
    [expectedLabel, "passed", /通过 label/],
  ] as const) {
    label = actual;
    const result = await executeReviewedApiPlan(labelPlan, base, new AbortController().signal);
    assert.equal(result.outcome, outcome);
    assert.match(result.evidence, difference);
    assert(!result.evidence.includes(prefix));
    assert(!result.evidence.includes("SENSITIVE_TEST_ONLY"));
    if (outcome === "passed" || actual.includes("Bearer"))
      assert(!result.evidence.includes("个字符"));
  }
  assert.equal(
    (await executeReviewedApiPlan(metricPlan, base, new AbortController().signal)).outcome,
    "passed",
  );
  const countBefore = received.length;
  const failStep = {
    ...metricPlan.steps[0]!,
    assertions: [
      { target: "status" as const, expected: 200 },
      { target: "json" as const, path: "signatureCount", expected: 4 },
    ],
  };
  const partial = await executeReviewedApiPlan(
    { steps: [plan.steps[0]!, failStep, plan.steps[0]!] },
    base,
    new AbortController().signal,
  );
  assert.equal(partial.outcome, "failed");
  assert.equal(received.length - countBefore, 2);
  assert.match(partial.evidence, /步骤 1/);
  assert.match(partial.evidence, /步骤 2/);
  assert.match(partial.evidence, /预期 4，实际 3/);
  assert(!partial.evidence.includes("步骤 3"));
  const aborted = new AbortController();
  aborted.abort();
  assert.equal((await executeReviewedApiPlan(plan, base, aborted.signal)).outcome, "blocked");
  for (const path of [
    "//else/path",
    "/../outside",
    "/x/%2e%2e/out",
    "/x%2fy",
    "/a\\b",
    "/a#fragment",
    "/some?q=x&access_token=fake",
    "/some?apiKey=mock",
    "http://127.0.0.1/test",
  ]) {
    assert(!reviewedApiPlanSchema.safeParse({ steps: [{ ...plan.steps[0], path }] }).success, path);
  }
  for (const extra of [
    { headers: { x: "1" } },
    { method: "POST" },
    { assertions: [{ target: "status", expected: 200 }] },
    { assertions: [{ target: "json", path: "data[0].total", expected: 21 }] },
    {
      assertions: [
        { target: "status", expected: 200 },
        { target: "json", path: "auth.access_token", expected: "secret" },
      ],
    },
  ])
    assert(!reviewedApiPlanSchema.safeParse({ steps: [{ ...plan.steps[0], ...extra }] }).success);
  console.log(
    "PASS reviewed GET plan: exact scalar equality, absent fields, base path, unreachable/invalid/oversized/redirect responses, evidence and scope",
  );
} finally {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
