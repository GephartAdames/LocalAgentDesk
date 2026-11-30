/**
 * runner 仓储的执行域：资产、运行、尝试、步骤、证据、人工交互、外部写入、资源、
 * 诊断、修复、复核、报告与模型调用记录。
 *
 * 这些表共同构成「证据链」：报告只从这里读，执行器只通过控制器写入。
 */
import { transaction } from "./db.js";
import { serializeEvidence } from "./evidence.js";
import { id, now } from "./db.js";
import type { AttemptRow } from "./store-base.js";
import { StoreBase } from "./store-base.js";
import type { ConclusionStatus } from "./types.js";

export class StoreOps extends StoreBase {
  // ---- assets ----

  insertAsset(input: {
    taskId: string;
    caseKey: string;
    revision: number;
    dsl: unknown;
    source: string;
    note: string;
  }): string {
    const assetId = id("asset");
    // 修订号由调用方给出，但唯一索引是 (task_id, case_key, revision)：恢复重入时
    // 同一修订可能已存在。这里统一收敛为「已存在则复用原行」，避免把并发/重入
    // 变成引擎错误（资产内容相同，不需要新行）。
    const existing = this.one<{ id: string }>(
      "SELECT id FROM assets WHERE task_id=? AND case_key=? AND revision=?",
      input.taskId,
      input.caseKey,
      input.revision,
    );
    if (existing) return existing.id;
    this.run(
      `INSERT INTO assets(id,task_id,case_key,revision,dsl_json,status,source,note,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      assetId,
      input.taskId,
      input.caseKey,
      input.revision,
      JSON.stringify(input.dsl),
      "active",
      input.source,
      input.note,
      now(),
    );
    return assetId;
  }

  /** 回归复用：列出某任务每个用例的最新有效资产。 */
  listLatestAssets(taskId: string): Array<{ case_key: string; revision: number; dsl_json: string; status: string }> {
    return this.all(
      `SELECT a.case_key, a.revision, a.dsl_json, a.status FROM assets a
       JOIN (SELECT case_key, max(revision) AS revision FROM assets WHERE task_id=? AND status='active' GROUP BY case_key) m
         ON m.case_key=a.case_key AND m.revision=a.revision
       WHERE a.task_id=? ORDER BY a.case_key`,
      taskId,
      taskId,
    );
  }

  latestAsset(taskId: string, caseKey: string): { id: string; revision: number; dsl_json: string; run_count: number; source: string } | undefined {
    return this.one(
      "SELECT id, revision, dsl_json, run_count, source FROM assets WHERE task_id=? AND case_key=? AND status='active' ORDER BY revision DESC LIMIT 1",
      taskId,
      caseKey,
    );
  }

  asset(assetId: string): { id: string; task_id: string; case_key: string; revision: number; dsl_json: string; status: string } | undefined {
    return this.one("SELECT * FROM assets WHERE id=?", assetId);
  }

  supersedeAsset(assetId: string, replacementId: string): void {
    this.run("UPDATE assets SET status='superseded', superseded_by=? WHERE id=?", replacementId, assetId);
  }

  incrementAssetRun(assetId: string): void {
    this.run("UPDATE assets SET run_count=run_count+1 WHERE id=?", assetId);
  }

  // ---- runs / attempts / steps ----

  createRun(taskId: string, trigger: string): { id: string; run_no: number } {
    return transaction(this.db, () => {
      const row = this.one<{ next: number }>(
        "SELECT coalesce(max(run_no),0)+1 AS next FROM runs WHERE task_id=?",
        taskId,
      );
      const runNo = Number(row?.next ?? 1);
      const runId = id("run");
      this.run(
        "INSERT INTO runs(id,task_id,run_no,trigger,status,worker_id,started_at) VALUES(?,?,?,?,?,?,?)",
        runId,
        taskId,
        runNo,
        trigger,
        "running",
        this.workerId,
        now(),
      );
      return { id: runId, run_no: runNo };
    });
  }

  finishRun(runId: string, status: string, note = ""): void {
    this.run("UPDATE runs SET status=?, finished_at=?, note=? WHERE id=?", status, now(), note, runId);
  }

  nextAttemptNo(taskId: string, caseKey: string): number {
    const row = this.one<{ next: number }>(
      "SELECT coalesce(max(attempt_no),0)+1 AS next FROM attempts WHERE task_id=? AND case_key=?",
      taskId,
      caseKey,
    );
    return Number(row?.next ?? 1);
  }

  createAttempt(input: {
    taskId: string;
    runId: string;
    caseKey: string;
    assetId: string | null;
    assetRevision: number | null;
    resumedFrom?: string | null;
    resumeStepIndex?: number;
    initialVars?: Record<string, unknown>;
  }): string {
    const attemptId = id("att");
    const attemptNo = this.nextAttemptNo(input.taskId, input.caseKey);
    this.run(
      `INSERT INTO attempts(id,task_id,run_id,case_key,attempt_no,asset_id,asset_revision,status,conclusion,
        resumed_from_attempt_id,worker_id,resume_step_index,vars_json,started_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      attemptId,
      input.taskId,
      input.runId,
      input.caseKey,
      attemptNo,
      input.assetId,
      input.assetRevision,
      "running",
      "not_run",
      input.resumedFrom ?? null,
      this.workerId,
      input.resumeStepIndex ?? 0,
      JSON.stringify(input.initialVars ?? {}),
      now(),
    );
    this.run("UPDATE tasks SET attempt_count=attempt_count+1, updated_at=? WHERE id=?", now(), input.taskId);
    return attemptId;
  }

  attempt(attemptId: string): AttemptRow | undefined {
    return this.one<AttemptRow>("SELECT * FROM attempts WHERE id=?", attemptId);
  }

  /** 迟到结果只写回原尝试：attempt 已结束则记入 late_results，不覆盖当前事实。 */
  finishAttempt(
    attemptId: string,
    status: "passed" | "failed" | "blocked" | "cancelled" | "unknown",
    conclusion: ConclusionStatus,
    failureReason = "",
    vars: Record<string, unknown> = {},
  ): boolean {
    const attempt = this.attempt(attemptId);
    if (!attempt) return false;
    if (attempt.status !== "running") {
      this.run(
        "INSERT INTO late_results(id,task_id,attempt_id,source,payload_json,applied,received_at) VALUES(?,?,?,?,?,?,?)",
        id("late"),
        attempt.task_id,
        attemptId,
        "finish",
        JSON.stringify({ status, conclusion, failureReason }),
        0,
        now(),
      );
      return false;
    }
    this.run(
      `UPDATE attempts SET status=?, conclusion=?, failure_reason=?, vars_json=?, finished_at=? WHERE id=?`,
      status,
      conclusion,
      failureReason,
      JSON.stringify(vars),
      now(),
      attemptId,
    );
    return true;
  }

  setAttemptResumePoint(attemptId: string, stepIndex: number, vars: Record<string, unknown>): void {
    this.run(
      "UPDATE attempts SET resume_step_index=?, vars_json=? WHERE id=? AND status='running'",
      stepIndex,
      JSON.stringify(vars),
      attemptId,
    );
  }

  /**
   * 人工等待不结束尝试：同一尝试保留，恢复后从同一步骤继续。
   * 这样交互（interaction）与尝试、步骤的绑定不会因恢复而失效。
   */
  resumeAttempt(attemptId: string): void {
    this.run("UPDATE attempts SET status='running' WHERE id=? AND status='waiting_human'", attemptId);
  }

  markAttemptWaiting(attemptId: string, stepIndex: number, vars: Record<string, unknown>): void {
    this.run(
      "UPDATE attempts SET status='waiting_human', resume_step_index=?, vars_json=? WHERE id=? AND status IN ('running','waiting_human')",
      stepIndex,
      JSON.stringify(vars),
      attemptId,
    );
  }

  listAttempts(taskId: string): AttemptRow[] {
    return this.all<AttemptRow>("SELECT * FROM attempts WHERE task_id=? ORDER BY started_at", taskId);
  }

  recordStep(input: {
    taskId: string;
    attemptId: string;
    stepIndex: number;
    stepId: string;
    action: string;
    status: string;
    requestSummary?: string;
    responseSummary?: string;
    error?: string;
    assertions?: unknown;
    evidenceIds?: string[];
    vars?: Record<string, unknown>;
  }): string {
    const stepId = id("step");
    this.run(
      `INSERT INTO steps(id,task_id,attempt_id,step_index,step_id,action,status,started_at,finished_at,
        request_summary,response_summary,error,assertions_json,evidence_ids_json,vars_json)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      stepId,
      input.taskId,
      input.attemptId,
      input.stepIndex,
      input.stepId,
      input.action,
      input.status,
      now(),
      now(),
      input.requestSummary ?? "",
      input.responseSummary ?? "",
      input.error ?? "",
      JSON.stringify(input.assertions ?? []),
      JSON.stringify(input.evidenceIds ?? []),
      JSON.stringify(input.vars ?? {}),
    );
    return stepId;
  }

  listSteps(attemptId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM steps WHERE attempt_id=? ORDER BY step_index", attemptId);
  }

  // ---- evidence ----

  addEvidence(input: {
    taskId: string;
    attemptId?: string | null;
    caseKey?: string;
    stepIndex?: number | null;
    kind: string;
    path?: string | null;
    summary?: string;
    content?: unknown;
  }): string {
    const evidenceId = id("ev");
    this.run(
      `INSERT INTO evidence(id,task_id,attempt_id,case_key,step_index,kind,path,summary,content_json,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      evidenceId,
      input.taskId,
      input.attemptId ?? null,
      input.caseKey ?? "",
      input.stepIndex ?? null,
      input.kind,
      input.path ?? null,
      input.summary ?? "",
      serializeEvidence(input.content ?? {}),
      now(),
    );
    return evidenceId;
  }

  listEvidence(taskId: string, attemptId?: string): Array<Record<string, unknown>> {
    return attemptId
      ? this.all("SELECT id,kind,path,summary,case_key,step_index,created_at FROM evidence WHERE task_id=? AND attempt_id=? ORDER BY created_at", taskId, attemptId)
      : this.all("SELECT id,kind,path,summary,case_key,step_index,created_at FROM evidence WHERE task_id=? ORDER BY created_at", taskId);
  }

  evidence(evidenceId: string): Record<string, unknown> | undefined {
    return this.one("SELECT * FROM evidence WHERE id=?", evidenceId);
  }

  // ---- interactions ----

  /** 人工答案表：同一任务同一用例的同一变量只记一次，恢复时复用。 */
  saveHumanAnswer(taskId: string, caseKey: string, variable: string, answer: string, interactionId: string): void {
    this.run(
      `INSERT INTO human_answers(task_id,case_key,variable,answer,interaction_id,created_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(task_id,case_key,variable) DO UPDATE SET answer=excluded.answer,
         interaction_id=excluded.interaction_id, created_at=excluded.created_at`,
      taskId,
      caseKey,
      variable,
      answer,
      interactionId,
      now(),
    );
  }

  humanAnswer(taskId: string, caseKey: string, variable: string): string | undefined {
    return this.one<{ answer: string }>(
      "SELECT answer FROM human_answers WHERE task_id=? AND case_key=? AND variable=?",
      taskId,
      caseKey,
      variable,
    )?.answer;
  }

  createInteraction(input: {
    taskId: string;
    attemptId: string;
    environmentId: string;
    kind: string;
    prompt: string;
    stepIndex: number;
    answerVariable?: string;
    ttlMs?: number;
  }): string {
    const interactionId = id("ask");
    this.run(
      `INSERT INTO interactions(id,task_id,attempt_id,environment_id,kind,prompt,status,step_index,answer_variable,created_at,expires_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      interactionId,
      input.taskId,
      input.attemptId,
      input.environmentId,
      input.kind,
      input.prompt,
      "pending",
      input.stepIndex,
      input.answerVariable ?? "",
      now(),
      now() + (input.ttlMs ?? 30 * 60_000),
    );
    return interactionId;
  }

  /** 恢复执行时取回「同一尝试同一步骤」已答复的答案；取用后标记 consumed，避免重复使用。 */
  takeAnsweredInteraction(attemptId: string, stepIndex: number): { id: string; answer_json: string } | undefined {
    return transaction(this.db, () => {
      const row = this.one<{ id: string; answer_json: string }>(
        `SELECT id, answer_json FROM interactions
         WHERE attempt_id=? AND step_index=? AND status='answered' ORDER BY created_at DESC LIMIT 1`,
        attemptId,
        stepIndex,
      );
      if (!row) return undefined;
      this.run("UPDATE interactions SET status='consumed' WHERE id=?", row.id);
      return row;
    });
  }

  interaction(interactionId: string): Record<string, unknown> | undefined {
    return this.one("SELECT * FROM interactions WHERE id=?", interactionId);
  }

  pendingInteractions(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM interactions WHERE task_id=? AND status='pending' ORDER BY created_at", taskId);
  }

  listAllInteractions(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM interactions WHERE task_id=? ORDER BY created_at", taskId);
  }

  answerInteraction(interactionId: string, answer: unknown): { ok: boolean; reason?: string } {
    return transaction(this.db, () => {
      const row = this.interaction(interactionId);
      if (!row) return { ok: false, reason: "interaction.not-found" as const };
      if (row.status !== "pending") return { ok: false, reason: "interaction.not-pending" as const };
      if (Number(row.expires_at) <= now()) {
        this.run("UPDATE interactions SET status='expired' WHERE id=?", interactionId);
        return { ok: false, reason: "interaction.expired" as const };
      }
      this.run(
        "UPDATE interactions SET status='answered', answer_json=?, answered_at=? WHERE id=?",
        JSON.stringify(answer),
        now(),
        interactionId,
      );
      return { ok: true };
    });
  }

  expireInteractionsForAttempt(attemptId: string): void {
    this.run("UPDATE interactions SET status='expired' WHERE attempt_id=? AND status='pending'", attemptId);
  }

  // ---- outbox / resources ----

  createOutbox(input: {
    taskId: string;
    attemptId: string;
    caseKey: string;
    stepIndex: number;
    stepId: string;
    intent: string;
    idempotencyKey: string;
    requestSummary: string;
    reconcile: unknown;
  }): string {
    const outboxId = id("out");
    this.run(
      `INSERT INTO outbox(id,task_id,attempt_id,case_key,step_index,step_id,intent,idempotency_key,
        request_summary,status,reconcile_json,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      outboxId,
      input.taskId,
      input.attemptId,
      input.caseKey,
      input.stepIndex,
      input.stepId,
      input.intent,
      input.idempotencyKey,
      input.requestSummary,
      "pending",
      JSON.stringify(input.reconcile),
      now(),
      now(),
    );
    return outboxId;
  }

  updateOutbox(outboxId: string, status: string, requestSummary: string, responseSummary: string, resourceId: string, note = ""): void {
    this.run(
      "UPDATE outbox SET status=?, request_summary=?, response_summary=?, resource_id=?, note=?, updated_at=? WHERE id=?",
      status,
      requestSummary,
      responseSummary,
      resourceId,
      note,
      now(),
      outboxId,
    );
  }

  openOutbox(taskId: string): Array<Record<string, unknown>> {
    return this.all(
      "SELECT * FROM outbox WHERE task_id=? AND status IN ('pending','unknown') ORDER BY created_at",
      taskId,
    );
  }

  listOutbox(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM outbox WHERE task_id=? ORDER BY created_at", taskId);
  }

  addResource(input: {
    taskId: string;
    environmentId: string;
    type: string;
    identifier: string;
    cleanup: unknown;
    note?: string;
    caseKey?: string;
  }): string {
    const resourceId = id("res");
    this.run(
      `INSERT INTO resources(id,task_id,environment_id,type,identifier,cleanup_json,status,note,case_key,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      resourceId,
      input.taskId,
      input.environmentId,
      input.type,
      input.identifier,
      JSON.stringify(input.cleanup ?? {}),
      "created",
      input.note ?? "",
      input.caseKey ?? "",
      now(),
    );
    return resourceId;
  }

  listResources(taskId: string, status?: string, caseKey?: string): Array<Record<string, unknown>> {
    const filters = ["task_id=?"];
    const params: Array<string | number | null> = [taskId];
    if (status) {
      filters.push("status=?");
      params.push(status);
    }
    if (caseKey !== undefined) {
      filters.push("case_key=?");
      params.push(caseKey);
    }
    return this.all(`SELECT * FROM resources WHERE ${filters.join(" AND ")} ORDER BY created_at`, ...params);
  }

  markResource(resourceId: string, status: string, note = ""): void {
    this.run(
      "UPDATE resources SET status=?, note=?, cleaned_at=? WHERE id=?",
      status,
      note,
      status === "cleaned" ? now() : null,
      resourceId,
    );
  }

  // ---- diagnoses / repairs / reviews / reports / model calls ----

  addDiagnosis(input: {
    taskId: string;
    attemptId: string;
    category: string;
    confidence: string;
    summary: string;
    evidence: string[];
    undetermined: boolean;
  }): string {
    const diagnosisId = id("diag");
    this.run(
      `INSERT INTO diagnoses(id,task_id,attempt_id,category,confidence,summary,evidence_json,undetermined,created_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      diagnosisId,
      input.taskId,
      input.attemptId,
      input.category,
      input.confidence,
      input.summary,
      JSON.stringify(input.evidence),
      input.undetermined ? 1 : 0,
      now(),
    );
    return diagnosisId;
  }

  listDiagnoses(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM diagnoses WHERE task_id=? ORDER BY created_at", taskId);
  }

  addRepair(input: {
    taskId: string;
    attemptId: string;
    diagnosisId: string | null;
    kind: string;
    status: string;
    oldAssetId: string | null;
    newAssetId: string | null;
    detail: unknown;
    /** 自动重试不占修复预算；资产修订与定位修复才计入 maxRepairs。 */
    countAgainstBudget?: boolean;
  }): string {
    const repairId = id("repair");
    this.run(
      `INSERT INTO repairs(id,task_id,attempt_id,diagnosis_id,kind,status,old_asset_id,new_asset_id,detail_json,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      repairId,
      input.taskId,
      input.attemptId,
      input.diagnosisId,
      input.kind,
      input.status,
      input.oldAssetId,
      input.newAssetId,
      JSON.stringify(input.detail),
      now(),
    );
    if (input.countAgainstBudget !== false) {
      this.run("UPDATE tasks SET repair_count=repair_count+1, updated_at=? WHERE id=?", now(), input.taskId);
    }
    return repairId;
  }

  completeRepair(repairId: string, status: string, verifiedAttemptId: string | null): void {
    this.run("UPDATE repairs SET status=?, verified_attempt_id=? WHERE id=?", status, verifiedAttemptId, repairId);
  }

  listRepairs(taskId: string): Array<Record<string, unknown>> {
    return this.all("SELECT * FROM repairs WHERE task_id=? ORDER BY created_at", taskId);
  }

  saveReview(taskId: string, kind: string, model: string, result: unknown): void {
    this.run(
      "INSERT INTO reviews(id,task_id,kind,model,result_json,created_at) VALUES(?,?,?,?,?,?)",
      id("rev"),
      taskId,
      kind,
      model,
      JSON.stringify(result),
      now(),
    );
  }

  listReviews(taskId: string, kind?: string): Array<{ kind: string; result_json: string; created_at: number }> {
    return kind
      ? this.all("SELECT kind,result_json,created_at FROM reviews WHERE task_id=? AND kind=? ORDER BY created_at", taskId, kind)
      : this.all("SELECT kind,result_json,created_at FROM reviews WHERE task_id=? ORDER BY created_at", taskId);
  }

  saveReport(taskId: string, revision: number, json: unknown, htmlPath: string | null): string {
    const reportId = id("report");
    this.run(
      "INSERT INTO reports(id,task_id,revision,json,html_path,created_at) VALUES(?,?,?,?,?,?)",
      reportId,
      taskId,
      revision,
      JSON.stringify(json),
      htmlPath,
      now(),
    );
    return reportId;
  }

  latestReport(taskId: string): { json: string; html_path: string | null } | undefined {
    return this.one("SELECT json, html_path FROM reports WHERE task_id=? ORDER BY revision DESC LIMIT 1", taskId);
  }

  reportRevision(taskId: string): number {
    const row = this.one<{ next: number }>(
      "SELECT coalesce(max(revision),0)+1 AS next FROM reports WHERE task_id=?",
      taskId,
    );
    return Number(row?.next ?? 1);
  }

  recordModelCall(input: {
    taskId: string | null;
    purpose: string;
    status: string;
    promptTokens: number;
    completionTokens: number;
    durationMs: number;
    model: string;
    error?: string;
  }): void {
    this.run(
      `INSERT INTO model_calls(id,task_id,purpose,status,prompt_tokens,completion_tokens,duration_ms,model,error,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id("mc"),
      input.taskId,
      input.purpose,
      input.status,
      input.promptTokens,
      input.completionTokens,
      input.durationMs,
      input.model,
      input.error ?? "",
      now(),
    );
    // 模型用量与任务计数同源：记录调用时直接累加，避免控制器漏记导致预算判断失真。
    if (input.taskId) {
      this.run("UPDATE tasks SET model_calls=model_calls+1, updated_at=? WHERE id=?", now(), input.taskId);
    }
  }

  modelUsage(taskId: string): { calls: number; promptTokens: number; completionTokens: number } {
    const row = this.one<{ calls: number; prompt: number; completion: number }>(
      `SELECT count(*) AS calls, coalesce(sum(prompt_tokens),0) AS prompt, coalesce(sum(completion_tokens),0) AS completion
       FROM model_calls WHERE task_id=?`,
      taskId,
    );
    return {
      calls: Number(row?.calls ?? 0),
      promptTokens: Number(row?.prompt ?? 0),
      completionTokens: Number(row?.completion ?? 0),
    };
  }
}
