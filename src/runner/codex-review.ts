import { createHash, randomUUID } from "node:crypto";
import { transaction } from "./db.js";
import type { Store } from "./store.js";
import type { TaskRow } from "./store-base.js";
import type { TaskInput, TestCase, TestPlan } from "./types.js";

export interface ReviewBinding {
  threadId: string;
  configRevision: number;
}
export type ResolveReviewAgent = (profileId: string) => Promise<ReviewBinding>;
type Decision = "approve" | "request_changes" | "reject" | "blocked";
type ReviewStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "confirmed"
  | "expired"
  | "superseded"
  | "cancelled";

export interface RunnerReview extends ReviewBinding {
  requestId: string;
  taskId: string;
  reviewAgentId: string;
  planRevision: number;
  planHash: string;
  snapshotHash: string;
  status: ReviewStatus;
  createdAt: number;
  expiresAt: number;
  turnId: string | null;
  decision: Decision | null;
  summary: string;
}
export interface RunnerReviewReceipt {
  taskId: string;
  requestId: string;
  threadId: string;
  planRevision: number;
  planHash: string;
  snapshotHash: string;
  turnId: string;
  decision: Decision;
  summary: string;
}
interface Target {
  requestId: string;
  planHash: string;
}
interface Package {
  plan: TestPlan;
  assets: Array<{ caseKey: string; revision: number; dsl: TestCase }>;
}
const columns =
  "requestId,taskId,reviewAgentId,threadId,configRevision,planRevision,planHash,snapshotHash,status,createdAt,expiresAt,turnId,decision,summary";
const reviewPeriod = 30 * 60_000;
function conflict(message: string): never {
  throw Object.assign(new Error(message), { status: 409 });
}

export class RunnerReviewGate {
  constructor(
    private readonly store: Store,
    private readonly resolve?: ResolveReviewAgent,
  ) {}

  async bindingFor(profileId: string): Promise<ReviewBinding> {
    if (!this.resolve) conflict("尚未配置 Codex 桌面辅助审核通道");
    const binding = await this.resolve(profileId);
    if (
      !binding?.threadId ||
      !Number.isSafeInteger(binding.configRevision) ||
      binding.configRevision < 1
    ) {
      conflict("审核配置缺少有效的桌面会话或配置修订");
    }
    return { threadId: binding.threadId, configRevision: binding.configRevision };
  }

  private latest(taskId: string): RunnerReview | null {
    return (
      this.store.one<RunnerReview>(
        `SELECT ${columns} FROM codex_plan_reviews WHERE taskId=? ORDER BY rowid DESC LIMIT 1`,
        taskId,
      ) ?? null
    );
  }

  private freeze(task: TaskRow) {
    const plan = this.store.latestPlan(task.id);
    if (!plan) conflict("测试计划尚未生成");
    const content: Package = {
      plan: JSON.parse(plan.plan_json) as TestPlan,
      assets: this.store
        .listLatestAssets(task.id)
        .map((a) => ({
          caseKey: a.case_key,
          revision: a.revision,
          dsl: JSON.parse(a.dsl_json) as TestCase,
        })),
    };
    const json = JSON.stringify(content);
    const hash = createHash("sha256")
      .update(JSON.stringify([task.snapshot_hash, plan.revision, json]))
      .digest("hex");
    return { json, hash, revision: plan.revision };
  }

  current(taskId: string): RunnerReview | null {
    const review = this.latest(taskId);
    if (!review || review.status === "cancelled") return review;
    if (["pending", "approved"].includes(review.status) && review.expiresAt <= Date.now())
      return { ...review, status: "expired" };
    const task = this.store.task(taskId);
    if (task && task.status === "waiting_review" && this.freeze(task).hash !== review.planHash)
      return { ...review, status: "superseded" };
    return review;
  }

  private issue(
    task: TaskRow,
    frozen: ReturnType<RunnerReviewGate["freeze"]>,
    reviewAgentId: string,
    binding: ReviewBinding,
  ) {
    const timestamp = Date.now();
    this.store.run(
      `INSERT INTO codex_plan_reviews
        (requestId,taskId,reviewAgentId,threadId,configRevision,planRevision,snapshotHash,planHash,packageJson,status,createdAt,expiresAt)
       VALUES(?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      randomUUID(),
      task.id,
      reviewAgentId,
      binding.threadId,
      binding.configRevision,
      frozen.revision,
      task.snapshot_hash,
      frozen.hash,
      frozen.json,
      timestamp,
      timestamp + reviewPeriod,
    );
    this.store.updateTask(task.id, {
      status: "waiting_review",
      stage: "codex-review",
      message: "计划和执行资产已冻结，等待 Codex 审核",
      next_action: "codex-review",
    });
    this.store.addEvent(task.id, "info", "codex-review", "执行前等待 Codex 辅助审核", {
      planRevision: frozen.revision,
      planHash: frozen.hash,
    });
  }

  // 每次进入执行和每次实际使用资产前检查。自动修复生成的新资产必须进入新的一轮审核。
  async admit(taskId: string): Promise<boolean> {
    const initial = this.store.task(taskId);
    if (!initial) conflict("任务不存在");
    const { reviewAgentId } = JSON.parse(initial.input_json) as TaskInput;
    if (!reviewAgentId) return true;
    const expected = (JSON.parse(initial.snapshot_json) as { reviewBinding?: ReviewBinding })
      .reviewBinding;
    if (!expected) conflict("任务快照缺少审核绑定");
    const actual = await this.bindingFor(reviewAgentId);
    if (actual.threadId !== expected.threadId || actual.configRevision !== expected.configRevision)
      conflict("任务的审核配置已变化，请使用新配置创建任务");
    return transaction(this.store.db, () => {
      const task = this.store.task(taskId)!;
      if (task.status !== "running" || task.cancel_requested || task.pause_requested) return false;
      const frozen = this.freeze(task);
      const previous = this.latest(taskId);
      if (previous && previous.planHash === frozen.hash && previous.status !== "cancelled") {
        if (previous.status === "confirmed") return true;
        this.store.updateTask(taskId, {
          status: "waiting_review",
          stage: "codex-review",
          next_action: "codex-review",
        });
        return false;
      }
      if (previous && previous.status !== "cancelled") this.setStatus(previous, "superseded");
      this.issue(task, frozen, reviewAgentId, expected);
      return false;
    });
  }

  packageFor(taskId: string, requestId: string): { review: RunnerReview } & Package {
    const review = this.current(taskId);
    if (!review || review.requestId !== requestId) conflict("审核请求已变化");
    const row = this.store.one<{ packageJson: string }>(
      "SELECT packageJson FROM codex_plan_reviews WHERE requestId=? AND taskId=?",
      requestId,
      taskId,
    )!;
    return { review, ...(JSON.parse(row.packageJson) as Package) };
  }

  private setStatus(review: RunnerReview, status: ReviewStatus): void {
    this.store.run(
      "UPDATE codex_plan_reviews SET status=? WHERE requestId=?",
      status,
      review.requestId,
    );
  }

  private waiting(taskId: string, target: Target) {
    const review = this.current(taskId);
    const task = this.store.task(taskId);
    if (
      !review ||
      !task ||
      task.status !== "waiting_review" ||
      task.cancel_requested ||
      task.pause_requested ||
      review.requestId !== target.requestId ||
      review.planHash !== target.planHash
    )
      conflict("任务、审核请求或计划已变化");
    return { review, task };
  }

  private async recheck(taskId: string, target: Target): Promise<void> {
    const { review } = this.waiting(taskId, target);
    const binding = await this.bindingFor(review.reviewAgentId);
    if (binding.threadId !== review.threadId || binding.configRevision !== review.configRevision)
      conflict("审核会话或配置修订已失效");
  }

  async record(receipt: RunnerReviewReceipt): Promise<void> {
    // 已确认任务的回执重放仅返回历史处理结果，不重新排队或执行。
    const accepted = this.latest(receipt.taskId);
    if (
      accepted?.status === "confirmed" &&
      accepted.requestId === receipt.requestId &&
      accepted.threadId === receipt.threadId &&
      accepted.turnId === receipt.turnId &&
      accepted.planRevision === receipt.planRevision &&
      accepted.planHash === receipt.planHash &&
      accepted.snapshotHash === receipt.snapshotHash &&
      accepted.decision === receipt.decision &&
      accepted.summary === receipt.summary
    )
      return;
    await this.recheck(receipt.taskId, receipt);
    transaction(this.store.db, () => {
      const { review, task } = this.waiting(receipt.taskId, receipt);
      if (
        review.threadId !== receipt.threadId ||
        !receipt.turnId?.trim() ||
        !receipt.summary?.trim() ||
        !["approve", "request_changes", "reject", "blocked"].includes(receipt.decision) ||
        review.planRevision !== receipt.planRevision ||
        review.snapshotHash !== receipt.snapshotHash ||
        this.freeze(task).hash !== receipt.planHash
      )
        conflict("回执与本次审核的会话、版本或冻结内容不匹配");
      if (
        (review.status === "approved" || review.status === "rejected") &&
        review.turnId === receipt.turnId &&
        review.decision === receipt.decision &&
        review.summary === receipt.summary
      )
        return;
      if (review.status !== "pending") conflict("审核请求已关闭、已变更或已处理");
      if (
        this.store.one(
          "SELECT requestId FROM codex_plan_reviews WHERE threadId=? AND turnId=?",
          receipt.threadId,
          receipt.turnId,
        )
      )
        conflict("该回合已经用于另一份审核");
      const approved = receipt.decision === "approve";
      this.store.run(
        "UPDATE codex_plan_reviews SET status=?,decision=?,turnId=?,summary=? WHERE requestId=?",
        approved ? "approved" : "rejected",
        receipt.decision,
        receipt.turnId,
        receipt.summary,
        review.requestId,
      );
      const message = approved
        ? "Codex 建议通过，等待人工确认执行"
        : "Codex 未建议执行，请根据意见创建修订任务";
      this.store.updateTask(task.id, {
        message,
        next_action: approved ? "confirm-review" : "revise-task",
      });
      this.store.addEvent(task.id, approved ? "info" : "warn", "codex-review", message, {
        decision: receipt.decision,
        requestId: review.requestId,
        turnId: receipt.turnId,
      });
    });
  }

  async confirm(taskId: string, target: Target): Promise<void> {
    await this.recheck(taskId, target);
    transaction(this.store.db, () => {
      const { task, review } = this.waiting(taskId, target);
      if (review.status !== "approved" || this.freeze(task).hash !== target.planHash)
        conflict("当前冻结版本仍缺少有效的 Codex 同意意见");
      this.setStatus(review, "confirmed");
      this.store.updateTask(taskId, {
        status: "queued",
        message: "人工确认已记录，等待执行已审核版本",
        next_action: "worker-pickup",
      });
      this.store.addEvent(taskId, "info", "codex-review", "用户确认执行已审核的计划与资产", {
        requestId: review.requestId,
        planHash: target.planHash,
      });
    });
  }

  async renew(taskId: string, target: Target): Promise<void> {
    await this.recheck(taskId, target);
    transaction(this.store.db, () => {
      const { task, review } = this.waiting(taskId, target);
      if (!["expired", "superseded"].includes(review.status))
        conflict("仅过期或内容变更的审核可重新发起");
      this.setStatus(review, review.status);
      this.issue(task, this.freeze(task), review.reviewAgentId, review);
    });
  }

  cancel(taskId: string): void {
    const review = this.latest(taskId);
    if (review) this.setStatus(review, "cancelled");
  }
}
