import { bindCaseExecution } from "./qa-case-execution.js";
import { bindQaComposer, describeFile } from "./qa-loop-composer.js";

(() => {
  "use strict";
  const el = (id) => document.getElementById(id);
  const terminal = (status) => ["passed", "reviewed", "blocked"].includes(status);
  const statuses = {
    running: "运行中",
    passed: "验证通过",
    reviewed: "用例已复核",
    blocked: "需处理",
    open: "待修复",
    closed: "已关闭",
  };
  const executorName = run => !run || run.executorRuntime === "langgraph" ? "LocalAgent" : "旧版执行器";
  // 只格式化工作台自己的标签，模型回复、系统实录和用户文本按原文展示。
  const roleLabel = (label, run) => label?.replace("{executor}", executorName(run));
  const stages = {
    task_routing: "确认任务目标",
    task_checkpoint: "{executor} 提交阶段成果",
    task_guidance: "Codex 中途指导",
    task_execution: "{executor} 执行任务",
    task_run: "运行脚本",
    task_review: "Codex 审核产物",
    task_revision: "{executor} 按意见修订",
    design_outline: "拟定测试草案",
    direction_review: "Codex 指导设计方向",
    design: "设计用例",
    plan_review: "审核用例",
    baseline: "执行基线",
    triage: "判定缺陷",
    repair: "修复代码",
    verify: "复验",
    final_review: "最终审核",
    finished: "已结束",
  };
  const timeFormat = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const lanes = ["codex", "executor", "system"];
  const sessionIdentity = event => !event.streamId && /^\[会话\] (.+?) · (.+?) · (.+)$/.exec(event.text.trim());
  const seenChunks = new Map();
  let currentReviewText;
  let listEpoch = 0;
  let scope = 0;
  let source = null;
  let monitoredRun = null;
  let phaseEvent = null;
  const laneFacts = new Map();
  let waitTimer;
  let selected = "";
  let lastSeq = -1;
  let reported = "";
  let following = true;

  function node(tag, text, className) {
    const item = document.createElement(tag);
    if (text != null) item.textContent = String(text);
    if (className) item.className = className;
    return item;
  }
  function message(id, text) {
    el(id).textContent = text;
    el(id).hidden = !text;
  }
  async function request(path, options = {}) {
    const res = await fetch("/api/qa-loops" + path, {
      cache: "no-store",
      ...options,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || res.status === 202)
      throw Object.assign(new Error(
        data?.error?.message ||
          data?.error || data?.message || (res.status === 202 && "仍在执行，请稍后重试同一次运行。") ||
          "读取失败（HTTP " + res.status + "）",
      ), { status: res.status, code: data?.code });
    if (!data) throw new Error("服务返回了无法读取的内容。");
    return data;
  }
  const caseExecution = bindCaseExecution({ el, node, request });
  function taskKind(run) {
    // 旧记录按它当时保存的报告格式回放。新任务的交付类型由运行控制器决定。
    return run.taskKind || (Array.isArray(run.designCases) || run.mode === "requirements" ? "test_cases" : "legacy_repair");
  }
  function statusLabel(run) {
    if (run.taskKind === "general" && run.status === "reviewed") return "交付已复核";
    return statuses[run.status] || run.status;
  }
  const titleSegments = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
  function historyOption(run) {
    const letters = Array.from(titleSegments.segment(run.title), part => part.segment);
    const name = letters.length > 24 ? letters.slice(0, 24).join("") + "…" : run.title;
    const status = statusLabel(run);
    const option = new Option(name + " · " + status, run.id);
    option.title = run.title;
    option.setAttribute("aria-label", run.title + " · " + status);
    return option;
  }
  async function history() {
    const epoch = ++listEpoch;
    try {
      const data = await request("");
      if (epoch !== listEpoch) return;
      el("runs").replaceChildren(
        new Option("选择任务", ""),
        ...data.runs.map(historyOption),
      );
      el("runs").value = selected;
      message("list-error", "");
    } catch (err) {
      if (epoch === listEpoch)
        message("list-error", "任务列表读取失败：" + err.message);
    }
  }
  function streamStatus(label, state) {
    el("stream-status").textContent = label;
    el("signal").dataset.state = state;
  }
  function disconnect() {
    source?.close();
    source = null;
    clearInterval(waitTimer);
    waitTimer = undefined;
  }
  function scrollToTail(lane) {
    const port = el(lane + "-port");
    if (port && following) port.scrollTop = port.scrollHeight;
  }
  function foldRaw(raw, label) {
    const details = node("details", null, "raw-event");
    const summary = node("summary", label);
    details.append(summary);
    raw.replaceWith(details);
    details.append(raw);
    return details;
  }
  function renderReview(raw, decision, reason) {
    const names = {
      guide: "设计指导",
      approve: "通过",
      revise: "需修订",
      block: "暂停",
      product_defect: "确认产品缺陷",
      test_defect: "测试用例有误",
      environment: "环境异常",
      unclear: "待澄清",
    };
    const content = node("div", null, "review-verdict");
    content.append(
      node("strong", names[decision] || decision),
      node("p", reason),
    );
    if (raw) {
      try {
        const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(
          raw.textContent.trim(),
        );
        const result = JSON.parse(fenced?.[1] ?? raw.textContent);
        // 只有控制器验证的结论与本轮公开 JSON 完全相符时才收起原文。
        const explanation = decision === "guide" ? result.guidance : result.reason;
        if (result.decision === decision && explanation?.trim() === reason)
          foldRaw(raw, decision === "guide" ? "指导原文" : "审核原文");
      } catch {
        /* 非结构化公开文字按原序保留。 */
      }
    }
    return content;
  }
  function renderEvent(event, guidance) {
    if (!lanes.includes(event.lane)) return;
    if (event.lane === "system") {
      phaseEvent = event;
    } else {
      const facts = laneFacts.get(event.lane) || { publicSeq: 0 };
      if (event.activity) facts.activity = event;
      else if (!sessionIdentity(event) && event.text.trim()) facts.publicSeq = event.seq;
      laneFacts.set(event.lane, facts);
    }
    const streamKey =
      event.streamId && JSON.stringify([event.lane, event.streamId]);
    const output = el(event.lane + "-output");
    const commandStream = event.lane === "executor" && /^command-r\d+-(stdout|stderr)$/.exec(event.streamId || "");
    const prior = streamKey && seenChunks.get(streamKey);
    // 命令输出和错误可能交错，只拼接相邻的同一通道，保留实际写出顺序。
    if (prior && (!commandStream || prior.closest(".event") === output.lastElementChild)) {
      prior.append(document.createTextNode(event.text));
    } else {
      const row = node("div", null, event.activity ? "event event-activity" : "event");
      row.dataset.seq = String(event.seq);
      const time = node("time", timeFormat.format(event.at));
      time.dateTime = new Date(event.at).toISOString();
      let text = node("pre");
      const identity = sessionIdentity(event);
      const verdict =
        !streamKey &&
        event.lane === "codex" &&
        /^审核结论 · (\w+) · ([\s\S]+)$/.exec(event.text.trim());
      if (event.activity) {
        text.textContent = event.text;
      } else if (streamKey) {
        seenChunks.set(streamKey, text);
        if (event.lane === "codex") currentReviewText = text;
        text.textContent = event.text;
        if (commandStream) {
          const group = node("div", null, "command-stream");
          group.append(node("small", commandStream[1] === "stderr" ? "标准错误" : "标准输出"), text);
          text = group;
        }
      } else if (identity) {
        if (event.lane === "codex") currentReviewText = null;
        text.textContent = event.text.trim();
        const box = node("details", null, "raw-event");
        const session = node(
          "summary",
          identity[1] + " · 会话 …" + identity[2].slice(-6),
        );
        session.title = event.text.trim();
        box.append(session, text);
        text = box;
      } else if (event.lane === "codex" && guidance && event.text.trimEnd() === "设计指导 · " + guidance) {
        text = renderReview(currentReviewText, "guide", guidance);
        currentReviewText = null;
      } else if (verdict) {
        text = renderReview(currentReviewText, verdict[1], verdict[2]);
        currentReviewText = null;
      } else if (
        event.text.includes("@@") ||
        event.text.startsWith("--- ") ||
        event.text.startsWith("[修复候选 · ")
      ) {
        for (const line of event.text.match(/[^\n]*\n|[^\n]+$/g) || []) {
          const style = line.startsWith("+")
            ? "diff-add"
            : line.startsWith("-")
              ? "diff-remove"
              : "";
          text.append(node("span", line, style));
        }
      } else {
        text.textContent = event.text;
        if (event.lane === "codex" && /^(\s*\{|\s*```)/.test(event.text))
          currentReviewText = text;
      }
      row.append(time, text);
      output.append(row);
    }
    const empty = el(event.lane + "-empty");
    if (empty && !monitoredRun) empty.hidden = true;
    scrollToTail(event.lane);
  }
  function table(headers, rows) {
    const wrap = node("div", null, "table-wrap");
    const t = node("table");
    const header = t.createTHead().insertRow();
    for (const title of headers) header.append(node("th", title));
    const body = t.createTBody();
    for (const values of rows) {
      const line = body.insertRow();
      for (const value of values)
        line.append(node("td", value == null ? "—" : value));
    }
    wrap.append(t);
    return wrap;
  }
  function renderReport(run, kind) {
    const { document: file, requirement, cases, designCases = [], bugs, evidence, attempts, error } = run;
    const signature = JSON.stringify([
      kind, run.status, run.mode, run.instruction, run.deliverable, run.taskExecution,
      file, requirement, cases, designCases, bugs, evidence, attempts, error,
    ]);
    if (signature === reported) return;
    reported = signature;
    el("requirement").textContent = file
      ? [run.instruction, describeFile(file)].filter(Boolean).join("\n\n")
      : requirement;
    message("run-error", error || "");
    const design = kind === "test_cases";
    const repair = kind === "legacy_repair";
    if (!design) caseExecution.clear();
    el("execution-results").hidden = !repair;
    el("design-results").hidden = !design;
    el("cases").hidden = !repair;
    const delivered = kind === "general" && run.status === "reviewed" && typeof run.deliverable === "string";
    message("deliverable", delivered ? run.deliverable : "");
    const actual = kind === "general" && run.taskExecution;
    const execution = el("actual-execution");
    execution.hidden = !actual;
    if (actual) {
      execution.querySelector("summary").textContent = "脚本运行 · r" + actual.revision + " · 退出码 " + actual.exitCode;
      const transcript = el("execution-transcript");
      transcript.replaceChildren(node("pre", actual.command));
      for (const [label, output] of [["标准输出", actual.stdout], ["标准错误", actual.stderr]]) {
        if (output) transcript.append(node("strong", label), node("pre", output));
      }
    }
    if (!design && !repair) {
      el("report-title").textContent = delivered ? "最终交付" : "任务记录";
      const emptyOutput = delivered && run.deliverable === "" && actual && actual.exitCode === 0 && actual.stdout === "";
      el("counts").textContent = emptyOutput ? "标准输出为空" : "";
      el("requirement-summary").textContent = "本轮任务";
      return;
    }
    el("report-title").textContent = design ? "测试用例" : "执行证据";
    el("requirement-summary").textContent = design ? "本轮需求" : "本轮需求与设计用例";
    if (design) {
      el("counts").textContent = designCases.length + " 个用例 · 测试未执行";
      el("design-results").replaceChildren(...designCases.map(designCase));
      caseExecution.attach(run);
      return;
    }
    el("counts").textContent =
      cases.length +
      " 个用例 · " +
      bugs.length +
      " 个 Bug · 修复 " +
      attempts +
      " 次";
    el("cases").replaceChildren(
      cases.length
        ? table(
            ["用例", "输入", "预期结果", "规则依据"],
            cases.map((c) => [c.id, c.input, c.expected, c.rule]),
          )
        : node("p", "尚无用例", "report-empty"),
    );
    el("bugs").replaceChildren();
    if (!bugs.length)
      el("bugs").append(node("p", "尚无已记录的 Bug", "report-empty"));
    for (const bug of bugs) {
      const row = node("div", null, "bug");
      const status = node(
        "span",
        statuses[bug.status] || bug.status,
        "bug-state",
      );
      status.dataset.state = bug.status;
      row.append(
        status,
        node("strong", bug.title),
        node("small", bug.id + " · " + bug.caseId),
      );
      el("bugs").append(row);
    }
    el("evidence-list").replaceChildren();
    if (!evidence?.length)
      el("evidence-list").append(node("p", "尚无执行结果", "report-empty"));
    for (const sample of evidence || []) {
      const head = node("h4", sample.label);
      const results = table(
        ["用例", "输入", "预期", "实际", "结果"],
        sample.results.map((c) => [
          c.id,
          c.input,
          c.expected,
          c.actual,
          c.passed ? "通过" : "失败",
        ]),
      );
      el("evidence-list").append(head, results);
    }
  }
  function designCase(item) {
    const card = node("article", null, "design-case");
    card.append(node("small", item.id), node("h3", item.title));
    const fields = node("dl");
    if (item.preconditions)
      fields.append(node("dt", "前置条件"), node("dd", item.preconditions));
    const steps = node("ol");
    steps.append(...item.steps.map(step => node("li", step)));
    const list = node("dd");
    list.append(steps);
    fields.append(node("dt", "操作步骤"), list, node("dt", "预期结果"), node("dd", item.expected),
      node("dt", "需求依据 · " + item.ruleIds.map(id => "[" + id + "]").join(" ")), node("dd", item.rule));
    card.append(fields);
    return card;
  }
  function describeLanes(kind, guided, run) {
    el("executor-title").textContent = executorName(run) + " 执行";
    el("executor-port").setAttribute("aria-label",executorName(run) + " 执行输出");
    const general = kind === "pending" || kind === "general";
    const supervision = general || guided;
    const reviewLabel = supervision ? "指导与审核输出" : "审核输出";
    el("review-title").textContent = supervision ? "Codex 监督" : "Codex 审核";
    el("review-output-label").textContent = reviewLabel;
    el("codex-port").setAttribute("aria-label", "Codex " + reviewLabel);
    if (general) {
      el("review-scope").textContent = "执行指导与结果审核";
      el("executor-scope").textContent = "任务执行与修订";
      el("executor-output-label").textContent = "执行输出";
    } else if (kind === "test_cases") {
      el("review-scope").textContent = guided ? "设计方向与用例终审" : "需求覆盖与用例复核";
      el("executor-scope").textContent = guided ? "草案、用例与修订" : "场景与用例设计";
      el("executor-output-label").textContent = "设计输出";
    } else {
      el("review-scope").textContent = "用例复核与缺陷判定";
      el("executor-scope").textContent = "用例设计与代码修复";
      el("executor-output-label").textContent = "代码与终端";
    }
  }
  const stageProgress = {
    task_routing: { active: "executor", executor: "正在确认任务目标。", codex: "等待执行产物。" },
    task_checkpoint: { active: "executor", executor: "等待 {executor} 提交阶段成果。", codex: "等待阶段成果。" },
    task_guidance: { active: "codex", executor: "等待 Codex 指导。", codex: "正在审核当前进展。" },
    task_execution: { active: "executor", executor: "等待 {executor} 返回执行输出。", codex: "等待执行产物。" },
    task_revision: { active: "executor", executor: "等待 {executor} 返回修订。", codex: "审核意见已交给 {executor}。" },
    task_run: { executor: "正在运行脚本。", codex: "等待运行结果。" },
    task_review: { active: "codex", executor: "本版产物已送审。", codex: "等待 Codex 返回审核意见。" },
    design_outline: { active: "executor", executor: "等待 {executor} 返回测试草案。", codex: "等待 {executor} 提交草案后指导设计方向。" },
    direction_review: { active: "codex", executor: "草案已送审，等待 Codex 指导。", codex: "等待 Codex 给出设计指导。" },
    guidedDesign: { active: "executor", executor: "等待 {executor} 按指导返回用例。", codex: "设计指导已交给 {executor}。" },
    guidedReview: { active: "codex", executor: "本版用例已提交终审。", codex: "等待 Codex 返回终审意见。" },
    design: { active: "executor", executor: "等待 {executor} 返回首段设计输出。", codex: "等待 {executor} 提交用例后开始审核。" },
    plan_review: { active: "codex", executor: "本版用例已提交审核。", codex: "等待 Codex 返回首段审核输出。" },
  };
  function showLaneProgress() {
    const run = monitoredRun;
    if (!run) return;
    const finished = terminal(run.status);
    // 旧记录只显示已发生的阶段；重试、会话受理和公开正文分别由对应事件确认。
    let progress = stageProgress[run.stage];
    let stage = roleLabel(stages[run.stage], run);
    if (run.guidance && run.stage === "design") {
      progress = stageProgress.guidedDesign;
      stage = "按指导编写用例";
    } else if (run.guidance && run.stage === "plan_review") {
      progress = stageProgress.guidedReview;
      stage = "Codex 终审用例";
    }
    const reading = !finished && run.document && phaseEvent?.seq === 1 &&
      ["task_routing", "design_outline", "design"].includes(run.stage);
    const label = reading ? "读取文档" : stage || run.stage;
    if (el("stage").textContent !== label) el("stage").textContent = label;
    const since = phaseEvent?.seq ?? -1;
    let waiting = false;
    for (const lane of ["executor", "codex"]) {
      const hint = el(lane + "-empty");
      const facts = laneFacts.get(lane);
      let status = roleLabel(progress?.[lane], run) || "";
      if (finished) {
        status = facts?.publicSeq
          ? (run.status === "blocked" ? "本次运行已停止" : "本次输出已结束")
          : (lane === "codex" ? "本轮未收到审核输出" :
            taskKind(run) === "test_cases" ? "本轮未收到设计输出" : "本轮未收到执行输出");
      } else if (reading && lane === "executor") {
        status = "原件已保存，正在读取文档。";
      } else if (progress?.active === lane) {
        const hasText = Boolean(facts?.publicSeq && facts.publicSeq > since);
        const activity = facts?.activity;
        const freshActivity = activity && activity.seq > since && activity.seq > (facts.publicSeq || 0);
        if (freshActivity) status = activity.text.trim();
        if (!hasText) {
          waiting = true;
          const seconds = Math.max(0, Math.floor((Date.now() - (phaseEvent?.at ?? run.createdAt)) / 1000));
          status += (run.stage === "task_routing" ? " 已等待 " : " 等待首段 ") + seconds + " 秒";
        } else if (!freshActivity) {
          status = "正在接收公开输出";
        }
      }
      hint.hidden = !status;
      if (hint.textContent !== status) hint.textContent = status;
    }
    // 计时来自当前阶段的服务器时间，仅更新栏头；没有新事实时不生成模型文字。
    if (waiting && !waitTimer) waitTimer = setInterval(showLaneProgress, 1000);
    else if (!waiting && waitTimer) {
      clearInterval(waitTimer);
      waitTimer = undefined;
    }
  }
  function render(run) {
    if (!selected || run.id !== selected) return;
    const events = run.events;
    const newest = events.length ? events[events.length - 1].seq : -1;
    if (newest < lastSeq) return;
    el("title").textContent = run.title;
    el("title").title = run.title;
    const kind = taskKind(run);
    monitoredRun = kind === "legacy_repair" ? null : run;
    describeLanes(kind, run.stage === "design_outline" || run.stage === "direction_review" || Boolean(run.guidance), run);
    el("status").textContent = statusLabel(run);
    el("status").dataset.state = run.status;
    el("stage").textContent = roleLabel(stages[run.stage], run) || run.stage;
    for (const event of events) {
      if (event.seq <= lastSeq) continue;
      renderEvent(event, run.guidance);
      lastSeq = event.seq;
    }
    el("report").hidden = false;
    el("follow").hidden = terminal(run.status);
    el("follow").disabled = false;
    if (monitoredRun) showLaneProgress();
    else if (terminal(run.status)) {
      el("codex-empty").textContent = "本轮未收到审核输出";
      el("executor-empty").textContent = "本轮未收到执行输出";
    }
    renderReport(run, kind);
  }
  function listen(runId, epoch) {
    const feed = new EventSource(
      "/api/qa-loops/" + encodeURIComponent(runId) + "/events?stream=delta",
    );
    source = feed;
    let hasSnapshot = false;
    const current = () => epoch === scope && source === feed;
    feed.onopen = () => {
      hasSnapshot = false;
      if (current()) streamStatus("直播已连接", "connected");
    };
    feed.onerror = () => {
      if (!current()) return;
      streamStatus(
        feed.readyState === EventSource.CLOSED
          ? "直播已断开"
          : "正在重连，保留已收到的输出",
        "retry",
      );
      if (feed.readyState === EventSource.CLOSED) el("retry").hidden = false;
    };
    function recoverGap() {
      if (!current()) return;
      feed.close();
      streamStatus("正在补齐直播记录", "retry");
      // 新订阅的首帧是持久快照，保留旧 DOM 和滚动位置，切换运行则作废此次重连。
      setTimeout(() => { if (current()) listen(runId, epoch); }, 250);
    }
    feed.addEventListener("delta", (frame) => {
      if (!current()) return;
      try {
        const value = JSON.parse(frame.data);
        if (value.id !== runId) return;
        const event = value.event;
        if (!Number.isSafeInteger(event?.seq) || typeof event.text !== "string" ||
            !Number.isFinite(event.at) || !["codex", "executor"].includes(event.lane)) {
          recoverGap();
          return;
        }
        if (event.seq <= lastSeq) return;
        if (!hasSnapshot || event.seq !== Math.max(1, lastSeq + 1)) {
          recoverGap();
          return;
        }
        renderEvent(event, monitoredRun?.guidance);
        lastSeq = event.seq;
        showLaneProgress();
      } catch {
        recoverGap();
      }
    });
    feed.addEventListener("snapshot", (event) => {
      if (!current()) return;
      try {
        const run = JSON.parse(event.data);
        if (run.id !== runId) return;
        const tail = run.events.at(-1)?.seq ?? -1;
        if (tail < lastSeq) return;
        render(run);
        hasSnapshot = true;
        message("detail-error", "");
        if (terminal(run.status)) {
          disconnect();
          streamStatus("直播已结束", "ended");
          void history();
        }
      } catch {
        message("detail-error", "直播数据格式异常，已保留上次显示。");
      }
    });
  }
  async function select() {
    const epoch = ++scope;
    caseExecution.clear();
    disconnect();
    monitoredRun = null;
    phaseEvent = null;
    laneFacts.clear();
    currentReviewText = null;
    seenChunks.clear();
    lastSeq = -1;
    reported = "";
    el("actual-execution").open = false;
    try {
      selected = decodeURIComponent(location.hash.slice(1));
    } catch {
      selected = "";
    }
    el("runs").value = selected;
    lanes.forEach((lane) => el(lane + "-output").replaceChildren());
    for (const lane of ["codex", "executor"]) el(lane + "-empty").hidden = false;
    el("report").hidden = true;
    message("run-error", "");
    following = true;
    el("follow").disabled = true;
    el("follow").hidden = false;
    el("codex-empty").textContent = "等待审核输出";
    el("executor-empty").textContent = "等待执行输出";
    el("follow").textContent = "暂停跟随";
    el("follow").setAttribute("aria-pressed", "true");
    el("status").dataset.state = "";
    el("retry").hidden = true;
    message("detail-error", "");
    el("title").removeAttribute("title");
    el("title").textContent = selected ? "正在读取任务" : "任务监管";
    el("status").textContent = selected ? "读取中" : "等待任务";
    el("stage").textContent = selected ? "正在读取阶段" : "等待任务";
    describeLanes("pending");
    streamStatus(selected ? "正在读取运行记录" : "等待开启直播", "idle");
    if (!selected) return;
    try {
      const run = await request("/" + encodeURIComponent(selected));
      if (epoch !== scope) return;
      if (run.id !== selected) throw new Error("服务返回了其他任务。");
      render(run);
      if (terminal(run.status)) streamStatus("直播已结束", "ended");
      else {
        streamStatus("连接直播中", "idle");
        listen(selected, epoch);
      }
    } catch (err) {
      if (epoch !== scope) return;
      el("status").textContent = "读取失败";
      el("title").removeAttribute("title");
      el("title").textContent = "任务读取失败";
      streamStatus("直播未连接", "retry");
      message("detail-error", err.message);
      el("retry").hidden = false;
    }
  }
  function navigate(id) {
    location.hash = encodeURIComponent(id);
  }
  el("runs").onchange = () => navigate(el("runs").value);
  el("retry").onclick = select;
  el("reload").onclick = history;
  el("follow").onclick = () => {
    following = !following;
    el("follow").textContent = following ? "暂停跟随" : "恢复跟随";
    el("follow").setAttribute("aria-pressed", String(following));
    if (following) {
      scrollToTail("executor");
      scrollToTail("codex");
    }
  };
  bindQaComposer({el, message, request, history, navigate, getScope: () => scope});
  window.addEventListener("hashchange", select);
  window.addEventListener("pagehide", disconnect);
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) {
      void history();
      void select();
    }
  });
  void history();
  void select();
})();
