import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadQaRepairBinding, runQaIssueRepair } from "../src/qaIssueRepair.js";

const temp = await mkdtemp(join(tmpdir(), "qa-issue-git-"));
const repo = join(temp, "repository");
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
const account = {
  runId: randomUUID(),
  caseHash: "f".repeat(64),
  environmentId: "env-1",
  accountId: "fixture-1",
  role: "省公司运营",
  build: "基线版",
  caseId: "original",
};
const caseFor = (id: string, n: number) => ({
  id,
  browserPlan: {
    path: "/" + id,
    role: account.role,
    tableName: "榜单",
    columns: { name: "企业", province: "省份", count: "数量" },
    expectedRows: [{ name: "甲", province: "云州", count: n }],
  },
});
const origin = caseFor(account.caseId, 10),
  control = caseFor("adjacent", 8);
const credentials = { username: "synthetic", password: randomUUID() };
const expectedFailureEvidence = [
  "角色 省公司运营 · /original · 榜单",
  "可见数据行 · 预期 1，实际 1",
  "第 1 行 · 预期 甲 / 云州 / 10，实际 甲 / 云州 / 9",
  "网页榜单与冻结的有序预期不符。",
].join("\n");
try {
  await mkdir(join(repo, "src"), { recursive: true });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@localhost");
  const file = join(repo, "src", "counts.json");
  const original = JSON.stringify({ original: 9, adjacent: 8 }) + "\n";
  await writeFile(file, original);
  await writeFile(join(repo, "src", "other-product.json"), "{}\n");
  await writeFile(
    join(repo, "server.cjs"),
    `
const http=require("node:http");
const data=require("./src/counts.json");
const auth="Basic "+Buffer.from(process.env.LOCAL_AGENT_QA_USERNAME+":"+process.env.LOCAL_AGENT_QA_PASSWORD).toString("base64");
http.createServer((req,res)=>{
  if(req.headers.authorization!==auth){res.writeHead(401,{"www-authenticate":'Basic realm="Fixture"'});res.end();return;}
  const key=req.url.slice(1);
  res.writeHead(200,{"content-type":"text/html; charset=utf-8"});
  res.end('<table aria-label="榜单"><tr><th>企业</th><th>省份</th><th>数量</th></tr><tr><td>甲</td><td>云州</td><td>'+data[key]+'</td></tr></table>');
}).listen(0,"127.0.0.1",function(){console.log(JSON.stringify({port:this.address().port}));});
`,
  );
  git("add", ".");
  git("commit", "-qm", "原始测试版本");
  const baseCommit = git("rev-parse", "HEAD").trim();
  const manifest = join(temp, "qa-repair-bindings.json"),
    patchFile = join(temp, "candidate.patch");
  async function configure(newControl: number, productFiles = ["src/counts.json"]) {
    await writeFile(file, JSON.stringify({ original: 10, adjacent: newControl }) + "\n");
    const patch = git("diff", "--", "src/counts.json");
    await writeFile(patchFile, patch);
    await writeFile(file, original);
    const binding = {
      runId: account.runId,
      caseHash: account.caseHash,
      environmentId: account.environmentId,
      accountId: account.accountId,
      role: account.role,
      build: account.build,
      originCaseId: origin.id,
      controlCaseId: control.id,
      repoPath: repo,
      baseCommit,
      productFiles,
      patchFile,
      patchSha256: createHash("sha256").update(patch).digest("hex"),
      launcher: { executable: process.execPath, args: ["server.cjs"] },
    };
    await writeFile(manifest, JSON.stringify({ version: 1, bindings: [binding] }));
    return binding;
  }
  async function run() {
    const binding = await loadQaRepairBinding(temp, account);
    assert(binding);
    return runQaIssueRepair({
      dataDir: temp,
      issueKey: "QA-1",
      attemptId: randomUUID(),
      binding,
      origin,
      control,
      credentials,
      expectedFailureEvidence,
    });
  }
  await configure(6);
  assert.equal(await loadQaRepairBinding(temp, { ...account, accountId: "other" }), null);
  const regression = await run();
  assert.deepEqual(
    regression.checks.map((check) => check.outcome),
    ["failed", "passed", "passed", "failed"],
    JSON.stringify(regression),
  );
  assert.equal(regression.changedFiles?.join(","), "src/counts.json");
  assert.equal(git("rev-parse", regression.branch!).trim(), regression.candidateCommit);
  await configure(8);
  const ok = await run();
  assert.deepEqual(
    ok.checks.map((check) => check.outcome),
    ["failed", "passed", "passed", "passed"],
    JSON.stringify(ok),
  );
  assert.equal(ok.error, undefined);
  assert.equal(git("rev-parse", ok.branch! + "^").trim(), baseCommit);
  assert.equal(git("branch", "--show-current").trim(), "main");
  assert.equal(git("rev-parse", "HEAD").trim(), baseCommit);
  assert.equal(await readFile(file, "utf8"), original);
  const binding = await loadQaRepairBinding(temp, account);
  assert(binding);
  const refs = git("for-each-ref", "--format=%(refname)", "refs/heads/codex");
  const differentFailure = await runQaIssueRepair({
    dataDir: temp,
    issueKey: "QA-1",
    attemptId: randomUUID(),
    binding,
    origin,
    control,
    credentials,
    expectedFailureEvidence: "原工单记录为跨省数据泄入，基线仓库的错误却是数值缺一",
  });
  assert.match(differentFailure.error ?? "", /首次失败/);
  assert.equal(differentFailure.checks.length, 2);
  assert.equal(git("for-each-ref", "--format=%(refname)", "refs/heads/codex"), refs);
  const revoked = await runQaIssueRepair({
    dataDir: temp,
    issueKey: "QA-1",
    attemptId: randomUUID(),
    binding,
    origin,
    control,
    credentials,
    expectedFailureEvidence,
    onProgress: async (progress) => {
      if (progress.checks.length === 2)
        await writeFile(manifest, JSON.stringify({ version: 1, bindings: [] }));
    },
  });
  assert.match(revoked.error ?? "", /授权/);
  assert.equal(revoked.checks.length, 2);
  assert.equal(git("for-each-ref", "--format=%(refname)", "refs/heads/codex"), refs);
  await configure(8);
  await writeFile(patchFile, "tampered content");
  const tampered = await runQaIssueRepair({
    dataDir: temp,
    issueKey: "QA-1",
    attemptId: randomUUID(),
    binding,
    origin,
    control,
    credentials,
    expectedFailureEvidence,
  });
  assert.ok(tampered.error);
  assert.equal(tampered.candidateCommit, undefined);
  await configure(8, ["src/other-product.json"]);
  const forbidden = await run();
  assert.ok(forbidden.error);
  assert.equal(forbidden.candidateCommit, undefined);
  assert.equal(git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  assert.equal(git("status", "--porcelain"), "");
  console.log(
    "PASS LocalAgent isolated Git repair: frozen repo, allowed files, patch digest, actual paired regression, original branch and worktree cleanup",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
