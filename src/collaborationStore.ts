import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CodexAuxiliaryReceipt, PreparedCodexReview } from "./codexReviewChannel.js";

export interface DesktopTarget {
  agentId: string;
  configRevision: number;
  boundAt: string;
  mainInstanceId: string;
  windowId: number;
  hostId: string;
  generation: number;
  workspaceKey: string;
  sessionId: string;
}
export interface DesktopSnapshot {
  status: string;
  title: string;
  events: Array<{ eventId: string; seq: number; type: string; timestamp: number; turnId?: string }>;
  nextSeq: number;
  truncated?: boolean;
}
interface StoredActivity {
  entries: Array<{ id: string; timestamp: number; turnId?: string; kind: string; title: string; text: string; status: string; truncated: boolean }>;
  truncated: boolean;
  observedAt: number | null;
}

export interface DesktopRecord {
  id: string;
  title: string;
  target: DesktopTarget;
  reviewerId: string;
  threadId: string;
  reviewerRevision: number;
  requestId: string;
  revision: number;
  hash: string;
  capturedAt: number;
  snapshot: DesktopSnapshot;
}
export interface Dispatch {
  requestId: string;
  kind: "runner" | "desktop";
  itemId: string;
  phase: string;
  active: number;
  messageId: string | null;
  problem: string;
  updatedAt: number;
  receipt: CodexAuxiliaryReceipt | null;
  prepared: PreparedCodexReview;
}
export function conflict(message: string): never {
  throw Object.assign(new Error(message), { status: 409 });
}
export const hashText = (value: string) => createHash("sha256").update(value).digest("hex");

export class CollaborationStore {
  private readonly db: DatabaseSync;
  constructor(dataDir: string) {
    this.db = new DatabaseSync(join(dataDir, "collaboration.sqlite"));
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS desktop_jobs(
        id TEXT PRIMARY KEY,title TEXT NOT NULL,target TEXT NOT NULL,reviewerId TEXT NOT NULL,threadId TEXT NOT NULL,reviewerRevision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS desktop_snapshots(
        jobId TEXT REFERENCES desktop_jobs(id),revision INTEGER NOT NULL,requestId TEXT NOT NULL UNIQUE,
        hash TEXT NOT NULL,capturedAt INTEGER NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(jobId,revision));
      CREATE TABLE IF NOT EXISTS desktop_activity(
        jobId TEXT PRIMARY KEY REFERENCES desktop_jobs(id), activity TEXT NOT NULL, observedAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS dispatches(
        requestId TEXT PRIMARY KEY,kind TEXT NOT NULL,itemId TEXT NOT NULL,threadId TEXT NOT NULL,phase TEXT NOT NULL,active INTEGER NOT NULL,
        prepared TEXT NOT NULL,messageId TEXT,problem TEXT NOT NULL DEFAULT '',receipt TEXT,updatedAt INTEGER NOT NULL);
      BEGIN IMMEDIATE;
      DROP INDEX IF EXISTS one_active_review_per_thread;
      CREATE UNIQUE INDEX IF NOT EXISTS active_runner_review_per_thread ON dispatches(threadId) WHERE active=1 AND kind='runner';
      COMMIT;
    `);
  }
  close() {
    this.db.close();
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  desktop(id: string): DesktopRecord {
    const row = this.db
      .prepare(
        "SELECT j.*,s.* FROM desktop_jobs j JOIN desktop_snapshots s ON j.id=s.jobId WHERE j.id=? ORDER BY revision DESC LIMIT 1",
      )
      .get(id);
    if (!row) throw Object.assign(new Error("协作记录不存在"), { status: 404 });
    return {
      ...row,
      target: JSON.parse(String(row.target)),
      snapshot: JSON.parse(String(row.snapshot)),
    } as unknown as DesktopRecord;
  }
  activity(id: string): StoredActivity {
    const row = this.db
      .prepare("SELECT activity,observedAt FROM desktop_activity WHERE jobId=?")
      .get(id);
    return row
      ? { ...JSON.parse(String(row.activity)), observedAt: Number(row.observedAt) }
      : { entries: [], truncated: false, observedAt: null };
  }
  history(id: string) {
    return this.db
      .prepare(`SELECT s.revision,s.hash,s.capturedAt,d.phase,d.receipt
    FROM desktop_snapshots s LEFT JOIN dispatches d ON d.requestId=s.requestId WHERE s.jobId=? ORDER BY s.revision DESC`)
      .all(id)
      .map((r) => ({ ...r, receipt: r.receipt ? JSON.parse(String(r.receipt)) : null }));
  }
  desktops() {
    return this.db
      .prepare("SELECT id,title,reviewerId FROM desktop_jobs ORDER BY rowid DESC")
      .all();
  }
  reserve(kind: "runner", itemId: string, p: PreparedCodexReview) {
    this.transaction(() => {
      const previous = this.db
        .prepare("SELECT kind,itemId,phase FROM dispatches WHERE requestId=?")
        .get(p.request.decisionRequestId);
      if (previous && (previous.kind !== kind || previous.itemId !== itemId || previous.phase !== "not_sent"))
        conflict("该审核请求已登记，请查看现有投递状态");
      if (this.db.prepare("SELECT 1 FROM dispatches WHERE active=1 AND kind='runner' AND threadId=?").get(p.threadId))
        conflict("此 Codex 会话有尚未结束的审核");
      if (previous)
        this.db
          .prepare("DELETE FROM dispatches WHERE requestId=? AND phase='not_sent'")
          .run(p.request.decisionRequestId);
      this.db
        .prepare(
          "INSERT INTO dispatches(requestId,kind,itemId,threadId,phase,active,prepared,updatedAt) VALUES(?,?,?,?,?,1,?,?)",
        )
        .run(
          p.request.decisionRequestId,
          kind,
          itemId,
          p.threadId,
          "sending",
          JSON.stringify(p),
          Date.now(),
        );
    });
  }
  dispatched(id: string): Dispatch | null {
    const r = this.db.prepare("SELECT * FROM dispatches WHERE requestId=?").get(id);
    return r
      ? ({
          ...r,
          prepared: JSON.parse(String(r.prepared)),
          receipt: r.receipt ? JSON.parse(String(r.receipt)) : null,
        } as unknown as Dispatch)
      : null;
  }
  active() {
    return this.db
      .prepare("SELECT requestId FROM dispatches WHERE active=1 AND kind='runner'")
      .all()
      .map((r) => String(r.requestId));
  }
  progress(id: string, phase: string, issue = "", messageId: string | null = null) {
    this.db
      .prepare(
        "UPDATE dispatches SET phase=?,problem=?,messageId=COALESCE(?,messageId),updatedAt=? WHERE requestId=? AND active=1",
      )
      .run(phase, issue, messageId, Date.now(), id);
  }
  finish(id: string, phase: string, issue = "", receipt: CodexAuxiliaryReceipt | null = null) {
    this.db
      .prepare(
        "UPDATE dispatches SET phase=?,problem=?,receipt=?,active=0,updatedAt=? WHERE requestId=? AND active=1",
      )
      .run(phase, issue, receipt ? JSON.stringify(receipt) : null, Date.now(), id);
  }
}
