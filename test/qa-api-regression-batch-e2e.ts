import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import { QaLoops } from "../src/qaLoops.js";

const noModel = async () => {
  throw Error("回归不能重新生成用例");
};
const open = (dir: string, baseUrl: string) =>
  new QaLoops(dir, { executor: noModel, codex: noModel }, () => [
    { id: "test", name: "测试", baseUrl, appVersion: "v1" },
  ]);
if (process.argv[2] === "--crash") {
  const [dir, url, input] = process.argv.slice(3);
  const body = JSON.parse(input!);
  const loops = open(dir!, url!);
  await loops.caseExecution.runRegression(body.runId, body);
  await loops.close();
  process.exit(0);
}
const root = await mkdtemp(join(tmpdir(), "qa-api-case-batch-"));
const hits: string[] = [];
let blockTarget = false;
const held = new Map<string, ServerResponse>();
let started!: () => void;
const waitForHeld = 2;
let downgrade = false;
const target = createServer((req, res) => {
  const name = req.url!.slice(1);
  hits.push(name);
  if (blockTarget && (name === "first" || name === "second")) {
    held.set(name, res);
    if (held.size >= waitForHeld) started();
    return;
  }
  res.writeHead(downgrade && name === "third" ? 503 : 200);
  res.end(JSON.stringify({ price: downgrade && name === "first" ? 9 : 10 }));
});
await new Promise<void>((ok) => target.listen(0, "127.0.0.1", ok));
const origin = "http://127.0.0.1:" + (target.address() as AddressInfo).port;
const loops = open(root, origin),
  second = open(root, origin);
const serve = (qaLoops: QaLoops) =>
  startFrontendServer({
    qaLoops,
    port: 0,
    backend: { subscribe: () => () => {} } as unknown as LocalAgentBackend,
    publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
  });
const app = await serve(loops),
  other = await serve(second);
const db = new DatabaseSync(join(root, "qa-loops.sqlite"));
const id = randomUUID();
const names = ["first", "second", "third"];
const design = names.map((caseId) => ({
  id: caseId,
  title: caseId,
  expected: "price 10",
  ruleIds: [1],
  rule: "price 10",
  steps: ["read"],
  apiPlan: {
    steps: [
      {
        method: "GET",
        path: "/" + caseId,
        assertions: [
          { target: "status", expected: 200 },
          { target: "json", path: "price", expected: 10 },
        ],
      },
    ],
  },
}));
const caseHash = createHash("sha256")
  .update(JSON.stringify(design, null, 2))
  .digest("hex");
db.prepare("INSERT INTO qa_runs(id,owner,status,body) VALUES(?,?,?,?)").run(
  id,
  process.pid,
  "reviewed",
  JSON.stringify({
    id,
    status: "reviewed",
    taskKind: "test_cases",
    designCases: design,
    reviewedCaseHash: caseHash,
  }),
);
const path = "/api/qa-loops/" + id + "/case-execution";
const post = (route: string, body: object, url = app.url) =>
  fetch(url + path + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const ledger = async () => (await fetch(other.url + path)).json();
type Entry = { id: string; caseId: string; outcome: string };
const members = (records: Entry[]) =>
  names.map((caseId) => ({
    caseId,
    expectedPreviousId: records.findLast((r) => r.caseId === caseId)!.id,
  }));
const base = { runId: id, caseHash, environmentId: "test", build: "v1" };
const manual = {
  runId: id,
  caseHash,
  caseId: "first",
  environment: "手工",
  build: "v1",
  outcome: "passed",
  actual: "实测",
  evidence: "独立日志",
  expectedPreviousId: null,
};
const release = () => {
  for (const res of held.values()) {
    res.writeHead(200);
    res.end('{"price":10}');
  }
  held.clear();
  blockTarget = false;
};
function waitForRequests() {
  return Promise.race([
    new Promise<void>((resolve) => {
      started = resolve;
    }),
    new Promise<never>((_, reject) => {
      const t = setTimeout(() => reject(Error("缺少预期的 HTTP 请求")), 5000);
      t.unref();
    }),
  ]);
}
try {
  const singleIds = names.map(() => randomUUID());
  for (const [i, caseId] of names.entries())
    assert.equal(
      (await post("/run", { ...base, requestId: singleIds[i], caseId, expectedPreviousId: null }))
        .status,
      200,
    );
  const baseline = await ledger();
  const group = { ...base, requestId: randomUUID(), build: "v2", cases: members(baseline.records) };
  const stale = {
    ...group,
    cases: [group.cases[0], { ...group.cases[1], expectedPreviousId: randomUUID() }],
  };
  assert.equal((await post("/regression", stale)).status, 409, "过期的第二条须使整组返回冲突");
  assert.equal(hits.length, 3);
  assert.deepEqual((await ledger()).records, baseline.records);
  assert.equal(
    (await post("/regression", { ...group, cases: [group.cases[0], group.cases[0]] })).status,
    400,
  );
  assert.equal((await post("/regression", { ...group, requestId: singleIds[0] })).status, 409);
  const manualId = randomUUID();
  assert.equal((await post("", { ...manual, requestId: manualId })).status, 200);
  assert.equal((await post("/regression", { ...group, requestId: manualId })).status, 409);
  for (const cases of [
    group.cases.slice(0, 1),
    [...group.cases.slice(0, 2), { caseId: "third", expectedPreviousId: null }],
    Array.from({ length: 9 }, (_, i) => ({ caseId: "x" + i, expectedPreviousId: randomUUID() })),
  ])
    assert.equal((await post("/regression", { ...group, cases })).status, 400);
  assert.equal(hits.length, 3);
  blockTarget = true;
  const waiting = waitForRequests();
  const active = post("/regression", group);
  await waiting;
  assert.equal(
    (
      await post(
        "/run",
        {
          ...base,
          caseId: "first",
          expectedPreviousId: group.cases[0]!.expectedPreviousId,
          requestId: randomUUID(),
        },
        other.url,
      )
    ).status,
    409,
  );
  const pendingReplay = await post("/regression", group, other.url);
  assert.equal(pendingReplay.status,409);
  assert.equal((await pendingReplay.json()).code,"API_REQUEST_IN_PROGRESS","在途重试必须保留原请求和选定的各用例基线");
  assert.equal((await post("", { ...manual, requestId: group.requestId }, other.url)).status, 409);
  release();
  const response = await active;
  assert.equal(response.status, 200);
  const completed = await response.json();
  assert.equal(completed.records.length, 7);
  assert.equal(hits.length, 6);
  assert.equal((await post("/regression", group, other.url)).status, 200);
  assert.equal(
    (await post("/regression", { ...group, cases: [...group.cases].reverse() }, other.url)).status,
    200,
  );
  assert.equal((await post("/regression", { ...group, build: "v3" }, other.url)).status, 409);
  assert.equal(
    (await post("/regression", { ...group, cases: group.cases.slice(0, 2) }, other.url)).status,
    409,
  );
  const nextCases = members(completed.records);
  assert.equal(
    (await post("/run", { ...base, ...nextCases[0], requestId: group.requestId })).status,
    409,
  );
  assert.equal(hits.length, 6);
  downgrade = true;
  const mixed = await (
    await post("/regression", { ...group, requestId: randomUUID(), build: "v3", cases: nextCases })
  ).json();
  assert.deepEqual(
    names.map((name) => mixed.records.findLast((r: Entry) => r.caseId === name).outcome),
    ["failed", "passed", "blocked"],
  );
  assert.equal(mixed.defects.length, 1);
  assert.equal(hits.length, 9);
  // 强制终止真实进程，保留已写回的第三条，其余两条应由另一进程记为受阻。
  const crash = { ...group, requestId: randomUUID(), build: "v4", cases: members(mixed.records) };
  downgrade = false;
  blockTarget = true;
  const accepted = waitForRequests();
  const child = spawn(
    process.execPath,
    [...process.execArgv, process.argv[1]!, "--crash", root, origin, JSON.stringify(crash)],
    { stdio: "ignore" },
  );
  const exited = once(child, "exit");
  try {
    await Promise.race([
      accepted,
      exited.then(() => {
        throw Error("子进程未发送请求");
      }),
    ]);
    for (let i = 0; i < 100; i++) {
      if ((await ledger()).records.findLast((r: Entry) => r.caseId === "third").build === "v4")
        break;
      await new Promise((r) => setTimeout(r, 10));
    }
    child.kill("SIGKILL");
    await exited;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  const recovered = await ledger();
  assert.deepEqual(
    names.map((name) => recovered.records.findLast((r: Entry) => r.caseId === name).outcome),
    ["blocked", "blocked", "passed"],
  );
  assert.equal((await post("/regression", crash)).status, 200);
  assert.equal(hits.length, 12);
  console.log(
    "PASS batch regression: atomic multi-case admission, stale rollback, pending exclusivity, mixed actual outcomes, scoped retries, real SIGKILL and independent recovery",
  );
} finally {
  release();
  await app.close();
  await other.close();
  await loops.close();
  await second.close();
  db.close();
  await new Promise<void>((ok) => target.close(() => ok()));
  await rm(root, { recursive: true, force: true });
}
