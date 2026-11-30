(() => {
  "use strict";
  const el = (id) => document.getElementById(id);
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  function message(id, text) {
    const node = el(id);
    node.textContent = text;
    node.hidden = !text;
  }
  async function api(path, body) {
    const opts =
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          };
    const res = await fetch("/api/collaboration" + path, { ...opts, cache: "no-store" });
    if (!res.ok) {
      const problem = await res.json().catch(() => null);
      throw Object.assign(new Error(problem?.error || "请求失败（HTTP " + res.status + "）"), {
        status: res.status,
      });
    }
    return res.json();
  }
  const names = {
    sending: "正在投递",
    queued: "已排队",
    delivered: "已送达",
    processing: "审核中",
    validated: "回执已核验",
    not_sent: "未送达",
    unknown: "排队结果待核对",
    closed: "已关闭",
    stale: "已失效",
    conflict: "绑定冲突",
    invalid: "回执无效",
    invalid_schema: "回执格式无效",
    invalid_echo: "回执与请求不匹配",
    pending: "等待审核",
    archived: "已归档",
    approved: "审核建议通过",
    rejected: "未通过",
    confirmed: "已人工确认",
    superseded: "已有新修订",
    expired: "已过期",
    cancelled: "已取消",
    approve: "建议通过",
    request_changes: "建议修改",
    reject: "建议拒绝",
    blocked: "审核受阻",
  };
  const nameOf = (value) => names[value] || value || "—";
  const when = (value) => {
    if (value === null || value === undefined) return "时间未知";
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "时间未知"
      : date.toLocaleString("zh-CN", { hour12: false });
  };
  let index = null;
  let route = "";
  let detail = null;
  let viewEpoch = 0;
  let detailSeq = 0;
  let indexSeq = 0;
  let activityScope = "";
  let activityVersion = 0;
  let activityPending = false;
  let activityObservedAt = null;
  const activityRows = new Map();
  let detailPending = false;
  const busy = new Set();
  const uncertain = new Map();
  const hashFor = (kind, id) => "#" + kind + "/" + encodeURIComponent(id);
  const pathFor = (data) => "/" + data.kind + "/" + encodeURIComponent(data.id);
  const saveKey = (data) => JSON.stringify([data.kind, data.id, data.requestId, data.previewHash]);
  const definitelyNotSent = (dispatch) => dispatch?.phase === "not_sent" && !dispatch.active;
  const canSend = (data) =>
    data.kind === "runner" && data.state === "pending" && (!data.dispatch || definitelyNotSent(data.dispatch));
  const profileName = (id) => index?.profiles.find((p) => p.id === id)?.name || id;
  const drafts = new Map();

  function renderList() {
    if (!index) return;
    const rows = [];
    for (const [kind, group, label] of [
      ["desktop", index.desktops, "旧版会话观察"],
      ["runner", index.runners, "内置执行器审核"],
    ]) {
      for (const item of group) {
        const link = make("a", item.title, "nav-item");
        link.href = hashFor(kind, item.id);
        if (link.hash === location.hash) link.setAttribute("aria-current", "page");
        link.append(make("small", label));
        rows.push(link);
      }
    }
    el("items").replaceChildren(...(rows.length ? rows : [make("p", "暂无协作记录", "muted")]));
  }
  async function loadList() {
    const seq = ++indexSeq;
    try {
      const data = await api("");
      if (seq !== indexSeq) return;
      index = data;
      message("list-error", "");
      renderList();
      if (detail) draw(detail);
    } catch (err) {
      if (seq !== indexSeq) return;
      message("list-error", "无法读取协作记录与连接：" + err.message);
      if (!index) el("items").replaceChildren(make("p", "尚未取得协作记录", "muted"));
    }
  }
  function timeline(node, snap) {
    const children = [];
    if (snap.events.length) {
      const list = make("ol", undefined, "timeline");
      for (const evt of snap.events) {
        const row = make("li");
        row.append(
          make("span", "#" + evt.seq),
          make("strong", evt.type),
          make("time", when(evt.timestamp)),
        );
        if (evt.turnId) row.title = "turnId " + evt.turnId;
        list.append(row);
      }
      children.push(list);
    } else children.push(make("p", "此快照没有事件。", "muted"));
    if (snap.truncated) children.push(make("p", "事件记录已截断，仅展示当前返回的部分。", "muted"));
    node.replaceChildren(...children);
  }
  const activityStatuses = {
    running: "运行中",
    completed: "已完成",
    failed: "失败",
    proposed: "已提议",
  };
  function createActivityRow(entry, open) {
    const node = make("details", undefined, "activity-entry");
    node.open = open;
    const summary = make("summary");
    const status = make("span");
    const title = make("code");
    summary.append(make("small", entry.kind === "diff" ? "文件差异" : "命令"), title, status);
    const meta = make("p", undefined, "muted activity-meta");
    const code = make("pre");
    const empty = make("p", undefined, "muted");
    const limit = make("p", "本条内容已截断。", "muted");
    node.append(summary, meta, code, empty, limit);
    return { node, title, status, meta, code, empty, limit, entry: null };
  }
  function renderActivityEntries(entries) {
    const list = el("activity-list");
    const ids = new Set(entries.map((entry) => entry.id));
    for (const [id, row] of activityRows) {
      if (ids.has(id)) continue;
      row.node.remove();
      activityRows.delete(id);
    }
    entries.toReversed().forEach((entry, i) => {
      let row = activityRows.get(entry.id);
      if (!row) {
        row = createActivityRow(entry, i < 2);
        activityRows.set(entry.id, row);
      }
      if (list.children[i] !== row.node) list.insertBefore(row.node, list.children[i] || null);
      if (row.entry?.title !== entry.title) row.title.textContent = entry.title;
      if (row.entry?.status !== entry.status) {
        row.status.textContent = activityStatuses[entry.status] || entry.status;
        row.status.className = "pill " + entry.status;
      }
      if (row.entry?.timestamp !== entry.timestamp || row.entry?.turnId !== entry.turnId) {
        row.meta.textContent = when(entry.timestamp) + (entry.turnId ? " · " + entry.turnId : "");
      }
      if (row.entry?.text !== entry.text) {
        const top = row.code.scrollTop,
          left = row.code.scrollLeft;
        if (entry.kind === "diff") {
          const content = document.createDocumentFragment();
          for (const line of entry.text.match(/[^\n]*\n|[^\n]+$/g) || []) {
            let tone;
            if (line.startsWith("+")) tone = "diff-added";
            else if (line.startsWith("-")) tone = "diff-removed";
            else if (line.startsWith("@@")) tone = "diff-hunk";
            content.append(make("span", line, tone));
          }
          row.code.replaceChildren(content);
        } else row.code.textContent = entry.text;
        row.code.hidden = !entry.text;
        row.empty.hidden = !!entry.text;
        row.empty.textContent = entry.kind === "diff" ? "尚未取得差异正文。" : "尚未取得命令输出。";
        row.code.scrollTop = top;
        row.code.scrollLeft = left;
      }
      row.limit.hidden = !entry.truncated;
      row.entry = entry;
    });
  }
  function clearActivity() {
    ++activityVersion;
    activityScope = "";
    activityPending = false;
    activityObservedAt = null;
    activityRows.clear();
    el("activity-list").replaceChildren();
    message("activity-status", "");
    message("activity-limit", "");
  }
  function showActivityProblem(reason) {
    const cached = activityRows.size
      ? "。显示上次取得的记录" +
        (activityObservedAt == null ? "。" : "（" + when(activityObservedAt) + "）。")
      : "";
    message("activity-status", reason.replace(/[。.]$/, "") + cached);
  }
  async function readActivity() {
    if (!activityScope || activityPending || detail?.kind !== "desktop") return;
    const version = activityVersion;
    activityPending = true;
    try {
      const result = await api(pathFor(detail) + "/activity");
      if (version !== activityVersion) return;
      renderActivityEntries(result.entries);
      activityObservedAt = result.observedAt;
      message("activity-limit", result.truncated ? "归档记录已截断。" : "");
      message("activity-status", result.entries.length ? "归档于 " + when(result.observedAt) : "此记录未保存命令或文件差异。");
    } catch (err) {
      if (version === activityVersion) showActivityProblem("执行记录读取失败：" + err.message);
    } finally {
      if (version === activityVersion) activityPending = false;
    }
  }
  function bindActivity(data) {
    const scope = JSON.stringify([data.id, data.desktop.target]);
    if (scope === activityScope) return;
    clearActivity();
    activityScope = scope;
    message("activity-status", "正在读取已归档的执行记录…");
    void readActivity();
  }
  function receiptBody(dispatch) {
    const out = [];
    if (dispatch.issue) out.push(make("p", dispatch.issue, "wrap"));
    if (dispatch.messageId) out.push(make("p", "排队消息 " + dispatch.messageId, "muted wrap"));
    const r = dispatch.receipt;
    if (!r) {
      out.push(
        make(
          "p",
          dispatch.active ? "正在等待可核验的桌面回执。" : "此请求没有已核验回执。",
          "muted",
        ),
      );
      return out;
    }
    out.push(make("strong", nameOf(r.decision.decision)), make("p", r.decision.summary, "wrap"));
    const extra = make("details");
    extra.append(make("summary", "查看回执和关联标识"), make("pre", JSON.stringify(r, null, 2)));
    out.push(extra);
    return out;
  }
  function draw(data) {
    const previous = detail;
    const key = saveKey(data);
    if (!previous || saveKey(previous) !== key) {
      el("note").value = drafts.get(key) || "";
      message("action-error", uncertain.has(key) ? "送达情况待核对，已暂停再次投递。" : "");
      message("open-thread-status", "");
    }
    if (uncertain.has(key) && data.dispatch) {
      if (!definitelyNotSent(data.dispatch)) {
        uncertain.delete(key);
        message("action-error", "");
      } else if (data.dispatch.updatedAt !== uncertain.get(key)) {
        uncertain.delete(key);
        message("action-error", "已确认本次未送达。请核对摘要和附注，再重新发送。");
      }
    }
    detail = data;
    el("detail").hidden = false;
    const desktop = data.kind === "desktop";
    const currentBusy = busy.has(key);
    el("kind").textContent = desktop ? "旧版会话观察" : "内置执行器审核";
    el("detail-title").textContent = desktop
      ? data.title
      : index?.runners.find((t) => t.id === data.id)?.title || data.title;
    const reviewState = desktop
      ? (data.dispatch?.receipt?.decision.decision ?? data.dispatch?.phase ?? data.state)
      : data.state;
    el("identity").textContent = "审核者 " + data.reviewerName + " · " + nameOf(reviewState);
    el("address").textContent =
      "Codex 桌面会话 " + data.threadId + " · 连接修订 r" + data.reviewerRevision;
    const preview = canSend(data) ? data.preview : (data.dispatch?.sentText ?? data.preview);
    if (el("preview").textContent !== preview) el("preview").textContent = preview;
    el("revision").textContent = "冻结版本 r" + data.revision;
    el("observation").hidden = !desktop;
    el("execution-column").hidden = !desktop;
    el("task-panes").classList.toggle("review-only", !desktop);
    el("runner-link").hidden = desktop;
    if (!desktop) el("runner-link").href = "/runner?taskId=" + encodeURIComponent(data.id);
    if (desktop) {
      bindActivity(data);
      const job = data.desktop;
      el("target").textContent = [
        profileName(job.target.agentId),
        job.snapshot.title,
        "窗口 " + job.target.windowId,
        job.target.workspaceKey,
        job.target.sessionId,
      ].join(" · ");
      el("frozen-heading").textContent =
        "冻结版本 r" + data.revision + " · " + when(job.capturedAt) + " · " + job.snapshot.status;
      if (JSON.stringify(previous?.desktop?.snapshot) !== JSON.stringify(job.snapshot))
        timeline(el("frozen-events"), job.snapshot);
    }
    el("compose").hidden = !canSend(data);
    el("note").disabled = currentBusy || uncertain.has(key);
    el("send").disabled = currentBusy || uncertain.has(key);
    el("send").textContent = definitelyNotSent(data.dispatch)
      ? "重新确认发送给 Codex"
      : "确认发送给 Codex";
    el("phase").textContent = nameOf(
      data.dispatch?.phase || (data.state === "pending" ? "尚未发送" : data.state),
    );
    el("phase").classList.toggle("ok", data.dispatch?.phase === "validated");
    el("open-thread-panel").hidden = !(
      !desktop && data.state === "pending" &&
      data.dispatch?.active &&
      ["queued", "unknown"].includes(data.dispatch.phase)
    );
    el("open-thread").disabled = currentBusy;
    if (!previous || JSON.stringify(previous.dispatch) !== JSON.stringify(data.dispatch)) {
      if (data.dispatch) el("receipt").replaceChildren(...receiptBody(data.dispatch));
      else el("receipt").replaceChildren(make("p", "此请求尚无桌面投递记录。", "muted"));
    }
    el("history-panel").hidden = !desktop || !data.history.length;
    if (desktop && JSON.stringify(previous?.history) !== JSON.stringify(data.history))
      el("history").replaceChildren(
        ...data.history.map((item) => {
          const row = make("div", undefined, "history-row");
          row.append(
            make("strong", "r" + item.revision),
            make("time", when(item.capturedAt)),
            make("span", nameOf(item.phase || "尚未发送")),
          );
          if (item.receipt) {
            const past = make("details");
            past.append(
              make("summary", "历史回执"),
              make("pre", JSON.stringify(item.receipt, null, 2)),
            );
            row.append(past);
          }
          return row;
        }),
      );
  }
  async function loadDetail() {
    const routeAtStart = route;
    if (!routeAtStart.startsWith("/")) return;
    const seq = ++detailSeq;
    detailPending = true;
    el("retry-detail").hidden = true;
    try {
      const result = await api(routeAtStart);
      if (seq !== detailSeq || routeAtStart !== route) return;
      if (pathFor(result) !== routeAtStart) throw new Error("返回的任务与当前选择不同。");
      if (!detail || JSON.stringify(result) !== JSON.stringify(detail)) draw(result);
      message("detail-status", "");
    } catch (err) {
      if (seq === detailSeq) {
        message("detail-status", "读取详情失败：" + err.message);
        el("retry-detail").hidden = !!detail;
      }
    } finally {
      if (seq === detailSeq) detailPending = false;
    }
  }
  async function sendReview() {
    const source = detail;
    if (!source) return;
    const key = saveKey(source);
    if (busy.has(key)) return;
    if (!canSend(source) || uncertain.has(key)) return;
    const note = el("note").value;
    busy.add(key);
    const epoch = viewEpoch;
    ++detailSeq;
    detailPending = false;
    message("action-error", "");
    draw(source);
    try {
      const body = { requestId: source.requestId, previewHash: source.previewHash, note, approved: true };
      const result = await api(pathFor(source) + "/dispatch", body);
      if (epoch !== viewEpoch || !detail || saveKey(detail) !== key) return;
      ++detailSeq;
      detailPending = false;
      draw(result);
    } catch (err) {
      if (
        (err instanceof TypeError || err instanceof SyntaxError || err.status >= 500)
      )
        uncertain.set(key, source.dispatch?.updatedAt ?? null);
      if (viewEpoch === epoch && detail && saveKey(detail) === key) {
        message(
          "action-error",
          err.message + (uncertain.has(key) ? "。正在核对送达情况，已暂停再次投递。" : ""),
        );
        await loadDetail();
      }
    } finally {
      busy.delete(key);
      if (viewEpoch === epoch && detail) draw(detail);
      else if (detail && saveKey(detail) === key) {
        draw(detail);
        void loadDetail();
      }
    }
  }
  async function openThread() {
    const source = detail;
    if (!source || el("open-thread-panel").hidden) return;
    const key = saveKey(source);
    if (busy.has(key)) return;
    const epoch = viewEpoch;
    const stillSelected = () => epoch === viewEpoch && detail && saveKey(detail) === key;
    busy.add(key);
    draw(source);
    message("open-thread-status", "正在打开绑定的 Codex 桌面会话…");
    try {
      await api(pathFor(source) + "/open-thread", { requestId: source.requestId });
      if (stillSelected())
        message("open-thread-status", "已请求打开原会话，工作台将继续核对桌面回执。");
    } catch (err) {
      if (stillSelected()) message("open-thread-status", err.message);
    } finally {
      busy.delete(key);
      if (detail && saveKey(detail) === key) draw(detail);
    }
  }
  function navigate() {
    ++viewEpoch;
    ++detailSeq;
    detailPending = false;
    detail = null;
    clearActivity();
    route = "";
    const hash = location.hash.slice(1);
    const matched = /^(runner|desktop)\/([\w.-]{1,160})$/.exec(hash);
    if (matched) route = "/" + matched[1] + "/" + matched[2];
    const showContent = Boolean(route);
    el("layout").classList.toggle("list-only", !showContent);
    el("record-content").hidden = !showContent;
    const recordsLink = el("records-link");
    if (showContent) {
      recordsLink.href = "#";
      recordsLink.removeAttribute("aria-current");
    } else {
      recordsLink.removeAttribute("href");
      recordsLink.setAttribute("aria-current", "page");
    }
    el("detail").hidden = true;
    el("retry-detail").hidden = true;
    message(
      "detail-status",
      route.startsWith("/") ? "正在读取详情…" : hash && !route ? "无法识别任务链接。" : "",
    );
    message("action-error", "");
    renderList();
    if (route.startsWith("/")) void loadDetail();
  }
  el("reload-list").onclick = loadList;
  el("reload-detail").onclick = el("retry-detail").onclick = () => {
    void loadDetail();
    if (detail?.kind === "desktop") void readActivity();
  };
  el("send").onclick = sendReview;
  el("open-thread").onclick = openThread;
  el("note").oninput = () => {
    if (detail) drafts.set(saveKey(detail), el("note").value);
  };
  window.addEventListener("hashchange", navigate);
  void loadList();
  navigate();
  setInterval(() => {
    if (detail?.kind === "runner" && !detailPending && !busy.has(saveKey(detail))) void loadDetail();
  }, 3000);
})();
