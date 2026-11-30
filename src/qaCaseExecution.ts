import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { executeReviewedApiPlan, reviewedApiPlanSchema, type ReviewedApiPlan } from "./qaReviewedApiPlan.js";
import { executeReviewedBrowserPlan, reviewedBrowserPlanSchema } from "./qaReviewedBrowserPlan.js";
import type { QaRun } from "./qaLoopTypes.js";

const field = (max: number) => z.string().trim().min(1).max(max);
const submission = z.object({
  runId: z.string().uuid(), requestId: z.string().uuid(), caseHash: z.string().regex(/^[a-f0-9]{64}$/),
  caseId: field(80), expectedPreviousId: z.string().uuid().nullable(),
  outcome: z.enum(["passed", "failed", "blocked"]),
  environment: field(200), build: field(200), actual: field(8000), evidence: field(8000),
}).strict();
type Observation = Omit<z.infer<typeof submission>, "runId" | "requestId" | "caseHash">;
const apiRequest = submission.pick({runId:true, requestId:true, caseHash:true, caseId:true, build:true, expectedPreviousId:true})
  .extend({environmentId: field(200)}).strict();
type ApiCommand = z.infer<typeof apiRequest>;
const browserRequest = apiRequest.extend({accountId:field(200)});
type BrowserCommand = z.infer<typeof browserRequest>;
type SingleCommand = ApiCommand | BrowserCommand;
const regressionRequest = apiRequest.omit({caseId:true, expectedPreviousId:true}).extend({
  cases: z.array(z.object({caseId:field(80), expectedPreviousId:z.string().uuid()}).strict())
    .min(2).max(8).refine(items => new Set(items.map(item => item.caseId)).size === items.length),
}).strict();
type BatchCommand = z.infer<typeof regressionRequest>;
interface AutomaticIdentity {
  environmentId?: string;
  accountId?: string;
  accountName?: string;
  role?: string;
}
type StoredObservation = Observation & AutomaticIdentity & {source?: "api" | "browser"; hasScreenshot?: boolean};
type ExecutionRecord = Omit<Observation, "expectedPreviousId"> & AutomaticIdentity & {
  id: string; createdAt: number; previousId: string | null; source: "manual" | "api" | "browser"; hasScreenshot?: boolean;
};
interface Defect extends AutomaticIdentity {
  id: string; caseId: string; environment: string; firstFailureId: string; lastRecordId: string;
  status: "draft" | "regression_passed";
}
export interface QaApiEnvironment {id: string; name: string; baseUrl: string; appVersion: string}
interface BrowserAccount {id:string; name:string; role:string; username:string}
interface BrowserEnvironment extends QaApiEnvironment {accounts:BrowserAccount[]}
export interface QaBrowserAccess {
  environments(): BrowserEnvironment[];
  password(accountId:string): Promise<string | undefined> | string | undefined;
  browserExecutable?(): Promise<string> | string;
}
type ApiResult = Pick<Observation, "outcome" | "actual" | "evidence"> & {screenshot?:Buffer};
type ExecutionPlan = {type:"api"; plan:ReviewedApiPlan} | {
  type:"browser"; plan:z.infer<typeof reviewedBrowserPlanSchema>; account:BrowserAccount;
};

function validEnvironments<T extends QaApiEnvironment>(environments:T[]): T[] {
  return environments.flatMap(env => {
    try {
      const url = new URL(env.baseUrl);
      if (!env.id || !env.name || !["http:","https:"].includes(url.protocol) || url.username || url.password ||
          url.search || url.hash) return [];
      return [{...env,baseUrl:url.href.replace(/\/+$/,"")}];
    } catch { return []; }
  });
}
interface ApiAttempt {
  runId: string; requestId: string; caseHash: string; command: string;
  environmentId: string; environment: string; baseUrl: string; owner: number; expires: number; finished: number;
}
const failure = (status: number, message: string) => Object.assign(new Error(message), {status});

export class QaCaseExecution {
  private readonly shutdown = new AbortController();
  private readonly running = new Set<Promise<unknown>>();
  constructor(private readonly db: DatabaseSync, private readonly dataDir: string,
    private readonly configuredEnvironments: () => QaApiEnvironment[] = () => [],
    private readonly browserAccess?: QaBrowserAccess) {
    db.exec(`CREATE TABLE IF NOT EXISTS qa_case_observations(
      id TEXT PRIMARY KEY, runId TEXT NOT NULL REFERENCES qa_runs(id), caseHash TEXT NOT NULL,
      requestId TEXT NOT NULL, observation TEXT NOT NULL, createdAt INTEGER NOT NULL,
      UNIQUE(runId,requestId)
    );
    CREATE TABLE IF NOT EXISTS qa_api_attempts(
      runId TEXT NOT NULL REFERENCES qa_runs(id), requestId TEXT NOT NULL, caseHash TEXT NOT NULL,
      caseId TEXT NOT NULL, environmentId TEXT NOT NULL, environment TEXT NOT NULL, baseUrl TEXT NOT NULL,
      command TEXT NOT NULL, owner INTEGER NOT NULL, expires INTEGER NOT NULL, finished INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(runId,requestId)
    );
    CREATE TABLE IF NOT EXISTS qa_api_regressions(
      runId TEXT NOT NULL REFERENCES qa_runs(id), requestId TEXT NOT NULL, command TEXT NOT NULL, PRIMARY KEY(runId,requestId)
    );
    CREATE TABLE IF NOT EXISTS qa_browser_bindings(
      runId TEXT NOT NULL, requestId TEXT NOT NULL, accountName TEXT NOT NULL, role TEXT NOT NULL, principalHash TEXT NOT NULL,
      PRIMARY KEY(runId,requestId), FOREIGN KEY(runId,requestId) REFERENCES qa_api_attempts(runId,requestId));
    CREATE TABLE IF NOT EXISTS qa_case_screenshots(
      recordId TEXT PRIMARY KEY REFERENCES qa_case_observations(id), png BLOB NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS qa_auto_pending_scoped ON qa_api_attempts(
      runId,caseHash,caseId,environmentId,coalesce(json_extract(command,'$.accountId'),'')
    ) WHERE finished=0;
    DROP INDEX IF EXISTS qa_api_pending`);
  }

  private reviewedDesign(runId: string) {
    const row = this.db.prepare("SELECT body FROM qa_runs WHERE id=?").get(runId);
    if (!row) throw failure(404, "测试任务不存在");
    const run: QaRun = JSON.parse(String(row.body));
    const isDesign = run.taskKind === "test_cases" || (!run.taskKind && run.mode !== "shipping-demo");
    if (!isDesign || run.status !== "reviewed" || !run.designCases?.length)
      throw failure(409, "请在已复核的用例设计中登记执行结果。");
    // 采用终审时的序列化方式，保持与冻结用例原件逐字节一致。
    const caseHash = createHash("sha256").update(JSON.stringify(run.designCases, null, 2)).digest("hex");
    if (run.reviewedCaseHash !== undefined && run.reviewedCaseHash !== caseHash)
      throw failure(409, "当前用例与终审版本不一致，请核对原任务。");
    return {caseHash, cases: run.designCases, anchored: run.reviewedCaseHash === caseHash};
  }

  private project(runId: string, caseHash: string) {
    const rows = this.db.prepare(
      "SELECT id,createdAt,observation FROM qa_case_observations WHERE runId=? AND caseHash=? ORDER BY rowid",
    ).all(runId, caseHash);
    const defects = new Map<string, Defect>();
    const records: ExecutionRecord[] = rows.map(row => {
      const {expectedPreviousId, ...observed}: StoredObservation = JSON.parse(String(row.observation));
      const id = String(row.id);
      const key = JSON.stringify([observed.caseId, observed.source || "manual", observed.environmentId ?? observed.environment,observed.accountId]);
      const defect = defects.get(key);
      if (!defect && observed.outcome === "failed") {
        defects.set(key, {id: "D-" + id, caseId: observed.caseId, environment: observed.environment,
          ...(observed.environmentId && {environmentId: observed.environmentId}),
          ...(observed.accountId && {accountId:observed.accountId,accountName:observed.accountName,role:observed.role}), firstFailureId: id, lastRecordId: id, status: "draft"});
      } else if (defect && observed.outcome !== "blocked") {
        defect.lastRecordId = id;
        defect.status = observed.outcome === "passed" ? "regression_passed" : "draft";
      }
      return {id, createdAt: Number(row.createdAt), previousId: expectedPreviousId, source: "manual", ...observed};
    });
    const pending = this.db.prepare(`SELECT a.caseId,a.environmentId,a.environment,json_extract(a.command,'$.build') AS build,
      json_extract(a.command,'$.accountId') AS accountId,b.accountName,b.role
      FROM qa_api_attempts a LEFT JOIN qa_browser_bindings b USING(runId,requestId)
      WHERE a.runId=? AND a.caseHash=? AND a.finished=0 ORDER BY a.rowid`).all(runId, caseHash);
    const activeApiRuns = pending.map(row => ({caseId:String(row.caseId), environmentId:String(row.environmentId),
      environment:String(row.environment), build:String(row.build),
      ...(row.accountId ? {source:"browser" as const, accountId:String(row.accountId),accountName:String(row.accountName),role:String(row.role)} : {})}));
    return {runId, caseHash, records, defects: [...defects.values()], ...(activeApiRuns.length > 0 && {activeApiRuns})};
  }

  private async historicalReview(runId: string, caseHash: string) {
    const read = async (file: string) => {
      try { return await readFile(join(this.dataDir, "qa-loops", runId, file)); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw failure(500, "无法读取终审原件，请检查任务存储。");
      }
    };
    const missing = "缺少本版的独立终审原件，可查看历史；恢复原件后可登记或导出。";
    // 先看最后的送审版本；不拿较早的批准代替缺失或被退回的最终版。
    for (const revision of [2, 1]) {
      const [review, cases] = await Promise.all([
        read(`design-review-r${revision}.json`), read(`design-cases-r${revision}.json`),
      ]);
      if (!review && !cases) continue;
      if (!review || !cases) return missing;
      let receipt;
      try { receipt = JSON.parse(review.toString("utf8")); }
      catch { throw failure(409, "归档的用例终审回执无法核验。"); }
      if (receipt?.decision !== "approve" || receipt.revision !== revision || receipt.caseHash !== caseHash ||
          createHash("sha256").update(cases).digest("hex") !== caseHash)
        throw failure(409, "当前用例与归档终审原件不一致，无法确认批准版本。");
      return;
    }
    return missing;
  }

  async get(runId: string) {
    const design = this.reviewedDesign(runId);
    const reason = design.anchored ? undefined : await this.historicalReview(runId, design.caseHash);
    this.recover(runId);
    return this.atomic(() => {
      const current = this.reviewedDesign(runId);
      if (current.caseHash !== design.caseHash || current.anchored !== design.anchored)
        throw failure(409,"核验期间批准版本有变化，请重新读取。");
      return {...this.project(runId, design.caseHash), ...(reason && {readOnlyReason: reason})};
    }, "read");
  }

  async append(runId: string, body: unknown) {
    const parsed = submission.safeParse(body);
    if (!parsed.success) throw failure(400, "请指定任务、用例、环境、构建版本、结果、实际观察和证据，并保留原请求标识。");
    const {runId: selected, caseHash, requestId, ...observation} = parsed.data;
    if (selected !== runId) throw failure(409, "当前任务与提交的执行记录不一致。");
    const baseline = this.reviewedDesign(runId);
    if (!baseline.anchored) {
      const reason = await this.historicalReview(runId, baseline.caseHash);
      if (reason) throw failure(409, reason);
    }
    const payload = JSON.stringify(observation);
    return this.atomic(() => {
      const design = this.reviewedDesign(runId);
      if (design.caseHash !== baseline.caseHash || design.caseHash !== caseHash || !design.cases.some(item => item.id === observation.caseId))
        throw failure(409, "所选用例或用例版本已变化，请刷新后核对。");
      const existing = this.db.prepare(
        "SELECT observation,caseHash FROM qa_case_observations WHERE runId=? AND requestId=?",
      ).get(runId, requestId);
      if (this.attempt(runId, requestId) || this.group(runId, requestId)) throw failure(409, "此请求标识已绑定自动执行。");
      if (existing && (existing.observation !== payload || existing.caseHash !== caseHash))
        throw failure(409, "此请求标识已登记其他执行结果。");
      if (!existing) {
        const previous = this.db.prepare(`SELECT id FROM qa_case_observations WHERE runId=? AND caseHash=?
          AND json_extract(observation,'$.caseId')=? AND json_extract(observation,'$.environment')=?
          AND json_extract(observation,'$.environmentId') IS NULL
          ORDER BY rowid DESC LIMIT 1`).get(runId, caseHash, observation.caseId, observation.environment);
        if ((previous?.id ?? null) !== observation.expectedPreviousId)
          throw failure(409, "同一环境已有更新的执行记录，请先核对最新结果再提交。");
        this.insert(runId, caseHash, requestId, observation);
      }
      return this.project(runId, caseHash);
    });
  }
  private insert(runId: string, caseHash: string, requestId: string, observation: StoredObservation) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO qa_case_observations(id,runId,caseHash,requestId,observation,createdAt)
      VALUES(?,?,?,?,?,?)`).run(id, runId, caseHash, requestId, JSON.stringify(observation), Date.now());
    return id;
  }

  private atomic<T>(operation: () => T, mode: "read" | "write" = "write"): T {
    this.db.exec(mode === "read" ? "BEGIN" : "BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && !("status" in error)) throw failure(500, "无法读写执行记录，请检查本机存储后重试。");
      throw error;
    }
  }

  private attempt(runId: string, requestId: string) {
    return this.db.prepare("SELECT * FROM qa_api_attempts WHERE runId=? AND requestId=?")
      .get(runId, requestId) as unknown as ApiAttempt | undefined;
  }
  private group(runId: string, requestId: string) {
    return this.db.prepare("SELECT command FROM qa_api_regressions WHERE runId=? AND requestId=?")
      .get(runId, requestId);
  }
  private finish(row: ApiAttempt, result: ApiResult) {
    const change = this.db.prepare("UPDATE qa_api_attempts SET finished=1 WHERE runId=? AND requestId=? AND finished=0")
      .run(row.runId, row.requestId);
    if (!change.changes) return;
    const command: SingleCommand = JSON.parse(row.command);
    const {screenshot,...observation} = result;
    let identity: Pick<StoredObservation,"source" | "accountId" | "accountName" | "role"> = {source:"api"};
    if ("accountId" in command) {
      const binding = this.db.prepare("SELECT accountName,role FROM qa_browser_bindings WHERE runId=? AND requestId=?")
        .get(row.runId,row.requestId);
      if (!binding) throw failure(500,"网页实测缺少已登记的账号身份，无法保存结果。");
      identity = {source:"browser",accountId:command.accountId,accountName:String(binding.accountName),role:String(binding.role)};
    }
    const recordId = this.insert(row.runId, row.caseHash, row.requestId, {caseId: command.caseId, expectedPreviousId: command.expectedPreviousId,
      build: command.build, ...identity,environmentId:row.environmentId, environment:row.environment, ...observation,
      ...(screenshot && {hasScreenshot:true})});
    if (screenshot) this.db.prepare("INSERT INTO qa_case_screenshots(recordId,png) VALUES(?,?)").run(recordId,screenshot);
  }

  private recover(runId: string) {
    const active = this.db.prepare("SELECT * FROM qa_api_attempts WHERE runId=? AND finished=0")
      .all(runId) as unknown as ApiAttempt[];
    for (const row of active) {
      let interrupted = row.expires <= Date.now();
      if (!interrupted && row.owner !== process.pid) {
        try { process.kill(row.owner, 0); }
        catch (error) { interrupted = (error as NodeJS.ErrnoException).code === "ESRCH"; }
      }
      if (interrupted) this.atomic(() => this.finish(row, {outcome:"blocked", actual:"运行中断，未能取得可核验的完整响应。",
        evidence:"已保存原请求及环境，未取得完整断言记录。可针对同一用例重新发起回归。"}));
    }
  }

  private browserEnvironments() {
    return validEnvironments(this.browserAccess?.environments() ?? []).filter(env => {
      const {protocol,hostname} = new URL(env.baseUrl);
      return protocol === "https:" || /^(?:127(?:\.\d+){3}|localhost|\[::1\])$/.test(hostname);
    });
  }

  async listEnvironments(runId: string) {
    const view = await this.get(runId);
    if (view.readOnlyReason) throw failure(409, view.readOnlyReason);
    return {environments:validEnvironments(this.configuredEnvironments())};
  }

  async listBrowserEnvironments(runId:string) {
    const view = await this.get(runId);
    if (view.readOnlyReason) throw failure(409, view.readOnlyReason);
    return {environments:this.browserEnvironments().map(({accounts,...env}) => ({
      ...env,accounts:accounts.map(({id,name,role}) => ({id,name,role})),
    }))};
  }

  screenshot(runId:string, recordId:string): Buffer {
    const image = this.db.prepare(`SELECT s.png FROM qa_case_screenshots s JOIN qa_case_observations o ON o.id=s.recordId
      WHERE o.runId=? AND o.id=?`).get(runId,recordId);
    if (!image) throw failure(404,"此任务的执行记录没有网页截图。");
    return Buffer.from(image.png as Uint8Array);
  }

  async runBrowser(runId:string, body:unknown) {
    const parsed = browserRequest.safeParse(body);
    if (!parsed.success) throw failure(400,"运行网页需要任务、用例版本、环境、账号、构建及前次记录。");
    return this.track(runId,parsed.data);
  }

  async run(runId: string, body: unknown) {
    const parsed = apiRequest.safeParse(body);
    if (!parsed.success) throw failure(400,"运行需要任务、用例版本、测试环境、构建及前次执行标识。");
    return this.track(runId, parsed.data);
  }

  async runRegression(runId: string, body: unknown) {
    const parsed = regressionRequest.safeParse(body);
    if (!parsed.success) throw failure(400,"请为同一环境选择 2 至 8 条不同的用例，并指定各自上次自动执行的记录。");
    return this.track(runId, parsed.data);
  }

  private async track(runId: string, cmd: SingleCommand | BatchCommand) {
    if (this.shutdown.signal.aborted) throw failure(503,"工作台正在关闭。");
    const job = this.executeRequest(runId, cmd);
    this.running.add(job);
    try { return await job; } finally { this.running.delete(job); }
  }

  private reserve(command: SingleCommand, cases: NonNullable<QaRun["designCases"]>, environment: QaApiEnvironment | BrowserEnvironment) {
    const {runId,requestId,caseId,caseHash} = command;
    const item = cases.find(c => c.id === caseId);
    let execution:ExecutionPlan;
    let principalHash:string | null = null;
    const accountId = "accountId" in command ? command.accountId : null;
    if (accountId !== null) {
      const plan = reviewedBrowserPlanSchema.safeParse(item?.browserPlan);
      if (!plan.success) throw failure(409,`用例 ${caseId} 缺少经终审的网页断言。`);
      const account = "accounts" in environment && environment.accounts.find(a => a.id === accountId);
      if (!account || !account.username || account.role !== plan.data.role)
        throw failure(409,"测试账号与批准的访问角色或环境不符。");
      principalHash = createHash("sha256").update(JSON.stringify([account.username,account.role])).digest("hex");
      execution = {type:"browser",plan:plan.data,account:{...account}};
    } else {
      const plan = reviewedApiPlanSchema.safeParse(item?.apiPlan);
      if (!plan.success) throw failure(409,`用例 ${caseId} 缺少经终审的可执行 API 断言。`);
      execution = {type:"api",plan:plan.data};
    }
    const previous = this.db.prepare(`SELECT a.baseUrl,a.finished,o.id,b.principalHash FROM qa_api_attempts a
      LEFT JOIN qa_case_observations o ON a.runId=o.runId AND a.requestId=o.requestId
      LEFT JOIN qa_browser_bindings b ON a.runId=b.runId AND a.requestId=b.requestId
      WHERE a.runId=? AND a.caseHash=? AND a.caseId=? AND a.environmentId=? AND json_extract(a.command,'$.accountId') IS ?
      ORDER BY a.rowid DESC LIMIT 1`).get(runId,caseHash,caseId,environment.id,accountId);
    if (previous && previous.principalHash !== principalHash)
      throw failure(409,"测试账号身份已变化，请为新身份选择独立账号。");
    if (previous && !previous.finished) throw failure(409,`用例 ${caseId} 在此环境已有执行进行中。`);
    if (previous && previous.baseUrl !== environment.baseUrl)
      throw failure(409,"测试环境地址已变化，请核对并为新目标选择独立环境。");
    if ((previous?.id ?? null) !== command.expectedPreviousId)
      throw failure(409,`用例 ${caseId} 在此环境的前次自动记录已变化，请先核对再运行。`);
    this.db.prepare(`INSERT INTO qa_api_attempts(runId,requestId,caseHash,caseId,environmentId,environment,baseUrl,command,owner,expires)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(runId,requestId,caseHash,caseId,environment.id,environment.name,
      environment.baseUrl,JSON.stringify(command),process.pid,Date.now()+90_000);
    if (execution.type === "browser") {
      this.db.prepare("INSERT INTO qa_browser_bindings(runId,requestId,accountName,role,principalHash) VALUES(?,?,?,?,?)")
        .run(runId,requestId,execution.account.name,execution.account.role,principalHash);
    }
    return {row:this.attempt(runId,requestId)!,execution};
  }

  private async executeRequest(runId: string, cmd: SingleCommand | BatchCommand) {
    if (cmd.runId !== runId) throw failure(409,"执行请求指向其他任务。");
    const baseline = await this.get(runId);
    if (this.shutdown.signal.aborted) throw failure(503,"工作台正在关闭。");
    if (baseline.readOnlyReason || baseline.caseHash !== cmd.caseHash)
      throw failure(409,baseline.readOnlyReason || "批准的用例版本已变化。");

    // 批次内的子请求使用保留命名空间，客户端单例和人工入口均只接受 UUID。
    // 用户选择顺序不改变组身份或断言，各成员都基于自己的上次实测。
    const batch = "cases" in cmd;
    const members = batch ? [...cmd.cases].sort((a,b) => a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0) : [];
    const serialized = JSON.stringify(batch ? {...cmd,cases:members} : cmd);
    const commands = batch ? members.map(({caseId, expectedPreviousId}): ApiCommand => ({
      runId,requestId:`regression:${cmd.requestId}:${caseId}`,caseId,expectedPreviousId,
      caseHash:cmd.caseHash,environmentId:cmd.environmentId,build:cmd.build,
    })) : [cmd];
    const claims = this.atomic(() => {
      const design = this.reviewedDesign(runId);
      if (design.caseHash !== cmd.caseHash) throw failure(409,"批准的用例版本已变化。");
      const group = this.group(runId,cmd.requestId);
      const single = this.attempt(runId,cmd.requestId);
      if ((batch && single) || (!batch && group))
        throw failure(409,"此请求标识已绑定其他执行。");
      const stored = batch ? group : single;
      if (stored) {
        if (stored.command !== serialized) throw failure(409,"该请求标识已绑定其他执行。");
        if (commands.some(c => !this.attempt(runId,c.requestId)?.finished))
          throw Object.assign(failure(409,"该请求已在运行，请稍后以同一请求重试。"), {code:"API_REQUEST_IN_PROGRESS"});
        return [];
      }
      if (this.db.prepare("SELECT 1 FROM qa_case_observations WHERE runId=? AND requestId=?").get(runId,cmd.requestId))
        throw failure(409,"该请求标识已有实测记录。");
      const available = "accountId" in cmd ? this.browserEnvironments() : validEnvironments(this.configuredEnvironments());
      const environment = available.find(env => env.id === cmd.environmentId);
      if (!environment) throw failure(409,"测试环境不存在或不支持 HTTP，请重新选择。");
      if (batch) this.db.prepare("INSERT INTO qa_api_regressions(runId,requestId,command) VALUES(?,?,?)")
        .run(runId,cmd.requestId,serialized);
      return commands.map(member => this.reserve(member,design.cases,environment));
    });
    const signal = AbortSignal.any([this.shutdown.signal,AbortSignal.timeout(60_000)]);
    // 事务提交后才对外请求；一条失败或受阻均保留其余独立成员的实测结果。
    const finished = await Promise.allSettled(claims.map(claim => this.executeClaim(claim,signal)));
    for (const item of finished) if (item.status === "rejected") throw item.reason;
    return this.atomic(() => this.project(runId,cmd.caseHash),"read");
  }

  private async executeClaim(claim: {row:ApiAttempt; execution:ExecutionPlan}, signal:AbortSignal) {
    const {row,execution} = claim;
    let observed:ApiResult;
    try {
      if (execution.type === "browser") {
        const [password,browserExecutable] = await Promise.all([
          this.browserAccess!.password(execution.account.id),
          this.browserAccess!.browserExecutable?.(),
        ]);
        if (this.attempt(row.runId,row.requestId)?.finished) return;
        signal.throwIfAborted();
        // 取密期间可能切换目标或替换登录身份，发送凭据前再核对此次批准的绑定。
        const environment = this.browserEnvironments().find(env => env.id === row.environmentId);
        const account = environment?.accounts.find(candidate => candidate.id === execution.account.id);
        if (!password) {
          observed = {outcome:"blocked",actual:"所选测试账号缺少凭据。",evidence:"未打开测试页面，请检查该环境账号的密码配置。"};
        } else if (environment?.baseUrl !== row.baseUrl || account?.username !== execution.account.username ||
                   account?.role !== execution.account.role) {
          observed = {outcome:"blocked",actual:"运行前测试环境或账号身份发生变化。",evidence:"未发送登录凭据，请核对配置。"};
        } else {
          observed = await executeReviewedBrowserPlan(execution.plan,row.baseUrl,{username:account.username,password},signal,browserExecutable);
        }
      } else {
        observed = await executeReviewedApiPlan(execution.plan,row.baseUrl,signal);
      }
    } catch {
      observed = {outcome:"blocked",actual:"未取得完整执行断言。",evidence:"请求已受理，执行器未返回可核验结果。"};
    }
    this.atomic(() => this.finish(row,observed));
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.running);
  }
}
