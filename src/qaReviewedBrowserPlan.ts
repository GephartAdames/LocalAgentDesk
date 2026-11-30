import { z } from "zod";
import type { APIResponse, Browser, Locator } from "playwright-core";
import { reviewedRelativePath } from "./qaReviewedApiPlan.js";
import { launchBrowser, resolveBrowserExecutable } from "./runner/exec-ui.js";

const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}]+$/u);
const rankedRow = z
  .object({ name: label, province: label, count: z.number().int().nonnegative() })
  .strict();
export const reviewedBrowserPlanSchema = z
  .object({
    path: reviewedRelativePath,
    role: label,
    tableName: label,
    columns: z
      .object({ name: label, province: label, count: label })
      .strict()
      .refine((columns) => new Set(Object.values(columns)).size === 3),
    expectedRows: z
      .array(rankedRow)
      .min(1)
      .max(50)
      .refine(
        (rows) =>
          new Set(rows.map((row) => JSON.stringify([row.province, row.name]))).size ===
            rows.length &&
          rows.every((row, index) => index === 0 || rows[index - 1]!.count >= row.count),
      ),
  })
  .strict();
export type ReviewedBrowserPlan = z.infer<typeof reviewedBrowserPlanSchema>;
export interface ReviewedBrowserResult {
  outcome: "passed" | "failed" | "blocked";
  actual: string;
  evidence: string;
  screenshot?: Buffer;
}

const regexLiteral = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function browserPlanHasSource(plan: ReviewedBrowserPlan, passages: string[]): boolean {
  const source = passages.join("\n");
  const path = new RegExp(
    "(?<![\\w/:.-])" + regexLiteral(plan.path) + "(?=$|[\\s`'\"，。；、（）：,;:)])",
  );
  if (
    !path.test(source) ||
    ![plan.role, plan.tableName, ...Object.values(plan.columns)].every((s) => source.includes(s))
  )
    return false;
  // 逐条核对所引用的整份有序样本，避免从不同企业拼数，或裁短预期后误放行。
  const lines = source.split(/[\n;；]/).map((line) => line.trim().replace(/[。；]$/, ""));
  const ordered: z.infer<typeof rankedRow>[] = [];
  for (const line of lines) {
    if (line.startsWith("{")) {
      try {
        const named = rankedRow.safeParse(JSON.parse(line));
        if (named.success) ordered.push(named.data);
      } catch {
        /* 普通需求文本可能含有非 JSON 花括号。 */
      }
      continue;
    }
    const match =
      /(?:^|[:：])\s*[|｜]?\s*([^|｜,，：:\t]+?)\s*[|｜,，\t]\s*([^|｜,，：:\t]+?)\s*[|｜,，\t]\s*(\d+)\s*[|｜]?$/u.exec(
        line,
      );
    if (match)
      ordered.push({ name: match[1]!.trim(), province: match[2]!.trim(), count: Number(match[3]) });
  }
  if (
    ordered.length !== plan.expectedRows.length ||
    !ordered.every((row, index) => {
      const expected = plan.expectedRows[index]!;
      return (
        row.name === expected.name &&
        row.province === expected.province &&
        row.count === expected.count
      );
    })
  )
    return false;
  // 仅有原始同分样本时，输入顺序不能当作并列的次排序依据。
  const tied = ordered.some((row, index) => index > 0 && row.count === ordered[index - 1]!.count);
  return (
    !tied ||
    lines.some(
      (line) =>
        !/(未(规定|确认|定义|确定)|待(确认|定)|不确定|无次序)/.test(line) &&
        (/(?:固定|经确认|已确认)(?:的)?(?:并列|同分|预期)(?:顺序|次序|排序)/.test(line) ||
          /(?:并列|同分).{0,12}(?:按|依据).{1,32}(?:升序|降序)/.test(line)),
    )
  );
}

interface VisibleTable {
  headers: string[];
  rows: string[][];
  total: number;
  ambiguousLayout?: boolean;
}

async function readTable(table: Locator): Promise<VisibleTable> {
  return table.evaluate((element) => {
    const headers: string[] = [];
    const rows: string[][] = [];
    let total = 0;
    // aria-hidden 只影响辅助技术；屏幕上仍渲染的行和单元格必须与截图一起计入。
    for (const row of element.querySelectorAll('tr, [role="row"]')) {
      if (
        !row.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        row.closest('table, [role="table"]') !== element
      )
        continue;
      const cells = [
        ...row.querySelectorAll('th,td,[role="columnheader"],[role="rowheader"],[role="cell"]'),
      ].filter(
        (cell) =>
          cell.closest('tr, [role="row"]') === row &&
          cell.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
      );
      if (!cells.length) continue;
      const header = cells.every((c) =>
        c.matches('th:not([scope="row"]):not([role="rowheader"]),[role="columnheader"]'),
      );
      // 跨行、合列或多层表头时，DOM 单元格下标不等于页面列号。
      const hasSpans = cells.some((cell) =>
        ["rowspan", "colspan", "aria-rowspan", "aria-colspan"].some(
          (name) => cell.hasAttribute(name) && Number(cell.getAttribute(name)) !== 1,
        ),
      );
      if (hasSpans || (header ? headers.length > 0 || total > 0 : cells.length !== headers.length))
        return { headers, rows, total, ambiguousLayout: true };
      const values = cells.map((cell) => (cell as HTMLElement).innerText.trim().slice(0, 140));
      if (header) headers.push(...values);
      else {
        total++;
        if (rows.length < 51) rows.push(values);
      }
    }
    return { headers, rows, total };
  });
}

class BrowserPrerequisite extends Error {}
function assess(plan: ReviewedBrowserPlan, snapshot: VisibleTable) {
  if (snapshot.ambiguousLayout)
    throw new BrowserPrerequisite("检测到合并单元格、多层表头或不一致的列数，无法可靠对应列。");
  const order = [plan.columns.name, plan.columns.province, plan.columns.count].map((title) => {
    const index = snapshot.headers.indexOf(title);
    if (index === -1 || snapshot.headers.lastIndexOf(title) !== index)
      throw new BrowserPrerequisite("表头缺失或不唯一：" + title);
    return index;
  });
  const lines = ["可见数据行 · 预期 " + plan.expectedRows.length + "，实际 " + snapshot.total];
  const passed = snapshot.total === plan.expectedRows.length;
  let differences = 0;
  for (const [index, cells] of snapshot.rows.entries()) {
    const expected = plan.expectedRows[index];
    const [name, province, count] = order.map((position) => cells[position] ?? "");
    const numeric = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(count!)
      ? Number(count!.replaceAll(",", ""))
      : NaN;
    if (
      expected &&
      name === expected.name &&
      province === expected.province &&
      numeric === expected.count
    )
      continue;
    differences++;
    if (differences <= 8)
      lines.push(
        "第 " +
          (index + 1) +
          " 行 · 预期 " +
          (expected ? [expected.name, expected.province, expected.count].join(" / ") : "没有此行") +
          "，实际 " +
          [name || "空", province || "空", count || "空"].join(" / "),
      );
  }
  if (snapshot.total < plan.expectedRows.length)
    lines.push("从第 " + (snapshot.total + 1) + " 行起缺少预期记录。");
  return { passed: passed && differences === 0, evidence: lines.join("\n") };
}

function blocked(reason: string): ReviewedBrowserResult {
  return { outcome: "blocked", actual: reason, evidence: reason };
}
export async function executeReviewedBrowserPlan(
  plan: ReviewedBrowserPlan,
  baseUrl: string,
  credentials: { username: string; password: string },
  signal: AbortSignal,
  browserExecutable = "",
): Promise<ReviewedBrowserResult> {
  if (!reviewedBrowserPlanSchema.safeParse(plan).success)
    return blocked("本次冻结的网页计划无法校验。");
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return blocked("网页测试环境地址无效。");
  }
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" &&
        /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(base.hostname))
    )
  )
    return blocked("网页测试账号只支持 HTTPS 或本机回环测试环境。");
  if (!credentials.username || credentials.username.includes(":") || !credentials.password)
    return blocked("测试账号缺少可用的登录凭据。");
  const target = new URL(base.href.replace(/\/+$/, "") + plan.path);
  const stop = AbortSignal.any([signal, AbortSignal.timeout(25000)]);
  let browser: Browser | undefined;
  const cancel = () => {
    void browser?.close().catch(() => {});
  };
  stop.addEventListener("abort", cancel, { once: true });
  try {
    stop.throwIfAborted();
    let executable: string;
    try {
      executable = resolveBrowserExecutable(browserExecutable);
    } catch {
      throw new BrowserPrerequisite("未找到可用的 Chromium，请核对工作台的浏览器设置。");
    }
    browser = await launchBrowser(executable);
    stop.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    const request = { maxRedirects: 0, timeout: 6500 };
    // 单独读取同源挑战，拒绝登录页、跳转及未验证身份的公共页面。
    const challenge = await context.request.get(target.href, request);
    const basic =
      challenge.status() === 401 &&
      /(?:^|,)\s*Basic\s/i.test(challenge.headers()["www-authenticate"] ?? "");
    await challenge.dispose();
    if (!basic) throw new BrowserPrerequisite("已审核页面未提供可核验的 HTTP Basic 登录挑战。");
    const authorization =
      "Basic " + Buffer.from(credentials.username + ":" + credentials.password).toString("base64");
    const entry = await context.request.get(target.href, {
      ...request,
      headers: { authorization },
    });
    if (entry.status() !== 200 || !/\btext\/html\b/i.test(entry.headers()["content-type"] ?? "")) {
      throw new BrowserPrerequisite(
        "网页认证后返回 HTTP " + entry.status() + "，未取得可核验的榜单页面。",
      );
    }
    let firstNavigation = true;
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      let resource: APIResponse | undefined;
      try {
        const req = route.request();
        const sameOrigin = new URL(req.url()).origin === base.origin;
        if (!sameOrigin || !["GET", "HEAD"].includes(req.method())) {
          await route.abort();
          return;
        }
        if (req.isNavigationRequest()) {
          if (!firstNavigation || req.url() !== target.href) {
            await route.abort();
            return;
          }
          firstNavigation = false;
          // 禁止页面通过表单、嵌套文档或旁路连接接触其他站点。保留页面自有策略。
          const headers = entry.headers();
          const policy =
            "connect-src 'self'; frame-src 'none'; form-action 'none'; object-src 'none'; worker-src 'none'; base-uri 'self'";
          headers["content-security-policy"] = [headers["content-security-policy"], policy]
            .filter(Boolean)
            .join(", ");
          await route.fulfill({ response: entry, headers });
          return;
        }
        // Chromium 原生重定向不会再次命中 route，子资源也逐个检查并禁止自动跟随。
        resource = await route.fetch({ ...request, headers: { ...req.headers(), authorization } });
        if (resource.status() >= 300 && resource.status() < 400) await route.abort();
        else await route.fulfill({ response: resource });
      } catch {
        await route.abort().catch(() => {});
      } finally {
        await resource?.dispose().catch(() => {});
      }
    });
    const page = await context.newPage();
    await page.goto(target.href, { waitUntil: "load", timeout: 8000 });
    if (await page.locator('input[type="password"]:visible').count())
      throw new BrowserPrerequisite("页面仍要求输入密码，未取得可核验的登录后页面。");
    const table = page.getByRole("table", { name: plan.tableName, exact: true });
    try {
      await table.waitFor({ state: "visible", timeout: 3500 });
    } catch {
      throw new BrowserPrerequisite("未找到唯一可见的榜单表格：" + plan.tableName);
    }
    // 已标为正在加载的空表尚无业务结果；只有就绪的空榜才能认定缺行。
    const readyTable = table.and(page.locator(':not([aria-busy="true"], [aria-busy="true"] *)'));
    try {
      await readyTable.waitFor({ state: "visible", timeout: 4500 });
    } catch {
      throw new BrowserPrerequisite("榜单仍在加载，本次未取得完整结果。");
    }
    const snapshot = await readTable(readyTable);
    const checked = assess(plan, snapshot);
    const box = await table.boundingBox();
    if (!box || box.width > 2000 || box.height > 3600)
      throw new BrowserPrerequisite("表格超过本次截图范围，无法保存完整可核验的画面。");
    const screenshot = await table.screenshot({
      type: "png",
      timeout: 3500,
      animations: "disabled",
    });
    if (screenshot.byteLength > 1024 * 1024)
      throw new BrowserPrerequisite("表格截图超过 1 MiB，无法保存完整证据。");
    // 动态页面可能在读数和截图之间换榜；这时不能用不同修订的画面给刚才的断言作证。
    if (
      page.url() !== target.href ||
      !(await readyTable.isVisible()) ||
      JSON.stringify(await readTable(table)) !== JSON.stringify(snapshot)
    )
      throw new BrowserPrerequisite("截图时榜单发生变化，请待页面稳定后同例复验。");
    stop.throwIfAborted();
    const actual = checked.passed
      ? "网页榜单的行数、顺序、名称、省份和数量均符合预期。"
      : "网页榜单与冻结的有序预期不符。";
    return {
      outcome: checked.passed ? "passed" : "failed",
      actual,
      evidence: [
        "角色 " + plan.role + " · " + plan.path + " · " + plan.tableName,
        checked.evidence,
        actual,
      ].join("\n"),
      screenshot,
    };
  } catch (err) {
    return blocked(
      stop.aborted
        ? "网页执行已中断或超时，未取得完整证据。"
        : err instanceof BrowserPrerequisite
          ? err.message
          : "浏览器或目标页面不可用，未取得完整证据。",
    );
  } finally {
    stop.removeEventListener("abort", cancel);
    await browser?.close().catch(() => {});
  }
}
