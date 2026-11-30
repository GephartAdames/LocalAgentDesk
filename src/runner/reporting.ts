/**
 * 报告阶段：程序统计 + 独立复核 + HTML/JSON 落盘。
 *
 * 口径：所有计数取自数据库；模型复核只追加问题，不修改计数。
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildReport, renderReportHtml, reportUsage } from "./report.js";
import { reviewReport } from "./planner.js";
import type { RunnerHost } from "./runner-host.js";
import type { ModelCredentials } from "./model.js";

export async function stageReport(host: RunnerHost, taskId: string, signal: AbortSignal): Promise<void> {
  host.setStage(taskId, "report", "正在生成报告", "report");
  const task = host.store.task(taskId)!;
  const snapshot = JSON.parse(task.snapshot_json) as {
    environment: { id: string; name: string; baseUrl: string; appVersion: string };
  };
  const stored = await host.services.readSettingsFile();
  let report = buildReport(host.store, taskId, {
    evidenceRoot: host.paths.evidenceRoot,
    model: stored.model
      ? { baseUrl: stored.model.baseUrl, model: stored.model.model, apiBackend: stored.model.apiBackend }
      : { baseUrl: "未配置", model: "未配置", apiBackend: "未配置" },
    environment: {
      id: snapshot.environment.id,
      name: snapshot.environment.name,
      baseUrl: snapshot.environment.baseUrl,
      appVersion: snapshot.environment.appVersion,
    },
  });
  // 报告复核：先在程序层核对计数，再交独立模型复核；两类问题都进报告。
  const programIssues: Array<{ severity: string; issue: string; area?: string }> = [];
  const sumCases =
    report.counts.passed + report.counts.failed + report.counts.blocked + report.counts.not_run + report.counts.cancelled + report.counts.unknown;
  if (sumCases !== report.counts.planned) {
    programIssues.push({ severity: "high", area: "counts", issue: `结论汇总 ${sumCases} 与计划用例 ${report.counts.planned} 不一致` });
  }
  for (const testCase of report.cases) {
    if (testCase.conclusion === "failed" && !testCase.evidence_ids.length) {
      programIssues.push({ severity: "high", area: "evidence", issue: `失败用例 ${testCase.case_key} 没有证据` });
    }
  }
  if (programIssues.length) {
    report = { ...report, reportReview: [...programIssues, ...report.reportReview] };
  }
  const { credentials } = await host.services.credentials().catch(() => ({ credentials: null as unknown as ModelCredentials }));
  if (credentials && !signal.aborted) {
    const deps = host.plannerDeps(taskId, credentials);
    const digest = JSON.stringify({
      counts: report.counts,
      cases: report.cases.map((testCase) => ({
        case_key: testCase.case_key,
        conclusion: testCase.conclusion,
        attempts: testCase.attempts.length,
        evidence: testCase.evidence_ids.length,
        rule_keys: testCase.rule_keys,
      })),
      uncovered: report.uncoveredRuleKeys,
      cleanup: { cleaned: report.cleanup.cleaned, failed: report.cleanup.failed },
    });
    const review = await reviewReport(deps, { reportDigest: digest.slice(0, 6000), signal });
    report.usage = reportUsage(host.store, taskId);
    if (review.ok) {
      host.store.saveReview(taskId, "report", stored.model?.model ?? "", review.value);
      report = {
        ...report,
        reportReview: [
          ...report.reportReview,
          ...review.value.issues.map((issue) => ({ severity: issue.severity, issue: issue.issue, area: issue.area })),
        ],
      };
    } else {
      report.acceptanceNotes.push("本版模型报告复核未完成，请核对程序统计、证据和模型服务状态。");
    }
  }
  const revision = host.store.reportRevision(taskId);
  const html = renderReportHtml(report, host.paths.evidenceRoot);
  const htmlPath = resolve(host.paths.reportsRoot, `${taskId}-v${revision}.html`);
  await writeFile(htmlPath, html, { mode: 0o600 });
  const jsonPath = resolve(host.paths.reportsRoot, `${taskId}-v${revision}.json`);
  await writeFile(jsonPath, JSON.stringify(report, null, 2), { mode: 0o600 });
  host.store.saveReport(taskId, revision, report, htmlPath);
  host.store.addEvent(taskId, "info", "report", `报告 v${revision} 已生成`, { htmlPath, jsonPath });
  host.setStage(taskId, "done", "报告已生成", "done");
}
