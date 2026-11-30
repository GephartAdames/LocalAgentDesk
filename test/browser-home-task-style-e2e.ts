// Compare rendered product elements against the home page in the same browser and theme.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { startLocalAgent } from "../src/entry.js";
import { launchBrowser, resolveBrowserExecutable } from "../src/runner/exec-ui.js";

const home = {
  path: "/",
  brand: ".brand-name",
  title: "#welcome-heading",
  navigation: "#nav-chat",
  primary: "#send",
  surface: "#composer",
};
const taskPages = [
  { path: "/qa-loop.html", surface: ".console" },
  { path: "/collaboration.html", surface: "#items" },
  { path: "/runner", surface: 'section[data-view="tasks"]' },
].map((page) => ({
  ...page,
  brand: ".wb-brand",
  title: ".wb-title",
  navigation: ".wb-nav-trigger",
  primary: ".wb-appbar .wb-primary",
}));

async function style(page: Page, selector: string, properties: string[]) {
  return page
    .locator(selector)
    .first()
    .evaluate((el, names) => {
      const css = getComputedStyle(el);
      return Object.fromEntries(names.map((name) => [name, css.getPropertyValue(name)]));
    }, properties);
}

async function measure(page: Page, url: string, screen: typeof home, expectedScheme: string) {
  await page.goto(url + screen.path);
  if (screen === home)
    await page.waitForFunction(
      () => !document.querySelector<HTMLButtonElement>("#settings-open")!.disabled,
    );
  else await page.locator(screen.navigation).waitFor();
  await page.waitForFunction(
    (expected) => getComputedStyle(document.body).colorScheme === expected,
    expectedScheme,
  );
  // The home send button transitions between theme colors. Compare the settled control.
  await page.locator(screen.primary).evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
  });
  const font = ["font-family", "font-size", "font-weight"];
  return {
    body: await style(page, "body", [
      ...font,
      "line-height",
      "-webkit-font-smoothing",
      "color",
      "background-color",
    ]),
    brand: await style(page, screen.brand, [...font, "letter-spacing"]),
    title: await style(page, screen.title, [...font, "line-height", "letter-spacing", "color"]),
    navigation: await style(page, screen.navigation, font),
    primary: await style(page, screen.primary, ["color", "background-color"]),
    surface: await style(page, screen.surface, ["background-color"]),
  };
}

const dir = await mkdtemp(join(tmpdir(), "localagent-home-task-style-"));
let app: Awaited<ReturnType<typeof startLocalAgent>> | undefined;
try {
  app = await startLocalAgent({ port: 0, dataDir: dir, workspace: join(dir, "workspace") });
  const browser = await launchBrowser(resolveBrowserExecutable(""));
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("response", (response) => {
      if (response.status() >= 400 && /\.(css|js|svg)$/.test(new URL(response.url()).pathname))
        errors.push(response.url());
    });
    for (const width of [1280, 1000, 375]) {
      await page.setViewportSize({ width, height: 760 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        const reference = await measure(page, app.url, home, colorScheme);
        for (const screen of taskPages) {
          assert.deepEqual(
            await measure(page, app.url, screen, colorScheme),
            reference,
            `${screen.path} 对齐首页：${width}px / ${colorScheme}`,
          );
        }
      }
    }
    // Store only the appearance preference in this test's isolated instance.
    await page.emulateMedia({ colorScheme: "light" });
    const saved = await page.request.post(app.url + "/api/settings", {
      headers: { origin: app.url },
      data: { theme: "dark" },
    });
    assert(saved.ok(), "保存首页主题失败：" + saved.status());
    const appearance = await page.request.get(app.url + "/api/state?view=appearance");
    assert(appearance.ok());
    assert.deepEqual(await appearance.json(), { settings: { theme: "dark" } });
    const reference = await measure(page, app.url, home, "dark");
    for (const screen of taskPages) {
      assert.deepEqual(
        await measure(page, app.url, screen, "dark"),
        reference,
        screen.path + " 应沿用首页已保存的深色主题",
      );
    }
    const updated = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/settings",
    );
    await page.getByRole("button", { name: "切换主题" }).click();
    assert((await updated).ok(), "测试任务的主题选择应写回工作台设置");
    await page.emulateMedia({ colorScheme: "dark" });
    await measure(page, app.url, home, "light");
    assert.deepEqual(errors, []);
    console.log(
      "PASS homepage and task page typography, controls, surfaces and palette across widths and themes.",
    );
  } finally {
    await browser.close();
  }
} finally {
  await app?.close();
  await rm(dir, { recursive: true, force: true });
}
