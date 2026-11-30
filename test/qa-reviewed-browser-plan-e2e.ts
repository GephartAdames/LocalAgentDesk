import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  reviewedBrowserPlanSchema,
  browserPlanHasSource,
  executeReviewedBrowserPlan,
} from "../src/qaReviewedBrowserPlan.js";

const columns = { name: "企业", province: "省份", count: "数量" };
const expectedRows = [
  { name: "甲", province: "云州", count: 11 },
  { name: "乙", province: "云州", count: 10 },
];
const plan = {
  path: "/ranking",
  role: "省公司运营",
  tableName: "不合规榜单",
  columns,
  expectedRows,
};
const source = [
  "省公司运营打开 /ranking；不合规榜单显示企业、省份、数量。",
  "甲 | 云州 | 11；乙 | 云州 | 10",
];
const credentials = { username: "rank-e2e", password: "fixture-password" };
const header =
  "Basic " + Buffer.from(credentials.username + ":" + credentials.password).toString("base64");
const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
};
let calls = 0,
  offsite = 0,
  mode = "wrong";
const other = createServer((_req, res) => {
  offsite++;
  res.end("unused");
});
const otherUrl = await listen(other);
const target = createServer((req, res) => {
  if (req.url !== "/staging/ranking") {
    res.writeHead(404);
    res.end();
    return;
  }
  calls++;
  if (mode !== "public" && req.headers.authorization !== header) {
    res.writeHead(401, { "www-authenticate": 'Basic realm="Fixture"' });
    res.end("login");
    return;
  }
  if (mode === "redirect") {
    res.writeHead(302, { Location: otherUrl });
    res.end();
    return;
  }
  const waiting = mode === "loading" || mode === "stalled";
  const editedRows = expectedRows.map((row, index) =>
    index > 0
      ? row
      : {
          ...row,
          name: mode === "wrongName" ? "丙" : row.name,
          province: mode === "wrongProvince" ? "外省" : row.province,
        },
  );
  const rows =
    mode === "fewer"
      ? expectedRows.slice(0, 1)
      : mode === "wrong"
        ? expectedRows.toReversed()
        : mode === "extra"
          ? [...expectedRows, { name: "丙", province: "外省", count: 99 }]
          : editedRows;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  const span = mode === "colspan" ? ' colspan="2"' : mode === "rowspan" ? ' rowspan="2"' : "";
  const renderRows = rows
    .map((row, index) => {
      const countText = mode === "badNumber" && index === 0 ? "" : row.count;
      return `<tr><td${index === 0 ? span : ""}>${row.province}</td><td>${countText}</td><td>${row.name}</td></tr>`;
    })
    .join("");
  const tableHeader = "<tr><th>省份</th><th>数量</th><th>企业</th></tr>";
  const secondHeader =
    mode === "multiHeader" ? "<tr><th>第一列</th><th>第二列</th><th>第三列</th></tr>" : "";
  const hidden = "<tr hidden><td>外省</td><td>900</td><td>隐藏</td></tr>";
  const visibleExtra =
    mode === "visibleExtra"
      ? '<tr aria-hidden="true"><td>外省</td><td>500</td><td>屏上可见</td></tr>'
      : "";
  const loadingScript =
    mode === "loading"
      ? `<script>setTimeout(() => {
    const table = document.querySelector("table");
    table.insertAdjacentHTML("beforeend", ${JSON.stringify(renderRows)});
    table.setAttribute("aria-busy", "false");
  },250)</script>`
      : "";
  const loginForm = mode === "loginPage" ? '<input type="password">' : "";
  res.end(`<html lang="zh-CN"><body>${loginForm}<img src="${otherUrl}/x.png">
    <table aria-busy="${waiting}" aria-label="${mode === "missing" ? "其它表格" : plan.tableName}">
      ${secondHeader}${tableHeader}${waiting ? "" : renderRows}${hidden}${visibleExtra}
    </table>${loadingScript}</body></html>`);
});
const base = (await listen(target)) + "/staging";
try {
  assert(reviewedBrowserPlanSchema.safeParse(plan).success);
  assert.equal(browserPlanHasSource(plan, source), true);
  assert.equal(browserPlanHasSource({ ...plan, path: "/rank" }, source), false);
  assert.equal(
    browserPlanHasSource({ ...plan, expectedRows: expectedRows.slice(0, 1) }, source),
    false,
    "不能从已引用的预期清单中挑两个相符值或截短成前一名",
  );
  const tie = { ...plan, expectedRows: expectedRows.map((row) => ({ ...row, count: 11 })) };
  const tieSource = [source[0]!, "甲 | 云州 | 11；乙 | 云州 | 11"];
  assert.equal(browserPlanHasSource(tie, tieSource), false, "并列处缺少稳定预期或次序约定");
  assert.equal(browserPlanHasSource(tie, [...tieSource, "固定预期顺序如下"]), true);
  assert.equal(browserPlanHasSource(tie, [...tieSource, "同分按企业名升序排列"]), true);
  assert.equal(browserPlanHasSource(tie, [...tieSource, "未确认并列排序"]), false);
  assert.equal(
    browserPlanHasSource({ ...tie, expectedRows: tie.expectedRows.toReversed() }, [
      ...tieSource,
      "固定预期顺序如下",
    ]),
    false,
  );
  assert.equal(
    browserPlanHasSource({ ...plan, expectedRows: [{ ...expectedRows[0]!, count: 10 }] }, source),
    false,
  );
  assert.equal(
    reviewedBrowserPlanSchema.safeParse({ ...plan, expectedRows: expectedRows.toReversed() })
      .success,
    false,
  );
  assert.equal(
    reviewedBrowserPlanSchema.safeParse({ ...plan, path: "//else.test/" }).success,
    false,
  );
  for (const [state, want] of [
    ["wrong", "failed"],
    ["right", "passed"],
    ["loading", "passed"],
    ["stalled", "blocked"],
    ["extra", "failed"],
    ["visibleExtra", "failed"],
    ["colspan", "blocked"],
    ["rowspan", "blocked"],
    ["multiHeader", "blocked"],
    ["fewer", "failed"],
    ["wrongProvince", "failed"],
    ["wrongName", "failed"],
    ["badNumber", "failed"],
    ["public", "blocked"],
    ["loginPage", "blocked"],
    ["redirect", "blocked"],
    ["missing", "blocked"],
  ]) {
    mode = state;
    const result = await executeReviewedBrowserPlan(
      plan,
      base,
      credentials,
      new AbortController().signal,
    );
    assert.equal(result.outcome, want, state + ": " + result.evidence);
    assert(!JSON.stringify([result.actual, result.evidence]).includes(credentials.password));
    if (want === "blocked") assert.equal(result.screenshot, undefined, state);
    else assert.equal(result.screenshot?.subarray(1, 4).toString(), "PNG");
    if (state === "wrong") {
      assert.match(result.evidence, /第 1 行/);
      assert.match(result.evidence, /第 2 行/);
    }
    if (state === "fewer") assert.match(result.evidence, /从第 2 行起缺少预期记录/);
    if (state === "wrongName") assert.match(result.evidence, /第 1 行.*甲.*实际 丙/);
    if (state === "wrongProvince") assert.match(result.evidence, /第 1 行.*云州.*实际 甲 \/ 外省/);
    if (state === "visibleExtra") assert.match(result.evidence, /第 3 行.*屏上可见/);
    if (["rowspan", "colspan", "multiHeader"].includes(state))
      assert.match(result.evidence, /无法可靠对应列/);
    if (state === "extra") assert.match(result.evidence, /3/);
  }
  assert.equal(offsite, 0, "浏览器不应访问第三方资源或重定向目标");
  mode = "right";
  const denied = await executeReviewedBrowserPlan(
    plan,
    base,
    { ...credentials, password: "incorrect" },
    new AbortController().signal,
  );
  assert.equal(denied.outcome, "blocked");
  assert.equal(denied.screenshot, undefined);
  const before = calls;
  const cancelled = await executeReviewedBrowserPlan(plan, base, credentials, AbortSignal.abort());
  assert.equal(cancelled.outcome, "blocked");
  assert.equal(calls, before);
  console.log(
    "PASS 已审核网页榜单：依据、列顺序、身份挑战、换序行、行数、数值、登录受阻、截图与网络隔离",
  );
} finally {
  for (const server of [target, other]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
