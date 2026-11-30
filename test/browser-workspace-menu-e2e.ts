import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unconfiguredState } from "../src/contract.example.js";
import type { FrontendState, LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import {
  resolveBrowserExecutable,
  launchBrowser,
} from "../src/runner/exec-ui.js";

const root = await realpath(
  await mkdtemp(join(tmpdir(), "localagent-folder-menu-")),
);
const a = join(root, "alpha"),
  b = join(root, "beta"),
  other = join(root, "unregistered");
await Promise.all([mkdir(a), mkdir(b), mkdir(other)]);
for (const folder of [a, b]) execFileSync("git", ["init", "-q", folder]);
await writeFile(join(a, "alpha.txt"), "alpha content");
await writeFile(join(b, "beta.txt"), "beta content");
const s = {
  ...structuredClone(unconfiguredState),
  sessions: [
    {
      id: "session-A",
      title: "会话 A",
      cwd: a,
      createdAt: "",
      updatedAt: "",
      status: "idle",
      canDelete: true,
      messages: [],
      tools: [],
      permissions: [],
    },
  ],
  activeSessionId: "session-A",
  projects: [a, b].map((path) => ({ id: path, path, name: "同名工程" })),
  settings: { ...unconfiguredState.settings, cwd: a },
} as FrontendState;
const listeners = new Set<(value: FrontendState) => void>();
const server = await startFrontendServer({
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
  backend: {
    getState: () => s,
    subscribe: (fn: (value: FrontendState) => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  } as unknown as LocalAgentBackend,
});
const post = (body: Record<string, unknown>, action = "changes") =>
  fetch(server.url + "/api/workspace/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
const browser = await launchBrowser(resolveBrowserExecutable(""));
try {
  const page = await browser.newPage({
    viewport: { width: 1000, height: 720 },
  });
  page.setDefaultTimeout(4500);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const writes: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST") writes.push(new URL(req.url()).pathname);
  });
  await page.goto(server.url);
  await page.locator("#new-chat:enabled").waitFor();
  await page.locator("#prompt").fill("保留在 A 的未发送草稿");
  await page.locator("#attachment-input").setInputFiles({
    name: "draft-A.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("A 的附件"),
  });
  const attachment = page
    .locator("#draft-attachments .attachment-card")
    .filter({ hasText: "draft-A.md" });
  await attachment.getByText("文本已读取", { exact: true }).waitFor();
  writes.length = 0;
  const folder = page.locator(`[data-project-path="${b}"]`);
  const expanded = await folder.getAttribute("aria-expanded");
  await folder.click({ button: "right" });
  const menu = page.getByRole("menu", { name: "工作区操作" });
  await menu.getByRole("menuitem", { name: "查看代码差异" }).click();
  const dialog = page.getByRole("dialog", { name: "工作区差异" });
  await dialog.getByText(b, { exact: true }).waitFor();
  await dialog.getByRole("button", { name: "beta.txt 未跟踪" }).click();
  await dialog.locator("pre").filter({ hasText: "+beta content" }).waitFor();
  assert.equal(await dialog.getByText("alpha.txt", { exact: true }).count(), 0);
  await dialog.getByRole("button", { name: "刷新" }).click();
  await dialog.getByText("beta.txt", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await folder.getAttribute("aria-expanded"), expanded);
  assert.equal(
    await page.locator("#prompt").inputValue(),
    "保留在 A 的未发送草稿",
  );
  await attachment.getByText("文本已读取", { exact: true }).waitFor();
  assert.equal(s.activeSessionId, "session-A");
  assert.equal(s.settings.cwd, a);
  assert(
    writes.every((route) =>
      ["/api/workspace/changes", "/api/workspace/diff"].includes(route),
    ),
  );
  for (const key of ["Shift+F10", "ContextMenu"]) {
    await folder.focus();
    await folder.press(key);
    await menu.waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
    assert(await folder.evaluate((el) => el === document.activeElement));
  }
  const binding = { cwd: a, sessionId: "session-A" };
  await page.route("**/api/workspace/reveal", (route) =>
    route.fulfill({ json: { ok: true } }),
  );
  await folder.press("Shift+F10");
  await page.keyboard.press("End");
  const reveal = menu.getByRole("menuitem", { name: "在访达中打开" });
  assert(await reveal.evaluate((el) => el === document.activeElement));
  const [revealRequest] = await Promise.all([
    page.waitForRequest((req) => req.url().endsWith("/api/workspace/reveal")),
    reveal.press("Enter"),
  ]);
  assert.deepEqual(revealRequest.postDataJSON(), { ...binding, folderPath: b });
  await menu.waitFor({ state: "hidden" });
  assert.equal((await post({ ...binding, folderPath: other })).status, 403);
  assert.equal(
    (await post({ ...binding, folderPath: other }, "reveal")).status,
    403,
  );
  assert.equal(
    (await post({ ...binding, sessionId: "old", folderPath: b })).status,
    409,
  );
  assert.equal((await post({ ...binding, cwd: b, folderPath: b })).status, 409);
  await folder.press("Shift+F10");
  await menu.getByRole("menuitem", { name: "查看代码差异" }).click();
  await dialog.getByText("beta.txt", { exact: true }).waitFor();
  const projects = s.projects;
  s.projects = projects.filter((project) => project.path !== b);
  for (const f of listeners) f(s);
  await dialog.waitFor({ state: "hidden" });
  assert.equal((await post({ ...binding, folderPath: b })).status, 403);
  s.projects = projects;
  for (const f of listeners) f(s);
  await folder.press("Shift+F10");
  s.activeSessionId = null;
  for (const f of listeners) f(s);
  await menu.waitFor({ state: "hidden" });
  assert.equal((await post({ ...binding, folderPath: b })).status, 409);
  assert.equal(
    (await post({ cwd: a, sessionId: null, folderPath: b })).status,
    200,
  );
  assert.deepEqual(pageErrors, []);
  console.log(
    "PASS 右键及键盘文件夹菜单、同名目录目标、跨目录读取和刷新、访达目标、会话草稿及附件保留、过期和未登记目录拒绝",
  );
} finally {
  await browser.close();
  await server.close();
  await rm(root, { recursive: true, force: true });
}
