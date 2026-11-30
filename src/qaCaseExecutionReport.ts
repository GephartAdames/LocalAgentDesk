import type { QaCaseExecution } from "./qaCaseExecution.js";
import type { QaDesignCase, QaRun } from "./qaLoopTypes.js";

type Execution = Awaited<ReturnType<QaCaseExecution["get"]>>;
type Observation = Execution["records"][number];
type Defect = Execution["defects"][number];

function escape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

function fact(label: string, value: string): string {
  return `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`;
}

function recordLink(label: string, id: string): string {
  return `<a href="#record-${escape(id)}">${escape(label)}</a>`;
}

const outcomes = { passed: "通过", failed: "失败", blocked: "阻塞" } as const;
type Screenshot = (recordId:string) => Buffer;

function observation(record: Observation, screenshot?:Screenshot): string {
  const date = new Date(record.createdAt).toISOString();
  const title = record.previousId ? "同环境复验" : "首次实测";
  let image = "";
  if (record.hasScreenshot) {
    if (!screenshot) throw new Error("缺少已登记的截图，无法导出完整证据。");
    const png = screenshot(record.id);
    image = `<figure><img src="data:image/png;base64,${png.toString("base64")}" alt="${escape(record.build)} 榜单截图"><figcaption>实测表格 · ${escape(record.build)}</figcaption></figure>`;
  }
  const source = record.source === "browser" ? "浏览器自动执行" : record.source === "api" ? "API 自动执行" : "人工登记";
  return `<article class="observation" id="record-${escape(record.id)}">
    <h5>${title} <span class="result ${record.outcome}">${outcomes[record.outcome]}</span></h5>
    <p class="meta">${source} · <time datetime="${escape(date)}">${escape(date.replace("T", " ").replace("Z", " UTC"))}</time></p>
    <dl>${fact("构建版本", record.build)}${fact("实际观察", record.actual)}${fact("证据", record.evidence)}</dl>${image}
    <p class="ref">记录编号 <code>${escape(record.id)}</code> ${record.previousId ? recordLink("前次记录", record.previousId) : ""}</p>
  </article>`;
}

function defectHistory(defect: Defect, history: Observation[]): string {
  const latest = history.at(-1)!;
  let status = defect.status === "regression_passed" ? "同环境回归通过" : "待复核";
  if (latest.outcome === "blocked") {
    // 缺陷保留上次有效判定；本次受阻的构建需要单独标明。
    const lastJudgment = history.find(record => record.id === defect.lastRecordId)!;
    const previous = lastJudgment.outcome === "passed" ? "上次回归通过" : "上次失败";
    status = `本次受阻 · ${latest.build}，${previous} · ${lastJudgment.build}`;
  }
  return `<aside class="defect"><h5>缺陷草稿</h5><p><code>${escape(defect.id)}</code> · <strong>${escape(status)}</strong></p>
    <p class="links">${recordLink("首次失败记录", defect.firstFailureId)} ${recordLink("最近判定记录", defect.lastRecordId)}</p></aside>`;
}

function regressionComparison(first: Observation, latest: Observation): string {
  if (first.id === latest.id) return "";
  return `<table class="comparison"><caption>首次失败与最近复验</caption>
    <thead><tr><th scope="col">首次失败 · ${escape(first.build)}</th><th scope="col">最近复验 · ${escape(latest.build)}</th></tr></thead>
    <tbody><tr>${[first,latest].map(row => `<td><strong class="${row.outcome}">${outcomes[row.outcome]}</strong>
      <p>${escape(row.actual)}</p><pre>${escape(row.evidence)}</pre></td>`).join("")}</tr></tbody></table>`;
}

function caseReport(testCase: QaDesignCase, records: Observation[], defects: Defect[], screenshot?:Screenshot): string {
  const byEnvironment = Map.groupBy(records, record => JSON.stringify([record.source,record.environmentId ?? record.environment,record.accountId]));
  const envReports = Array.from(byEnvironment.values(), history => {
    const latest = history.at(-1)!;
    const defect = defects.find(item => history.some(row => row.id === item.firstFailureId));
    const firstFailure = defect && history.find(row => row.id === defect.firstFailureId);
    return `<section class="environment"><h4>${escape(latest.environment)}</h4>
      ${latest.environmentId ? `<p class="ref">环境 ID <code>${escape(latest.environmentId)}</code></p>` : ""}
      ${latest.accountId ? `<p class="ref">测试账号 ${escape(latest.accountName || latest.accountId)} · ${escape(latest.role || "")} · <code>${escape(latest.accountId)}</code></p>` : ""}
      ${firstFailure ? regressionComparison(firstFailure, latest) : ""}
      ${history.map(record => observation(record,screenshot)).join("")}${defect ? defectHistory(defect, history) : ""}</section>`;
  });
  const citations = testCase.ruleIds.map(number => "[" + number + "]").join(" ");
  return `<article class="case">
    <div class="case-head"><p class="ref">${escape(testCase.id)}</p><h3>${escape(testCase.title)}</h3></div>
    <dl>${fact("需求依据 " + citations, testCase.rule)}
      ${testCase.preconditions ? fact("前置条件", testCase.preconditions) : ""}
      <dt>操作步骤</dt><dd><ol>${testCase.steps.map(step => `<li>${escape(step)}</li>`).join("")}</ol></dd>
      ${fact("预期结果", testCase.expected)}</dl>
    ${records.length ? envReports.join("") : '<p class="unexecuted">未执行</p>'}
  </article>`;
}

const styles = `
:root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #202924; background: #f4f6f3; }
* { box-sizing: border-box; }
body { margin: 0; }
main { max-width: 900px; margin: 0 auto; padding: 44px 26px; overflow-wrap: anywhere; }
header { border-top: 3px solid #315844; padding-top: 18px; }
h1, h2, h3, h4, h5, p, dl { margin: 0; }
h1 { font-size: clamp(23px, 4vw, 34px); line-height: 1.3; margin: 6px 0 12px; }
h2 { font-size: 20px; margin: 30px 0 12px; }
h3 { font-size: 19px; } h4 { font-size: 16px; } h5 { font-size: 14px; }
p, dd, li { font-size: 14px; line-height: 1.65; }
.meta, .ref, dt { color: #4d5e54; } .meta, .ref, dt, summary { font-size: 13px; }
.case, details { background: #fff; border: 1px solid #cbd4cd; border-radius: 10px; }
.case { padding: 20px; margin-bottom: 16px; } details { padding: 10px 15px; margin-top: 14px; }
summary { cursor: pointer; font-weight: 600; } .case-head { margin-bottom: 12px; }
dl { display: grid; grid-template-columns: minmax(88px, 130px) 1fr; gap: 7px 12px; margin: 11px 0; }
dd { margin: 0; min-width: 0; white-space: pre-wrap; } ol { margin: 0; padding-left: 1.4em; }
.environment { border-top: 1px solid #d2dbd4; padding-top: 14px; margin-top: 18px; }
.observation { border-left: 2px solid #c5d4ca; padding: 0 0 0 12px; margin: 14px 0; }
.result { font-size: 13px; padding-left: .5em; } .passed { color: #13633b; }
.failed { color: #9a2c28; } .blocked { color: #7d530c; }
.defect { margin-top: 10px; padding: 12px; background: #f0f4f1; border-radius: 5px; }
.links { display: flex; flex-wrap: wrap; gap: 12px; } a { color: #245840; }
.comparison { width: 100%; table-layout: fixed; border-collapse: collapse; margin: 14px 0; }
.comparison caption, .comparison th { text-align: left; font-size: 14px; }
.comparison caption { padding-bottom: 6px; font-weight: 600; }
.comparison th, .comparison td { padding: 8px; border: 1px solid #cbd4cd; vertical-align: top; }
.comparison pre { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; margin: 6px 0 0; }
figure { margin: 12px 0; } figure img { max-width: 100%; height: auto; } figcaption { color: #4d5e54; font-size: 12px; }
code { font-size: 12px; } .unexecuted { font-weight: 600; color: #59665d; }
@media (max-width: 520px) { main { padding: 22px 12px; } .case { padding: 14px; } dl { display: block; } dt { margin-top: 8px; } }
@media print { :root { background: white; } main { max-width: none; padding: 0; } .case { border-radius: 0; }
  h2,h3,h4,h5,dt { break-after: avoid; } .observation, .defect { break-inside: avoid; } }
`;

/** 输入取自同一任务的终审快照和持久化执行历史，可独立离线阅读。 */
export function renderQaCaseExecutionReport(run: QaRun, execution: Execution, screenshot?:Screenshot): string {
  if (execution.readOnlyReason) {
    throw Object.assign(new Error("缺少可核验的历史审批，无法导出正式报告"), { status: 409 });
  }
  if (run.id !== execution.runId || run.status !== "reviewed" || !run.designCases?.length ||
    (run.reviewedCaseHash !== undefined && run.reviewedCaseHash !== execution.caseHash)) {
    throw Object.assign(new Error("报告与当前已复核用例不匹配"), { status: 409 });
  }
  const byCase = Map.groupBy(execution.records, record => record.caseId);
  const defectsByCase = Map.groupBy(execution.defects, defect => defect.caseId);
  const observedCases = run.designCases.filter(item => byCase.has(item.id)).length;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${escape(run.title)} · 测试执行报告</title><style>${styles}</style></head><body><main>
<header><p class="meta">测试执行报告</p><h1>${escape(run.title)}</h1>
<p>已复核 ${run.designCases.length} 条用例，已登记 ${observedCases} 条，未执行 ${run.designCases.length - observedCases} 条。</p>
<details><summary>任务与版本</summary><dl>
${fact("任务编号", run.id)}${fact("用例版本", execution.caseHash)}
${run.document ? fact("需求文件", run.document.name) + fact("原件 SHA-256", run.document.sha256) : fact("需求来源", "任务中的需求正文")}
</dl></details></header>
<h2>用例与执行记录</h2>
${run.designCases.map(item => caseReport(item, byCase.get(item.id) ?? [], defectsByCase.get(item.id) ?? [],screenshot)).join("")}
</main></body></html>`;
}
