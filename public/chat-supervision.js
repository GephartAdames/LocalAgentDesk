const phases = {
  reviewing: "审核中",
  approved: "已同意",
  revise: "要求修订",
  blocked: "已阻止",
  error: "审核失败",
};
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function bindChatSupervision() {
  const panes = document.getElementById("chat-panes");
  const panel = document.getElementById("chat-supervisor");
  const list = document.getElementById("chat-supervision-events");
  const status = document.getElementById("chat-supervision-status");
  let selected = null;
  let feed;

  function showStatus(text) {
    status.textContent = text;
    status.hidden = !text;
  }

  // 只更新变化的记录，保留流式读到一半的文字选择和滚动位置。
  function renderEvents(events) {
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    const rows = new Map([...list.children].map((row) => [row.dataset.seq, row]));
    let latest = -1;
    for (const event of events) {
      if (
        !event ||
        !Number.isSafeInteger(event.seq) ||
        event.seq <= latest ||
        !Number.isFinite(event.at) ||
        !Object.hasOwn(phases, event.phase) ||
        typeof event.text !== "string" ||
        typeof event.toolName !== "string"
      )
        continue;
      latest = event.seq;
      const key = String(event.seq);
      let row = rows.get(key);
      if (!row) {
        row = document.createElement("li");
        row.dataset.seq = key;
        const header = document.createElement("div");
        header.className = "chat-review-heading";
        header.append(
          document.createElement("strong"),
          document.createElement("span"),
          document.createElement("time"),
        );
        row.append(header, document.createElement("p"));
        list.append(row);
      }
      rows.delete(key);
      const [name, outcome, time] = row.firstElementChild.children;
      const detail = row.lastElementChild;
      if (name.textContent !== event.toolName) name.textContent = event.toolName;
      if (row.dataset.phase !== event.phase) {
        row.dataset.phase = event.phase;
        outcome.textContent = phases[event.phase];
      }
      const timestamp = new Date(event.at);
      if (Number.isFinite(timestamp.getTime())) {
        time.dateTime = timestamp.toISOString();
        time.textContent = clock.format(timestamp);
      }
      if (detail.textContent !== event.text) detail.textContent = event.text;
      detail.hidden = !event.text;
    }
    for (const row of rows.values()) row.remove();
    if (follow) list.scrollTop = list.scrollHeight;
    showStatus(list.children.length ? "" : "等待本会话的审核记录。");
  }

  return function selectSupervisedSession(id) {
    if (id === selected) return;
    selected = id;
    feed?.close();
    feed = undefined;
    list.replaceChildren();
    panel.hidden = !id;
    panes.classList.toggle("supervised", Boolean(id));
    document.getElementById("chat-executor-label").hidden = !id;
    if (!id) return;
    showStatus("正在读取审核记录…");
    const source = new EventSource(
      "/api/chat-supervision/events?sessionId=" + encodeURIComponent(id),
    );
    feed = source;
    source.addEventListener("snapshot", (frame) => {
      // 关闭连接不会撤回已经排入事件队列的旧帧；会话和订阅都要匹配。
      if (feed !== source || selected !== id) return;
      try {
        const view = JSON.parse(frame.data);
        if (view.sessionId !== id) return;
        if (!Array.isArray(view.events)) throw new Error();
        renderEvents(view.events);
      } catch {
        showStatus("审核记录暂时无法读取，正在等待同步。");
      }
    });
    source.onerror = () => {
      if (feed === source) showStatus("审核记录连接中断，正在重连…");
    };
  };
}
