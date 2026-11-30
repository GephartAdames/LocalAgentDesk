import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { QaCaseExecution } from "./qaCaseExecution.js";
import { QaIssueTracker, type QaIssue, type QaRepairResult } from "./qaIssueTracker.js";
import { loadQaRepairBinding, runQaIssueRepair } from "./qaIssueRepair.js";
import { reviewedBrowserPlanSchema } from "./qaReviewedBrowserPlan.js";
import type { QaRun } from "./qaLoopTypes.js";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const sourceRequest = z.object({ caseHash: hash, firstFailureId: z.string().uuid() }).strict();
const repairRequest = sourceRequest
  .extend({ requestId: z.string().uuid(), bindingRevision: hash })
  .strict();
const fault = (status: number, message: string) => Object.assign(new Error(message), { status });

function issueView(issue: QaIssue) {
  const last = issue.repairs.at(-1);
  return {
    id: issue.key,
    runId: issue.runId,
    caseHash: issue.caseHash,
    firstFailureId: issue.firstFailureId,
    caseId: issue.designCase.id,
    title: issue.designCase.title,
    createdAt: issue.createdAt,
    status: last?.status === "running" ? "verifying" : issue.status,
    actual: issue.observation.actual,
    evidence: issue.observation.evidence,
    environment: issue.observation.environment,
    build: issue.observation.build,
    role: issue.observation.role,
    hasScreenshot: issue.hasScreenshot,
    screenshotSha256: issue.screenshotSha256,
    canRepair: false,
    ...(last && {
      repair: {
        status: last.status,
        requestId: last.requestId,
        controlCaseId: last.controlCaseId,
        checks: [],
        ...last.result,
      },
    }),
  };
}

export class QaIssueWorkflow {
  private store?: QaIssueTracker;
  private readonly shutdown = new AbortController();
  private readonly jobs = new Set<Promise<unknown>>();
  constructor(
    private readonly dataDir: string,
    private readonly execution: QaCaseExecution,
    private readonly readRun: (id: string) => QaRun,
    private readonly executable?: () => Promise<string> | string,
  ) {}

  private db() {
    if (this.shutdown.signal.aborted) throw fault(503, "工作台正在关闭。");
    return (this.store ??= new QaIssueTracker(this.dataDir));
  }

  async list(runId: string) {
    const { caseHash } = await this.execution.get(runId);
    return { issues: this.db().list(runId, caseHash).map(issueView) };
  }

  async file(runId: string, body: unknown) {
    const parsed = sourceRequest.safeParse(body);
    if (!parsed.success) throw fault(400, "请指定用例版本及首次失败记录。");
    const { caseHash, firstFailureId } = parsed.data;
    const ledger = await this.execution.get(runId);
    if (ledger.readOnlyReason || ledger.caseHash !== caseHash)
      throw fault(409, ledger.readOnlyReason || "用例版本已变化。");
    const observation = ledger.records.find((row) => row.id === firstFailureId);
    const designCase = this.readRun(runId).designCases?.find(
      (item) => item.id === observation?.caseId,
    );
    if (
      !designCase?.browserPlan ||
      observation?.source !== "browser" ||
      observation.outcome !== "failed" ||
      !observation.hasScreenshot ||
      !ledger.defects.some((item) => item.firstFailureId === firstFailureId)
    )
      throw fault(409, "提单必须取自本任务中已复核网页用例的首次失败和原始截图。");
    const screenshot = this.execution.screenshot(runId, firstFailureId);
    const ticket = this.db().file(
      { runId, caseHash, firstFailureId, designCase, observation },
      screenshot,
    );
    return this.detail(runId, ticket.key);
  }

  screenshot(runId: string, key: string) {
    return this.db().screenshot(runId, key);
  }

  private async offer(issue: QaIssue) {
    const { environmentId, accountId, role, build } = issue.observation;
    if (!environmentId || !accountId || !role) return null;
    const binding = await loadQaRepairBinding(this.dataDir, {
      runId: issue.runId,
      caseHash: issue.caseHash,
      environmentId,
      accountId,
      role,
      build,
      caseId: issue.designCase.id,
    });
    if (!binding) return null;
    const ledger = await this.execution.get(issue.runId);
    if (ledger.caseHash !== issue.caseHash || ledger.readOnlyReason)
      throw fault(409, "原任务的批准版本已变化或无法核验。");
    const cases = this.readRun(issue.runId).designCases || [];
    const primary = reviewedBrowserPlanSchema.safeParse(
      cases.find((row) => row.id === binding.originCaseId)?.browserPlan,
    );
    const neighbour = reviewedBrowserPlanSchema.safeParse(
      cases.find((row) => row.id === binding.controlCaseId)?.browserPlan,
    );
    if (
      !primary.success ||
      !neighbour.success ||
      primary.data.role !== role ||
      neighbour.data.role !== role ||
      JSON.stringify(primary.data) === JSON.stringify(neighbour.data)
    )
      throw fault(409, "本次绑定缺少同版、同角色且可独立核验的相邻用例。");
    return {
      binding,
      origin: { id: binding.originCaseId, browserPlan: primary.data },
      control: { id: binding.controlCaseId, browserPlan: neighbour.data },
    };
  }

  async detail(runId: string, key: string) {
    const ticket = this.db().get(runId, key);
    const view = issueView(ticket);
    if (view.status !== "open") return view;
    try {
      const offer = await this.offer(ticket);
      return offer
        ? { ...view, canRepair: true, bindingRevision: offer.binding.fingerprint }
        : { ...view, repairUnavailableReason: "这条失败尚未绑定可修复的本地测试仓库。" };
    } catch (error) {
      return {
        ...view,
        repairUnavailableReason: error instanceof Error ? error.message : "无法读取本机修复绑定。",
      };
    }
  }

  repair(runId: string, key: string, body: unknown) {
    const work = this.execute(runId, key, body);
    this.jobs.add(work);
    void work.finally(() => this.jobs.delete(work)).catch(() => {});
    return work;
  }

  private async execute(runId: string, key: string, body: unknown) {
    const parsed = repairRequest.safeParse(body);
    if (!parsed.success)
      throw fault(400, "修复请求需要用例版本、首次失败编号、绑定版本和请求标识。");
    const cmd = parsed.data;
    const db = this.db();
    const issue = db.get(runId, key);
    if (issue.firstFailureId !== cmd.firstFailureId || issue.caseHash !== cmd.caseHash)
      throw fault(409, "修复请求与这张缺陷单不匹配。");
    const existing = issue.repairs.find((attempt) => attempt.requestId === cmd.requestId);
    if (existing) {
      if (existing.binding !== cmd.bindingRevision)
        throw fault(409, "本次请求已绑定其他修复版本。");
      return this.detail(runId, key);
    }
    const offer = await this.offer(issue);
    if (!offer || offer.binding.fingerprint !== cmd.bindingRevision)
      throw fault(409, "本机修复绑定已变化，请重新打开缺陷单核对。");
    this.shutdown.signal.throwIfAborted();
    const claim = db.beginRepair(runId, key, {
      requestId: cmd.requestId,
      controlCaseId: offer.control.id,
      binding: cmd.bindingRevision,
    });
    if (!claim.claimed) return this.detail(runId, key);
    let result: QaRepairResult;
    try {
      result = await runQaIssueRepair({
        ...offer,
        dataDir: this.dataDir,
        issueKey: key,
        attemptId: cmd.requestId,
        expectedFailureEvidence: issue.observation.evidence,
        credentials: { username: "qa-fixture", password: randomUUID() },
        signal: this.shutdown.signal,
        browserExecutable: await this.executable?.(),
        onProgress: (partial) => db.progressRepair(runId, key, cmd.requestId, partial),
      });
      const latest = await this.offer(issue);
      if (!latest || latest.binding.fingerprint !== cmd.bindingRevision)
        result.error = "复验期间绑定已变化，本次结果不予确认。";
    } catch (error) {
      result = { checks: [], error: error instanceof Error ? error.message : "本次修复未完成。" };
    }
    const updated = db.finishRepair(runId, key, cmd.requestId, result);
    return this.shutdown.signal.aborted ? issueView(updated) : this.detail(runId, key);
  }

  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.jobs);
    this.store?.close();
  }
}
