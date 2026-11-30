import { execFile, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import {
  executeReviewedBrowserPlan,
  reviewedBrowserPlanSchema,
  type ReviewedBrowserPlan,
} from "./qaReviewedBrowserPlan.js";
import type { QaRepairResult } from "./qaIssueTracker.js";
import { generateSortRepair } from "./qaSortRepair.js";

const runFile = promisify(execFile);
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const text = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => !value.includes("\0"));
const absolute = text.refine(isAbsolute);
const fileField = text.refine(
  (path) =>
    !isAbsolute(path) &&
    !/[\\:\p{Cc}]/u.test(path) &&
    !path.startsWith("-") &&
    path.split("/").every((part) => part && !part.startsWith(".")) &&
    !/(?:^|\/)(?:tests?|specs?|fixtures?|snapshots?|__tests__|__snapshots__|node_modules)(?:\/|$)|(?:^|[./_-])(?:test|spec|snapshot)(?:[./_-]|$)/i.test(
      path,
    ),
);
const bindingSchema = z
  .object({
    runId: z.string().uuid(),
    caseHash: z.string().regex(/^[a-f0-9]{64}$/),
    environmentId: text,
    accountId: text,
    role: text,
    build: text,
    originCaseId: text,
    controlCaseId: text,
    repoPath: absolute,
    baseCommit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    productFiles: z.array(fileField).min(1).max(32),
    patchFile: absolute.optional(),
    patchSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    strategy: z.literal("reverse-numeric-sort").optional(),
    launcher: z.object({ executable: absolute, args: z.array(text).max(32) }).strict(),
  })
  .strict()
  .refine(
    (binding) =>
      binding.originCaseId !== binding.controlCaseId &&
      new Set(binding.productFiles).size === binding.productFiles.length &&
      (binding.strategy
        ? !binding.patchFile && !binding.patchSha256
        : !!binding.patchFile && !!binding.patchSha256),
  );
const manifestSchema = z
  .object({ version: z.literal(1), bindings: z.array(bindingSchema).max(128) })
  .strict();
export type QaRepairBinding = z.infer<typeof bindingSchema> & { fingerprint: string };
interface BindingKey {
  runId: string;
  caseHash: string;
  environmentId: string;
  accountId: string;
  role: string;
  build: string;
  caseId: string;
}
export async function loadQaRepairBinding(
  dataDir: string,
  key: BindingKey,
): Promise<QaRepairBinding | null> {
  let manifest: string;
  try {
    manifest = await readFile(join(dataDir, "qa-repair-bindings.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("无法读取本机修复绑定。");
  }
  let parsed;
  try {
    parsed = manifestSchema.parse(JSON.parse(manifest));
  } catch {
    throw new Error("本机修复绑定格式无效。");
  }
  const matches = parsed.bindings.filter(
    (item) =>
      item.runId === key.runId &&
      item.caseHash === key.caseHash &&
      item.environmentId === key.environmentId &&
      item.accountId === key.accountId &&
      item.role === key.role &&
      item.build === key.build &&
      item.originCaseId === key.caseId,
  );
  if (matches.length > 1) throw new Error("该用例有多份本机修复绑定，无法确定授权。");
  const binding = matches[0];
  return binding ? { ...binding, fingerprint: digest(JSON.stringify(binding)) } : null;
}

interface CasePlan {
  id: string;
  browserPlan: ReviewedBrowserPlan;
}
interface RepairOptions {
  dataDir: string;
  issueKey: string;
  attemptId: string;
  binding: QaRepairBinding;
  origin: CasePlan;
  control: CasePlan;
  expectedFailureEvidence: string;
  credentials: { username: string; password: string };
  signal?: AbortSignal;
  browserExecutable?: string;
  onProgress?: (partial: QaRepairResult) => void | Promise<void>;
}
const processEnv = () => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: "C", LC_ALL: "C" });
async function git(cwd: string, args: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    const { stdout } = await runFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.quotePath=false",
        "-C",
        cwd,
        ...args,
      ],
      {
        env: {
          ...processEnv(),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "LocalAgent",
          GIT_AUTHOR_EMAIL: "localagent@localhost",
          GIT_COMMITTER_NAME: "LocalAgent",
          GIT_COMMITTER_EMAIL: "localagent@localhost",
        },
        signal,
        timeout: 10000,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
      },
    );
    return stdout;
  } catch {
    throw new Error("Git " + args[0] + " 未完成，请核对已绑定版本、补丁与本地仓库。");
  }
}
async function pristine(tree: string, signal: AbortSignal) {
  if ((await git(tree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], signal)) !== "")
    throw new Error("隔离工作树在核验期间发生变化，本次实测无效。");
}

async function verifyPhase(
  options: RepairOptions,
  tree: string,
  phase: "base" | "candidate",
  signal: AbortSignal,
  result: QaRepairResult,
) {
  signal.throwIfAborted();
  const stop = AbortSignal.any([signal, AbortSignal.timeout(62500)]);
  const { launcher } = options.binding;
  const child = fork(
    fileURLToPath(new URL("../scripts/qa-repair-target.cjs", import.meta.url)),
    [launcher.executable, ...launcher.args],
    {
      cwd: tree,
      execArgv: [],
      stdio: ["ignore", "pipe", "ignore", "ipc"],
      env: {
        ...processEnv(),
        PYTHONDONTWRITEBYTECODE: "1",
        LOCAL_AGENT_QA_USERNAME: options.credentials.username,
        LOCAL_AGENT_QA_PASSWORD: options.credentials.password,
        LOCAL_AGENT_QA_ROLE: options.binding.role,
      },
    },
  );
  const exited = new Promise<void>((resolveExit) => {
    child.once("exit", () => resolveExit());
    child.once("error", () => resolveExit());
  });
  const cancel = () => {
    if (child.connected) child.disconnect();
  };
  stop.addEventListener("abort", cancel, { once: true });
  try {
    const port = await new Promise<number>((accept, reject) => {
      let input = "",
        done = false;
      const timeout = setTimeout(() => finish(undefined), 6500);
      function finish(port: number | undefined) {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        if (port === undefined) reject(new Error("本机测试服务没有报告可用的回环端口。"));
        else accept(port);
      }
      void exited.then(() => finish(undefined));
      child.stdout!.on("data", (chunk: Buffer) => {
        if (done) return;
        input += chunk.toString("utf8");
        const end = input.indexOf("\n");
        if (end < 0) {
          if (input.length > 512) finish(undefined);
          return;
        }
        if (end > 512) {
          finish(undefined);
          return;
        }
        try {
          const { port } = JSON.parse(input.slice(0, end));
          finish(Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined);
        } catch {
          finish(undefined);
        }
      });
    });
    for (const entry of [options.origin, options.control]) {
      stop.throwIfAborted();
      const observed = await executeReviewedBrowserPlan(
        entry.browserPlan,
        "http://127.0.0.1:" + port,
        options.credentials,
        stop,
        options.browserExecutable,
      );
      if (child.exitCode !== null || child.signalCode || !child.connected)
        throw new Error("本机测试服务提前退出，无法核对本次取证。");
      result.checks.push({
        phase,
        caseId: entry.id,
        outcome: observed.outcome,
        actual: observed.actual,
        evidence: observed.evidence,
      });
      await options.onProgress?.(structuredClone(result));
    }
  } finally {
    stop.removeEventListener("abort", cancel);
    cancel();
    await exited;
  }
  await pristine(tree, signal);
}

async function applyCandidate(
  options: RepairOptions,
  tree: string,
  patchCopy: string | undefined,
  signal: AbortSignal,
) {
  const { binding } = options;
  for (const file of binding.productFiles) {
    const path = join(tree, file);
    if (
      !/^100(?:644|755) blob /.test(await git(tree, ["ls-tree", "HEAD", "--", file], signal)) ||
      (await realpath(path)) !== path ||
      !(await lstat(path)).isFile() ||
      binding.launcher.args.some((arg) => resolve(tree, arg) === path)
    )
      throw new Error("产品文件白名单中含非普通文件、启动器或未跟踪路径。");
  }
  if (binding.strategy) {
    const candidate = await generateSortRepair(tree, binding.productFiles);
    if (
      !binding.productFiles.includes(candidate.file) ||
      !(await readFile(join(tree, candidate.file))).equals(candidate.before) ||
      candidate.after.length > 1024 * 1024 ||
      candidate.before.equals(candidate.after)
    )
      throw new Error("自动候选与隔离工作树或授权范围不符。");
    await writeFile(join(tree, candidate.file), candidate.after);
    await git(tree, ["add", "--", candidate.file], signal);
  } else {
    if (!patchCopy) throw new Error("未取得已授权的候选补丁。");
    // 先写隔离索引，再验证全部路径和文件类型；只将获准且已跟踪的文件写回工作树。
    await git(tree, ["apply", "--cached", "--whitespace=nowarn", patchCopy], signal);
  }
  const changes = (
    await git(tree, ["diff", "--cached", "--name-status", "--no-renames", "-z"], signal)
  ).split("\0");
  changes.pop();
  const files: string[] = [];
  for (let i = 0; i < changes.length; i += 2) {
    const file = changes[i + 1]!;
    if (changes[i] !== "M" || !binding.productFiles.includes(file))
      throw new Error("候选包含未授权的文件变化。");
    files.push(file);
  }
  if (
    !files.length ||
    (await git(tree, ["diff", "--cached", "--summary"], signal)).trim() ||
    (await git(tree, ["diff", "--cached", "--numstat"], signal))
      .split("\n")
      .some((line) => line.startsWith("-\t-\t"))
  )
    throw new Error("候选必须是获准产品文件上的文本变更。");
  if (!binding.strategy) await git(tree, ["checkout-index", "-f", "--", ...files], signal);
  const diff = await git(
    tree,
    ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color"],
    signal,
  );
  if (Buffer.byteLength(diff) > 64000) throw new Error("候选差异过大，无法完整登记。");
  return { files, diff };
}

export async function runQaIssueRepair(options: RepairOptions): Promise<QaRepairResult> {
  const { binding } = options;
  const result: QaRepairResult = { checks: [] };
  const deadline = AbortSignal.timeout(150000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const checkAuthorization = async () => {
    signal.throwIfAborted();
    const { fingerprint, ...pinned } = binding;
    const current = await loadQaRepairBinding(options.dataDir, {
      ...binding,
      caseId: options.origin.id,
    });
    if (
      !current ||
      current.fingerprint !== fingerprint ||
      digest(JSON.stringify(pinned)) !== fingerprint
    )
      throw new Error("本次修复授权已变化，请重新核对绑定。");
  };
  let temp: string | undefined, tree: string | undefined, repo: string | undefined;
  try {
    await checkAuthorization();
    if (
      binding.originCaseId !== options.origin.id ||
      binding.controlCaseId !== options.control.id ||
      options.origin.id === options.control.id ||
      [options.origin, options.control].some(
        (entry) =>
          entry.browserPlan.role !== binding.role ||
          !reviewedBrowserPlanSchema.safeParse(entry.browserPlan).success,
      ) ||
      JSON.stringify(options.origin.browserPlan) === JSON.stringify(options.control.browserPlan)
    )
      throw new Error("修复绑定或冻结的原例、相邻用例不匹配。");
    repo = await realpath(binding.repoPath);
    if (
      (await realpath((await git(repo, ["rev-parse", "--show-toplevel"], signal)).trim())) !==
        repo ||
      (await git(repo, ["cat-file", "-t", binding.baseCommit], signal)).trim() !== "commit"
    )
      throw new Error("未找到绑定的仓库根目录或冻结基线提交。");
    temp = await mkdtemp(join(await realpath(tmpdir()), "localagent-qa-worktree-"));
    let patchCopy: string | undefined;
    if (!binding.strategy) {
      if ((await lstat(binding.patchFile!)).size > 1024 * 1024)
        throw new Error("已授权的补丁过大。");
      const bytes = await readFile(binding.patchFile!);
      if (digest(bytes) !== binding.patchSha256) throw new Error("候选补丁内容与绑定摘要不符。");
      patchCopy = join(temp, "candidate.patch");
      await writeFile(patchCopy, bytes, { mode: 0o600 });
    }
    const location = join(temp, "worktree");
    await git(repo, ["worktree", "add", "-q", "--detach", location, binding.baseCommit], signal);
    tree = location;
    result.baseCommit = binding.baseCommit;
    await verifyPhase(options, tree, "base", signal, result);
    if (result.checks[0]?.outcome !== "failed" || result.checks[1]?.outcome !== "passed")
      throw new Error("基线未同时取得原例失败和相邻对照通过，已停止修复。");
    // 同一条用例也可能因另一项断言失败；仓库应复现工单当时的实际行差异。
    if (result.checks[0].evidence !== options.expectedFailureEvidence)
      throw new Error("基线的断言证据与工单首次失败不同，已停止修复。");
    // 基线回归期间可能撤销或修改授权；每个对源码和分支的写边界再次核对。
    await checkAuthorization();
    const { files, diff } = await applyCandidate(options, tree, patchCopy, signal);
    await checkAuthorization();
    await git(tree, ["commit", "-qm", "LocalAgent fixture repair " + options.issueKey], signal);
    const commit = (await git(tree, ["rev-parse", "HEAD"], signal)).trim();
    const branch =
      "codex/qa-" + digest(JSON.stringify([options.issueKey, options.attemptId])).slice(0, 24);
    await checkAuthorization();
    await git(
      repo,
      ["update-ref", "refs/heads/" + branch, commit, "0".repeat(commit.length)],
      signal,
    );
    Object.assign(result, { candidateCommit: commit, branch, changedFiles: files, diff });
    await options.onProgress?.(structuredClone(result));
    await verifyPhase(options, tree, "candidate", signal, result);
    await checkAuthorization();
  } catch (error) {
    result.error = signal.aborted
      ? "本次修复已取消或超时。"
      : error instanceof Error
        ? error.message
        : "本次隔离修复未完成。";
  } finally {
    try {
      if (tree && repo) await git(repo, ["worktree", "remove", "--force", tree]);
      if (temp) await rm(temp, { recursive: true, force: true });
    } catch {
      result.error = "本次隔离工作树未能完成清理，请核对 Git 工作树记录。";
    }
  }
  return result;
}
