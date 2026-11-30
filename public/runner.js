const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let state = { view: "tasks", taskId: null, detailTab: "cases", tasks: [], environments: [], accounts: [], settings: null };
let toastTimer;
let navigation = 0;
let detailRequest = 0;
let detailEvents;
let activeReview = null;
let reviewExpiryTimer;
const pendingReviews = new Set();
let reviewerRequest = 0;

function toast(message) {
  const node = $("toast");
  node.textContent = message;
  node.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove("show"), 5000);
}

async function api(path, body) {
  const response = await fetch(path, body === undefined
    ? { cache: "no-store" }
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`请求失败：HTTP ${response.status}`);
  }
  if (!response.ok || data?.error) throw new Error(typeof data?.error === "string" ? data.error : data?.error?.message ?? `请求失败：HTTP ${response.status}`);
  return data;
}

function setView(view) {
  navigation++;
  detailRequest++;
  clearTimeout(reviewExpiryTimer);
  detailEvents?.close();
  detailEvents = null;
  activeReview = null;
  state.view = view;
  const url = new URL(location.href);
  url.searchParams.delete("new");
  url.searchParams.delete("view");
  if (view === "config") url.searchParams.set("view","config");
  else if (url.hash === "#env-form" || url.hash === "#account-form") url.hash = "";
  url.searchParams.delete("taskId");
  if (view === "detail" && state.taskId) url.searchParams.set("taskId", state.taskId);
  if (view === "new") url.searchParams.set("new","1");
  history.replaceState(null,"",url);
  if (view === "new") void refreshReviewers();
  document.querySelectorAll(".view-tabs button[data-view]").forEach((button) => {
    button.setAttribute("aria-selected", String(button.dataset.view === (view === "detail" ? "tasks" : view)));
  });
  document.querySelectorAll("main > section").forEach((section) => {
    if (section.dataset.view === view) section.classList.remove("hidden");
    else if (section.dataset.view !== view) section.classList.add("hidden");
  });
  if (view === "tasks") section("tasks").classList.remove("hidden");
  if (view === "detail") document.querySelectorAll('section[data-view="detail"]').forEach((node) => node.classList.remove("hidden"));
}

function section(view) {
  return document.querySelector(`section[data-view="${view}"]`);
}

function renderTasks() {
  const list = $("task-list");
  $("source-task-options").replaceChildren(...state.tasks.map(task => new Option(task.title, task.id)));
  if (!state.tasks.length) {
    list.innerHTML = '<p class="dim">暂无测试任务</p>';
    return;
  }
  list.innerHTML = state.tasks
    .map(
      (task) => `<div class="item" data-task="${esc(task.id)}" aria-current="${String(task.id === state.taskId)}">
        <div class="title">${esc(task.title)}</div>
        <div class="dim"><span class="badge ${esc(task.status)}">${esc(task.status)}</span> · ${esc(task.stage)} · ${esc(task.mode)} · 尝试 ${task.attempts}（失败 ${task.failedAttempts}）</div>
        <div class="dim">${esc(task.message)}</div>
      </div>`,
    )
    .join("");
  list.querySelectorAll("[data-task]").forEach((node) => {
    node.addEventListener("click", () => {
      openTask(node.dataset.task);
    });
  });
}

function renderDetail(detail) {
  if (!detail || state.view !== "detail" || state.taskId !== detail.task?.id) return;
  const task = detail.task;
  for (const button of document.querySelectorAll("[data-action]")) {
    button.disabled = task.status === "waiting_review" && ["pause", "resume"].includes(button.dataset.action);
  }
  $("detail-title").textContent = task.title;
  $("detail-meta").innerHTML = `<code>${esc(task.id)}</code> · ${esc(task.mode)} · 阶段 ${esc(task.stageLabel)} · 快照 <code>${esc(task.snapshotHash.slice(0, 12))}…</code>`;
  $("detail-metrics").innerHTML = [
    ["状态", `<span class="badge ${esc(task.status)}">${esc(task.status)}</span>`],
    ["模型调用", `${task.usage.modelCalls}/${task.budget.maxModelCalls}`],
    ["执行次数", `${task.usage.attempts}/${task.budget.maxAttempts}`],
    ["修复次数", `${task.usage.repairs}/${task.budget.maxRepairs}`],
    ["计划用例", detail.plan ? detail.plan.cases.length : 0],
  ]
    .map(([label, value]) => `<div class="metric"><span class="dim">${esc(label)}</span><b>${value}</b></div>`)
    .join("");
  $("detail-stage").textContent = `当前：${task.message}${task.nextAction ? ` · 下一步 ${task.nextAction}` : ""}${task.stopReason ? ` · 结束原因 ${task.stopReason}` : ""}`;

  renderReview(detail);
  renderInteractions(detail.interactions, task.id);
  renderCases(detail);
  renderEvents(detail.events);
  renderEvidence(detail.evidence);
  renderRules(detail.rules);
  renderWrites(detail);
}

function renderReview(detail) {
  clearTimeout(reviewExpiryTimer);
  const review = detail.codexReview;
  const selected = detail.task.snapshot?.reviewAgentId;
  $("review-detail").hidden = !review && !selected;
  activeReview = null;
  $("confirm-review").hidden = true;
  $("renew-review").hidden = true;
  $("review-board-link").href = "/collaboration.html#runner/" + encodeURIComponent(detail.task.id);
  if (!review && !selected) return;
  const labels = {
    pending: "等待 Codex 审核", approved: "Codex 建议通过，等待你确认执行", rejected: "Codex 建议暂缓执行",
    confirmed: "已人工确认执行", expired: "审核已过期", superseded: "计划或执行资产已更新", cancelled: "审核已取消",
  };
  $("review-status").textContent = review ? (labels[review.status] ?? review.status) : "已选择审核，等待生成计划";
  $("review-meta").textContent = review ? `计划 v${review.planRevision} · 指纹 ${review.planHash.slice(0, 12)} · 会话 ${review.threadId}` : "";
  $("review-summary").textContent = review?.summary || "";
  if (!review || detail.task.status !== "waiting_review") return;
  if (["pending","approved"].includes(review.status) && Number.isFinite(review.expiresAt)) {
    // 到期可能没有业务事件；主动读取服务端状态后展示重审操作。
    reviewExpiryTimer = setTimeout(() => void refreshDetail().catch(error => toast(error.message)),
      Math.max(1000, review.expiresAt - Date.now() + 100));
  }
  activeReview = {taskId:detail.task.id, requestId:review.requestId, planHash:review.planHash};
  $("confirm-review").hidden = review.status !== "approved";
  $("renew-review").hidden = !["expired","superseded"].includes(review.status);
  for (const id of ["confirm-review","renew-review"]) $(id).disabled = pendingReviews.has(review.requestId);
}

async function submitReview(action) {
  const target = activeReview;
  if (!target || target.taskId !== state.taskId || pendingReviews.has(target.requestId) || $(action).hidden) return;
  const version = navigation;
  pendingReviews.add(target.requestId);
  $(action).disabled = true;
  try {
    await api(`/api/runner/tasks/${encodeURIComponent(target.taskId)}/${action}`, {requestId:target.requestId,planHash:target.planHash});
    if (version === navigation && state.taskId === target.taskId) {
      toast(action === "confirm-review" ? "已确认执行此版本" : "已重新发起审核");
    }
  } catch (error) {
    if (version === navigation) toast(error.message);
  } finally {
    pendingReviews.delete(target.requestId);
    if (version === navigation) {
      await refreshDetail().catch(error => toast(error.message));
      if (activeReview?.requestId === target.requestId) $(action).disabled = false;
    }
  }
}
for (const id of ["confirm-review","renew-review"]) $(id).addEventListener("click", () => void submitReview(id));

function renderInteractions(interactions, taskId) {
  const node = $("interactions");
  // 事件流可能只更新审核状态；保留同一份待办中已经输入的答复。
  const identity = JSON.stringify([taskId, interactions ?? []]);
  if (node.dataset.identity === identity) return;
  node.dataset.identity = identity;
  if (!interactions?.length) {
    node.innerHTML = '<p class="dim">没有待处理项</p>';
    return;
  }
  node.innerHTML = interactions
    .map(
      (item) => `<div class="item" data-interaction="${esc(item.id)}">
        <div class="title">${esc(item.kind)} · ${esc(item.prompt)}</div>
        <div class="dim">尝试 ${esc(item.attempt_id)} · 步骤 ${item.step_index}</div>
        <div class="row" style="margin-top:8px">
          <input data-answer="${esc(item.id)}" placeholder="输入处理结果（验证码、确认信息等）">
          <button class="primary" type="button" data-send="${esc(item.id)}" style="flex:0 0 auto">提交并继续</button>
        </div>
      </div>`,
    )
    .join("");
  node.querySelectorAll("[data-send]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.send;
      const answer = node.querySelector(`[data-answer="${id}"]`).value;
      try {
        const result = await api(`/api/runner/interactions/${id}/answer`, { answer });
        if (state.view === "detail" && state.taskId === taskId) {
          toast(result.message);
          await refreshDetail();
        }
      } catch (error) {
        toast(error.message);
      }
    });
  });
}

function renderCases(detail) {
  if (!detail.plan) {
    $("tab-cases").innerHTML = '<p class="dim">计划尚未生成</p>';
    return;
  }
  const plan = detail.plan;
  const coverage = plan.coverage
    .map((item) => `<div class="dim">${esc(item.id)} · ${esc(item.statement)} · 规则 ${esc(item.ruleKeys.join(", "))}</div>`)
    .join("");
  const rows = plan.cases
    .map((testCase) => {
      const attempts = testCase.attempts.length
        ? testCase.attempts
            .map(
              (attempt) => `<div><b>#${attempt.attemptNo}</b> <span class="badge ${esc(attempt.conclusion)}">${esc(attempt.conclusion)}</span>
                ${attempt.assetRevision ? `资产 v${attempt.assetRevision}` : ""}
                ${attempt.resumedFrom ? `· 恢复自 ${esc(String(attempt.resumedFrom).slice(0, 10))}` : ""}
                ${attempt.failureReason ? `<div class="dim">${esc(attempt.failureReason.slice(0, 220))}</div>` : ""}
                <div class="dim">${attempt.steps.map((step) => `${step.index + 1}.${step.action}:${step.status}${step.error ? `（${esc(step.error.slice(0, 80))}）` : ""}`).join(" · ")}</div>
              </div>`,
            )
            .join("")
        : '<span class="dim">未执行</span>';
      return `<tr>
        <td><code>${esc(testCase.caseKey)}</code><div class="dim">${esc(testCase.type)}</div></td>
        <td>${esc(testCase.title)}<div class="dim">规则 ${esc(testCase.ruleKeys.join(", "))}</div>${
          testCase.execability !== "executable" ? `<div class="dim">阻塞：${esc(testCase.blockedReason)}</div>` : ""
        }</td>
        <td>${testCase.asset ? `v${testCase.asset.revision} · 运行 ${testCase.asset.runs}` : "—"}</td>
        <td>${attempts}</td>
      </tr>`;
    })
    .join("");
  $("tab-cases").innerHTML = `<div class="dim" style="margin-bottom:10px">计划 v${plan.revision}</div>${coverage}
    <table style="margin-top:10px"><thead><tr><th>用例</th><th>标题 / 规则</th><th>资产</th><th>尝试</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderEvents(events) {
  $("tab-events").innerHTML = events?.length
    ? `<table><tbody>${events
        .map((event) => `<tr><td class="dim">${new Date(Number(event.at)).toLocaleTimeString()}</td><td>${esc(event.severity)}</td><td>${esc(event.stage)}</td><td>${esc(event.message)}</td></tr>`)
        .join("")}</tbody></table>`
    : '<p class="dim">暂无事件</p>';
}

function renderEvidence(evidence) {
  $("tab-evidence").innerHTML = evidence?.length
    ? `<table><thead><tr><th>ID</th><th>类型</th><th>用例</th><th>摘要</th><th>文件</th></tr></thead><tbody>${evidence
        .map(
          (item) => `<tr><td><code>${esc(item.id)}</code></td><td>${esc(item.kind)}</td><td>${esc(item.case_key)}</td>
            <td>${esc(String(item.summary ?? "").slice(0, 200))}</td>
            <td>${item.path ? `<a href="/api/runner/evidence/${esc(item.id)}" target="_blank">打开</a>` : "—"}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : '<p class="dim">暂无证据</p>';
}

function renderRules(rules) {
  $("tab-rules").innerHTML = rules?.length
    ? `<table><thead><tr><th>规则</th><th>内容</th><th>状态</th><th>原文</th></tr></thead><tbody>${rules
        .map(
          (rule) => `<tr><td><code>${esc(rule.rule_key)}</code></td><td>${esc(rule.text)}</td><td>${esc(rule.status)}</td><td class="dim">${esc(rule.source_quote)}</td></tr>`,
        )
        .join("")}</tbody></table>`
    : '<p class="dim">暂无规则</p>';
}

function renderWrites(detail) {
  const outbox = detail.outbox ?? [];
  const resources = detail.resources ?? [];
  $("tab-writes").innerHTML = `
    <h3 style="font-size:13px">外部写入</h3>
    ${outbox.length
      ? `<table><thead><tr><th>步骤</th><th>意图</th><th>状态</th><th>资源</th><th>说明</th></tr></thead><tbody>${outbox
          .map(
            (row) => `<tr><td>${esc(row.step_id)}</td><td>${esc(row.intent)}</td><td><span class="badge ${row.status === "applied" || row.status === "reconciled_applied" ? "passed" : "blocked"}">${esc(row.status)}</span></td>
              <td><code>${esc(row.resource_id)}</code></td><td class="dim">${esc(row.note)}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : '<p class="dim">没有写操作记录</p>'}
    <h3 style="font-size:13px;margin-top:14px">测试资源与清理</h3>
    ${resources.length
      ? `<table><thead><tr><th>类型</th><th>标识</th><th>状态</th><th>说明</th></tr></thead><tbody>${resources
          .map((row) => `<tr><td>${esc(row.type)}</td><td><code>${esc(row.identifier)}</code></td><td>${esc(row.status)}</td><td class="dim">${esc(row.note)}</td></tr>`)
          .join("")}</tbody></table>`
      : '<p class="dim">没有登记资源</p>'}`;
}

async function refreshTasks() {
  const data = await api("/api/runner/tasks");
  state.tasks = data.tasks ?? [];
  renderTasks();
}

async function refreshDetail() {
  if (!state.taskId || state.view !== "detail") return;
  const request = ++detailRequest;
  const detail = await api(`/api/runner/tasks/${encodeURIComponent(state.taskId)}`);
  if (request === detailRequest) renderDetail(detail);
}

function openTask(id) {
  state.taskId = id;
  setView("detail");
  const version = navigation;
  $("detail-title").textContent = "正在读取任务…";
  for (const button of document.querySelectorAll("[data-action]")) button.disabled = true;
  for (const id of ["detail-meta","detail-metrics","detail-stage","interactions","tab-cases","tab-events","tab-evidence","tab-rules","tab-writes"]) $(id).replaceChildren();
  $("review-detail").hidden = true;
  const stream = new EventSource("/api/runner/events?taskId=" + encodeURIComponent(id));
  detailEvents = stream;
  stream.addEventListener("state", event => {
    if (version !== navigation) return;
    const payload = JSON.parse(event.data);
    if (payload.task?.task?.id === id) { detailRequest++; renderDetail(payload.task); }
  });
  stream.onerror = () => {
    if (version === navigation) $("engine").textContent = "任务详情连接中断，正在重连…";
  };
  void refreshDetail().catch(error => {
    if (version === navigation) { $("detail-title").textContent = "读取任务失败"; $("detail-stage").textContent = error.message; }
  });
}

async function refreshReviewers() {
  const request = ++reviewerRequest;
  const select = $("review-agent-select");
  try {
    const data = await api("/api/agents");
    if (request !== reviewerRequest) return;
    const selected = select.value;
    const reviewers = data.profiles.filter(p => p.adapterId === "codex-desktop" && p.roleIntent === "auxiliary" &&
      !p.archived && p.desktopThreadId && p.desktopSessionCheck?.status === "verified");
    select.replaceChildren(new Option("直接执行",""), ...reviewers.map(p => new Option(`${p.name} · …${p.desktopThreadId.slice(-8)}`,p.agentId)));
    if (selected && !reviewers.some(p => p.agentId === selected)) {
      select.add(new Option("上次选择的会话已失效",selected)); select.lastElementChild.disabled = true;
    }
    select.value = selected;
    $("review-agent-hint").textContent = reviewers.length ? "选择 Codex 后，执行前需要审核意见和你的确认。" : "可先在 Agent 连接页核对 Codex 桌面会话。";
  } catch (error) {
    if (request === reviewerRequest) $("review-agent-hint").textContent = "无法读取审核配置：" + error.message;
  }
}

function updateRegressionField() {
  const regression = $("task-mode").value === "regression";
  $("source-task-field").hidden = !regression;
  $("source-task-id").required = regression;
  $("source-task-id").disabled = !regression;
}
$("task-mode").addEventListener("change", updateRegressionField);
updateRegressionField();

async function refreshConfig() {
  const [settings, environments, accounts] = await Promise.all([
    api("/api/runner/settings"),
    api("/api/runner/environments"),
    api("/api/runner/accounts"),
  ]);
  state.settings = settings;
  state.environments = environments.environments ?? [];
  state.accounts = accounts.accounts ?? [];
  const envOptions = state.environments.map((env) => `<option value="${esc(env.id)}">${esc(env.name)} · ${esc(env.platform || "web")} · ${esc(env.device_id || env.base_url)}</option>`).join("");
  $("env-select").innerHTML = envOptions || '<option value="">请先创建环境</option>';
  $("account-env").innerHTML = envOptions || '<option value="">请先创建环境</option>';
  const envId = state.environments[0]?.id;
  $("account-select").innerHTML = state.accounts
    .filter((account) => !envId || account.environment_id === envId)
    .map((account) => `<option value="${esc(account.id)}">${esc(account.username)}（${esc(account.role)}）</option>`)
    .join("");
  const model = settings.model;
  if (model) {
    $("model-form").apiBackend.value = model.apiBackend;
    $("model-form").baseUrl.value = model.baseUrl;
    $("model-form").model.value = model.model;
    $("model-form").timeoutMs.value = model.timeoutMs;
    $("model-form").maxOutputTokens.value = model.maxOutputTokens;
  }
  $("model-form").browserExecutable.value = settings.browserExecutable ?? "";
  $("model-hint").textContent = `${settings.hasApiKey ? "已保存密钥" : "未保存密钥"} · 浏览器 ${settings.browser?.available ? "可用" : "不可用：" + (settings.browser?.error ?? "")}`;
  $("config-lists").innerHTML = `
    <h3 style="font-size:13px">已有环境</h3>
    ${state.environments.length
      ? `<table><tbody>${state.environments
          .map((env) => `<tr><td>${esc(env.name)}</td><td>${esc(env.platform || "web")}</td><td><code>${esc(env.device_id || env.base_url)}</code></td><td class="dim">${esc(env.mini_program_name || env.app_version)}</td></tr>`)
          .join("")}</tbody></table>`
      : '<p class="dim">无</p>'}
    <h3 style="font-size:13px;margin-top:12px">已有账号</h3>
    ${state.accounts.length
      ? `<table><tbody>${state.accounts
          .map((account) => `<tr><td>${esc(account.username)}</td><td>${esc(account.role)}</td><td class="dim">${account.hasPassword ? "已保存密码" : "未保存密码"}</td></tr>`)
          .join("")}</tbody></table>`
      : '<p class="dim">无</p>'}`;
}

document.querySelectorAll(".view-tabs button[data-view]").forEach((button) => {
  button.addEventListener("click", () => setView(button.dataset.view));
});
$("new-task").addEventListener("click", () => {
  setView("new");
  $("task-title").focus();
});

document.querySelectorAll("[data-dtab]").forEach((button) => {
  button.addEventListener("click", () => {
    state.detailTab = button.dataset.dtab;
    document.querySelectorAll("[data-dtab]").forEach((node) => node.setAttribute("aria-selected", String(node === button)));
    for (const tab of ["cases", "events", "evidence", "rules", "writes"]) {
      $(`tab-${tab}`).classList.toggle("hidden", tab !== state.detailTab);
    }
  });
});

document.querySelectorAll('[data-action]').forEach((button) => {
  button.addEventListener("click", async () => {
    if (!state.taskId) return;
    const action = button.dataset.action;
    try {
      if (action === "pause") await api(`/api/runner/tasks/${state.taskId}/pause`, {});
      if (action === "cancel") await api(`/api/runner/tasks/${state.taskId}/cancel`, {});
      if (action === "resume") await api(`/api/runner/tasks/${state.taskId}/resume`, {});
      if (action === "report") window.open(`/api/runner/tasks/${state.taskId}/report`, "_blank");
      if (action === "export") window.open(`/api/runner/tasks/${state.taskId}/export`, "_blank");
      await refreshDetail();
    } catch (error) {
      toast(error.message);
    }
  });
});

$("task-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const submit = form.querySelector('button[type="submit"]');
  if (submit.disabled) return;
  const version = navigation;
  if ($("review-agent-select").selectedOptions[0]?.disabled) { toast("请选择有效的审核会话"); return; }
  if (form.mode.value === "regression" && !form.reuseFromTaskId.value.trim()) {
    toast("请输入回归来源任务 ID"); return;
  }
  const paths = form.materialPaths.value.split("\n").map((line) => line.trim()).filter(Boolean);
  const text = form.materialText.value.trim();
  const executors = [...form.executors.selectedOptions].map((option) => option.value);
  if (!paths.length && !text) {
    toast("请提供材料文件路径或粘贴需求文本");
    return;
  }
  try {
    submit.disabled = true;
    $("create-hint").textContent = "创建中…";
    const created = await api("/api/runner/tasks", {
      title: form.title.value.trim(),
      goal: form.goal.value.trim(),
      mode: form.mode.value,
      reuseFromTaskId: form.mode.value === "regression" ? form.reuseFromTaskId.value.trim() : undefined,
      reviewAgentId: form.reviewAgentId.value || undefined,
      environmentId: form.environmentId.value,
      accountId: form.accountId.value || undefined,
      materialPaths: paths,
      materialTexts: text ? [{ name: "pasted-requirements.md", content: text }] : [],
      executors: executors.length ? executors : ["api"],
      allowedWrites: form.allowedWrites.value === "true",
      cleanupMode: form.cleanupMode.value,
      appVersion: form.appVersion.value.trim(),
      codeCommit: form.codeCommit.value.trim(),
      budget: {
        maxModelCalls: Number(form.maxModelCalls.value || 30),
        maxAttempts: Number(form.maxAttempts.value || 30),
        maxRepairs: Number(form.maxRepairs.value || 3),
        maxWallClockMs: Number(form.maxWallClockMinutes.value || 25) * 60_000,
      },
    });
    $("create-hint").textContent = "";
    if (navigation === version) {
      openTask(created.taskId);
      toast("任务已创建，Worker 会自动领取");
    }
    await refreshTasks();
  } catch (error) {
    $("create-hint").textContent = error.message;
  } finally {
    submit.disabled = false;
  }
});

$("model-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    await api("/api/runner/settings", {
      model: {
        baseUrl: form.baseUrl.value.trim(),
        model: form.model.value.trim(),
        apiBackend: form.apiBackend.value,
        timeoutMs: Number(form.timeoutMs.value || 120000),
        maxOutputTokens: Number(form.maxOutputTokens.value || 20000),
      },
      apiKey: form.apiKey.value ? form.apiKey.value : undefined,
      browserExecutable: form.browserExecutable.value.trim(),
    });
    form.apiKey.value = "";
    await refreshConfig();
    toast("模型配置已保存");
  } catch (error) {
    toast(error.message);
  }
});

$("test-model").addEventListener("click", async () => {
  const form = $("model-form");
  try {
    $("model-hint").textContent = "测试中…";
    const result = await api("/api/runner/settings/test", {
      model: {
        baseUrl: form.baseUrl.value.trim(),
        model: form.model.value.trim(),
        apiBackend: form.apiBackend.value,
        timeoutMs: Number(form.timeoutMs.value || 120000),
        maxOutputTokens: Number(form.maxOutputTokens.value || 20000),
      },
    });
    $("model-hint").textContent = `${result.message}${result.models?.length ? `（${result.models.slice(0, 5).join(", ")}）` : ""}`;
  } catch (error) {
    $("model-hint").textContent = error.message;
  }
});

$("env-platform").addEventListener("change", () => {
  $("env-web-auth").hidden = $("env-platform").value !== "web";
});

$("env-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    await api("/api/runner/environments", {
      name: form.name.value.trim(),
      baseUrl: form.baseUrl.value.trim(),
      apiBaseUrl: form.apiBaseUrl.value.trim() || undefined,
      ...(form.platform.value === "web" && form.webAuth.value === "basic" && {auth: {type: "basic"}}),
      appVersion: form.appVersion.value.trim(),
      healthPath: form.healthPath.value.trim() || "/healthz",
      platform: form.platform.value,
      deviceId: form.deviceId.value.trim(),
      miniProgramName: form.miniProgramName.value.trim(),
      entryMode: form.entryMode.value,
    });
    await refreshConfig();
    toast("环境已保存");
  } catch (error) {
    toast(error.message);
  }
});

$("account-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  try {
    await api("/api/runner/accounts", {
      environmentId: form.environmentId.value,
      username: form.username.value.trim(),
      password: form.password.value,
      role: form.role.value.trim() || "user",
    });
    form.password.value = "";
    await refreshConfig();
    toast("账号已保存");
  } catch (error) {
    toast(error.message);
  }
});

$("mobile-preflight").addEventListener("click", async () => {
  try {
    $("env-hint").textContent = "正在检查本机真机环境…";
    const result = await api("/api/runner/mobile/preflight");
    $("env-hint").textContent = result.text || (result.ok ? "真机工具已就绪" : "真机环境不完整");
  } catch (error) {
    $("env-hint").textContent = error.message;
  }
});

const initial = new URLSearchParams(location.search);
if (initial.get("taskId")) openTask(initial.get("taskId"));
else if (initial.get("view") === "config") {
  setView("config");
  if (location.hash === "#env-form" || location.hash === "#account-form") $(location.hash.slice(1)).scrollIntoView();
} else setView(initial.get("new") === "1" ? "new" : "tasks");
await Promise.all([refreshTasks(),refreshConfig()].map(action => action.catch(error => toast(error.message))));

const events = new EventSource("/api/runner/events");
events.addEventListener("state", (event) => {
  try {
    const payload = JSON.parse(event.data);
    if (payload.tasks) {
      state.tasks = payload.tasks;
      renderTasks();
    }

  } catch {
    /* 忽略解析失败的心跳帧。 */
  }
});
events.onerror = () => {
  $("engine").textContent = "连接中断，正在重连…";
};
events.onopen = () => {
  $("engine").textContent = `${state.settings?.workerId ?? "worker"} 在线`;
};
