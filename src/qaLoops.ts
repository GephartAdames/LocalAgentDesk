import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type CaptureDocumentVision, maxQaDocumentBytes, qaDocumentName, readQaRequirementDocument } from "./qaLoopDocument.js";
import type { Lane, QaActivity, QaAgent, QaEvent, QaRun, QaView } from "./qaLoopTypes.js";
import { QaCaseExecution, type QaBrowserAccess, type QaApiEnvironment } from "./qaCaseExecution.js";
import { runQaWorkflow } from "./qaLoopWorkflow.js";
import { QaIssueWorkflow } from "./qaIssueWorkflow.js";
import { explainArchivedDesignError, readStoredRun } from "./qaLoopHistory.js";

const task = z
  .object({
    title: z.string().trim().min(1).max(120),
    requestId: z.string().uuid().optional(),
    executorRuntime: z.enum(["langgraph", "zcode"]).optional(),
    // 上一版页面可能仍带此常量；兼容其请求形状，工作流只取本次提交的材料。
    mode: z.literal("requirements").optional(),
  })
  .strict();
const textInput = task.extend({ requirement: z.string().trim().min(1).max(8000) });
const fileInput = task
  .extend({ requestId: z.string().uuid(), instruction: z.string().trim().max(8000).optional() })
  .transform((data) => ({ ...data, requirement: "" }));
const fileSource = z.object({ name: qaDocumentName, bytes: z.custom<Buffer>(Buffer.isBuffer) }).strict();
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
interface QaSubscription {
  snapshot: (view: QaView) => void;
  delta?: (event: QaEvent) => void;
}
export class QaLoops {
  readonly caseExecution: QaCaseExecution;
  readonly issues: QaIssueWorkflow;
  private readonly db: DatabaseSync;
  private readonly jobs = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private readonly listeners = new Map<string, Set<QaSubscription>>();
  private closed = false;
  constructor(
    private readonly dataDir: string,
    private readonly agents: { executor: QaAgent; codex: QaAgent },
    environments?: () => QaApiEnvironment[],
    browserAccess?: QaBrowserAccess,
    private readonly captureDocumentVision?: CaptureDocumentVision,
  ) {
    this.db = new DatabaseSync(join(dataDir, "qa-loops.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=4000;
      CREATE TABLE IF NOT EXISTS qa_runs(id TEXT PRIMARY KEY,request TEXT UNIQUE,owner INTEGER NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS qa_documents(runId TEXT PRIMARY KEY REFERENCES qa_runs(id),bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS qa_events(id TEXT NOT NULL,seq INTEGER NOT NULL,at INTEGER NOT NULL,lane TEXT NOT NULL,text TEXT NOT NULL,streamId TEXT,activity TEXT,PRIMARY KEY(id,seq));`);
    this.caseExecution = new QaCaseExecution(this.db, dataDir, environments, browserAccess);
    this.issues = new QaIssueWorkflow(dataDir, this.caseExecution, id => this.get(id), browserAccess?.browserExecutable);
    const columns = this.db.prepare("PRAGMA table_info(qa_events)").all().map(column => column.name);
    if (!columns.includes("streamId")) this.db.exec("ALTER TABLE qa_events ADD COLUMN streamId TEXT");
    if (!columns.includes("activity")) this.db.exec("ALTER TABLE qa_events ADD COLUMN activity TEXT");
    for (const row of this.db
      .prepare("SELECT owner,body FROM qa_runs WHERE status='running' AND json_extract(body,'$.executorRuntime')='langgraph'")
      .all()) {
      try {
        process.kill(Number(row.owner), 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        const r: QaRun = JSON.parse(String(row.body));
        r.status = "blocked";
        r.error = "上次服务退出，运行中断；已保留当时的测试与缺陷记录";
        this.record(r, "system", r.error);
      }
    }
  }
  get executors(): ["langgraph"] {
    return ["langgraph"];
  }
  list(): Pick<QaRun, "id" | "title" | "createdAt" | "status" | "mode" | "taskKind">[] {
    return this.db
      .prepare("SELECT body FROM qa_runs ORDER BY rowid DESC")
      .all()
      .map((row) => {
        const { id, title, status, createdAt, mode, taskKind } = readStoredRun(String(row.body));
        return { id, title, status, createdAt, ...(mode && { mode }), ...(taskKind && { taskKind }) };
      });
  }
  get(id: string): QaView {
    const row = this.db.prepare("SELECT body FROM qa_runs WHERE id=?").get(id);
    if (!row) throw Object.assign(new Error("测试任务不存在"), { status: 404 });
    const rows = this.db.prepare("SELECT seq,at,lane,text,streamId,activity FROM qa_events WHERE id=? ORDER BY seq")
      .all(id) as unknown as Array<Omit<QaEvent, "activity" | "lane"> & { activity: QaActivity | null; lane: Lane | "zcode" }>;
    const events: QaEvent[] = rows.map(({ activity, lane, ...event }) => ({
      ...event, lane: lane === "zcode" ? "executor" : lane, ...(activity && { activity }),
    }));
    return explainArchivedDesignError({ ...readStoredRun(String(row.body)), events });
  }
  private record(run: QaRun, lane: Lane, text: string, streamId?: string, activity?: QaActivity) {
    const at = Date.now();
    const isDelta = Boolean(streamId) && !activity;
    let seq: number;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // 每片公开文字只新增事件。阶段、结论和结果变更仍和对应事件一并提交。
      if (!isDelta && !activity)
        this.db.prepare("UPDATE qa_runs SET status=?,body=? WHERE id=?").run(run.status, JSON.stringify(run), run.id);
      const row = this.db
        .prepare(
          "INSERT INTO qa_events(id,seq,at,lane,text,streamId,activity) SELECT ?,COALESCE(MAX(seq),0)+1,?,?,?,?,? FROM qa_events WHERE id=? RETURNING seq",
        )
        .get(run.id, at, lane, text, streamId ?? null, activity ?? null, run.id);
      seq = Number(row!.seq);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const subs = this.listeners.get(run.id);
    if (subs?.size) {
      let view: QaView | undefined;
      for (const listener of subs) {
        try {
          if (isDelta && listener.delta) listener.delta({ seq, at, lane, text, streamId });
          else listener.snapshot(view ??= this.get(run.id));
        } catch {
          subs.delete(listener);
        }
      }
    }
  }
  create(body: unknown, document?: { name: string; bytes: Buffer }): QaView {
    if (this.closed) throw new Error("工作台正在关闭");
    const parsed = (document ? fileInput : textInput).safeParse(body);
    if (!parsed.success) {
      const message = parsed.error.issues.some((issue) => issue.path[0] === "executorRuntime")
        ? "请选择有效的任务执行者"
        : parsed.error.issues.some((issue) => issue.path[0] === "mode")
        ? "此请求包含已停用的选项，请刷新后使用当前需求重新提交"
        : document
          ? "文档任务需要任务名称（1–120 字）和 UUID 请求标识，不能同时提交需求正文"
          : "请提供任务名称（1–120 字）和需求正文（1–8000 字），请求标识须为 UUID";
      throw Object.assign(new Error(message), { status: 400 });
    }
    const instruction = "instruction" in parsed.data && typeof parsed.data.instruction === "string"
      ? parsed.data.instruction : undefined;
    let metadata: QaRun["document"];
    if (document) {
      if (!fileSource.safeParse(document).success)
        throw Object.assign(new Error("请提供 .docx、Markdown 或 TXT 文档的有效文件名与原件"), { status: 400 });
      if (document.bytes.length === 0)
        throw Object.assign(new Error("需求文件为空或没有上传原件"), { status: 400 });
      if (document.bytes.length > maxQaDocumentBytes)
        throw Object.assign(new Error("需求文件超过 20 MiB"), { status: 413 });
      metadata = { name: document.name, size: document.bytes.length, sha256: hash(document.bytes) };
    }
    const { title, requirement, requestId = randomUUID() } = parsed.data;
    if (parsed.data.executorRuntime === "zcode")
      throw Object.assign(new Error("此执行器已退役，请使用 LocalAgent 重新提交任务。"), { status: 409 });
    const executorRuntime = "langgraph";
    const run: QaRun = {
      id: randomUUID(),
      executorRuntime,
      title,
      requirement,
      ...(metadata && { document: metadata }),
      status: "running",
      stage: "task_routing",
      taskKind: "pending",
      ...(instruction && { instruction }),
      createdAt: Date.now(),
      cases: [],
      attempts: 0,
      bugs: [],
      evidence: [],
    };
    // 先冻结原件再启动工作流。重试和并发创建均绑定同一份已提交的字节与任务。
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT id FROM qa_runs WHERE request=?").get(requestId);
      if (row) {
        const existing = this.get(String(row.id));
        // 旧示例和新版文档任务可能使用同一份材料。请求重试不得把旧示例当成本次结果。
        const documentTask = existing.mode
          ? existing.mode === "requirements"
          : Boolean(existing.taskKind) || Array.isArray(existing.designCases);
        if (!documentTask)
          throw Object.assign(new Error("该请求标识属于旧版任务，请重新提交当前需求"), { status: 409 });
        if ((existing.executorRuntime ?? "zcode") !== executorRuntime)
          throw Object.assign(new Error("相同请求标识已绑定其他执行者"), { status: 409 });
        if (existing.title !== title || existing.requirement !== requirement ||
            (existing.instruction || "") !== (instruction || "") ||
            existing.document?.name !== metadata?.name || existing.document?.sha256 !== metadata?.sha256)
          throw Object.assign(new Error("相同请求标识已绑定其他版本的需求"), { status: 409 });
        this.db.exec("COMMIT");
        return existing;
      }
      this.db.prepare("INSERT INTO qa_runs(id,request,owner,status,body) VALUES(?,?,?,?,?)")
        .run(run.id, requestId, process.pid, run.status, JSON.stringify(run));
      if (document)
        this.db.prepare("INSERT INTO qa_documents(runId,bytes) VALUES(?,?)").run(run.id, document.bytes);
      const message = document ? "已保存需求原件，正在读取文档" : "已保存本次任务的需求正文";
      this.db.prepare("INSERT INTO qa_events(id,seq,at,lane,text) VALUES(?,1,?,'system',?)")
        .run(run.id, run.createdAt, message);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    const abort = new AbortController();
    const done = this.readRequirement(run, abort.signal)
      .then((material) => {
        abort.signal.throwIfAborted();
        return runQaWorkflow(
          run, material, join(this.dataDir, "qa-loops", run.id), this.agents, abort.signal,
          (lane, text, streamId, activity) => this.record(run, lane, text, streamId, activity),
        );
      })
      .catch((err: unknown) => {
        run.status = "blocked";
        run.error = abort.signal.aborted
          ? "工作台已关闭，任务中断"
          : (err instanceof Error ? err.message : String(err)).slice(0, 1500);
        this.record(run, "system", run.error);
      })
      .finally(() => this.jobs.delete(run.id));
    this.jobs.set(run.id, { abort, done });
    return this.get(run.id);
  }
  private async readRequirement(run: QaRun, signal: AbortSignal): Promise<string> {
    if (!run.document) return run.requirement;
    const data = this.db.prepare("SELECT bytes FROM qa_documents WHERE runId=?").get(run.id)?.bytes;
    if (!(data instanceof Uint8Array) || data.length !== run.document.size || hash(data) !== run.document.sha256)
      throw new Error("已保存的需求原件与任务不一致");
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return readQaRequirementDocument(run.document.name, bytes, signal, this.captureDocumentVision);
  }
  subscribe(id: string, snapshot: (view: QaView) => void, delta?: (event: QaEvent) => void): () => void {
    const view = this.get(id);
    const set = this.listeners.get(id) ?? new Set<QaSubscription>();
    const listener = { snapshot, delta };
    this.listeners.set(id, set);
    set.add(listener);
    snapshot(view);
    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(id);
    };
  }
  async wait(id: string) {
    await this.jobs.get(id)?.done;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const { abort } of this.jobs.values()) abort.abort();
    await Promise.allSettled([...this.jobs.values()].map((j) => j.done));
    await this.issues.close();
    await this.caseExecution.close();
    this.db.close();
  }
}
