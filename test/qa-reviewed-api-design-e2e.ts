import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QaLoops } from "../src/qaLoops.js";

const material = [
  "提供匿名只读 GET /api/catalog，返回 HTTP 200 且 code 为 ok。",
  "公开 GET /api/count 返回 HTTP 200，total 为数值 12。",
  "列表中未勾选的项目仍显示为待处理。",
  "管理员已登录才能操作，未知接口地址。",
  "省级运营打开 /ranking 查看本省榜单 企业、省份、数量: 甲 | 云州 | 11; 乙 | 云州 | 9。",
].join("\n");
const proposed = (path: string, field: string, value: number | string) => ({
  steps: [
    {
      method: "GET",
      path,
      assertions: [
        { target: "status", expected: 200 },
        { target: "json", path: field, expected: value },
      ],
    },
  ],
});
const c = (id: string, ruleIds: number[], apiPlan?: unknown) => ({
  id,
  title: id,
  steps: ["按本条规则核对结果"],
  expected: "按原文核对结果",
  ruleIds,
  ...(apiPlan === undefined ? {} : { apiPlan }),
});
const browserPlan = {
  path: "/ranking",
  tableName: "本省榜单",
  role: "省级运营",
  columns: { name: "企业", province: "省份", count: "数量" },
  expectedRows: [
    { name: "甲", province: "云州", count: 11 },
    { name: "乙", province: "云州", count: 9 },
  ],
};
const candidate = [
  { ...c("web", [5]), browserPlan },
  { ...c("wrong-source-web", [3]), browserPlan },
  {
    ...c("unbound-count-web", [5]),
    browserPlan: { ...browserPlan, expectedRows: [{ name: "乙", province: "云州", count: 11 }] },
  },
  { ...c("ambiguous-runner", [1, 5], proposed("/api/catalog", "code", "ok")), browserPlan },
  c("catalog", [1], proposed("/api/catalog", "code", "ok")),
  c("count", [2], proposed("/api/count", "total", 12)),
  c("screen", [3]),
  c("borrowed-contract", [1, 2], proposed("/api/catalog", "total", 12)),
  c("wrong-scope", [3], proposed("/api/catalog", "code", "ok")),
  c("unknown", [4]),
  c("invented-value", [2], proposed("/api/count", "total", 1)),
  c("invented-field", [2], proposed("/api/count", "tal", 12)),
  c("prefix", [1], proposed("/api/cat", "code", "ok")),
  c("status-only", [1], {
    steps: [
      { method: "GET", path: "/api/catalog", assertions: [{ target: "status", expected: 200 }] },
    ],
  }),
];
const folder = await mkdtemp(join(tmpdir(), "qa-design-api-"));
let reviews = 0;
const app = new QaLoops(folder, {
  executor: async ({ prompt }) => {
    if (prompt.startsWith("[ROUTE]")) return '{"kind":"test_cases"}';
    if (prompt.includes("[OUTLINE]"))
      return JSON.stringify({
        coverage: ["公开接口与界面"],
        samples: [{ title: "响应", expected: "成功", ruleIds: [1] }],
      });
    return JSON.stringify({ cases: candidate });
  },
  codex: async ({ prompt }) => {
    assert.match(prompt, /credentials: omit/, "方向和终审都需知道真实执行器使用匿名请求");
    if (prompt.includes("[DIRECTION]"))
      return '{"decision":"guide","guidance":"检查响应中的业务值"}';
    reviews++;
    assert(prompt.includes("apiPlan") && prompt.includes("/api/catalog"));
    assert(
      prompt.includes('"browserPlan"') && prompt.includes('"/ranking"'),
      "冻结的浏览器计划必须进入本轮终审",
    );
    return '{"decision":"approve","reason":"已逐项确认，可比对的业务断言已保留"}';
  },
});
try {
  const run = app.create({ title: "核对匿名接口合同", requirement: material });
  await app.wait(run.id);
  const completed = app.get(run.id);
  assert.equal(completed.status, "reviewed", completed.error);
  const design = completed.designCases!;
  assert.deepEqual(
    design.filter((item) => Object.hasOwn(item, "apiPlan")).map((item) => item.id),
    ["catalog", "count"],
  );
  assert.deepEqual(
    design.filter((item) => Object.hasOwn(item, "browserPlan")).map((item) => item.id),
    ["web"],
  );
  assert.equal(design.length, candidate.length);
  assert.equal(reviews, 1);
  const bytes = await readFile(join(folder, "qa-loops", run.id, "design-cases-r1.json"));
  assert.equal(completed.reviewedCaseHash, createHash("sha256").update(bytes).digest("hex"));
  assert.deepEqual(JSON.parse(bytes.toString()), design);
  console.log(
    "PASS reviewed design: exact API targets, cited rules, retained manual cases, whole-plan approval and frozen digest",
  );
} finally {
  await app.close();
  await rm(folder, { recursive: true, force: true });
}
