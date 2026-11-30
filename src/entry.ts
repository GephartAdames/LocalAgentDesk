import { createLocalGraphBackend } from "./localGraphBackend.js";
import { createQaGraphExecutor, createDocumentVision } from "./qaGraphExecutor.js";
import { link, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { RunnerController } from "./runner/controller.js";
import { handleRunnerRequest } from "./runner/http.js";
import { startFrontendServer } from "./http.js";
import { createAgentRegistry } from "./agentRegistry.js";
import { createAgentsHttpHandler } from "./agentsHttp.js";
import { CollaborationBoard, reviewerBinding } from "./collaborationBoard.js";
import { CollaborationStore } from "./collaborationStore.js";
import { QaLoops } from "./qaLoops.js";
import { runCodex } from "./qaLoopCodex.js";
import { startChatSupervision } from "./chatSupervision.js";
import type { QaAgent } from "./qaLoopTypes.js";
import { collaborationRoute } from "./collaborationRoutes.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function canonicalFuturePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return resolve(await canonicalFuturePath(dirname(path)), basename(path));
  }
}

async function isolatedDataDir(path: string): Promise<string> {
  const target = await canonicalFuturePath(path);
  const personalRoot = await canonicalFuturePath(resolve(homedir(), ".zcode"));
  const configTarget = await canonicalFuturePath(resolve(target, ".zcode"));
  const isPersonal = (candidate: string) =>
    candidate === personalRoot || candidate.startsWith(personalRoot + sep);
  if (isPersonal(target) || isPersonal(configTarget)) {
    throw new Error("本地 Agent 必须使用独立数据目录，不能指向现有个人 ZCode 数据（包括软链接）。");
  }
  return target;
}

async function loadServerId(path: string): Promise<string> {
  let stored: string;
  try {
    stored = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`无法读取本地 Agent 身份文件：${path}`, { cause: error });
    }
    const serverId = `local-agent-${randomUUID()}`;
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify({ serverId }, null, 2), { mode: 0o600, flag: "wx" });
    try {
      // 首次启动可能重叠。发布完整文件且保留最先持久化的身份，避免会话 Host 漂移。
      await link(temporary, path);
      return serverId;
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== "EEXIST") throw linkError;
    } finally {
      await unlink(temporary);
    }
    try {
      stored = await readFile(path, "utf8");
    } catch (readError) {
      throw new Error(`无法读取本地 Agent 身份文件：${path}`, { cause: readError });
    }
  }

  try {
    const saved = JSON.parse(stored) as { serverId?: unknown } | null;
    if (typeof saved?.serverId === "string" && /^local-agent-[0-9a-f-]{36}$/.test(saved.serverId)) {
      return saved.serverId;
    }
  } catch {
    // 无法确认历史 Host 时，保留原文件，不能用一个新身份打开已有数据库。
  }
  throw new Error(`本地 Agent 身份文件无效，请恢复原身份文件：${path}`);
}

export async function startLocalAgent(
  options: {
    port?: number;
    dataDir?: string;
    workspace?: string;
    reviewChat?: QaAgent;
    reviewTask?: QaAgent;
  } = {},
) {
  const frontendPort = options.port ?? Number(process.env.LOCAL_AGENT_PORT || 4317);
  if (!Number.isInteger(frontendPort) || frontendPort < 0 || frontendPort > 65535)
    throw new Error("前端端口必须是 0–65535 之间的整数");
  const dataDir = await isolatedDataDir(
    resolve(
      options.dataDir || process.env.LOCAL_AGENT_DATA_DIR || resolve(homedir(), ".localagent"),
    ),
  );
  const defaultWorkspace = resolve(
    options.workspace || process.env.LOCAL_AGENT_WORKSPACE || resolve(dataDir, "workspace"),
  );
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await loadServerId(resolve(dataDir, "server-id.json"));
  await mkdir(defaultWorkspace, { recursive: true, mode: 0o700 });
  await mkdir(resolve(dataDir, "logs"), { recursive: true, mode: 0o700 });
  let backend: Awaited<ReturnType<typeof createLocalGraphBackend>> | undefined;
  const supervision = await startChatSupervision({
    getSession: (id) => backend?.supervisionSession(id),
    review: options.reviewChat ?? runCodex,
  });
  let runner: RunnerController | undefined;
  let qaLoops: QaLoops | undefined;
  let board: CollaborationBoard | undefined;
  let frontend: Awaited<ReturnType<typeof startFrontendServer>> | undefined;
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      const errors: unknown[] = [];
      // 任一步清理失败仍必须关闭自己的后端，避免遗留可继续执行工具的子进程。
      for (const cleanup of [
        () => frontend?.close(),
        () => supervision.close(),
        () => qaLoops?.close(),
        () => board?.close(),
        () => runner?.stop(),
        () => backend?.dispose(),
        () => runner?.close(),
      ]) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length)
        throw new AggregateError(errors, "本地 Agent 清理失败，请检查独立运行日志");
    })());
  try {
    backend = await createLocalGraphBackend({ dataDir, defaultWorkspace, supervision });
    const resolveModel = () => backend!.resolveModel();
    // 测试任务运行器与聊天共享同一数据目录与端口：用户只需一个本地入口。
    const agentRegistry = createAgentRegistry({ dataDir });
    await agentRegistry.ready();
    runner = await RunnerController.open({
      dataDir,
      resolveReviewAgent: async (id) => reviewerBinding(agentRegistry, id),
    });
    board = new CollaborationBoard(new CollaborationStore(dataDir), agentRegistry, runner);
    qaLoops = new QaLoops(
      dataDir,
      {
        executor: createQaGraphExecutor(resolveModel),
        codex: options.reviewTask ?? runCodex,
      },
      () =>
        runner!
          .listEnvironments()
          .filter((row) => !row.platform || row.platform === "web")
          .map((row) => ({
            id: String(row.id),
            name: String(row.name),
            appVersion: String(row.app_version || ""),
            baseUrl: String(row.api_base_url || row.base_url || ""),
          })),
      {
        environments: () =>
          runner!
            .listEnvironments()
            .filter(
              (row) =>
                row.platform === "web" &&
                row.browser !== "none" &&
                (row.auth as { type?: string } | null)?.type === "basic",
            )
            .map((row) => ({
              id: String(row.id),
              name: String(row.name),
              appVersion: String(row.app_version || ""),
              baseUrl: String(row.base_url || ""),
              accounts: runner!.listAccounts(String(row.id)).map((account) => ({
                id: String(account.id),
                name: String(account.name),
                username: String(account.username),
                role: String(account.role),
              })),
            })),
        password: (id) => runner!.secrets.accountPassword(id),
        browserExecutable: async () => (await runner!.getSettings()).browserExecutable,
      },
      createDocumentVision(
        resolveModel,
        () => backend!.getState().settings.modelProvider?.supportsImage,
      ),
    );
    runner.startWorkerLoop();
    const agentsHandler = createAgentsHttpHandler(agentRegistry);
    frontend = await startFrontendServer({
      backend,
      publicRoot: resolve(packageRoot, "public"),
      port: frontendPort,
      supervision,
      qaLoops,
      collaboration: (method, url, body) => collaborationRoute(board!, method, url, body),
      runner: {
        handle: (req, res, pathname) => handleRunnerRequest(runner!, req, res, pathname),
      },
      agents: {
        handle: (req, res, pathname) => agentsHandler.handle(req, res, pathname),
      },
    });
    return { url: frontend.url, dataDir, backend, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "本地 Agent 启动和清理均失败");
    }
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void startLocalAgent()
    .then((app) => {
      console.info(
        `Local Agent Desk: ${app.url}\nLocalAgent · 本地工作台\n数据目录: ${app.dataDir}`,
      );
      const shutdown = () => {
        void app.close().then(() => process.exit(0));
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      // 双击 start.command 打开的终端窗口关闭时以 SIGHUP 结束，同样必须清理自己启动的子进程。
      process.once("SIGHUP", shutdown);
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : error);
      process.exitCode = 1;
    });
}
