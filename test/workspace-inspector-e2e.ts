import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FrontendState, LocalAgentBackend } from "../src/contract.js";
import { startFrontendServer } from "../src/http.js";
import {
  launchBrowser,
  resolveBrowserExecutable,
} from "../src/runner/exec-ui.js";

const dir = await realpath(
  await mkdtemp(join(tmpdir(), "localagent-workspace-inspector-")),
);
const cwd = join(dir, "repo", "nested");
const plain = join(dir, "plain");
await Promise.all([mkdir(cwd, { recursive: true }), mkdir(plain)]);
let view = {
  activeSessionId: null,
  settings: { cwd },
  sessions: [],
} as unknown as FrontendState;
const app = await startFrontendServer({
  port: 0,
  publicRoot: fileURLToPath(new URL("../public", import.meta.url)),
  backend: {
    getState: () => view,
    subscribe: () => () => {},
  } as unknown as LocalAgentBackend,
});
const post = (action: string, body: Record<string, unknown> = {}) =>
  fetch(app.url + "/api/workspace/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, sessionId: null, ...body }),
  });
const git = (...args: string[]) =>
  execFileSync("git", ["-C", join(dir, "repo"), ...args]);
try {
  git("init", "-q");
  git("config", "user.name", "Local fixture");
  git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(cwd, "both.txt"), "before\n");
  git("add", ".");
  git("commit", "-qm", "base");
  assert.equal((await post("changes")).status, 200);
  assert.deepEqual((await (await post("changes")).json()).files, []);
  await writeFile(join(cwd, "both.txt"), "staged marker\n");
  git("add", ".");
  await writeFile(join(cwd, "both.txt"), "working marker\n");
  await writeFile(join(cwd, "[draft].txt"), "new marker\n");
  await writeFile(join(cwd, "empty"), "");
  await writeFile(
    join(dir, "repo", "private.txt"),
    "outside workspace contents",
  );
  await symlink("../private.txt", join(cwd, "link"));
  const changes = await (await post("changes")).json();
  assert.equal(changes.isRepository, true);
  assert.deepEqual(changes.files.map((f: { path: string }) => f.path).sort(), [
    "[draft].txt",
    "both.txt",
    "empty",
    "link",
  ]);
  const both = changes.files.find(
    (f: { path: string }) => f.path === "both.txt",
  );
  assert.equal(both.index, "M");
  assert.equal(both.worktree, "M");
  const diff = async (path: string, section: string) =>
    (await (await post("diff", { path, section })).json()).patch;
  assert.match(await diff("both.txt", "staged"), /\+staged marker/);
  assert.match(await diff("both.txt", "unstaged"), /\+working marker/);
  assert.match(await diff("[draft].txt", "untracked"), /\+new marker/);
  assert.doesNotMatch(
    await diff("link", "untracked"),
    /outside workspace contents/,
  );
  assert.equal(
    (await post("diff", { path: "../private.txt", section: "untracked" }))
      .status,
    409,
  );
  assert.equal((await post("changes", { cwd: plain })).status, 409);
  const browser = await launchBrowser(resolveBrowserExecutable(""));
  try {
    const page = await browser.newPage();
    await page.route("**/inspector-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><link rel="stylesheet" href="/workspace-inspector.css">
      <button id="open">查看差异</button><button id="switch">切换</button>
      <script type="module">
      import {bindWorkspaceInspector} from "/workspace-inspector.js";
      let ctx = {cwd:${JSON.stringify(cwd)},sessionId:null};
      const inspector = bindWorkspaceInspector({getContext:()=>ctx, toast:()=>{}, api:async(path,body)=>{
        const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
        const d=await r.json(); if(!r.ok)throw Error(d.error);return d;
      }});
      document.querySelector('#open').onclick=inspector.open;
      document.querySelector('#switch').onclick=()=>{ctx={cwd:${JSON.stringify(plain)},sessionId:"A"};inspector.sync()};
      </script>`,
      }),
    );
    await page.goto(app.url + "/inspector-fixture");
    await page.getByText("查看差异", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "工作区差异" });
    await dialog.getByText("4 个文件有变更", { exact: false }).waitFor();
    await dialog
      .getByRole("button", { name: "both.txt 已暂存 · 修改", exact: true })
      .click();
    await dialog
      .locator(".inspector-patch")
      .filter({ hasText: "+staged marker" })
      .waitFor();
    await dialog.getByRole("button", { name: "[draft].txt 未跟踪" }).click();
    await dialog
      .locator(".inspector-patch")
      .filter({ hasText: "+new marker" })
      .waitFor();
    await writeFile(join(cwd, "later.md"), "late");
    await dialog.getByText("刷新", { exact: true }).click();
    await dialog.getByText("5 个文件有变更", { exact: false }).waitFor();
    const gate = Promise.withResolvers<void>();
    const patchStarted = Promise.withResolvers<void>();
    await page.route("**/api/workspace/diff", async (route) => {
      patchStarted.resolve();
      await gate.promise;
      await route.fulfill({ json: { patch: "stale-old-content" } });
    });
    await dialog
      .getByRole("button", { name: "both.txt 未暂存 · 修改", exact: true })
      .click();
    await patchStarted.promise;
    await page
      .locator("#switch")
      .evaluate((el) => (el as HTMLButtonElement).click());
    await dialog.waitFor({ state: "hidden" });
    await page.route("**/api/workspace/changes", (route) =>
      route.fulfill({ status: 500, json: { error: "读取失败测试" } }),
    );
    await page.getByText("查看差异", { exact: true }).click();
    await dialog.getByText("读取失败测试").waitFor();
    const done = page.waitForResponse("**/api/workspace/diff");
    gate.resolve();
    await (await done).finished();
    assert.doesNotMatch(
      (await dialog.locator(".inspector-patch").textContent()) ?? "",
      /stale-old-content/,
    );
    assert(!(await dialog.locator(".inspector-content").isVisible()));
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  } finally {
    await browser.close();
  }
  view = {
    ...view,
    activeSessionId: "A",
    sessions: [{ id: "A", cwd: plain }] as FrontendState["sessions"],
  };
  assert.equal((await post("changes")).status, 409);
  assert.equal(
    (await (await post("changes", { cwd: plain, sessionId: "A" })).json())
      .isRepository,
    false,
  );
  await writeFile(join(plain, ".git"), "gitdir: ./missing-dir\n");
  assert.equal(
    (await post("changes", { cwd: plain, sessionId: "A" })).status,
    500,
  );
  console.log(
    "PASS real Git clean, staged/unstaged/untracked, empty, symlink, subdirectory scope and stale session binding",
  );
} finally {
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
