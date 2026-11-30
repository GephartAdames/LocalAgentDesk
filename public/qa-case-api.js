const outcomeLabel = { passed: "通过", failed: "失败", blocked: "受阻" };

export function bindCaseRunner({ el, node, request, current, load, accept, track }) {
  const dialog = el("case-api-editor");
  const form = el("case-api-form");
  const envField = form.elements.namedItem("environmentId");
  const buildField = form.elements.namedItem("build");
  const accountField = form.elements.namedItem("accountId");
  const clearAlert = () => {
    el("case-api-error").hidden = true;
  };
  let editing;

  function close() {
    editing = null;
    if (dialog.open) dialog.close();
  }

  function error(text) {
    el("case-api-error").textContent = text;
    el("case-api-error").hidden = !text;
  }

  function previous(editor, caseId = editor.item.id) {
    return editor.records.findLast(
      (row) =>
        row.caseId === caseId &&
        row.environmentId === envField.value &&
        (!editor.browser || row.accountId === accountField.value),
    );
  }

  function drawRelated(editor) {
    const choices = el("case-api-choices");
    choices.replaceChildren();
    if (!editor.browser && previous(editor)) {
      for (const candidate of editor.state.items) {
        if (candidate.id === editor.item.id || !candidate.apiPlan?.steps?.length) continue;
        const prior = previous(editor, candidate.id);
        if (!prior) continue;
        const option = node("input");
        option.type = "checkbox";
        option.value = candidate.id;
        option.checked = editor.selected.has(candidate.id);
        option.onchange = () => {
          if (option.checked) editor.selected.add(candidate.id);
          else editor.selected.delete(candidate.id);
          reflect(editor);
        };
        const label = node("label", null, "case-api-choice");
        label.append(
          option,
          node("span", candidate.id + " · " + candidate.title),
          node("small", prior.build + " · " + outcomeLabel[prior.outcome]),
        );
        choices.append(label);
      }
    }
    editor.selected = new Set(
      Array.from(choices.querySelectorAll("input:checked"), (option) => option.value),
    );
    el("case-api-related").hidden = !choices.childElementCount;
    el("case-api-limit").hidden = choices.childElementCount <= 7;
  }

  function reflect(editor) {
    const prior = previous(editor);
    const busy = editor.state.data?.activeApiRuns?.some(
      (attempt) =>
        (attempt.caseId === editor.item.id || editor.selected.has(attempt.caseId)) &&
        attempt.environmentId === envField.value &&
        (editor.browser
          ? attempt.source === "browser" && attempt.accountId === accountField.value
          : attempt.source !== "browser"),
    );
    el("case-api-submit").textContent = prior ? "开始回归" : "开始运行";
    el("case-api-submit").disabled =
      editor.pending ||
      busy ||
      !envField.value ||
      (editor.browser && !accountField.value) ||
      !editor.state.data ||
      Boolean(editor.state.data.readOnlyReason);
    el("case-api-fields").disabled = editor.pending || !editor.environments.length;
    el("case-api-related").disabled = editor.pending;
    for (const option of el("case-api-choices").querySelectorAll("input"))
      option.disabled = !option.checked && editor.selected.size >= 7;
    if (!editor.pending && editor.environments.length) {
      const missingAccount = editor.browser && envField.value && accountField.options.length === 1;
      el("case-api-status").textContent = busy
        ? "所选用例在此环境有执行进行中，结果将自动更新。"
        : missingAccount
          ? "此环境缺少角色为“" + editor.item.browserPlan.role + "”的测试账号。"
          : "";
      el("case-api-config").hidden = !missingAccount;
      if (missingAccount) {
        el("case-api-config").href = "/runner.html?view=config#account-form";
        el("case-api-config").textContent = "配置测试账号";
      }
    }
    el("case-api-base").hidden = !prior;
    el("case-api-base").textContent = prior
      ? "上次自动执行 · " + prior.build + " · " + outcomeLabel[prior.outcome] + "\n" + prior.actual
      : "";
  }

  function showPlan(item, browser) {
    const list = el("case-api-plan");
    list.setAttribute("aria-label", browser ? "已复核的网页步骤与断言" : "已复核的 API 步骤与断言");
    if (browser) {
      const { path, tableName, role, columns, expectedRows } = item.browserPlan;
      const location = node("li");
      location.append("以" + role + "登录并打开 ", node("code", path));
      const details = node("details");
      details.append(node("summary", "预期顺序（" + expectedRows.length + " 行）"));
      const table = node("table");
      table.setAttribute("aria-label", tableName + "预期行");
      const head = table.createTHead().insertRow();
      for (const key of ["name", "province", "count"]) {
        const th = node("th", columns[key]);
        th.scope = "col";
        head.append(th);
      }
      const body = table.createTBody();
      for (const entry of expectedRows) {
        const row = body.insertRow();
        for (const key of ["name", "province", "count"])
          row.insertCell().textContent = String(entry[key]);
      }
      details.append(table);
      const assertion = node("li", "核对“" + tableName + "”的行数、顺序和各列值");
      assertion.append(details);
      list.replaceChildren(location, assertion);
      return;
    }
    el("case-api-plan").replaceChildren(
      ...item.apiPlan.steps.map((step) => {
        const row = node("li");
        const assertions = node("ul", null);
        for (const assertion of step.assertions) {
          const target = assertion.target === "status" ? "HTTP 状态码" : assertion.path;
          assertions.append(node("li", target + " = " + JSON.stringify(assertion.expected)));
        }
        row.append(node("code", step.method + " " + step.path), assertions);
        return row;
      }),
    );
  }

  function chooseEnvironment(preferredAccount) {
    if (!editing) return;
    const env = editing.environments.find((item) => item.id === envField.value);
    buildField.value = env?.appVersion || "";
    if (editing.browser) {
      const accounts =
        env?.accounts.filter((account) => account.role === editing.item.browserPlan.role) || [];
      accountField.replaceChildren(new Option("选择测试账号", ""));
      for (const account of accounts) {
        const duplicate = accounts.some(
          (other) => other.id !== account.id && other.name === account.name,
        );
        accountField.add(
          new Option(
            [account.name, account.role, ...(duplicate ? [account.id] : [])].join(" · "),
            account.id,
          ),
        );
      }
      if (accounts.some((account) => account.id === preferredAccount))
        accountField.value = preferredAccount;
      else if (accounts.length === 1) accountField.value = accounts[0].id;
      accountField.disabled = !accounts.length;
    }
    clearAlert();
    editing.selected.clear();
    drawRelated(editing);
    reflect(editing);
  }

  async function open(state, item, source) {
    const records = state.data.records.filter((row) => row.source === source);
    const last = records.findLast((row) => row.caseId === item.id);
    const browser = source === "browser";
    const editor = {
      state,
      item,
      source,
      browser,
      records,
      environments: [],
      pending: false,
      selected: new Set(),
    };
    editing = editor;
    form.reset();
    clearAlert();
    el("case-api-title").textContent = (last ? "回归" : "运行") + (browser ? "网页" : " API");
    el("case-api-name").textContent = item.id + " · " + item.title;
    el("case-api-config").hidden = true;
    el("case-api-config").href = "/runner.html?view=config#env-form";
    el("case-api-config").textContent = "配置测试环境";
    el("case-browser-account-field").hidden = !browser;
    accountField.replaceChildren(new Option("选择测试账号", ""));
    accountField.disabled = true;
    el("case-api-status").textContent = "正在读取可用测试环境…";
    envField.replaceChildren(new Option("选择测试环境", ""));
    el("case-api-cancel").textContent = "取消";
    showPlan(item, browser);
    drawRelated(editor);
    reflect(editor);
    dialog.showModal();

    try {
      const { environments } = await request(
        state.path + (browser ? "/browser-environments" : "/environments"),
      );
      if (editing !== editor || !current(state)) return;
      editor.environments = environments;
      for (const env of environments) {
        const duplicate = environments.some(
          (other) =>
            other.id !== env.id && other.name === env.name && other.baseUrl === env.baseUrl,
        );
        const label = [env.name, env.baseUrl, ...(duplicate ? [env.id] : [])].join(" · ");
        envField.add(new Option(label, env.id));
      }
      if (last && environments.some((env) => env.id === last.environmentId))
        envField.value = last.environmentId;
      else if (environments.length === 1) envField.value = environments[0].id;
      el("case-api-status").textContent = environments.length
        ? ""
        : "当前没有可用的" + (browser ? "网页" : " API ") + "测试环境。";
      el("case-api-config").hidden = environments.length !== 0;
      chooseEnvironment(last?.accountId);
    } catch (err) {
      if (editing !== editor) return;
      el("case-api-status").textContent = "";
      error(err.message);
    }
  }

  function requestIdFor(editor, payload) {
    // 响应丢失后，即使在同一标签页重开表单或刷新，也重试同一份提交。
    const key =
      "qa-api-run/" +
      payload.runId +
      "/" +
      encodeURIComponent(editor.item.id) +
      (payload.cases ? "/group" : "/case") +
      "/" +
      payload.environmentId +
      (editor.browser ? "/browser/" + encodeURIComponent(payload.accountId) : "");
    const signature = JSON.stringify(payload);
    let saved = editor.retry;
    try {
      saved = JSON.parse(sessionStorage.getItem(key)) || saved;
    } catch {
      /* 存储不可用时在当前表单内重试。 */
    }
    if (saved?.signature !== signature || !saved.requestId)
      saved = { signature, requestId: crypto.randomUUID() };
    editor.retry = saved;
    try {
      sessionStorage.setItem(key, JSON.stringify(saved));
    } catch {
      /* 同上。 */
    }
    return { key, requestId: saved.requestId };
  }

  function forget(key, requestId) {
    try {
      const stored = JSON.parse(sessionStorage.getItem(key));
      if (stored?.requestId === requestId) sessionStorage.removeItem(key);
    } catch {
      /* 会话存储可能已清空。 */
    }
  }

  form.onsubmit = async (event) => {
    event.preventDefault();
    const editor = editing;
    if (!editor || editor.pending || el("case-api-submit").disabled) return;
    const { state, item } = editor;
    const build = buildField.value.trim();
    if (!build) {
      error("请填写本次运行的构建版本。");
      return;
    }
    const members = [
      item.id,
      ...state.items
        .filter((candidate) => editor.selected.has(candidate.id))
        .map((candidate) => candidate.id),
    ];
    const cases = members.map((caseId) => ({
      caseId,
      expectedPreviousId: previous(editor, caseId)?.id ?? null,
    }));
    const group = cases.length > 1;
    const payload = {
      runId: state.runId,
      caseHash: state.hash,
      environmentId: envField.value,
      ...(editor.browser && { accountId: accountField.value }),
      build,
      ...(group ? { cases } : cases[0]),
    };
    const { key, requestId } = requestIdFor(editor, payload);
    clearAlert();
    editor.pending = true;
    el("case-api-cancel").textContent = "关闭";
    el("case-api-status").textContent = editor.browser
      ? "正在使用所选账号核对网页…"
      : "正在执行已复核的 API 断言…";
    reflect(editor);
    const environment = editor.environments.find((env) => env.id === payload.environmentId);
    const account =
      editor.browser &&
      environment.accounts.find((candidate) => candidate.id === payload.accountId);
    const stopTracking = track(
      state,
      members.map((caseId) => ({
        caseId,
        environmentId: payload.environmentId,
        environment: environment.name,
        ...(account && { source: "browser", accountId: account.id, accountName: account.name }),
        build,
        waiting: true,
      })),
    );
    try {
      const route = editor.browser ? "/browser" : group ? "/regression" : "/run";
      const data = await request(state.path + route, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, requestId }),
      });
      if (!current(state)) return;
      if (editing !== editor) {
        void load(state);
        return;
      }
      accept(state, data);
      forget(key, requestId);
      close();
    } catch (err) {
      if (editing !== editor) return;
      error(err.message);
      if (err.status === 410) {
        forget(key, requestId);
        editor.retry = null;
      }
      if (err.status === 409 || err.status === 410) {
        await load(state);
        if (editing !== editor) return;
        // 同一次已受理的回归可能已完成部分成员，重放须沿用提交时的全部前次记录。
        if (state.data && err.code !== "API_REQUEST_IN_PROGRESS") {
          editor.records = state.data.records.filter((row) => row.source === editor.source);
          drawRelated(editor);
        }
        if (state.data?.readOnlyReason || state.error)
          error(err.message + " " + (state.data?.readOnlyReason || state.error));
      }
    } finally {
      stopTracking();
      if (editing === editor) {
        editor.pending = false;
        el("case-api-cancel").textContent = "取消";
        el("case-api-status").textContent = "";
        reflect(editor);
      }
    }
  };
  envField.addEventListener("change", () => chooseEnvironment());
  accountField.addEventListener("change", () => {
    if (!editing) return;
    clearAlert();
    reflect(editing);
  });
  el("case-api-cancel").onclick = close;
  dialog.addEventListener("cancel", () => {
    editing = null;
  });
  return {
    open,
    close,
    refresh(state) {
      if (editing?.state === state) reflect(editing);
    },
  };
}
