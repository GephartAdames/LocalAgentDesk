import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaIssueTracker, type QaRepairResult, type QaIssueSource } from "../src/qaIssueTracker.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvL8AAAAASUVORK5CYII=",
  "base64",
);
const origin = "TOP-01";
const control = "TOP-02";
const repair = (requestId: string) => ({
  requestId,
  controlCaseId: control,
  binding: "offline-project-v1",
});
function proof(): QaRepairResult {
  return {
    baseCommit: "a".repeat(40),
    candidateCommit: "b".repeat(40),
    branch: "codex/qa-1-fix",
    changedFiles: ["src/rank.py"],
    checks: [
      {
        phase: "base",
        caseId: origin,
        outcome: "failed",
        actual: "第 2、3 名互换",
        evidence: "11,9,10",
      },
      { phase: "base", caseId: control, outcome: "passed", actual: "未混入外省", evidence: "省 A" },
      {
        phase: "candidate",
        caseId: origin,
        outcome: "passed",
        actual: "顺序正确",
        evidence: "11,10,9",
      },
      {
        phase: "candidate",
        caseId: control,
        outcome: "passed",
        actual: "未混入外省",
        evidence: "省 A",
      },
    ],
  };
}

if (process.argv[2] === "--worker") {
  const [, , , dir, encoded, mode, requestId] = process.argv;
  const tracker = new QaIssueTracker(dir!);
  const snapshot = JSON.parse(encoded!) as QaIssueSource;
  process.send!("ready");
  await once(process, "message");
  const issue = tracker.file(snapshot, png);
  if (mode === "reserve") {
    assert(tracker.beginRepair(issue.runId, issue.key, repair(requestId!)).claimed);
    const { baseCommit, checks } = proof();
    tracker.progressRepair(issue.runId, issue.key, requestId!, {
      baseCommit,
      checks: checks.slice(0, 1),
    });
    process.send!({ key: issue.key });
    setInterval(() => {}, 60000);
  } else {
    process.send!({ key: issue.key }, () => process.disconnect?.());
    tracker.close();
  }
} else {
  const dir = await mkdtemp(join(tmpdir(), "qa-issue-tracker-"));
  const runId = randomUUID();
  const firstFailureId = randomUUID();
  const source: QaIssueSource = {
    runId,
    caseHash: "c".repeat(64),
    firstFailureId,
    designCase: {
      id: origin,
      title: "榜单",
      steps: ["比较榜单"],
      expected: "降序",
      ruleIds: [1],
      rule: "按数量降序",
    },
    observation: {
      id: firstFailureId,
      caseId: origin,
      source: "browser",
      outcome: "failed",
      environment: "试点",
      environmentId: "env-1",
      accountId: "acct-1",
      build: "r1",
      createdAt: 12345,
      previousId: null,
      actual: "第 2、3 名互换",
      evidence: "11,9,10",
      hasScreenshot: true,
    },
  };
  const forbidden = (error: unknown) => !!error && (error as { status?: number }).status === 409;
  const unavailable = (error: unknown) => !!error && (error as { status?: number }).status === 404;
  const tracker = new QaIssueTracker(dir);
  const child = (mode: string, requestId = "") =>
    spawn(
      process.execPath,
      [
        ...process.execArgv,
        process.argv[1]!,
        "--worker",
        dir,
        JSON.stringify(source),
        mode,
        requestId,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
  const workers = [child("file"), child("file")];
  try {
    const messages = await Promise.all(workers.map((worker) => once(worker, "message")));
    assert(messages.every(([message]) => message === "ready"));
    const completed = workers.map((worker) => once(worker, "message"));
    const exits = workers.map((worker) => once(worker, "exit"));
    for (const worker of workers) worker.send("go");
    assert.deepEqual(
      (await Promise.all(completed)).map(([message]) => message),
      [{ key: "QA-1" }, { key: "QA-1" }],
    );
    assert((await Promise.all(exits)).every(([code]) => code === 0));
    const issue = tracker.file(source, png);
    assert.equal(issue.key, "QA-1");
    assert.equal(issue.screenshotSha256, createHash("sha256").update(png).digest("hex"));
    assert.equal(tracker.list(runId, source.caseHash).length, 1);
    assert.deepEqual(tracker.list(randomUUID(), source.caseHash), []);
    assert.deepEqual(tracker.screenshot(runId, issue.key), png);
    assert.throws(() => tracker.get(randomUUID(), issue.key), unavailable);
    assert.throws(() => tracker.screenshot(randomUUID(), issue.key), unavailable);
    assert.throws(
      () =>
        tracker.file(
          { ...source, observation: { ...source.observation, actual: "修改首次失败" } },
          png,
        ),
      forbidden,
    );
    assert.throws(
      () => tracker.file(source, Buffer.concat([png, Buffer.from("different")])),
      forbidden,
    );
    assert.deepEqual(tracker.get(runId, issue.key), issue);
    assert.throws(() => tracker.file({ ...source, firstFailureId: randomUUID() }, png));
    assert.throws(() =>
      tracker.file({ ...source, observation: { ...source.observation, outcome: "blocked" } }, png),
    );
    assert.equal(tracker.list(runId, source.caseHash).length, 1);
    const interrupted = randomUUID();
    const holder = child("reserve", interrupted);
    workers.push(holder);
    await once(holder, "message");
    const claimed = once(holder, "message");
    holder.send("go");
    await claimed;
    assert.equal(tracker.beginRepair(runId, issue.key, repair(interrupted)).claimed, false);
    assert.throws(() => tracker.beginRepair(runId, issue.key, repair(randomUUID())), forbidden);
    assert.throws(() => tracker.finishRepair(runId, issue.key, interrupted, proof()), forbidden);
    const died = once(holder, "exit");
    holder.kill("SIGKILL");
    await died;
    const recovered = new QaIssueTracker(dir);
    try {
      const stopped = recovered.get(runId, issue.key).repairs.at(-1)!;
      assert.equal(stopped.status, "blocked");
      assert.deepEqual(stopped.result!.checks, proof().checks.slice(0, 1));
      assert.equal(recovered.beginRepair(runId, issue.key, repair(interrupted)).claimed, false);
      assert.throws(
        () => recovered.finishRepair(runId, issue.key, interrupted, proof()),
        forbidden,
      );
      const brokenProofs: QaRepairResult[] = [];
      const wrongControl = proof();
      wrongControl.checks[3]!.outcome = "failed";
      brokenProofs.push(wrongControl);
      const blocked = proof();
      blocked.checks[1]!.outcome = "blocked";
      brokenProofs.push(blocked);
      const wrongBaseline = proof();
      wrongBaseline.checks[0]!.outcome = "passed";
      brokenProofs.push(wrongBaseline);
      const mismatchedCase = proof();
      mismatchedCase.checks[1]!.caseId = origin;
      brokenProofs.push(mismatchedCase);
      const missing = proof();
      missing.checks.pop();
      brokenProofs.push(missing);
      const noCommit = proof();
      noCommit.candidateCommit = noCommit.baseCommit;
      brokenProofs.push(noCommit);
      for (const result of brokenProofs) {
        const id = randomUUID();
        assert(recovered.beginRepair(runId, issue.key, repair(id)).claimed);
        assert.equal(recovered.finishRepair(runId, issue.key, id, result).status, "open");
      }
      const id = randomUUID();
      assert(recovered.beginRepair(runId, issue.key, repair(id)).claimed);
      assert.throws(
        () => recovered.beginRepair(runId, issue.key, { ...repair(id), binding: "other" }),
        forbidden,
      );
      recovered.progressRepair(runId, issue.key, id, {
        baseCommit: proof().baseCommit,
        checks: proof().checks.slice(0, 2),
      });
      const rewritten = proof();
      rewritten.checks[0]!.actual = "覆盖失败现场";
      assert.throws(() => recovered.progressRepair(runId, issue.key, id, rewritten), forbidden);
      const verified = recovered.finishRepair(runId, issue.key, id, proof());
      assert.equal(verified.status, "verified");
      assert.deepEqual(verified.repairs.at(-1)!.result, proof());
      assert(!recovered.beginRepair(runId, issue.key, repair(id)).claimed);
      assert.throws(() => recovered.beginRepair(runId, issue.key, repair(randomUUID())), forbidden);
      assert.throws(
        () => recovered.finishRepair(runId, issue.key, interrupted, proof()),
        forbidden,
      );
      assert.deepEqual(recovered.get(runId, issue.key).observation, source.observation);
      assert.deepEqual(recovered.screenshot(runId, issue.key), png);
      console.log(
        "PASS 独立 SQLite 单据：双进程并发提单、原图与首次失败不可覆盖、跨任务拒绝、运行中争用、SIGKILL 接管、四项回归门禁及迟到结果隔离",
      );
    } finally {
      recovered.close();
    }
  } finally {
    for (const worker of workers)
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    tracker.close();
    await rm(dir, { recursive: true, force: true });
  }
}
