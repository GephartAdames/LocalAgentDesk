import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { FrontendState } from "./contract.js";
import { canonicalWorkspace } from "./settings.js";

const execute = promisify(execFile);
const maxPatchBytes = 256 * 1024;
const fail = (message: string, status = 409) =>
  Object.assign(new Error(message), { status });
type GitFailure = Error & {
  code?: string | number;
  stderr?: string;
  stdout?: string;
};
type Section = "staged" | "unstaged" | "untracked";
interface ChangedFile {
  path: string;
  index: string;
  worktree: string;
}

// Only request the scoped porcelain listing. The general review service additionally reads
// untracked file contents for line stats and omits zero-length entries from its UI projection.
async function git(
  cwd: string,
  args: string[],
  maxBuffer = 4 * 1024 * 1024,
  noIndex = false,
) {
  try {
    const result = await execute(
      "git",
      [
        "--no-optional-locks",
        "--no-pager",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd,
        maxBuffer,
        timeout: 12_000,
        encoding: "utf8",
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => !key.startsWith("GIT_"),
            ),
          ),
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    return result.stdout;
  } catch (cause) {
    const error = cause as GitFailure;
    if (noIndex && error.code === 1 && !error.stderr) return error.stdout ?? "";
    if (error.code === "ENOENT")
      throw fail("未找到 Git，无法读取工作区差异。", 503);
    throw error;
  }
}

function boundWorkspace(
  getState: () => FrontendState,
  body: Record<string, unknown>,
): string {
  const view = getState();
  const cwd =
    view.activeSessionId === null
      ? view.settings.cwd
      : view.sessions.find((s) => s.id === view.activeSessionId)?.cwd;
  if (!cwd || view.activeSessionId !== body.sessionId || cwd !== body.cwd)
    throw fail("工作区或会话已切换，请从当前页面重新打开。");
  const target = body.folderPath;
  if (target === undefined || target === cwd) return cwd;
  if (
    typeof target !== "string" ||
    !view.projects.some((project) => project.path === target)
  )
    throw fail("请从已添加的工作区选择文件夹。", 403);
  return target;
}

async function listChanges(cwd: string) {
  let prefix;
  try {
    prefix = (await git(cwd, ["rev-parse", "--show-prefix"])).replace(
      /\r?\n$/,
      "",
    );
  } catch (cause) {
    if (
      /not a git repository \(or any (?:of the parent directories|parent up to mount point)/.test(
        (cause as GitFailure).stderr ?? "",
      )
    )
      return { isRepository: false, branch: null, files: [] as ChangedFile[] };
    throw cause;
  }
  const records = (
    await git(cwd, [
      "status",
      "--porcelain=v1",
      "--branch",
      "--no-renames",
      "--untracked-files=all",
      "-z",
      "--",
      ".",
    ])
  ).split("\0");
  const header = records.shift() ?? "";
  const branch =
    header
      .slice(3)
      .split("...")[0]
      ?.replace(/^(No commits yet on |Initial commit on )/, "") || null;
  const files: ChangedFile[] = [];
  for (const record of records) {
    if (!record) continue;
    const path = record.slice(3);
    if (!path.startsWith(prefix)) continue;
    files.push({
      path: path.slice(prefix.length),
      index: record[0]!,
      worktree: record[1]!,
    });
  }
  return { isRepository: true, branch, files };
}

function matchesSection(file: ChangedFile, section: Section): boolean {
  if (section === "untracked")
    return file.index === "?" && file.worktree === "?";
  const status = section === "staged" ? file.index : file.worktree;
  return status !== " " && status !== "?";
}

async function readDiff(cwd: string, body: Record<string, unknown>) {
  const { path, section } = body;
  if (
    typeof path !== "string" ||
    !path ||
    isAbsolute(path) ||
    path.split(/[\\/]/).includes("..") ||
    (section !== "staged" && section !== "unstaged" && section !== "untracked")
  )
    throw fail("请选择当前清单中的文件。");
  const { files } = await listChanges(cwd);
  if (
    !files.some((file) => file.path === path && matchesSection(file, section))
  )
    throw fail("文件状态已变化，请刷新差异清单。");
  const args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
  ];
  const noIndex = section === "untracked";
  if (noIndex) {
    const absolute = join(cwd, path);
    const parent = relative(cwd, await realpath(dirname(absolute)));
    if (parent === ".." || parent.startsWith(".." + sep) || isAbsolute(parent))
      throw fail("文件已移出当前工作区。");
    const stat = await lstat(absolute);
    if (!stat.isSymbolicLink() && !stat.isFile())
      return { patch: null, message: "这项变更无法作为单个文件预览。" };
    if (stat.isFile() && stat.size > maxPatchBytes)
      return {
        patch: null,
        message: "文件较大，请使用本地 Git 查看完整差异。",
      };
    args.push(
      "--no-index",
      "--",
      process.platform === "win32" ? "NUL" : "/dev/null",
      path,
    );
  } else {
    if (section === "staged") args.push("--cached");
    args.push("--relative", "--", path);
  }
  try {
    const patch = await git(cwd, args, maxPatchBytes, noIndex);
    return { patch, message: patch ? null : "该文件没有可显示的文本差异。" };
  } catch (cause) {
    if ((cause as GitFailure).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      return {
        patch: null,
        message: "补丁超过预览大小，请使用本地 Git 查看完整差异。",
      };
    throw cause;
  }
}

export async function inspectWorkspace(
  action: "changes" | "diff" | "reveal",
  getState: () => FrontendState,
  body: Record<string, unknown>,
) {
  const cwd = boundWorkspace(getState, body);
  if ((await canonicalWorkspace(cwd)) !== cwd)
    throw fail("工作区目录已变化，请重新选择。");
  boundWorkspace(getState, body);
  if (action === "reveal") {
    if (process.platform !== "darwin")
      throw fail("此设备不支持在访达中打开工作区。", 400);
    await execute("/usr/bin/open", [cwd], { timeout: 8_000 });
    return { ok: true };
  }
  let result;
  try {
    result =
      action === "changes" ? await listChanges(cwd) : await readDiff(cwd, body);
  } catch (cause) {
    if (cause instanceof Error && "status" in cause) throw cause;
    const error = cause as GitFailure;
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw fail(
        "工作区变更太多，超过清单读取范围，请使用本地 Git 查看。",
        413,
      );
    throw fail(
      error.stderr?.trim() || "读取 Git 差异失败，请确认工作区可访问后重试。",
      500,
    );
  }
  boundWorkspace(getState, body);
  return result;
}
