export function bindCaseIssues({ el, node, request, current, render }) {
  const dialog = el("case-issue");
  const body = el("issue-body");
  const error = el("issue-error");
  const repair = el("issue-repair");
  const statuses = { open: "待处理", verifying: "正在复验", verified: "复验通过" };
  const outcomes = { passed: "通过", failed: "失败", blocked: "受阻" };
  let viewer;

  function message(element, text) {
    element.textContent = text || "";
    element.hidden = !text;
  }

  function button(label, onclick) {
    const item = node("button", label);
    item.type = "button";
    item.onclick = onclick;
    return item;
  }

  function cache(state) {
    return (state.issueList ??= {
      phase: "idle",
      byFailure: new Map(),
      pending: new Set(),
      errors: new Map(),
      generation: 0,
    });
  }

  function validIssue(state, issue) {
    if (
      !issue ||
      issue.runId !== state.runId ||
      issue.caseHash !== state.hash ||
      !/^QA-[1-9]\d*$/.test(issue.id) ||
      !issue.firstFailureId ||
      !Object.hasOwn(statuses, issue.status)
    )
      throw Error("缺陷单与当前任务或用例版本不一致，请重新读取。");
    return issue;
  }

  async function list(state) {
    const local = cache(state);
    const generation = ++local.generation;
    local.phase = "loading";
    try {
      const result = await request(state.path + "/issues");
      if (!current(state) || generation !== local.generation) return;
      if (!Array.isArray(result.issues)) throw Error("缺陷单列表格式异常。");
      const entries = result.issues.map((item) => {
        const issue = validIssue(state, item);
        return [issue.firstFailureId, issue];
      });
      for (const [failureId, issue] of entries) local.byFailure.set(failureId, issue);
      local.phase = "ready";
    } catch (err) {
      if (!current(state) || generation !== local.generation) return;
      local.phase = "error";
      local.error = err.message;
    }
    render(state);
  }

  function keep(state, issue, firstFailureId, issueId) {
    validIssue(state, issue);
    if (issue.firstFailureId !== firstFailureId || (issueId && issue.id !== issueId))
      throw Error("回执与当前缺陷单的首次失败不匹配。");
    const local = cache(state);
    local.byFailure.set(firstFailureId, issue);
    local.errors.delete(firstFailureId);
  }

  function post(path, payload) {
    return request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }

  async function submit(state, firstFailureId) {
    const local = cache(state);
    if (!current(state) || local.pending.has(firstFailureId)) return;
    local.pending.add(firstFailureId);
    local.errors.delete(firstFailureId);
    render(state);
    try {
      const issue = await post(state.path + "/issues", { caseHash: state.hash, firstFailureId });
      if (current(state)) keep(state, issue, firstFailureId);
    } catch (err) {
      if (!current(state)) return;
      local.errors.set(firstFailureId, err.message);
      // 写盘已成功但前端没收到回执时，用不可变的首次失败记录找回同一张单。
      await list(state);
    } finally {
      local.pending.delete(firstFailureId);
      if (current(state)) render(state);
    }
  }

  function add(state, firstFailureId, container) {
    const local = cache(state);
    if (local.phase === "idle") void list(state);
    if (local.phase === "loading") {
      container.append(node("small", "正在读取缺陷单…"));
      return;
    }
    if (local.phase === "error") {
      container.append(
        node("small", local.error),
        button("重读缺陷单", () => void list(state)),
      );
      return;
    }
    const issue = local.byFailure.get(firstFailureId);
    if (issue) {
      const filed = { verified: "修复分支复验通过", verifying: "修复分支正在复验" };
      const attempts = { blocked: "修复分支复验受阻", failed: "修复分支复验未通过" };
      container.append(
        node("small", filed[issue.status] || attempts[issue.repair?.status] || "本地缺陷单已提交"),
      );
      container.append(button("查看缺陷单 " + issue.id, () => open(state, issue)));
      return true;
    } else if (!state.data.readOnlyReason) {
      const pending = local.pending.has(firstFailureId);
      const action = button(
        pending ? "正在提交…" : "提交到本地缺陷系统",
        () => void submit(state, firstFailureId),
      );
      action.disabled = pending;
      container.append(action);
      if (local.errors.has(firstFailureId))
        container.append(node("small", local.errors.get(firstFailureId)));
    }
  }

  function fields(entries) {
    const dl = node("dl", null, "issue-facts");
    for (const [label, value] of entries) {
      if (value) dl.append(node("dt", label), node("dd", value));
    }
    return dl;
  }

  function checksTable(attempt, caseId) {
    const table = node("table");
    const heading = table.createTHead().insertRow();
    for (const label of ["构建", "用例", "结果", "实际观察"]) heading.append(node("th", label));
    const rows = table.createTBody();
    for (const check of attempt.checks || []) {
      const row = rows.insertRow();
      row.insertCell().textContent = check.phase === "base" ? "原版本" : "修复版";
      row.insertCell().textContent =
        (check.caseId === caseId ? "原用例" : "相邻用例") + " · " + check.caseId;
      row.insertCell().textContent = outcomes[check.outcome] || check.outcome;
      const result = row.insertCell();
      result.append(node("p", check.actual));
      if (check.evidence) {
        const details = node("details");
        details.append(node("summary", "断言证据"), node("pre", check.evidence));
        result.append(details);
      }
    }
    return table;
  }

  function draw(view) {
    if (viewer !== view) return;
    const issue = view.issue;
    const attempt = issue.repair;
    if (view.loaded && !view.attemptPanel) {
      const head = node("div", null, "issue-heading");
      view.statusLabel = node("span");
      head.append(node("strong", issue.id), view.statusLabel);
      body.append(
        head,
        node("h3", issue.title),
        fields([
          ["用例", issue.caseId],
          ["测试环境", issue.environment],
          ["失败构建", issue.build],
          ["测试角色", issue.role],
        ]),
        node("h4", "首次失败"),
        node("p", issue.actual),
        node("pre", issue.evidence),
      );
      if (issue.hasScreenshot) {
        const image = node("img");
        image.alt = "首次失败截图";
        image.onerror = () => image.replaceWith(node("p", "无法读取首次失败截图。"));
        image.src = "/api/qa-loops" + view.path + "/screenshot";
        body.append(image);
      }
      view.attemptPanel = node("section", null, "issue-verification");
      body.append(view.attemptPanel);
    }
    if (view.attemptPanel) {
      view.statusLabel.textContent = statuses[issue.status];
      const signature = JSON.stringify([attempt, issue.repairUnavailableReason]);
      if (signature !== view.signature) {
        view.signature = signature;
        drawAttempt(view.attemptPanel, issue);
      }
    }
    repair.hidden = !(
      view.loaded &&
      issue.canRepair &&
      issue.bindingRevision &&
      issue.status === "open" &&
      !view.state.data?.readOnlyReason
    );
    repair.disabled = view.submitting;
    message(
      el("issue-progress"),
      view.submitting
        ? "正在修复并运行原用例和相邻用例…"
        : !view.loaded && !view.readFailed
          ? "正在读取缺陷单…"
          : "",
    );
  }

  function drawAttempt(panel, issue) {
    const attempt = issue.repair;
    panel.replaceChildren();
    if (attempt) {
      const labels = { running: "执行中", blocked: "受阻", failed: "未通过", verified: "已完成" };
      panel.append(
        node("h4", "隔离分支修复与复验"),
        node("p", labels[attempt.status] || attempt.status),
      );
      panel.append(
        fields([
          ["分支", attempt.branch],
          ["原提交", attempt.baseCommit],
          ["修复提交", attempt.candidateCommit],
          ["改动文件", attempt.changedFiles?.join("\n")],
        ]),
      );
      if (attempt.error) panel.append(node("p", attempt.error));
      if (attempt.checks?.length) panel.append(checksTable(attempt, issue.caseId));
      if (attempt.diff) {
        const details = node("details");
        details.append(node("summary", "查看补丁"), node("pre", attempt.diff));
        panel.append(details);
      }
    }
    if (issue.status === "open" && !issue.canRepair && issue.repairUnavailableReason)
      panel.append(node("p", issue.repairUnavailableReason));
  }

  function stopReading(view) {
    if (!view) return;
    clearTimeout(view.timer);
    view.reader?.abort();
  }

  function poll(view) {
    clearTimeout(view.timer);
    view.timer = setTimeout(() => void read(view), 1000);
  }

  function close() {
    stopReading(viewer);
    viewer = null;
    body.replaceChildren();
    if (dialog.open) dialog.close();
  }

  async function read(view) {
    stopReading(view);
    if (viewer !== view || !dialog.open || !current(view.state)) return;
    const reader = new AbortController();
    view.reader = reader;
    try {
      const issue = await request(view.path, { signal: reader.signal });
      if (reader.signal.aborted || viewer !== view || !dialog.open || !current(view.state)) return;
      keep(view.state, issue, view.issue.firstFailureId, view.issue.id);
      view.issue = issue;
      view.loaded = true;
      view.readFailed = false;
      message(error, "");
      el("issue-refresh").hidden = true;
      draw(view);
      render(view.state);
      if (issue.status === "verifying" || (view.submitting && issue.status === "open")) poll(view);
    } catch (err) {
      if (reader.signal.aborted || viewer !== view || !dialog.open || !current(view.state)) return;
      view.loaded = false;
      view.readFailed = true;
      draw(view);
      message(error, err.message);
      el("issue-refresh").hidden = false;
      message(el("issue-progress"), "");
      if (view.submitting) poll(view);
    }
  }

  function open(state, issue) {
    stopReading(viewer);
    const view = {
      state,
      issue,
      path: state.path + "/issues/" + encodeURIComponent(issue.id),
      loaded: false,
      submitting: false,
    };
    viewer = view;
    body.replaceChildren();
    message(error, "");
    el("issue-refresh").hidden = true;
    draw(view);
    dialog.showModal();
    void read(view);
  }

  repair.onclick = async () => {
    const view = viewer;
    if (
      !view ||
      view.submitting ||
      !view.loaded ||
      !view.issue.canRepair ||
      !view.issue.bindingRevision ||
      view.issue.status !== "open"
    )
      return;
    // 未知回执可重放同一个尝试；已保存的失败结果允许另起一次明确的复验。
    const issue = view.issue;
    const key = [
      "qa-local-repair",
      issue.runId,
      issue.caseHash,
      issue.id,
      issue.bindingRevision,
      issue.repair?.requestId || "first",
    ].join("/");
    let requestId = view.retry?.key === key ? view.retry.requestId : crypto.randomUUID();
    try {
      requestId = sessionStorage.getItem(key) || requestId;
      sessionStorage.setItem(key, requestId);
    } catch {
      // 浏览器禁用会话存储时，当前弹窗仍可重用这次请求。
    }
    view.retry = { key, requestId };
    view.submitting = true;
    message(error, "");
    draw(view);
    poll(view);
    try {
      const update = await post(view.path + "/repair", {
        caseHash: issue.caseHash,
        firstFailureId: issue.firstFailureId,
        requestId,
        bindingRevision: issue.bindingRevision,
      });
      if (!current(view.state)) return;
      if (viewer !== view) {
        await list(view.state);
        return;
      }
      stopReading(view);
      keep(view.state, update, issue.firstFailureId, issue.id);
      view.issue = update;
      view.loaded = true;
      view.readFailed = false;
      message(error, "");
      el("issue-refresh").hidden = true;
      view.retry = null;
      if (update.status === "verifying") void read(view);
    } catch (err) {
      if (viewer !== view) return;
      view.submitting = false;
      await read(view);
      if (viewer === view && view.issue.status === "open") message(error, err.message);
    } finally {
      view.submitting = false;
      if (viewer === view) draw(view);
      if (current(view.state)) render(view.state);
    }
  };
  dialog.addEventListener("close", () => {
    if (!dialog.open) close();
  });
  dialog.addEventListener("cancel", close);
  el("issue-refresh").onclick = () => {
    if (!viewer) return;
    el("issue-refresh").hidden = true;
    message(error, "");
    void read(viewer);
  };
  return { add, close };
}
