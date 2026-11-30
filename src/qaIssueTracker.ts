import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { QaCaseExecution } from "./qaCaseExecution.js";
import type { QaDesignCase } from "./qaLoopTypes.js";

type Observation = Awaited<ReturnType<QaCaseExecution["get"]>>["records"][number];
export interface QaIssueSource {
  runId: string;
  caseHash: string;
  firstFailureId: string;
  designCase: QaDesignCase;
  observation: Observation;
}
export interface QaRepairCheck {
  phase: "base" | "candidate";
  caseId: string;
  outcome: "failed" | "passed" | "blocked";
  actual: string;
  evidence: string;
}
export interface QaRepairResult {
  baseCommit?: string;
  candidateCommit?: string;
  branch?: string;
  changedFiles?: string[];
  diff?: string;
  checks: QaRepairCheck[];
  error?: string;
}
export interface QaRepairRequest {
  requestId: string;
  controlCaseId: string;
  binding: string;
}
type AttemptState = "running" | "blocked" | "failed" | "verified";
interface Attempt extends QaRepairRequest {
  status: AttemptState;
  startedAt: number;
  finishedAt?: number;
  result?: QaRepairResult;
}
export interface QaIssue extends QaIssueSource {
  key: string;
  status: "open" | "verified";
  createdAt: number;
  hasScreenshot: boolean;
  screenshotSha256?: string;
  repairs: Attempt[];
}
interface IssueRow {
  id: number;
  runId: string;
  caseHash: string;
  firstFailureId: string;
  snapshot: string;
  screenshotSha256: string | null;
  createdAt: number;
}
interface AttemptRow extends QaRepairRequest {
  state: AttemptState;
  pid: number;
  owner: string;
  startedAt: number;
  finishedAt: number | null;
  result: string | null;
}
const metadata = "id,runId,caseHash,firstFailureId,snapshot,screenshotSha256,createdAt";
const failure = (status: number, message: string) => Object.assign(new Error(message), { status });
const interruption = "修复进程已中断，缺陷单保留原证据和已完成的检查。";
const commit = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function verdict(
  origin: string,
  control: string,
  result: QaRepairResult,
): Exclude<AttemptState, "running"> {
  if (result.error || result.checks.some((check) => check.outcome === "blocked")) return "blocked";
  const expected = [
    ["base", origin, "failed"],
    ["base", control, "passed"],
    ["candidate", origin, "passed"],
    ["candidate", control, "passed"],
  ];
  const complete =
    result.checks.length === expected.length &&
    expected.every(([phase, caseId, outcome]) =>
      result.checks.some(
        (check) =>
          check.phase === phase &&
          check.caseId === caseId &&
          check.outcome === outcome &&
          check.actual.trim().length > 0 &&
          check.evidence.trim().length > 0,
      ),
    );
  const changed =
    result.baseCommit &&
    result.candidateCommit &&
    commit.test(result.baseCommit) &&
    commit.test(result.candidateCommit) &&
    result.baseCommit !== result.candidateCommit &&
    !!result.branch?.trim() &&
    !!result.changedFiles?.length &&
    result.changedFiles.every((file) => file.trim());
  return complete && changed ? "verified" : "failed";
}

function accumulated(prior: string | null, next: QaRepairResult): QaRepairResult {
  if (!prior) return next;
  const previous: QaRepairResult = JSON.parse(prior);
  const checks = next.error && next.checks.length === 0 ? previous.checks : next.checks;
  if (!isDeepStrictEqual(previous.checks, checks.slice(0, previous.checks.length)))
    throw failure(409, "已登记的复验证据不可替换。");
  for (const key of ["baseCommit", "candidateCommit", "branch", "changedFiles", "diff"] as const) {
    if (
      previous[key] !== undefined &&
      next[key] !== undefined &&
      !isDeepStrictEqual(previous[key], next[key])
    )
      throw failure(409, "已登记的修复版本不可替换。");
  }
  return { ...previous, ...next, checks };
}

export class QaIssueTracker {
  private readonly db: DatabaseSync;
  // 同一进程可并开两个工作台，PID 仅用于判活，写回只认可本次实例的所有者标识。
  private readonly owner = randomUUID();
  private closed = false;

  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir, "qa-issues.sqlite"));
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS issues(
        id INTEGER PRIMARY KEY, runId TEXT NOT NULL, caseHash TEXT NOT NULL, firstFailureId TEXT NOT NULL,
        snapshot TEXT NOT NULL, screenshot BLOB, screenshotSha256 TEXT, createdAt INTEGER NOT NULL,
        UNIQUE(runId,caseHash,firstFailureId));
      CREATE TABLE IF NOT EXISTS repairs(
        issueId INTEGER NOT NULL REFERENCES issues(id), requestId TEXT NOT NULL, binding TEXT NOT NULL,
        controlCaseId TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL,
        startedAt INTEGER NOT NULL, finishedAt INTEGER, result TEXT, PRIMARY KEY(issueId,requestId));
      CREATE UNIQUE INDEX IF NOT EXISTS active_issue_repair ON repairs(issueId) WHERE state='running'`);
    this.write(() => this.recover());
  }

  private write<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private recover() {
    const pending = this.db.prepare("SELECT DISTINCT pid FROM repairs WHERE state='running'").all();
    for (const row of pending) {
      const pid = Number(row.pid);
      if (pid === process.pid) continue;
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") this.markInterrupted("pid", pid);
      }
    }
  }

  private markInterrupted(column: "pid" | "owner", value: string | number) {
    this.db
      .prepare(`UPDATE repairs SET state='blocked',finishedAt=?,
      result=json_set(coalesce(result,'{"checks":[]}'),'$.error',?) WHERE state='running' AND ${column}=?`)
      .run(Date.now(), interruption, value);
  }

  private row(runId: string, key: string): IssueRow {
    const id = /^QA-([1-9]\d*)$/.exec(key)?.[1];
    const row =
      id && this.db.prepare(`SELECT ${metadata} FROM issues WHERE runId=? AND id=?`).get(runId, id);
    if (!row) throw failure(404, "当前任务没有这张缺陷单。");
    return row as unknown as IssueRow;
  }

  private project(row: IssueRow): QaIssue {
    const historical = JSON.parse(row.snapshot) as Pick<
      QaIssueSource,
      "designCase" | "observation"
    >;
    const rows = this.db
      .prepare("SELECT * FROM repairs WHERE issueId=? ORDER BY rowid")
      .all(row.id) as unknown as AttemptRow[];
    const repairs = rows.map(
      ({ requestId, controlCaseId, binding, state, startedAt, finishedAt, result }): Attempt => ({
        requestId,
        controlCaseId,
        binding,
        status: state,
        startedAt,
        ...(finishedAt !== null && { finishedAt }),
        ...(result && { result: JSON.parse(result) }),
      }),
    );
    return {
      key: "QA-" + row.id,
      runId: row.runId,
      caseHash: row.caseHash,
      firstFailureId: row.firstFailureId,
      ...historical,
      hasScreenshot: row.screenshotSha256 !== null,
      ...(row.screenshotSha256 && { screenshotSha256: row.screenshotSha256 }),
      createdAt: row.createdAt,
      status: repairs.some((item) => item.status === "verified") ? "verified" : "open",
      repairs,
    };
  }

  file(source: QaIssueSource, screenshot?: Buffer): QaIssue {
    const { runId, caseHash, firstFailureId, designCase, observation } = source;
    if (
      firstFailureId !== observation.id ||
      designCase.id !== observation.caseId ||
      observation.outcome !== "failed"
    )
      throw failure(409, "缺陷单必须绑定本用例的首次失败记录。");
    if (Boolean(screenshot) !== Boolean(observation.hasScreenshot))
      throw failure(409, "首次失败截图与执行记录不一致。");
    const snapshot = { designCase, observation };
    const sha = screenshot ? createHash("sha256").update(screenshot).digest("hex") : null;
    return this.write(() => {
      this.recover();
      this.db
        .prepare(`INSERT INTO issues(runId,caseHash,firstFailureId,snapshot,screenshot,screenshotSha256,createdAt)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(runId,caseHash,firstFailureId) DO NOTHING`)
        .run(
          runId,
          caseHash,
          firstFailureId,
          JSON.stringify(snapshot),
          screenshot ?? null,
          sha,
          Date.now(),
        );
      const row = this.db
        .prepare(`SELECT ${metadata} FROM issues WHERE runId=? AND caseHash=? AND firstFailureId=?`)
        .get(runId, caseHash, firstFailureId) as unknown as IssueRow;
      if (
        row.screenshotSha256 !== sha ||
        !isDeepStrictEqual(JSON.parse(row.snapshot), JSON.parse(JSON.stringify(snapshot)))
      )
        throw failure(409, "这张单已冻结另一份首次失败证据。");
      return this.project(row);
    });
  }

  get(runId: string, key: string): QaIssue {
    return this.write(() => {
      this.recover();
      return this.project(this.row(runId, key));
    });
  }

  list(runId: string, caseHash: string): QaIssue[] {
    return this.write(() => {
      this.recover();
      const rows = this.db
        .prepare(`SELECT ${metadata} FROM issues WHERE runId=? AND caseHash=? ORDER BY id`)
        .all(runId, caseHash) as unknown as IssueRow[];
      return rows.map((row) => this.project(row));
    });
  }

  screenshot(runId: string, key: string): Buffer {
    const row = this.row(runId, key);
    const bytes = this.db
      .prepare("SELECT screenshot FROM issues WHERE id=?")
      .get(row.id)?.screenshot;
    if (!(bytes instanceof Uint8Array)) throw failure(404, "本单没有首次失败截图。");
    return Buffer.from(bytes);
  }

  beginRepair(
    runId: string,
    key: string,
    command: QaRepairRequest,
  ): { issue: QaIssue; claimed: boolean } {
    return this.write(() => {
      this.recover();
      const row = this.row(runId, key);
      const issue = this.project(row);
      if (
        !command.binding.trim() ||
        !command.controlCaseId.trim() ||
        !command.requestId.trim() ||
        issue.designCase.id === command.controlCaseId
      )
        throw failure(400, "修复尝试需要独立对照用例、绑定版本及请求标识。");
      const existing = issue.repairs.find((repair) => repair.requestId === command.requestId);
      if (existing) {
        if (
          existing.binding !== command.binding ||
          existing.controlCaseId !== command.controlCaseId
        )
          throw failure(409, "该请求已绑定另一版本或对照用例。");
        return { issue, claimed: false };
      }
      if (
        issue.status === "verified" ||
        issue.repairs.some((repair) => repair.status === "running")
      )
        throw failure(409, "缺陷单已验证或有修复正在执行。");
      this.db
        .prepare(`INSERT INTO repairs(issueId,requestId,binding,controlCaseId,state,owner,pid,startedAt)
        VALUES(?,?,?,?,'running',?,?,?)`)
        .run(
          row.id,
          command.requestId,
          command.binding,
          command.controlCaseId,
          this.owner,
          process.pid,
          Date.now(),
        );
      return { issue: this.project(row), claimed: true };
    });
  }

  private activeAttempt(issueId: number, requestId: string): AttemptRow {
    const attempt = this.db
      .prepare("SELECT * FROM repairs WHERE issueId=? AND requestId=?")
      .get(issueId, requestId) as unknown as AttemptRow | undefined;
    if (!attempt || attempt.state !== "running" || attempt.owner !== this.owner)
      throw failure(409, "修复尝试已结束或由另一执行进程持有。");
    return attempt;
  }

  progressRepair(runId: string, key: string, requestId: string, result: QaRepairResult): void {
    this.write(() => {
      const row = this.row(runId, key);
      const attempt = this.activeAttempt(row.id, requestId);
      const next = accumulated(attempt.result, result);
      this.db
        .prepare("UPDATE repairs SET result=? WHERE issueId=? AND requestId=?")
        .run(JSON.stringify(next), row.id, requestId);
    });
  }

  finishRepair(runId: string, key: string, requestId: string, result: QaRepairResult): QaIssue {
    return this.write(() => {
      const row = this.row(runId, key);
      const attempt = this.activeAttempt(row.id, requestId);
      const next = accumulated(attempt.result, result);
      const source = JSON.parse(row.snapshot) as Pick<QaIssueSource, "designCase">;
      const state = verdict(source.designCase.id, attempt.controlCaseId, next);
      this.db
        .prepare("UPDATE repairs SET state=?,result=?,finishedAt=? WHERE issueId=? AND requestId=?")
        .run(state, JSON.stringify(next), Date.now(), row.id, requestId);
      return this.project(row);
    });
  }

  close() {
    if (this.closed) return;
    this.write(() => this.markInterrupted("owner", this.owner));
    this.db.close();
    this.closed = true;
  }
}
