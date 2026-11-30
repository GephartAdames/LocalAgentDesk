import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { LocalAgentBackend } from "../src/contract.js";
import { QaLoops } from "../src/qaLoops.js";
import { startFrontendServer } from "../src/http.js";

const folder = await mkdtemp(join(tmpdir(), "qa-browser-admission-"));
const runId = randomUUID();
const account = {
  id: "operator1",
  name: "省级测试",
  role: "省级运营",
  username: "internal-login-name",
};
const other = { ...account, id: "operator2" };
const env = {
  id: "fixture",
  name: "隔离榜单",
  baseUrl: "http://127.0.0.1:1",
  appVersion: "v1",
  accounts: [account, other, { ...account, id: "wrong", role: "访客" }],
};
const plan = {
  path: "/ranking",
  tableName: "省内榜单",
  role: account.role,
  columns: { name: "企业", province: "省份", count: "数量" },
  expectedRows: [{ name: "甲", province: "浙", count: 7 }],
};
const design = [
  {
    id: "ranking",
    title: "榜单",
    rule: "核对本省一行",
    steps: ["读取榜单"],
    expected: "甲 浙 7",
    ruleIds: [1],
    browserPlan: plan,
  },
];
const caseHash = createHash("sha256")
  .update(JSON.stringify(design, null, 2))
  .digest("hex");
const noModel = async () => {
  throw Error("不应调用模型");
};
let vaultReads = 0;
let savedPassword: string | undefined;
let awaitPassword: Promise<void> | undefined;
const loops = new QaLoops(folder, { codex: noModel, executor: noModel }, undefined, {
  environments: () => [env, { ...env, id: "plaintext", baseUrl: "http://untrusted.invalid" }],
  password: async () => {
    vaultReads++;
    await awaitPassword;
    return savedPassword;
  },
});
const db = new DatabaseSync(join(folder, "qa-loops.sqlite"));
db.prepare("INSERT INTO qa_runs(id,owner,status,body) VALUES(?,?,?,?)").run(
  runId,
  process.pid,
  "reviewed",
  JSON.stringify({
    id: runId,
    title: "隔离测试",
    status: "reviewed",
    stage: "finished",
    taskKind: "test_cases",
    designCases: design,
    reviewedCaseHash: caseHash,
  }),
);
const server = await startFrontendServer({
  qaLoops: loops,
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
  backend: { subscribe: () => () => {} } as unknown as LocalAgentBackend,
});
const route = server.url + "/api/qa-loops/" + runId + "/case-execution";
const post = (body: object, action = "browser") =>
  fetch(route + "/" + action, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const initial = {
  runId,
  caseHash,
  caseId: "ranking",
  environmentId: env.id,
  accountId: account.id,
  build: "v1",
  requestId: randomUUID(),
  expectedPreviousId: null,
};
try {
  const envResponse = await fetch(route + "/browser-environments");
  assert.equal(envResponse.status, 200);
  const choices = await envResponse.json();
  assert.equal(choices.environments.length, 1);
  assert.deepEqual(choices.environments[0].accounts[0], {
    id: account.id,
    name: account.name,
    role: account.role,
  });
  assert.equal((await post({ ...initial, accountId: "wrong" })).status, 409);
  assert.equal((await post({ ...initial, environmentId: "plaintext" })).status, 409);
  assert.equal((await post({ ...initial, caseHash: "e".repeat(64) })).status, 409);
  assert.equal((await post({ ...initial, password: "forged" })).status, 400);
  assert.equal(vaultReads, 0);
  const first = await post(initial);
  assert.equal(first.status, 200, await first.clone().text());
  const firstView = await first.json();
  const blocked = firstView.records[0];
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.source, "browser");
  assert.equal(blocked.accountId, account.id);
  assert.equal(blocked.role, account.role);
  assert.equal(blocked.hasScreenshot, undefined);
  assert(!JSON.stringify(firstView).includes(account.username));
  assert.equal(firstView.defects.length, 0);
  assert.equal((await fetch(route + "/screenshots/" + blocked.id)).status, 404);
  assert.equal((await post(initial)).status, 200);
  assert.equal(vaultReads, 1, "原请求重放不得再次取密");
  assert.equal(
    (
      await post({
        ...initial,
        requestId: randomUUID(),
        accountId: other.id,
        expectedPreviousId: blocked.id,
      })
    ).status,
    409,
  );
  const independent = await post({ ...initial, accountId: other.id, requestId: randomUUID() });
  assert.equal(independent.status, 200);
  const second = await independent.json();
  assert.deepEqual(
    second.records.map((record: { accountId: string }) => record.accountId),
    [account.id, other.id],
  );
  assert.equal(second.records[1].previousId, null);
  const runAgain = { ...initial, requestId: randomUUID(), expectedPreviousId: blocked.id };
  account.username = "another-internal-identity";
  assert.equal((await post(runAgain)).status, 409);
  account.username = "internal-login-name";
  env.baseUrl += "/new-location";
  assert.equal((await post(runAgain)).status, 409);
  assert.equal(vaultReads, 2);
  env.baseUrl = "http://127.0.0.1:1";
  let release!: () => void;
  awaitPassword = new Promise((resolve) => {
    release = resolve;
  });
  const pending = post(runAgain);
  let inFlight;
  try {
    for (let i = 0; i < 50; i++) {
      inFlight = await (await fetch(route)).json();
      if (inFlight.activeApiRuns?.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(inFlight.activeApiRuns, [
      {
        caseId: "ranking",
        environmentId: env.id,
        environment: env.name,
        build: "v1",
        source: "browser",
        accountId: account.id,
        accountName: account.name,
        role: account.role,
      },
    ]);
    assert.equal((await fetch(route + "/report")).status, 409);
    assert.equal((await post({ ...runAgain, requestId: randomUUID() })).status, 409);
    const same = await post(runAgain);
    assert.equal(same.status, 409);
    assert.equal((await same.json()).code, "API_REQUEST_IN_PROGRESS");
    // 取密尚未完成时身份被替换，旧凭据不可交给浏览器。
    savedPassword = "fixture-only";
    account.username = "another-internal-identity";
  } finally {
    release();
  }
  const completed = await pending;
  assert.equal(completed.status, 200);
  const completedView = await completed.json();
  assert.equal(completedView.records.at(-1).previousId, blocked.id);
  assert.match(completedView.records.at(-1).actual, /身份发生变化/);
  assert.equal(completedView.activeApiRuns, undefined);
  assert.equal(vaultReads, 3);
  console.log(
    "PASS 网页实测登记：批准版本、角色与环境绑定、凭据缺失和重放、不同账号历史隔离、身份及地址变化拒绝回归",
  );
} finally {
  await server.close();
  await loops.close();
  db.close();
  await rm(folder, { recursive: true, force: true });
}
