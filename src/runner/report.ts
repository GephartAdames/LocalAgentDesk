/**
 * 报告生成：全部数字来自数据库，不由模型叙述决定。
 *
 * 口径：
 * - 计划数 = 最新计划里的用例数；执行数 = 有终态尝试的用例数（去重）。
 * - 通过/失败按「用例最终结论」统计：同一用例多次尝试取最后一次非取消结论。
 * - 阻塞 = 依赖未确认规则；未执行 = 计划内但没有任何尝试。
 * - 规则覆盖分母只算已确认规则，并在报告里列出未覆盖规则 key。
 */
import { resolve } from "node:path";
import type { Store } from "./store.js";
import { coverageStats } from "./validate.js";

export interface ReportOptions {
  evidenceRoot: string;
  model: { baseUrl: string; model: string; apiBackend: string };
  environment: {
    id: string;
    name: string;
    baseUrl: string;
    appVersion: string;
  };
}

interface CaseFinal {
  case_key: string;
  title: string;
  type: string;
  rule_keys: string[];
  execability: string;
  blocked_reason: string;
  attempts: Array<{
    id: string;
    attempt_no: number;
    status: string;
    conclusion: string;
    asset_id: string | null;
    asset_revision: number | null;
    failure_reason: string;
    started_at: number;
    finished_at: number | null;
    resumed_from: string | null;
  }>;
  conclusion: string;
  evidence_ids: string[];
  assertion_total: number;
  assertion_passed: number;
}

export interface ReportData {
  task: {
    id: string;
    title: string;
    goal: string;
    mode: string;
    status: string;
    stage: string;
    stop_reason: string;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
    snapshot_hash: string;
    app_version: string;
    code_commit: string;
  };
  environment: ReportOptions["environment"];
  model: ReportOptions["model"];
  materials: Array<{ name: string; kind: string; hash: string; source_path: string | null }>;
  rules: Array<{ rule_key: string; text: string; status: string; source_quote: string }>;
  plan: { revision: number; coverage: Array<{ id: string; statement: string; rule_keys: string[] }>; open_questions: unknown[] };
  counts: {
    planned: number;
    executed: number;
    passed: number;
    failed: number;
    blocked: number;
    not_run: number;
    cancelled: number;
    unknown: number;
  };
  coverage: ReturnType<typeof coverageStats>;
  cases: CaseFinal[];
  defects: Array<{ case_key: string; summary: string; attempt_id: string; evidence: string[] }>;
  candidateIssues: Array<{ case_key: string; summary: string; attempt_id: string }>;
  environmentIssues: string[];
  diagnoses: Array<Record<string, unknown>>;
  repairs: Array<Record<string, unknown>>;
  interactions: Array<Record<string, unknown>>;
  outbox: Array<Record<string, unknown>>;
  cleanup: { cleaned: number; failed: number; pending: number; retained: number; details: Array<Record<string, unknown>> };
  usage: { modelCalls: number; promptTokens: number; completionTokens: number };
  timing: { created_at: number; started_at: number | null; finished_at: number | null; durationMs: number | null };
  designReview: Array<{ severity: string; issue: string; case_key?: string }>;
  reportReview: Array<{ severity: string; issue: string; area?: string }>;
  evidence: Array<{ id: string; kind: string; path: string | null; summary: string; case_key: string }>;
  uncoveredRuleKeys: string[];
  pendingRuleKeys: string[];
  acceptanceNotes: string[];
}

function finalConclusion(attempts: CaseFinal["attempts"]): string {
  const ordered = [...attempts].sort((a, b) => a.attempt_no - b.attempt_no);
  for (let index = ordered.length - 1; index >= 0; index--) {
    const attempt = ordered[index]!;
    if (attempt.status === "cancelled") continue;
    if (attempt.status === "blocked") return "blocked";
    if (attempt.status === "unknown") return "unknown";
    return attempt.conclusion;
  }
  return "not_run";
}

export function reportUsage(store: Store, taskId: string): ReportData["usage"] {
  const { calls, promptTokens, completionTokens } = store.modelUsage(taskId);
  return { modelCalls: calls, promptTokens, completionTokens };
}

export function buildReport(store: Store, taskId: string, options: ReportOptions): ReportData {
  const task = store.task(taskId);
  if (!task) throw new Error("任务不存在");
  const snapshot = JSON.parse(task.snapshot_json) as {
    task?: { appVersion?: string; codeCommit?: string };
  };
  const plan = store.latestPlan(taskId);
  const planJson = plan ? (JSON.parse(plan.plan_json) as { coverage: Array<{ id: string; statement: string; rule_keys: string[] }>; open_questions: unknown[] }) : { coverage: [], open_questions: [] };
  const cases = store.listCases(taskId, plan?.id);
  const rules = store.listRules(taskId);
  const attempts = store.listAttempts(taskId);
  const evidence = store.listEvidence(taskId);
  const evidenceByCase = new Map<string, string[]>();
  for (const item of evidence) {
    const caseKey = String(item.case_key ?? "");
    if (!caseKey) continue;
    evidenceByCase.set(caseKey, [...(evidenceByCase.get(caseKey) ?? []), String(item.id)]);
  }

  const caseFinals: CaseFinal[] = cases.map((testCase) => {
    const ruleKeys = JSON.parse(testCase.rule_keys_json) as string[];
    const caseAttempts = attempts
      .filter((attempt) => attempt.case_key === testCase.case_key)
      .map((attempt) => ({
        id: attempt.id,
        attempt_no: attempt.attempt_no,
        status: attempt.status,
        conclusion: attempt.conclusion,
        asset_id: attempt.asset_id,
        asset_revision: attempt.asset_revision,
        failure_reason: attempt.failure_reason,
        started_at: attempt.started_at,
        finished_at: attempt.finished_at,
        resumed_from: attempt.resumed_from_attempt_id,
      }));
    const evidenceIds = evidenceByCase.get(testCase.case_key) ?? [];
    return {
      case_key: testCase.case_key,
      title: testCase.title,
      type: testCase.type,
      rule_keys: ruleKeys,
      execability: testCase.execability,
      blocked_reason: testCase.blocked_reason,
      attempts: caseAttempts,
      conclusion: testCase.execability === "blocked" ? "blocked" : finalConclusion(caseAttempts),
      evidence_ids: evidenceIds,
      assertion_total: 0,
      assertion_passed: 0,
    };
  });

  // 断言计数从步骤记录里汇总，避免再存一份可能与步骤不一致的统计。
  for (const testCase of caseFinals) {
    let total = 0;
    let passed = 0;
    for (const attempt of testCase.attempts) {
      for (const step of store.listSteps(attempt.id)) {
        const assertions = JSON.parse(String(step.assertions_json ?? "[]")) as Array<{ passed?: boolean }>;
        total += assertions.length;
        passed += assertions.filter((item) => item.passed).length;
      }
    }
    testCase.assertion_total = total;
    testCase.assertion_passed = passed;
  }

  const executedRuleKeys = new Set<string>();
  for (const testCase of caseFinals) {
    if (["passed", "failed", "unknown", "cancelled"].includes(testCase.conclusion)) {
      for (const key of testCase.rule_keys) executedRuleKeys.add(key);
    }
  }
  const coverage = coverageStats(rules, cases, executedRuleKeys);

  const diagnoses = store.listDiagnoses(taskId);
  const defects = diagnoses
    .filter((item) => item.category === "product_defect")
    .map((item) => {
      const attempt = attempts.find((row) => row.id === item.attempt_id);
      return {
        case_key: attempt?.case_key ?? "",
        summary: String(item.summary),
        attempt_id: String(item.attempt_id),
        evidence: JSON.parse(String(item.evidence_json ?? "[]")) as string[],
      };
    });
  const candidateIssues = diagnoses
    .filter((item) => item.category === "undetermined" || Number(item.undetermined) === 1)
    .map((item) => {
      const attempt = attempts.find((row) => row.id === item.attempt_id);
      return { case_key: attempt?.case_key ?? "", summary: String(item.summary), attempt_id: String(item.attempt_id) };
    });
  const environmentIssues = diagnoses
    .filter((item) => item.category === "environment" || item.category === "account_permission")
    .map((item) => `${item.category}: ${String(item.summary)}`);

  const resources = store.listResources(taskId);
  const cleanup = {
    cleaned: resources.filter((item) => item.status === "cleaned").length,
    failed: resources.filter((item) => item.status === "cleanup_failed").length,
    pending: resources.filter((item) => item.status === "created").length,
    retained: resources.filter((item) => item.status === "retained").length,
    details: resources.map((item) => ({
      id: item.id,
      type: item.type,
      identifier: item.identifier,
      status: item.status,
      note: item.note,
    })),
  };

  const counts = {
    planned: caseFinals.length,
    executed: caseFinals.filter((item) => item.attempts.length > 0).length,
    passed: caseFinals.filter((item) => item.conclusion === "passed").length,
    failed: caseFinals.filter((item) => item.conclusion === "failed").length,
    blocked: caseFinals.filter((item) => item.conclusion === "blocked").length,
    not_run: caseFinals.filter((item) => item.conclusion === "not_run").length,
    cancelled: caseFinals.filter((item) => item.conclusion === "cancelled").length,
    unknown: caseFinals.filter((item) => item.conclusion === "unknown").length,
  };

  const designReview = store
    .listReviews(taskId, "design")
    .flatMap(
      (row) =>
        (JSON.parse(row.result_json) as { issues: Array<{ severity: string; issue: string; case_key?: string }> })
          .issues,
    )
    .map((item) => ({ severity: item.severity, issue: item.issue, case_key: item.case_key }));
  const reportReview = store
    .listReviews(taskId, "report")
    .flatMap(
      (row) =>
        (JSON.parse(row.result_json) as { issues: Array<{ severity: string; issue: string; area?: string }> }).issues,
    )
    .map((item) => ({ severity: item.severity, issue: item.issue, area: item.area }));

  const acceptanceNotes: string[] = [];
  if (counts.not_run) acceptanceNotes.push(`有 ${counts.not_run} 条用例未执行，统计分母按计划用例数计算。`);
  if (coverage.uncoveredRuleKeys.length)
    acceptanceNotes.push(`未覆盖的已确认规则：${coverage.uncoveredRuleKeys.join(", ")}。`);
  if (coverage.pendingRuleKeys.length)
    acceptanceNotes.push(`待确认规则：${coverage.pendingRuleKeys.join(", ")}；依赖它们的用例标记为阻塞。`);
  if (cleanup.failed) acceptanceNotes.push(`有 ${cleanup.failed} 个测试资源清理失败，详见清理记录。`);
  if (cleanup.pending) acceptanceNotes.push(`有 ${cleanup.pending} 个测试资源仍未清理。`);

  return {
    task: {
      id: task.id,
      title: task.title,
      goal: task.goal,
      mode: task.mode,
      status: task.status,
      stage: task.stage,
      stop_reason: task.stop_reason,
      created_at: task.created_at,
      started_at: task.started_at,
      finished_at: task.finished_at,
      snapshot_hash: task.snapshot_hash,
      app_version: snapshot.task?.appVersion ?? "",
      code_commit: snapshot.task?.codeCommit ?? "",
    },
    environment: options.environment,
    model: options.model,
    materials: store.listMaterials(taskId).map((item) => ({
      name: String(item.name),
      kind: String(item.kind),
      hash: String(item.hash),
      source_path: item.source_path ? String(item.source_path) : null,
    })),
    rules: rules.map((rule) => ({ rule_key: rule.rule_key, text: rule.text, status: rule.status, source_quote: rule.source_quote })),
    plan: { revision: plan?.revision ?? 0, coverage: planJson.coverage ?? [], open_questions: planJson.open_questions ?? [] },
    counts,
    coverage,
    cases: caseFinals,
    defects,
    candidateIssues,
    environmentIssues,
    diagnoses,
    repairs: store.listRepairs(taskId),
    interactions: store.pendingInteractions(taskId).length
      ? store.pendingInteractions(taskId)
      : store.listAllInteractions(taskId),
    outbox: store.listOutbox(taskId),
    cleanup,
    usage: reportUsage(store, taskId),
    timing: {
      created_at: task.created_at,
      started_at: task.started_at,
      finished_at: task.finished_at,
      durationMs:
        task.started_at && task.finished_at ? task.finished_at - task.started_at : null,
    },
    designReview,
    reportReview,
    evidence: evidence.map((item) => ({
      id: String(item.id),
      kind: String(item.kind),
      path: item.path ? String(item.path) : null,
      summary: String(item.summary ?? ""),
      case_key: String(item.case_key ?? ""),
    })),
    uncoveredRuleKeys: coverage.uncoveredRuleKeys,
    pendingRuleKeys: coverage.pendingRuleKeys,
    acceptanceNotes,
  };
}

const HTML_ESCAPE: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value: unknown): string => String(value ?? "").replace(/[&<>"']/g, (char) => HTML_ESCAPE[char]!);

function evidenceLink(item: ReportData["evidence"][number], evidenceRoot: string): string {
  if (!item.path) return "<span class=dim>无文件</span>";
  const relative = item.path.startsWith(evidenceRoot) ? item.path.slice(evidenceRoot.length + 1) : item.path;
  return `<a href="/api/runner/evidence/${encodeURIComponent(item.id)}">${esc(relative)}</a>`;
}

export function renderReportHtml(report: ReportData, evidenceRoot: string, reportPath?: string): string {
  const duration = report.timing.durationMs ? `${Math.round(report.timing.durationMs / 1000)}s` : "—";
  const caseRows = report.cases
    .map(
      (testCase) => `<tr class="${testCase.conclusion}">
        <td><code>${esc(testCase.case_key)}</code><br><span class=dim>${esc(testCase.type)}</span></td>
        <td>${esc(testCase.title)}<br><span class=dim>规则 ${esc(testCase.rule_keys.join(", "))}${
          testCase.execability === "blocked" ? ` · 阻塞：${esc(testCase.blocked_reason)}` : ""
        }</span></td>
        <td><span class=badge>${esc(testCase.conclusion)}</span></td>
        <td>${testCase.attempts.length} 次<br><span class=dim>${testCase.assertion_passed}/${testCase.assertion_total} 断言通过</span></td>
        <td>${testCase.attempts
          .map(
            (attempt) =>
              `#${attempt.attempt_no} ${esc(attempt.status)}${attempt.asset_revision ? ` · 资产v${attempt.asset_revision}` : ""}${
                attempt.failure_reason ? `<br><span class=dim>${esc(attempt.failure_reason.slice(0, 200))}</span>` : ""
              }`,
          )
          .join("<hr>") || "<span class=dim>未执行</span>"}</td>
        <td>${testCase.evidence_ids
          .map((evidenceId) => {
            const item = report.evidence.find((row) => row.id === evidenceId);
            return item ? evidenceLink(item, evidenceRoot) : esc(evidenceId);
          })
          .join("<br>")}</td>
      </tr>`,
    )
    .join("");

  const ruleRows = report.rules
    .map((rule) => {
      const covered = report.coverage.uncoveredRuleKeys.includes(rule.rule_key) ? "未覆盖" : "已覆盖";
      return `<tr><td><code>${esc(rule.rule_key)}</code></td><td>${esc(rule.text)}</td><td>${esc(rule.status)}</td><td>${covered}</td></tr>`;
    })
    .join("");

  const evidenceRows = report.evidence
    .map((item) => `<tr><td><code>${esc(item.id)}</code></td><td>${esc(item.kind)}</td><td>${esc(item.case_key)}</td><td>${esc(item.summary)}</td><td>${evidenceLink(item, evidenceRoot)}</td></tr>`)
    .join("");

  const defects = report.defects.length
    ? report.defects.map((item) => `<li><code>${esc(item.case_key)}</code>：${esc(item.summary)}<br><span class=dim>证据：${esc(item.evidence.join("; "))}</span></li>`).join("")
    : "<li class=dim>无产品缺陷结论</li>";

  const candidateIssues = report.candidateIssues.length
    ? report.candidateIssues.map((item) => `<li><code>${esc(item.case_key)}</code>：${esc(item.summary)}</li>`).join("")
    : "<li class=dim>无候选问题</li>";

  const openQuestions = report.plan.open_questions.length
    ? `<ul>${report.plan.open_questions.map((item) => `<li>${esc((item as { question?: string }).question ?? JSON.stringify(item))}</li>`).join("")}</ul>`
    : "<p class=dim>无</p>";

  const notes = report.acceptanceNotes.length
    ? `<ul>${report.acceptanceNotes.map((note) => `<li>${esc(note)}</li>`).join("")}</ul>`
    : "<p class=dim>无</p>";

  const reviewNote = [...report.designReview, ...report.reportReview];
  const reviewHtml = reviewNote.length
    ? `<ul>${reviewNote.map((item) => `<li>[${esc(item.severity)}] ${esc(item.issue)}</li>`).join("")}</ul>`
    : "<p class=dim>无</p>";

  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>测试报告 · ${esc(report.task.title)}</title>
<style>
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f6f7f9;color:#14161a;padding:32px}
body[data-dark]{background:#111317;color:#e7e9ee}
main{max-width:1120px;margin:0 auto}
h1{font-size:24px;margin:0 0 4px}
h2{font-size:17px;margin:32px 0 10px;padding-bottom:6px;border-bottom:1px solid #d9dce3}
body[data-dark] h2{border-color:#2a2e36}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:16px 0}
.card{background:#fff;border:1px solid #e3e6ec;border-radius:10px;padding:12px 14px}
body[data-dark] .card{background:#181b21;border-color:#2a2e36}
.metric{font-size:22px;font-weight:600}
.dim{color:#6b7280;font-size:12px}
body[data-dark] .dim{color:#9aa3af}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6ec;border-radius:10px;overflow:hidden}
body[data-dark] table{background:#181b21;border-color:#2a2e36}
th,td{text-align:left;padding:9px 11px;border-bottom:1px solid #eceef3;vertical-align:top;font-size:13px}
body[data-dark] th,body[data-dark] td{border-color:#242832}
th{background:#f1f3f7;font-weight:600}
body[data-dark] th{background:#1e222a}
tr.passed .badge{background:#e7f6ec;color:#12703a}
tr.failed .badge{background:#fdecec;color:#b42318}
tr.blocked .badge{background:#fff6e5;color:#a35a00}
tr.unknown .badge,tr.not_run .badge,tr.cancelled .badge{background:#eef0f4;color:#4b5563}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
a{color:#1f6feb}
hr{border:0;border-top:1px dashed #dfe3ea;margin:6px 0}
.kv{display:grid;grid-template-columns:160px 1fr;gap:6px 12px}
</style></head><body><main>
<h1>${esc(report.task.title)}</h1>
<p class=dim>任务 ${esc(report.task.id)} · ${esc(report.task.mode)} · 状态 ${esc(report.task.status)} · 阶段 ${esc(report.task.stage)}${
    report.task.stop_reason ? ` · 结束原因 ${esc(report.task.stop_reason)}` : ""
  }</p>

<div class=grid>
  <div class=card><div class=dim>计划用例</div><div class=metric>${report.counts.planned}</div></div>
  <div class=card><div class=dim>已执行</div><div class=metric>${report.counts.executed}</div></div>
  <div class=card><div class=dim>通过</div><div class=metric>${report.counts.passed}</div></div>
  <div class=card><div class=dim>失败</div><div class=metric>${report.counts.failed}</div></div>
  <div class=card><div class=dim>阻塞</div><div class=metric>${report.counts.blocked}</div></div>
  <div class=card><div class=dim>未执行</div><div class=metric>${report.counts.not_run}</div></div>
</div>

<h2>任务与环境</h2>
<div class=kv>
  <span class=dim>任务目标</span><span>${esc(report.task.goal)}</span>
  <span class=dim>应用版本</span><span>${esc(report.task.app_version || report.environment.appVersion || "未提供")}</span>
  <span class=dim>代码提交</span><span>${esc(report.task.code_commit || "未提供")}</span>
  <span class=dim>目标环境</span><span>${esc(report.environment.name)} · ${esc(report.environment.baseUrl)}</span>
  <span class=dim>模型</span><span>${esc(report.model.model)} · ${esc(report.model.apiBackend)} · ${esc(report.model.baseUrl)}</span>
  <span class=dim>输入快照</span><span><code>${esc(report.task.snapshot_hash.slice(0, 24))}…</code></span>
  <span class=dim>计划修订</span><span>v${report.plan.revision}</span>
  <span class=dim>耗时</span><span>${duration}</span>
  <span class=dim>模型用量</span><span>${report.usage.modelCalls} 次调用 · ${report.usage.promptTokens} 输入 / ${report.usage.completionTokens} 输出 tokens</span>
</div>

<h2>覆盖与分母</h2>
<p>已确认规则 ${report.coverage.confirmedRules} 条；其中形成有效用例 ${report.coverage.rulesWithCases} 条，
有可执行资产 ${report.coverage.rulesWithExecutableCases} 条，已执行 ${report.coverage.rulesExecuted} 条；
待确认规则 ${report.coverage.pendingRules} 条。</p>
${notes}

<h2>用例结果</h2>
<table><thead><tr><th>用例</th><th>标题 / 规则</th><th>结论</th><th>尝试</th><th>各次尝试</th><th>证据</th></tr></thead><tbody>${caseRows}</tbody></table>

<h2>规则与来源</h2>
<table><thead><tr><th>规则</th><th>内容</th><th>状态</th><th>覆盖</th></tr></thead><tbody>${ruleRows}</tbody></table>
<h2>待确认问题</h2>${openQuestions}

<h2>缺陷与候选问题</h2>
<h3>产品缺陷</h3><ul>${defects}</ul>
<h3>候选 / 待确认</h3><ul>${candidateIssues}</ul>
${report.environmentIssues.length ? `<h3>环境与账号问题</h3><ul>${report.environmentIssues.map((item) => `<li>${esc(item)}</li>`).join("")}</ul>` : ""}

<h2>修复与复核</h2>
<p class=dim>修复记录 ${report.repairs.length} 条；外部写入 ${report.outbox.length} 条；人工交互 ${report.interactions.length} 条。</p>
<h3>设计复核 / 报告复核</h3>${reviewHtml}

<h2>数据清理</h2>
<p>已清理 ${report.cleanup.cleaned} · 清理失败 ${report.cleanup.failed} · 待清理 ${report.cleanup.pending} · 保留 ${report.cleanup.retained}</p>
${report.cleanup.details.length ? `<table><thead><tr><th>资源</th><th>类型</th><th>标识</th><th>状态</th><th>说明</th></tr></thead><tbody>${report.cleanup.details
    .map((item) => `<tr><td><code>${esc(item.id)}</code></td><td>${esc(item.type)}</td><td>${esc(item.identifier)}</td><td>${esc(item.status)}</td><td>${esc(item.note)}</td></tr>`)
    .join("")}</tbody></table>` : ""}

<h2>证据索引</h2>
<table><thead><tr><th>ID</th><th>类型</th><th>用例</th><th>摘要</th><th>文件</th></tr></thead><tbody>${evidenceRows}</tbody></table>
<p class=dim>${reportPath ? `机器可读 JSON：<a href="/api/runner/tasks/${esc(report.task.id)}/report/json">${esc(resolve(reportPath))}</a>` : ""}</p>
</main></body></html>`;
}
