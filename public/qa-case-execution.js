import { bindCaseRunner } from "./qa-case-api.js";
import { bindCaseIssues } from "./qa-case-issues.js";

const outcomes = { passed: "通过", failed: "失败", blocked: "受阻" };

async function hashDesign(cases) {
  const bytes = new TextEncoder().encode(JSON.stringify(cases, null, 2));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function bindCaseExecution({ el, node, request }) {
  const dialog = el("case-editor");
  const form = el("case-form");
  const field = name => form.elements.namedItem(name);
  let active;
  let editing;
  const runner = bindCaseRunner({ el, node, request, current: state => active === state, load, accept, track });
  const issues = bindCaseIssues({ el, node, request, current: state => active === state, render });
  const chain = row => JSON.stringify(row.source === "browser" ? ["browser", row.environmentId, row.accountId]
    : row.source === "api" ? ["api", row.environmentId] : ["manual", row.environment]);
  const manualRecord = row => !row.source || row.source === "manual";
  const screenshotDialog = el("case-screenshot");
  const screenshotImage = el("case-screenshot-image");
  screenshotImage.onerror = () => { if (screenshotDialog.open) el("case-screenshot-error").hidden = false; };
  screenshotDialog.addEventListener("close", () => { screenshotImage.removeAttribute("src"); });

  function screenshotLink(state, row) {
    const link = node("a", "查看截图");
    link.href = "/api/qa-loops" + state.path + "/screenshots/" + encodeURIComponent(row.id);
    link.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (active !== state) return;
      el("case-screenshot-name").textContent = [row.caseId, row.environment, row.accountName, row.build].filter(Boolean).join(" · ");
      el("case-screenshot-error").hidden = true;
      screenshotImage.src = link.href;
      screenshotDialog.showModal();
    };
    return link;
  }

  function close() {
    editing = null;
    if (dialog.open) dialog.close();
  }
  function clear() {
    clearTimeout(active?.pollTimer);
    active = null;
    close();
    runner.close();
    issues.close();
    if (screenshotDialog.open) screenshotDialog.close();
    el("case-export").hidden = true;
    el("case-export").removeAttribute("href");
    el("case-readonly").hidden = true;
    el("design-results").querySelectorAll(".case-ledger").forEach(slot => slot.remove());
  }
  function setError(text) {
    el("case-error").textContent = text;
    el("case-error").hidden = !text;
  }
  function previous(editor) {
    return editor.baseline.findLast(row => row.environment === field("environment").value.trim());
  }
  function showBase() {
    if (!editing) return;
    const row = previous(editing);
    el("case-base").textContent = row
      ? "上次登记 · " + row.environment + " · " + row.build + " · " + outcomes[row.outcome] + "\n" + row.actual + "\n" + row.evidence
      : "";
  }
  function openEditor(state, item, records) {
    if (active !== state || !state.data) return;
    editing = { state, item, baseline: records };
    form.reset();
    field("environment").value = records.at(-1)?.environment || "";
    el("case-editor-title").textContent = records.length ? "登记复验" : "登记实测";
    el("case-editor-name").textContent = item.id + " · " + item.title;
    el("case-fields").disabled = false;
    el("case-submit").disabled = false;
    setError("");
    showBase();
    dialog.showModal();
  }
  el("case-cancel").onclick = close;
  dialog.addEventListener("cancel", () => { editing = null; });
  field("environment").addEventListener("input", showBase);

  function entries(state, records, defects) {
    const details = node("details");
    details.append(node("summary", "查看实测记录（" + records.length + "）"));
    for (const row of records.toReversed()) {
      const entry = node("div", null, "case-entry");
      const when = new Date(row.createdAt).toLocaleString("zh-CN", { hour12: false });
      entry.append(
        node("strong", row.environment + " · " + row.build + " · " + outcomes[row.outcome]),
        node("p", row.actual), node("small", "证据"), node("p", row.evidence),
        node("small", (row.source === "browser" ? ["网页自动执行", row.accountName, row.role].filter(Boolean).join(" · ")
          : row.source === "api" ? "API 自动执行" : "人工登记") + " · " + when),
      );
      if (row.hasScreenshot) entry.append(screenshotLink(state, row));
      const defect = defects.find(value => value.firstFailureId === row.id || value.lastRecordId === row.id);
      if (defect?.firstFailureId === row.id)
        entry.append(node("p", "创建缺陷草稿 · " + defect.id));
      if (defect?.lastRecordId === row.id && defect.firstFailureId !== row.id)
        entry.append(node("p", "关联缺陷 · " + defect.id));
      details.append(entry);
    }
    return details;
  }
  function inProgress(state) {
    const confirmed = state.data?.activeApiRuns || [];
    const entries = new Map([...state.waiting.values()].flat().concat(confirmed).map(attempt =>
      [JSON.stringify([attempt.caseId, attempt.environmentId, attempt.source || "api", attempt.accountId]), attempt]));
    return [...entries.values()];
  }

  function track(state, attempts) {
    const ticket = Symbol();
    state.waiting.set(ticket, attempts);
    if (active === state) { render(state); poll(state); }
    return () => {
      state.waiting.delete(ticket);
      if (active === state) { render(state); void load(state, true); }
    };
  }

  function showCase(state, item, slot) {
    slot.replaceChildren();
    if (!state.data) {
      slot.textContent = state.error || "正在读取实测记录…";
      if (state.error) {
        const retry = node("button", "重试读取", "case-retry");
        retry.onclick = () => void load(state);
        slot.append(retry);
      }
      return;
    }
    const records = state.data.records.filter(row => row.caseId === item.id);
    const defects = state.data.defects.filter(defect => defect.caseId === item.id);
    const running = inProgress(state).filter(attempt => attempt.caseId === item.id);
    const bar = node("div", null, "case-controls");
    bar.append(node("span", running.length ? "运行中" : records.length ? "已有实测记录" : "未执行"));
    if (!state.data.readOnlyReason) {
      const manual = records.filter(manualRecord);
      if (item.apiPlan?.steps?.length) {
        const run = node("button", records.some(row => row.source === "api") ? "回归 API" : "运行 API", "wb-primary");
        run.onclick = () => { void runner.open(state, item, "api"); };
        bar.append(run);
      }
      if (item.browserPlan) {
        const run = node("button", records.some(row => row.source === "browser") ? "回归网页" : "运行网页", "wb-primary");
        run.onclick = () => { void runner.open(state, item, "browser"); };
        bar.append(run);
      }
      const action = node("button", manual.length ? "登记复验" : "登记实测");
      action.onclick = () => openEditor(state, item, manual);
      bar.append(action);
    }
    slot.append(bar);
    for (const attempt of running)
      slot.append(node("p", [attempt.environment, attempt.accountName, attempt.build, attempt.waiting ? "等待运行回执" : "执行中"].filter(Boolean).join(" · "), "case-outcome"));
    const latest = new Map(records.map(row => [chain(row), row]));
    for (const row of latest.values()) {
      const summary = node("div", null, "case-outcome");
      summary.append(node("strong", row.environment + " · " + row.build + " · " + outcomes[row.outcome]));
      if (row.source === "browser") {
        const ambiguous = [...latest.values()].some(other => other !== row && other.source === "browser" &&
          other.environment === row.environment && other.accountName === row.accountName);
        summary.append(node("small", ["网页自动执行", row.accountName, row.role, ...(ambiguous ? [row.environmentId, row.accountId] : [])].filter(Boolean).join(" · ")));
      } else if (row.source === "api") {
        const duplicate = [...latest.values()].some(other =>
          other.source === "api" && other.environment === row.environment && other.environmentId !== row.environmentId);
        summary.append(node("small", duplicate ? "API 自动执行 · " + row.environmentId : "API 自动执行"));
      }
      if (row.hasScreenshot) summary.append(screenshotLink(state, row));
      const defect = defects.find(d => records.some(r => r.id === d.firstFailureId && chain(r) === chain(row)));
      if (defect) {
        const judged = records.find(record => record.id === defect.lastRecordId);
        const passed = defect.status === "regression_passed";
        let verdict = passed ? "同例回归通过" : "缺陷草稿";
        if (judged && judged.id !== row.id)
          verdict = (passed ? "上次回归通过" : "上次失败的缺陷草稿") + " · " + judged.build;
        const label = node("small", verdict);
        label.title = defect.id;
        summary.append(label);
        if (row.source === "browser" && records.some(record => record.id === defect.firstFailureId && record.hasScreenshot)) {
          const filed = issues.add(state, defect.firstFailureId, summary);
          if (filed && verdict === "缺陷草稿") label.remove();
        }
      }
      slot.append(summary);
    }
    if (records.length) slot.append(entries(state, records, defects));
  }
  function render(state) {
    if (active !== state) return;
    const total = state.items.length;
    const observed = state.data && new Set(state.data.records.map(row => row.caseId)).size;
    el("counts").textContent = total + " 个用例 · " + (state.data
      ? (observed ? "已登记 " + observed + " / " + total : "测试未执行")
      : (state.error ? "实测记录读取失败" : "正在读取实测记录"));
    const activeCount = inProgress(state).length;
    if (activeCount) el("counts").textContent = total + " 个用例 · 已登记 " + observed + " · " + activeCount + " 个运行中";
    const link = el("case-export");
    const readOnlyReason = state.data?.readOnlyReason;
    el("case-readonly").textContent = readOnlyReason || "";
    el("case-readonly").hidden = !readOnlyReason;
    link.hidden = !state.data || Boolean(readOnlyReason) || activeCount > 0;
    if (!link.hidden) link.href = "/api/qa-loops" + state.path + "/report";
    else link.removeAttribute("href");
    state.items.forEach((item, i) => showCase(state, item, state.slots[i]));
    runner.refresh(state);
  }
  function check(state, data) {
    if (data.runId !== state.runId || data.caseHash !== state.hash)
      throw new Error("实测记录与当前用例版本不一致，请重新打开任务。");
    if (!Array.isArray(data.records) || !Array.isArray(data.defects))
      throw new Error("实测记录格式异常，请重新读取。");
    return data;
  }
  function poll(state, retry = false) {
    clearTimeout(state.pollTimer);
    if (retry || state.waiting.size || state.data?.activeApiRuns?.length)
      state.pollTimer = setTimeout(() => { if (active === state) void load(state, true); }, 1000);
  }

  function accept(state, data) {
    const next = check(state, data);
    if (state.data && next.records.length < state.data.records.length) { void load(state); return; }
    state.data = next;
    ++state.sequence;
    render(state);
    poll(state);
  }

  async function load(state, background = false) {
    const sequence = ++state.sequence;
    state.error = "";
    if (!background) render(state);
    try {
      const [data, hash] = await Promise.all([request(state.path), state.hashPromise]);
      if (active !== state || sequence !== state.sequence) return;
      state.hash = hash;
      const next = check(state, data);
      if (background && JSON.stringify(next) === JSON.stringify(state.data)) { poll(state); return; }
      state.data = next;
    } catch (err) {
      if (active !== state || sequence !== state.sequence) return;
      state.data = null;
      state.error = err.message;
    }
    render(state);
    poll(state, background && !state.data);
  }
  function attach(run) {
    const eligible = run.status === "reviewed" && run.designCases?.length &&
      (run.taskKind === "test_cases" || (!run.taskKind && run.mode !== "shipping-demo"));
    if (!eligible) {
      if (active) clear();
      return;
    }
    const items = run.designCases;
    const slots = Array.from(el("design-results").children, card => {
      const slot = node("section", null, "case-ledger");
      card.append(slot);
      return slot;
    });
    // 任务快照的其他字段更新时只替换卡片，保留打开的编辑器和已读记录。
    const signature = JSON.stringify(items);
    if (active?.runId === run.id && active.signature === signature) {
      active.slots = slots;
      render(active);
      return;
    }
    clearTimeout(active?.pollTimer);
    close();
    runner.close();
    issues.close();
    if (screenshotDialog.open) screenshotDialog.close();
    active = { runId: run.id, path: "/" + encodeURIComponent(run.id) + "/case-execution",
      items, signature, slots, waiting: new Map(), sequence: 0, hashPromise: hashDesign(items) };
    void load(active);
  }

  form.onsubmit = async event => {
    event.preventDefault();
    const editor = editing;
    if (!editor || el("case-submit").disabled) return;
    const { state, item } = editor;
    const values = Object.fromEntries(Array.from(new FormData(form), ([key, value]) => [key, String(value).trim()]));
    if (Object.values(values).some(value => !value)) {
      setError("请补全环境、构建版本、实际结果及证据。");
      return;
    }
    const payload = { runId: state.runId, caseHash: state.hash, caseId: item.id, expectedPreviousId: previous(editor)?.id ?? null, ...values };
    const key = JSON.stringify(payload);
    if (editor.key !== key) {
      editor.key = key;
      editor.requestId = crypto.randomUUID();
    }
    el("case-fields").disabled = true;
    el("case-submit").disabled = true;
    setError("");
    try {
      const data = await request(state.path, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, requestId: editor.requestId }) });
      if (active !== state) return;
      if (editing !== editor) {
        void load(state);
        return;
      }
      accept(state, data);
      close();
    } catch (err) {
      if (editing !== editor) return;
      setError(err.message);
      if (err.status === 409) {
        // 唯有用户看见新的同环境记录并再次提交，才基于它追加复验。
        await load(state);
        if (editing !== editor) return;
        if (state.data?.readOnlyReason) {
          setError(state.data.readOnlyReason);
          editor.readOnly = true;
        } else if (state.data) {
          editor.baseline = state.data.records.filter(row => row.caseId === item.id && manualRecord(row));
          showBase();
        } else {
          setError(err.message + " " + state.error);
        }
      }
    } finally {
      if (editing === editor) {
        el("case-fields").disabled = false;
        el("case-submit").disabled = Boolean(editor.readOnly);
      }
    }
  };
  return { attach, clear };
}
