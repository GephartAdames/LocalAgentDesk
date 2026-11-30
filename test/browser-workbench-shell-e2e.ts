// 原生窗口的三个任务页面使用同一组实际静态文件。通过产品路由和空数据目录访问，跨页操作只读。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "playwright-core";
import { startLocalAgent } from "../src/entry.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const pages = [
  { name: "任务监管", path: "/qa-loop.html" },
  { name: "协作记录", path: "/collaboration.html" },
  { name: "测试任务", path: "/runner" },
];
type WorkbenchPage = (typeof pages)[number];

async function singlePointerClick(page: Page, target: Locator) {
  await target.waitFor();
  const point = await target.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const x = bounds.left + bounds.width / 2;
    const y = bounds.top + bounds.height / 2;
    return { x, y, hitsTarget: element.contains(document.elementFromPoint(x, y)) };
  });
  assert(point.hitsTarget, "实际指针坐标应命中可见控件");
  await page.mouse.click(point.x, point.y);
}

async function verifyOpenMenuPointerActions(page: Page, base: string) {
  for (const current of pages) {
    await page.goto(base + current.path);
    const opener = page.getByRole("button", { name: current.name + "导航" });
    const menu = page.locator("#task-links");
    await singlePointerClick(page, opener);
    await menu.waitFor();
    // Chromium 的合成指针不会模拟 Electron 的原生拖动命中。检查浮层本身和覆盖整窗的背景层。
    const regions = await menu.evaluate((el) => ({
      menu: getComputedStyle(el).getPropertyValue("-webkit-app-region"),
      backdrop: getComputedStyle(el, "::backdrop").getPropertyValue("-webkit-app-region"),
    }));
    assert.notEqual(regions.menu, "drag", "页签菜单不能把鼠标事件交给窗口拖动");
    assert.notEqual(regions.backdrop, "drag", "菜单的全窗背景不能捕获其它按钮所在的鼠标区域");
    const bar = page.getByRole("banner");
    const appRegion = (el: Element) => getComputedStyle(el).getPropertyValue("-webkit-app-region");
    assert.notEqual(await bar.evaluate(appRegion), "drag", "可交互的顶栏不能整块拖动");
    // 手机浏览器没有窗口拖动区，原生壳的最小宽度是 640px。
    if (page.viewportSize()!.width >= 640) {
      const grip = bar.locator(".wb-window-drag");
      assert.equal(await grip.evaluate(appRegion), "drag");
      assert.equal(await grip.locator("a, button, input, select").count(), 0);
    }

    await singlePointerClick(page, opener);
    await menu.waitFor({ state: "hidden" });
    await opener.focus();
    await page.keyboard.press("Enter");
    await menu.waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert(await opener.evaluate((el) => el === document.activeElement));
    await singlePointerClick(page, opener);
    await menu.waitFor();

    if (current.path === "/collaboration.html") {
      await singlePointerClick(page, page.getByRole("button", {name:"刷新协作记录"}));
      assert.equal(await page.getByRole("link", {name:/接入已有/}).count(),0);
    } else if (current.path === "/qa-loop.html") {
      await singlePointerClick(page, page.getByRole("button", { name: "新建任务" }));
      const composer = page.getByRole("dialog");
      await composer.waitFor();
      await singlePointerClick(page, composer.getByRole("button", { name: "取消" }));
      await composer.waitFor({ state: "hidden" });
    } else {
      const config = page.getByRole("tab", { name: "配置" });
      await singlePointerClick(page, config);
      assert.equal(await config.getAttribute("aria-selected"), "true");
    }
    await menu.waitFor({ state: "hidden" });
  }
}

async function measure(page: Page, current: WorkbenchPage) {
  await page.mouse.move(0, 0);
  const header = page.getByRole("banner");
  const brand = header.getByRole("link", { name: "LocalAgentDesk 首页", exact: true });
  assert(await brand.isVisible(), current.name + " 应在同一顶栏提供 LocalAgentDesk 首页入口");
  assert.equal(await brand.getAttribute("href"), "/");
  const title = page
    .getByRole("main")
    .getByRole("heading", { name: current.name, exact: true, level: 1 });
  assert(await title.isVisible(), current.name + " 应在内容区显示一级标题");
  const trigger = header.getByRole("button", { name: current.name + "导航", exact: true });
  await trigger.waitFor();
  const metrics = await header.evaluate((el) => ({
    height: el.getBoundingClientRect().height,
    headerBg: getComputedStyle(el).backgroundColor,
    canvas: getComputedStyle(document.body).backgroundColor,
    foreground: getComputedStyle(document.body).color,
    overflow: document.documentElement.scrollWidth - innerWidth,
  }));
  assert(metrics.overflow <= 0, current.name + " 窄屏不得横向溢出");
  const brandBox = await brand.boundingBox();
  const triggerBox = await trigger.boundingBox();
  const titleBox = await title.boundingBox();
  assert(brandBox && triggerBox && titleBox);
  assert(
    titleBox.y >= metrics.height && titleBox.x > 0,
    current.name + " 标题应在顶栏之下，保留内边距",
  );
  const primary = header.locator(".wb-primary");
  assert.equal(await primary.count(), 1, current.name + " 顶栏应有一个首要操作");
  const primaryBox = await primary.boundingBox();
  assert(primaryBox && primaryBox.width > 0);
  assert(
    primaryBox.x >= 0 && primaryBox.x + primaryBox.width <= page.viewportSize()!.width,
    "首要操作应在可视区内",
  );
  const primaryStyle = await primary.evaluate((el) => {
    const css = getComputedStyle(el);
    return [css.color, css.backgroundColor, css.fontSize, css.fontWeight, css.borderRadius];
  });
  const font = await title.evaluate((el) => {
    const css = getComputedStyle(el);
    return [css.fontFamily, css.fontSize, css.lineHeight, css.fontWeight];
  });
  return {
    ...metrics,
    font,
    primaryStyle,
    brandX: brandBox.x,
    brandY: brandBox.y,
    triggerX: triggerBox.x,
    titleX: titleBox.x,
    titleY: titleBox.y,
    primaryHeight: primaryBox.height,
    primaryRight: page.viewportSize()!.width - primaryBox.x - primaryBox.width,
  };
}

async function navigate(page: Page, from: WorkbenchPage, to: WorkbenchPage) {
  const header = page.getByRole("banner");
  const trigger = header.getByRole("button", { name: from.name + "导航", exact: true });
  const links = page.locator("#task-links").getByRole("link");
  await trigger.click();
  assert.deepEqual(
    await links.allTextContents(),
    pages.filter((p) => p !== from).map((p) => p.name),
  );
  const destination = links.filter({ hasText: to.name });
  assert.equal(await destination.getAttribute("href"), to.path);
  await singlePointerClick(page, destination);
  await page.waitForURL((url) => url.pathname === to.path);
}

const dataDir = await mkdtemp(join(tmpdir(), "localagent-workbench-shell-"));
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
try {
  app = await startLocalAgent({ port: 0, dataDir, workspace: join(dataDir, "workspace") });
  const browser = await launchBrowser(resolveBrowserExecutable(""));
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    const errors: string[] = [];
    const writes: { method: string; path: string; body: string | null }[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("response", (res) => {
      const path = new URL(res.url()).pathname;
      if (/\.(js|css)$/.test(path) && !res.ok()) errors.push(path + " HTTP " + res.status());
    });
    page.on("request", (req) => {
      if (req.method() !== "GET") {
        writes.push({
          method: req.method(),
          path: new URL(req.url()).pathname,
          body: req.postData(),
        });
      }
    });
    for (const width of [1220, 640, 375]) {
      await page.setViewportSize({ width, height: 800 });
      await verifyOpenMenuPointerActions(page, app.url);
      const colors: string[] = [];
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await page.goto(app.url + pages[0].path);
        const reference = await measure(page, pages[0]);
        colors.push(reference.canvas);
        for (let i = 0; i < pages.length; i++) {
          const next = pages[(i + 1) % pages.length];
          await navigate(page, pages[i], next);
          assert.deepEqual(
            await measure(page, next),
            reference,
            next.name + " 的公共壳应一致（" + width + "px / " + colorScheme + "）",
          );
        }
      }
      assert.notEqual(colors[0], colors[1], "三页应共同跟随系统深浅配色");
    }
    await page.setViewportSize({ width: 1220, height: 800 });
    await page.emulateMedia({ colorScheme: "light" });
    await navigate(page, pages[0], pages[2]);
    const light = await measure(page, pages[2]);
    await page.getByRole("button", { name: /切换主题/ }).click();
    await page.waitForFunction(
      (canvas) => getComputedStyle(document.body).backgroundColor !== canvas,
      light.canvas,
    );
    const dark = await measure(page, pages[2]);
    assert.notEqual(dark.canvas, light.canvas, "测试任务的主题切换应可见");
    await navigate(page, pages[2], pages[1]);
    assert.equal((await measure(page, pages[1])).canvas, dark.canvas);
    await navigate(page, pages[1], pages[0]);
    assert.equal((await measure(page, pages[0])).canvas, dark.canvas);
    await page.reload();
    assert.equal((await measure(page, pages[0])).canvas, dark.canvas, "手动主题应保留到刷新后");
    await page.emulateMedia({ colorScheme: "dark" });
    await navigate(page, pages[0], pages[2]);
    await page.getByRole("button", { name: /切换主题/ }).click();
    await page.waitForFunction(
      (canvas) => getComputedStyle(document.body).backgroundColor === canvas,
      light.canvas,
    );
    assert.equal((await measure(page, pages[2])).canvas, light.canvas, "手选浅色应优先于系统深色");
    await navigate(page, pages[2], pages[0]);
    assert.equal((await measure(page, pages[0])).canvas, light.canvas);
    await navigate(page, pages[0], pages[1]);
    assert.equal((await measure(page, pages[1])).canvas, light.canvas);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      writes.map(({ method, path, body }) => ({
        method,
        path,
        body: body && JSON.parse(body),
      })),
      ["dark", "light"].map((theme) => ({
        method: "POST",
        path: "/api/settings",
        body: { theme },
      })),
      "只有两次手动切换主题可以写入，两笔请求只包含对应的主题值",
    );
    console.log(
      "PASS workbench page navigation, layout and themes at 1220, 640 and 375px; zero task writes.",
    );
  } finally {
    await browser.close();
  }
} finally {
  await app?.close();
  await rm(dataDir, { recursive: true, force: true });
}
