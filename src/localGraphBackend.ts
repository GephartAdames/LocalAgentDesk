import { sessionContextReader } from "./localGraphSessionContext.js";
import { randomUUID } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatSupervisionSession } from "./chatSupervision.js";
import { displayChatMessage } from "./chatAttachments.js";
import type { LocalAgentBackend, FrontendState, FrontendSession } from "./contract.js";
import { newGraphTurn, runLocalGraphTurn } from "./localGraphEngine.js";
import {
  freshHistory,
  graphContext,
  pendingLegacyToolNotice,
  importGraphHistory,
  type GraphHistory,
} from "./localGraphHistory.js";
import { createLocalGraphModel } from "./localGraphModel.js";
import { workspaceInstructions } from "./localGraphInstructions.js";
import { GraphModels } from "./localGraphSettings.js";
import type { GraphApproval, GraphMessage, GraphReview, GraphVerdict } from "./localGraphTypes.js";
import { LocalSettings, canonicalWorkspace, type SessionBinding } from "./settings.js";

type ResolvedModel = ReturnType<GraphModels["resolve"]>;
function turnModel({
  provider,
  providerId,
}: ResolvedModel): NonNullable<GraphHistory["turnModel"]> {
  return {
    providerId,
    model: provider.model,
    baseUrl: provider.baseUrl,
    apiBackend: provider.apiBackend,
    supportsImage: provider.supportsImage === true,
    contextWindow: provider.contextWindow,
  };
}

interface GraphBackendOptions {
  dataDir: string;
  defaultWorkspace?: string;
  supervision?: { url: string; token: string; cancel(id: string): void; forget(id: string): void };
}
const problem = (status: number, message: string) => Object.assign(new Error(message), { status });
const now = () => new Date().toISOString();

export async function createLocalGraphBackend(options: GraphBackendOptions) {
  await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
  const owner = new DatabaseSync(join(options.dataDir, "graph-owner.sqlite"));
  let database: DatabaseSync | undefined;
  try {
    // 一份数据目录只允许一个运行时写入，会话检查点和设置索引共享同一所有者。进程退出时 SQLite 自动释放写锁。
    owner.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    const dbPath = join(options.dataDir, "localagent-graph.sqlite");
    database = new DatabaseSync(dbPath);
    await chmod(dbPath, 0o600);
    database.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS graph_sessions(id TEXT PRIMARY KEY,cwd TEXT NOT NULL,history TEXT NOT NULL)",
    );
    const metadata = await LocalSettings.load(options.dataDir, options.defaultWorkspace);
    const models = new GraphModels(metadata, database);
    await models.initialize(options.dataDir);
    return await buildBackend(options, metadata, models, database, owner);
  } catch (error) {
    database?.close();
    owner.close();
    throw error;
  }
}

async function buildBackend(
  options: GraphBackendOptions,
  metadata: LocalSettings,
  models: GraphModels,
  db: DatabaseSync,
  owner: DatabaseSync,
) {
  const data = metadata.data;
  const histories = new Map<string, GraphHistory>();
  const unavailableWorkspaces = new Map<string, string>();
  const jobs = new Map<string, { id: string; control: AbortController; work: Promise<void> }>();
  const listeners = new Set<(state: FrontendState) => void>();
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    if (disposed) return Promise.reject(problem(503, "工作台正在关闭。"));
    const next = queue.then(op, op);
    queue = next.catch(() => {});
    return next;
  };
  function bindingFor(id: string) {
    if (!Object.hasOwn(data.bindings, id)) throw problem(404, "会话不存在或不属于本地工作台。");
    return data.bindings[id];
  }
  function target(id: string, cwd: string) {
    const b = bindingFor(id);
    if (b.cwd !== cwd) throw problem(409, "会话工作区已变化，请重新选择。");
    return b;
  }
  function historyFor(id: string) {
    const h = histories.get(id);
    if (!h) throw problem(409, "本会话的历史不可用。");
    return h;
  }
  function store(b: SessionBinding, h: GraphHistory, patch?: Partial<GraphHistory>) {
    db.prepare(
      "INSERT INTO graph_sessions(id,cwd,history) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET history=excluded.history WHERE cwd=excluded.cwd",
    ).run(b.id, b.cwd, JSON.stringify(patch ? { ...h, ...patch } : h));
    if (patch) Object.assign(h, patch);
    histories.set(b.id, h);
  }
  const legacy: SessionBinding[] = [];
  for (const b of Object.values(data.bindings)) {
    const row = db.prepare("SELECT cwd,history FROM graph_sessions WHERE id=?").get(b.id);
    if (!row) {
      legacy.push(b);
      continue;
    }
    if (row.cwd !== b.cwd) throw new Error("已有会话与工作区记录不一致。");
    const h = JSON.parse(String(row.history)) as GraphHistory;
    if (
      h.status === "unavailable" &&
      h.error === "此旧会话有未经确认的工具操作。请在兼容运行时核对旧操作，或新建独立会话继续。"
    ) {
      h.error = pendingLegacyToolNotice;
      store(b, h);
    }
    // 旧资料把待办留在工具回执里；从完整记录恢复一次，后续模型窗口裁剪不能清空会话待办。
    h.todos ??=
      h.turn?.messages.findLast((m) => m.role === "tool" && m.todos !== undefined)?.todos ??
      h.context.findLast((m) => m.role === "tool" && m.todos !== undefined)?.todos;
    if (h.turn) h.turn.todos ??= h.todos;
    const waitingCall = h.turn?.phase === "waiting" ? h.turn.pending?.call.id : undefined;
    const interrupted = h.tools.filter(
      (tool) =>
        tool.toolCallId !== waitingCall &&
        (tool.status === "pending" || tool.status === "in_progress"),
    );
    for (const tool of interrupted) {
      tool.status = "interrupted";
      tool.content = "上次执行已中断，未记录此工具的最终结果。请核对实际状态。";
    }
    if (h.turn?.phase === "done") {
      const lastUserId = h.context.at(-1)?.id;
      const boundary = h.turn.messages.findIndex((m) => m.id === lastUserId && m.role === "user");
      if (boundary >= 0) h.context = [...h.context, ...h.turn.messages.slice(boundary + 1)];
      delete h.turn;
      delete h.turnModel;
      h.status = "idle";
      store(b, h);
    } else if (h.turn?.phase !== "waiting" && (h.turn || h.status === "running")) {
      h.status = "cancelled";
      h.messages.push({
        id: randomUUID(),
        role: "system",
        text: "上次执行已中断。请核对现有文件和工具结果，再决定如何继续。",
      });
      delete h.turn;
      delete h.turnModel;
      store(b, h);
    } else {
      if (waitingCall) h.status = "waiting_permission";
      if (interrupted.length) store(b, h);
      else histories.set(b.id, h);
    }
  }
  const deleted = await importGraphHistory(options.dataDir, legacy, (b, h) => {
    store(b, h);
    data.bindings[b.id] = b;
  });
  for (const id of deleted) {
    delete data.bindings[id];
    if (data.activeSessionId === id) data.activeSessionId = null;
  }
  for (const cwd of new Set(Object.values(data.bindings).map((b) => b.cwd))) {
    try {
      if ((await canonicalWorkspace(cwd)) !== cwd) throw Error("目录已变更");
    } catch {
      unavailableWorkspaces.set(cwd, "工作区历史读取失败，原目录已移动或不可访问。");
    }
  }
  await metadata.persist();
  function busy(id: string) {
    const h = historyFor(id);
    return jobs.has(id) || h.status === "waiting_permission" || h.status === "running";
  }
  function session(b: SessionBinding): FrontendSession {
    const h = historyFor(b.id),
      unavailable = unavailableWorkspaces.get(b.cwd);
    const permission = h.status === "waiting_permission" ? h.turn?.pending?.permission : undefined;
    return {
      id: b.id,
      cwd: b.cwd,
      title: b.title || "新会话",
      createdAt: b.createdAt || "",
      updatedAt: b.updatedAt || "",
      modelProvider: b.modelProvider,
      modelProviderId: b.modelProviderId,
      archived: !!b.archived,
      archiveRevision: b.archiveRevision || 0,
      status: unavailable ? "unavailable" : h.status,
      planning: h.planning === true,
      canStop: !unavailable && busy(b.id),
      canDelete: !busy(b.id),
      ...(h.turn && !unavailable && { foregroundExecutionId: h.turn.turnId }),
      ...((unavailable || h.status === "unavailable") && { syncError: unavailable || h.error }),
      tools: h.tools,
      messages: h.messages,
      permissions: permission && !unavailable ? [permission] : [],
    };
  }
  function state(): FrontendState {
    return structuredClone({
      engine: { version: "LangGraph.js", ...models.readiness() },
      settings: data.settings,
      projects: data.projects,
      sessions: Object.values(data.bindings).map(session),
      activeSessionId: data.activeSessionId,
    });
  }
  function emit() {
    if (disposed || !listeners.size) return;
    const snapshot = state();
    for (const listener of listeners) listener(snapshot);
  }
  async function validDirectory(b: SessionBinding) {
    if ((await canonicalWorkspace(b.cwd)) !== b.cwd) throw problem(409, "工作区目录指向已变更。");
    unavailableWorkspaces.delete(b.cwd);
  }
  function supervisionSession(id: string): ChatSupervisionSession | undefined {
    const h = histories.get(id),
      b = data.bindings[id];
    if (!b || !h?.supervision || disposed) return;
    return { ...h.supervision, cwd: b.cwd, enabled: data.settings.codexSupervisionEnabled };
  }
  function fail(h: GraphHistory, b: SessionBinding, error: unknown, cancelled: boolean) {
    h.status = cancelled ? "cancelled" : "error";
    h.error = cancelled ? "本轮已停止。" : error instanceof Error ? error.message : "执行失败。";
    h.messages.push({ role: cancelled ? "system" : "error", id: randomUUID(), text: h.error });
    for (const tool of h.tools)
      if (tool.status === "pending" || tool.status === "in_progress") {
        tool.status = "failed";
        tool.content = h.error;
      }
    delete h.turn;
    delete h.turnModel;
    store(b, h);
  }

  function resumeModel(id: string, expected: GraphHistory["turnModel"]) {
    const conflict = () => problem(409, "审批时的模型绑定或图片能力已变化。请停止本轮并重新发起。");
    if (!expected) throw conflict();
    let resolved: ResolvedModel;
    try {
      resolved = models.resolve(id);
    } catch {
      throw conflict();
    }
    const current = turnModel(resolved);
    if (
      Object.entries(current).some(
        ([key, value]) => expected[key as keyof typeof current] !== value,
      )
    )
      throw conflict();
    return resolved;
  }

  function launch(
    b: SessionBinding,
    h: GraphHistory,
    resolved: ResolvedModel,
    approval?: GraphApproval,
  ) {
    const turn = h.turn!;
    const model = createLocalGraphModel(resolved.provider, resolved.apiKey);
    const control = new AbortController(),
      epoch = h.supervision?.epoch;
    const supervised = data.settings.codexSupervisionEnabled;
    const isCurrent = () =>
      !disposed && !control.signal.aborted && jobs.get(b.id)?.id === turn.turnId;
    async function review(step: GraphReview, signal = control.signal): Promise<GraphVerdict> {
      const port = options.supervision;
      if (
        !port ||
        !epoch ||
        !supervisionSession(b.id)?.enabled ||
        supervisionSession(b.id)?.epoch !== epoch
      )
        throw new Error("监督配置发生变化，本次操作已停止。");
      const response = await fetch(port.url + "/review", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + port.token },
        signal,
        redirect: "error",
        body: JSON.stringify({ ...step, sessionId: b.id, cwd: b.cwd, turnId: turn.turnId, epoch }),
      });
      if (!response.ok) throw new Error("未取得有效的监督结果。");
      const verdict = (await response.json()) as GraphVerdict;
      if (
        !isCurrent() ||
        supervisionSession(b.id)?.epoch !== epoch ||
        !["allow", "block", "revise"].includes(verdict?.decision) ||
        typeof verdict.reason !== "string"
      )
        throw new Error("监督结果已失效，本次操作已停止。");
      return verdict;
    }
    const work = Promise.resolve().then(async () => {
      try {
        const end = await runLocalGraphTurn(
          turn,
          {
            workspace: b.cwd,
            readSessionContext: sessionContextReader(
              b.id,
              h.messages,
              turn.messages.findLast((m) => m.role === "user" && !m.internal)?.id,
            ),
            signal: control.signal,
            model,
            contextWindow: resolved.provider.contextWindow,
            supportsImage: resolved.provider.supportsImage === true,
            modelLabel: resolved.provider.model,
            ...(supervised && { review }),
            onText(id, delta) {
              if (!isCurrent()) return;
              const last = h.messages.at(-1);
              if (last?.id === id) last.text += delta;
              else h.messages.push({ id, role: "assistant", text: delta });
              emit();
            },
            onTool(tool) {
              if (!isCurrent()) return;
              const index = h.tools.findIndex((item) => item.toolCallId === tool.toolCallId);
              const tools = index < 0 ? [...h.tools, tool] : h.tools.with(index, tool);
              // An answered permission is already marked in-flight on disk. Update only the
              // tool ledger so a receipt cannot restore an older, still-waiting continuation.
              const saved = db
                .prepare(
                  "UPDATE graph_sessions SET history=json_set(history,'$.tools',json(?)) WHERE id=? AND cwd=?",
                )
                .run(JSON.stringify(tools), b.id, b.cwd);
              if (saved.changes !== 1) throw new Error("会话的工具回执未保存。");
              h.tools = tools;
              emit();
            },
            onCheckpoint(next) {
              if (!isCurrent()) throw new Error("本轮已结束。");
              store(b, h, {
                turn: next,
                planning: next.planning === true,
                todos: next.todos,
                status: next.phase === "waiting" ? "waiting_permission" : "running",
              });
              emit();
            },
          },
          approval,
        );
        if (!isCurrent()) return;
        if (end.phase === "done") {
          const lastUserId = h.context.at(-1)?.id;
          const boundary = end.messages.findIndex((m) => m.id === lastUserId && m.role === "user");
          if (boundary >= 0) h.context = [...h.context, ...end.messages.slice(boundary + 1)];
          h.status = "idle";
          delete h.turn;
          delete h.turnModel;
          const binding = bindingFor(b.id);
          const finalText = end.messages.findLast(
            (m) => m.role === "assistant" && !m.internal && m.text,
          )?.text;
          if (!binding.customTitle && (!binding.title || binding.title === "新会话")) {
            const firstUser = h.messages.find((msg) => msg.role === "user");
            const seed = firstUser?.attachments?.length
              ? firstUser.text || firstUser.attachments[0].name
              : finalText;
            const title = (seed || firstUser?.text || "新会话")
              .trim()
              .split(/\r?\n/)[0]
              .slice(0, 60);
            await serial(async () => {
              const latest = bindingFor(b.id);
              if (!latest.customTitle && (!latest.title || latest.title === "新会话"))
                await metadata.updateBinding({ ...latest, title, updatedAt: now() });
            });
          }
          store(b, h);
        }
      } catch (error) {
        if (!disposed && jobs.get(b.id)?.id === turn.turnId) {
          try {
            fail(h, b, error, control.signal.aborted);
          } catch {
            // 持续写盘失败时，现有存档保留最后一个已确认检查点；工作台不得继续发起副作用。
            h.status = "unavailable";
            h.error =
              "无法持久化执行结果。请核对磁盘空间、工作区文件以及最近一次工具操作，然后重新打开工作台。";
            delete h.turn;
            delete h.turnModel;
            histories.set(b.id, h);
          }
        }
      } finally {
        if (jobs.get(b.id)?.id === turn.turnId) jobs.delete(b.id);
        emit();
      }
    });
    jobs.set(b.id, { id: turn.turnId, control, work });
  }
  const backend: LocalAgentBackend & {
    resolveModel(id?: string): Promise<ReturnType<GraphModels["resolve"]>>;
    supervisionSession: typeof supervisionSession;
  } = {
    getState: state,
    supervisionSession,
    async resolveModel(id) {
      return models.resolve(id);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    testModels: (input) => models.test(input),
    saveSettings: (input) =>
      serial(async () => {
        const old = data.settings.codexSupervisionEnabled;
        await models.configure(input);
        if (old !== data.settings.codexSupervisionEnabled) {
          for (const [id, h] of histories) {
            if (!h.supervision) continue;
            options.supervision?.cancel(id);
            h.supervision.epoch = randomUUID();
            store(bindingFor(id), h);
            if (jobs.has(id) && !old) jobs.get(id)!.control.abort();
          }
        }
        emit();
      }),
    selectWorkspace: (path) =>
      serial(async () => {
        const cwd = await canonicalWorkspace(path);
        const next = structuredClone(data);
        next.settings.cwd = cwd;
        if (!next.projects.some((p) => p.path === cwd))
          next.projects.push({ id: cwd, path: cwd, name: basename(cwd) || cwd });
        await metadata.persist(next);
        Object.assign(data, next);
        unavailableWorkspaces.delete(cwd);
        emit();
      }),
    organization: {
      beginDraft: (cwd) =>
        serial(async () => {
          await metadata.beginDraft(cwd);
          emit();
        }),
      renameSession: (id, cwd, previous, input) =>
        serial(async () => {
          const b = target(id, cwd),
            title = input.trim();
          if (!title || title.length > 120) throw new Error("会话名称须为 1 到 120 个字符。");
          if (session(b).title !== previous) throw problem(409, "会话名称已变化，请重新打开。");
          await metadata.updateBinding({ ...b, title, customTitle: true });
          emit();
        }),
      setArchived: (id, cwd, archived, revision) =>
        serial(async () => {
          const b = target(id, cwd);
          if ((b.archiveRevision ?? 0) !== revision || (archived && busy(id)))
            throw problem(409, "会话版本已变化或仍在执行。");
          if (!!b.archived === archived) return;
          await metadata.updateBinding(
            { ...b, archived, archiveRevision: revision + 1 },
            archived && data.activeSessionId === id ? null : data.activeSessionId,
          );
          emit();
        }),
      useDefaultModel: (id, cwd, previous, next) =>
        serial(async () => {
          const b = target(id, cwd);
          if (
            b.archived ||
            busy(id) ||
            b.modelProviderId !== previous ||
            next !== data.settings.modelProviderId
          )
            throw problem(409, "会话或默认模型已经变化。");
          const selected = models.resolve();
          await metadata.updateBinding({
            ...b,
            modelProviderId: next,
            modelProvider: selected.provider,
            explicitProvider: true,
          });
          emit();
        }),
    },
    createSession: (input) =>
      serial(async () => {
        const cwd = await canonicalWorkspace(input || data.settings.cwd),
          model = models.resolve();
        const id = "sess_" + randomUUID(),
          time = now();
        const b: SessionBinding = {
          id,
          cwd,
          title: "新会话",
          createdAt: time,
          updatedAt: time,
          modelProviderId: model.providerId,
          modelProvider: model.provider,
        };
        const h = freshHistory();
        const next = structuredClone(data);
        if (!next.projects.some((p) => p.path === cwd))
          next.projects.push({ id: cwd, path: cwd, name: basename(cwd) || cwd });
        next.activeSessionId = id;
        next.settings.cwd = cwd;
        next.bindings[id] = b;
        store(b, h);
        try {
          await metadata.persist(next);
        } catch (error) {
          db.prepare("DELETE FROM graph_sessions WHERE id=?").run(id);
          histories.delete(id);
          throw error;
        }
        Object.assign(data, next);
        emit();
        return structuredClone(session(b));
      }),
    selectSession: (id) =>
      serial(async () => {
        const b = bindingFor(id);
        const next = { ...data, activeSessionId: id, settings: { ...data.settings, cwd: b.cwd } };
        await metadata.persist(next);
        Object.assign(data, next);
        emit();
      }),
    deleteSession: (id, cwd) =>
      serial(async () => {
        target(id, cwd);
        if (busy(id)) throw problem(409, "会话仍有待处理的工作。");
        await metadata.forgetSession(id);
        db.prepare("DELETE FROM graph_sessions WHERE id=?").run(id);
        histories.delete(id);
        options.supervision?.forget(id);
        emit();
      }),
    prompt: (id, text, originals) =>
      serial(async () => {
        const b = bindingFor(id),
          h = historyFor(id);
        if (!text.trim()) throw new Error("消息不能为空。");
        if (b.archived || busy(id)) throw problem(409, "会话已归档、正在执行或等待审批。");
        if (h.status === "unavailable") throw new Error(h.error);
        await validDirectory(b);
        const model = models.resolve(id);
        if (
          originals &&
          (originals.expectedProviderId !== model.providerId ||
            originals.expectedModelId !== model.provider.model)
        )
          throw problem(409, "会话绑定的模型已变更，请重新确认原图。");
        if (originals?.images.length && !model.provider.supportsImage)
          throw problem(409, "当前模型未启用图片输入。");
        const user: GraphMessage = {
          id: randomUUID(),
          role: "user",
          text: text.trim(),
          ...(originals?.images.length && { images: originals.images }),
        };
        const past = model.provider.supportsImage
          ? h.context
          : h.context.map((m) =>
              m.images?.length
                ? { ...m, text: m.text || "先前发送的图片保存在本地会话中。", images: undefined }
                : m,
            );
        const context = graphContext(past, user, model.provider.contextWindow);
        const system = await workspaceInstructions(
          b.cwd,
          model.provider.contextWindow,
          model.provider.supportsImage === true,
        );
        const next: GraphHistory = {
          ...h,
          context: [...h.context, user],
          messages: [
            ...h.messages,
            { id: user.id!, role: "user", ...displayChatMessage(user.text) },
          ],
          status: "running",
          error: undefined,
          turn: newGraphTurn(randomUUID(), [system, ...context], h),
          turnModel: turnModel(model),
          supervision: {
            epoch: randomUUID(),
            goal: user.text,
            context: JSON.stringify(
              h.messages.slice(-8).map((m) => ({ role: m.role, text: m.text.slice(-3000) })),
            ),
          },
        };
        const userLabel = displayChatMessage(user.text);
        const seed =
          !h.messages.length && userLabel.attachments?.length && !b.customTitle
            ? userLabel.text.trim().split(/\r?\n/)[0].slice(0, 80)
            : undefined;
        await metadata.updateBinding({ ...b, updatedAt: now(), ...(seed && { title: seed }) });
        store(b, next);
        launch(b, next, model);
        emit();
      }),
    resolvePermission: (requestId, optionId) =>
      serial(async () => {
        const item = [...histories].find(
          ([, h]) =>
            h.status === "waiting_permission" &&
            h.turn?.pending?.permission?.requestId === requestId,
        );
        if (!item) throw new Error("审批请求不存在或已处理。");
        const [id, h] = item,
          b = bindingFor(id),
          p = h.turn!.pending!.permission!;
        if (optionId !== null && !p.options.some((o) => o.optionId === optionId))
          throw new Error("审批选项无效或已失效。");
        await jobs.get(id)?.work;
        await validDirectory(b);
        if (
          h.status !== "waiting_permission" ||
          h.turn?.pending?.permission?.requestId !== requestId
        )
          throw problem(409, "当前审批已经变化。");
        const model = resumeModel(id, h.turnModel);
        // 承认用户已经回答后先将持久状态标为在途，再交给图。崩溃不能重新执行该答复。
        const recovery = structuredClone(h);
        recovery.status = "running";
        recovery.turn!.phase = "executing";
        store(b, recovery);
        h.status = "running";
        histories.set(id, h);
        launch(b, h, model, { requestId, optionId });
        emit();
      }),
    cancel: (id, expected) =>
      serial(async () => {
        const b = bindingFor(id),
          h = historyFor(id);
        if (!h.turn || !busy(id) || (expected !== undefined && h.turn.turnId !== expected))
          throw problem(400, "要停止的执行已结束或被替换。");
        options.supervision?.cancel(id);
        const job = jobs.get(id);
        job?.control.abort();
        if (!job) fail(h, b, null, true);
        emit();
      }),
    async dispose() {
      if (disposed) return;
      disposed = true;
      await queue;
      listeners.clear();
      for (const [id, j] of jobs) {
        options.supervision?.cancel(id);
        j.control.abort();
      }
      await Promise.allSettled([...jobs.values()].map((j) => j.work));
      db.close();
      owner.close();
    },
  };
  return backend;
}
