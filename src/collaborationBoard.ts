import type { AgentRegistryContract } from "./agentRegistry.js";
import { createCodexReviewChannel, CodexQueueError } from "./codexReviewChannel.js";
import {
  CollaborationStore,
  conflict,
  hashText,
  type Dispatch,
} from "./collaborationStore.js";
import type { RunnerController } from "./runner/controller.js";
import type { TestCase } from "./runner/types.js";

type Kind = Dispatch["kind"];
type Channel = ReturnType<typeof createCodexReviewChannel>;
export function reviewerBinding(registry: AgentRegistryContract, id: string) {
  const p = registry.getProfile(id);
  if (
    !p ||
    p.archived ||
    p.adapterId !== "codex-desktop" ||
    p.roleIntent !== "auxiliary" ||
    p.desktopSessionCheck?.status !== "verified" ||
    !p.desktopThreadId
  )
    conflict("请先在 Agent 连接中核对所选 Codex 桌面会话");
  return { threadId: p.desktopThreadId, configRevision: p.configRevision };
}
interface ReviewSource {
  requestId: string;
  revision: number;
  snapshotId: string;
  reviewerId: string;
  reviewerRevision: number;
  threadId: string;
  state: string;
  preview: string;
  title: string;
  taskSnapshot: string;
}
function caseSummary({ dsl, revision }: { dsl: TestCase; revision: number }, index: number) {
  const actions = dsl.steps.map((step) =>
    step.action === "http" ? step.method + (step.write ? "（写入已声明）" : "") : step.action,
  );
  const asserts =
    dsl.assertions.length +
    dsl.steps.reduce((n, s) => n + ("assert" in s ? (s.assert?.length ?? 0) : 0), 0);
  return (
    "用例 " +
    (index + 1) +
    " · " +
    dsl.type +
    " · 资产 r" +
    revision +
    " · " +
    actions.join(" → ") +
    "；断言 " +
    asserts +
    "；清理步骤 " +
    dsl.cleanup.length
  );
}
function dispatchView(row: Dispatch | null) {
  if (!row) return null;
  return {
    phase: row.kind === "desktop" && row.active ? "archived" : row.phase,
    active: row.kind === "runner" && !!row.active,
    messageId: row.messageId,
    issue: row.problem,
    updatedAt: row.updatedAt,
    receipt: row.receipt,
    sentText: row.prepared.reviewText,
  };
}
export class CollaborationBoard {
  private readonly channel: Channel;
  private readonly observing = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly ticker: ReturnType<typeof setInterval>;
  private readonly work = new Set<Promise<void>>();
  private closing = false;
  constructor(
    private store: CollaborationStore,
    private registry: AgentRegistryContract,
    private runner: RunnerController,
    channel?: Channel,
  ) {
    this.channel =
      channel ?? createCodexReviewChannel({ getProfile: (id) => registry.getProfile(id) });
    this.ticker = setInterval(() => {
      for (const id of this.store.active()) this.schedule(id);
    }, 2500);
    this.ticker.unref();
  }
  private schedule(id: string) {
    if (this.closing || this.sending.has(id) || this.observing.has(id)) return;
    this.observing.add(id);
    const job = this.observe(id)
      .catch(() => {
        // 临时读取故障允许下一轮对账；绝不重发。
        const row = this.store.dispatched(id);
        if (row?.active) this.store.progress(id, row.phase, "暂时无法对账");
      })
      .finally(() => {
        this.observing.delete(id);
        this.work.delete(job);
      });
    this.work.add(job);
  }
  async close() {
    this.closing = true;
    clearInterval(this.ticker);
    await Promise.allSettled(this.work);
    this.store.close();
  }
  async list() {
    await this.registry.ready();
    const profiles = this.registry.listProfiles().filter(p => p.adapterId === "codex-desktop").map((p) => ({
      id: p.agentId,
      name: p.name,
      adapter: p.adapterId,
      threadId: p.desktopThreadId,
      verified: p.desktopSessionCheck?.status === "verified",
    }));
    const runners = this.runner
      .listTasks(200)
      .map((t) => ({
        id: String(t.id),
        title: String(t.title),
        status: String(t.status),
        agent: this.runner.reviewGate.current(String(t.id))?.reviewAgentId,
      }))
      .filter((t) => t.agent);
    return { profiles, runners, desktops: this.store.desktops() };
  }
  activity(id: string) {
    this.store.desktop(id);
    return { ...this.store.activity(id), sourceStatus: "archived" };
  }
  private source(kind: Kind, id: string): ReviewSource {
    if (kind === "runner") {
      const gate = this.runner.reviewGate.current(id);
      if (!gate) conflict("这个任务尚未冻结 Codex 审核计划");
      const { assets, plan } = this.runner.reviewGate.packageFor(id, gate.requestId);
      const summary = [
        "内置测试执行器 · 冻结计划 r" + gate.planRevision,
        "用例 " +
          assets.length +
          "，覆盖项 " +
          plan.coverage.length +
          "，待确认问题 " +
          plan.open_questions.length,
        ...assets.map(caseSummary),
        "此摘要省略地址、参数、断言值与业务正文。请说明审核范围。",
      ].join("\n");
      return {
        requestId: gate.requestId,
        revision: gate.planRevision,
        snapshotId: gate.planHash,
        reviewerId: gate.reviewAgentId,
        reviewerRevision: gate.configRevision,
        threadId: gate.threadId,
        state: gate.status,
        preview: summary,
        title: "内置测试计划",
        taskSnapshot: gate.snapshotHash,
      };
    }
    const job = this.store.desktop(id);
    const events = job.snapshot.events;
    const summary = [
      "旧版桌面会话观察 r" + job.revision,
      "状态 " + job.snapshot.status + "，本页 " + events.length + " 条事件。",
      ...events.slice(-24).map((e) => "#" + e.seq + " " + e.type),
      "仅含运行事件类型。未提供对话、命令或文件正文，本次意见只用于辅助观察。",
    ].join("\n");
    return {
      requestId: job.requestId,
      revision: job.revision,
      snapshotId: job.hash,
      reviewerId: job.reviewerId,
      reviewerRevision: job.reviewerRevision,
      threadId: job.threadId,
      state: "archived",
      preview: summary,
      title: job.title,
      taskSnapshot: job.hash,
    };
  }
  detail(kind: Kind, id: string) {
    const src = this.source(kind, id);
    return {
      kind,
      id,
      ...src,
      previewHash: hashText(src.preview),
      dispatch: dispatchView(this.store.dispatched(src.requestId)),
      reviewerName: this.registry.getProfile(src.reviewerId)?.name ?? src.reviewerId,
      desktop: kind === "desktop" ? this.store.desktop(id) : null,
      history: kind === "desktop" ? this.store.history(id) : [],
    };
  }
  private checkBinding(source: ReviewSource) {
    const binding = reviewerBinding(this.registry, source.reviewerId);
    if (binding.threadId !== source.threadId || binding.configRevision !== source.reviewerRevision)
      conflict("审核目标绑定已变化，请重新建立审核");
  }
  async dispatch(
    kind: "runner",
    id: string,
    body: { requestId: string; previewHash: string; note: string; approved: boolean },
  ) {
    const src = this.source(kind, id);

    this.checkBinding(src);
    if (
      src.state !== "pending" ||
      src.requestId !== body.requestId ||
      hashText(src.preview) !== body.previewHash
    )
      conflict("审核预览已失效，请刷新");
    if (body.approved !== true || body.note.length > 1000)
      throw new Error("请确认可分享的审核内容，补充说明不超过 1000 字");
    if (this.sending.has(src.requestId)) conflict("请求正在投递");
    const reviewText =
      src.preview + (body.note.trim() ? "\n用户补充的测试说明：\n" + body.note.trim() : "");
    this.sending.add(src.requestId);
    try {
      const p = await this.channel.prepare({
        reviewAgentId: src.reviewerId,
        decisionRequestId: src.requestId,
        reviewRunId: id,
        taskRevision: src.revision,
        snapshotId: src.snapshotId,
        ruleVersion: "assisted.v1",
        reviewText,
      });
      this.checkBinding(src);

      const now = this.source(kind, id);
      if (
        now.requestId !== src.requestId ||
        now.state !== "pending" ||
        p.threadId !== src.threadId ||
        p.profileRevision !== src.reviewerRevision
      )
        conflict("投递前目标或计划已变化");
      this.store.reserve(kind, id, p);
      try {
        const ack = await this.channel.send(p);
        this.store.progress(src.requestId, "queued", "", ack.messageId);
      } catch (error) {
        if (error instanceof CodexQueueError && error.delivery === "not_sent")
          this.store.finish(src.requestId, "not_sent", error.message);
        else this.store.progress(src.requestId, "unknown", "排队结果不确定，等候会话回执");
        throw error;
      }
    } finally {
      this.sending.delete(src.requestId);
    }
    return this.detail(kind, id);
  }
  async openReviewThread(kind: "runner", id: string, requestId: string) {
    const src = this.source(kind, id);
    const row = this.store.dispatched(requestId);
    if (
      src.requestId !== requestId ||
      src.state !== "pending" ||
      !row?.active ||
      row.kind !== kind ||
      row.itemId !== id ||
      row.prepared.threadId !== src.threadId ||
      !["queued", "unknown"].includes(row.phase)
    )
      conflict("请在当前待处理的审核请求中打开原会话");
    this.checkBinding(src);

    await this.channel.openThread(row.prepared);
    return { openRequested: true };
  }
  private async observe(id: string) {
    const row = this.store.dispatched(id);
    if (!row?.active || row.kind !== "runner") return;
    if (Date.now() >= row.prepared.request.expiresAtMs) {
      this.store.finish(id, "closed", "审核超时");
      return;
    }
    const src = this.source(row.kind, row.itemId);
    if (
      src.requestId !== id ||
      src.snapshotId !== row.prepared.request.expectedEcho.snapshotId ||
      !["pending", "approved", "rejected", "confirmed"].includes(src.state)
    ) {
      this.store.finish(id, "stale", "审核请求或快照已失效");
      return;
    }
    const result = await this.channel.observe(row.prepared, src.revision);
    const current = this.source(row.kind, row.itemId);
    if (current.requestId !== id || current.snapshotId !== src.snapshotId) {
      this.store.finish(id, "stale", "观察期间快照已更新");
      return;
    }
    if (result.status === "validated") {
      const r = result.receipt;
      try {
        await this.runner.recordCodexReview({
          taskId: row.itemId,
          requestId: id,
          threadId: r.threadId,
          planRevision: src.revision,
          planHash: src.snapshotId,
          snapshotHash: src.taskSnapshot,
          turnId: r.turnId,
          decision: r.decision.decision,
          summary: r.decision.summary,
        });
      } catch (error) {
        if ((error as { status?: number }).status !== 409) throw error;
        this.store.finish(id, "conflict", "执行器已取消或审核绑定发生变化");
        return;
      }
      this.store.finish(id, "validated", "", r);
    } else if (["queued", "delivered", "processing"].includes(result.status)) {
      const phase = result.status === "queued" && !row.messageId ? "unknown" : result.status;
      if (phase !== row.phase) this.store.progress(id, phase);
    } else this.store.finish(id, result.status);
  }
}
