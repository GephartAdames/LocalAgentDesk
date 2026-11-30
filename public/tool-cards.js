export function contentText(content) {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (Array.isArray(content))
    return content
      .map((block) => block?.text ?? block?.content?.text ?? JSON.stringify(block, null, 2))
      .join("\n");
  return JSON.stringify(content, null, 2);
}

const statusLabels = { completed: "已完成", failed: "失败", interrupted: "已中断", pending: "等待中", in_progress: "执行中" };
const fileFields = { file_path: "文件", content: "写入内容", old_string: "原文", new_string: "替换为" };

function inputObject(value) {
  if (typeof value === "string" && value.trimStart().startsWith("{")) {
    try { value = JSON.parse(value); } catch { return null; } // 参数流有时还没收完。
  }
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function liveFields(tool) {
  const fields = [];
  const input = inputObject(tool.rawInput);
  const kind = tool.kind || tool.title;
  const known = kind === "Bash" ? { command: "命令", description: "说明" }
    : ["Read", "Write", "Edit"].includes(kind) ? fileFields : null;

  if (input && known) {
    const other = { ...input };
    for (const [key, label] of Object.entries(known)) {
      if (!Object.hasOwn(input, key)) continue;
      delete other[key];
      fields.push([key, label, contentText(input[key])]);
    }
    if (kind === "Edit" && typeof input.file_path === "string" && input.file_path.startsWith("localagent-draft://") &&
        Array.isArray(input.edits) && input.edits.length && input.edits.every(edit => edit &&
          typeof edit.old_string === "string" && typeof edit.new_string === "string" &&
          Object.keys(edit).every(key => key === "old_string" || key === "new_string"))) {
      const diff = input.edits.map(edit =>
        edit.old_string.split("\n").map(line => "- " + line).concat(
          edit.new_string.split("\n").map(line => "+ " + line)).join("\n")).join("\n\n");
      fields.push(["edits", `本次改动（${input.edits.length} 处）`, diff]);
      delete other.edits;
    }
    if (Object.keys(other).length) fields.push(["input", "其他参数", contentText(other)]);
  } else if (tool.rawInput != null) {
    fields.push(["input", "参数", contentText(input ?? tool.rawInput)]);
  }

  const output = contentText(tool.content);
  // 无结果时旧快照也会回填 inputText。终态遇到同值保留原记录，以涵盖真实的工具回显。
  const inputEcho = tool.content === tool.rawInput || (input && output.trimStart().startsWith("{") &&
    JSON.stringify(inputObject(output)) === JSON.stringify(input));
  const finished = ["completed", "failed", "interrupted"].includes(tool.status);
  if (output && (!inputEcho || finished)) {
    const label = inputEcho ? "记录（同输入）"
      : tool.status === "interrupted" ? "中断说明" : tool.status === "failed" ? "错误" : tool.status === "completed" ? "输出" : "运行反馈";
    fields.push(["output", label, output]);
  }
  return fields;
}

function element(tag, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  return node;
}

function updateText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function updateFields(body, fields) {
  const previous = new Map([...body.children].map(node => [node.dataset.field, node]));
  fields.forEach(([key, label, text], index) => {
    let section = previous.get(key);
    if (!section) {
      section = element("div", "tool-field");
      section.dataset.field = key;
      section.append(element("div", "tool-field-label"), element("pre"));
    }
    if (body.children[index] !== section) body.insertBefore(section, body.children[index] ?? null);
    previous.delete(key);
    updateText(section.firstElementChild, label);
    const pre = section.lastElementChild;
    if (pre.textContent === text) return;
    const follow = key === "output" && pre.clientHeight > 0 && pre.textContent &&
      pre.scrollHeight - pre.scrollTop - pre.clientHeight < 8 && text.startsWith(pre.textContent);
    pre.textContent = text;
    if (follow) pre.scrollTop = pre.scrollHeight;
  });
  for (const node of previous.values()) node.remove();
}

export function renderToolCards(container, tools, live) {
  // 同一个调用复用 DOM，以免流式更新重置用户打开的卡片、键盘焦点和输出滚动位置。
  const prior = new Map([...container.children].map(row => [row.dataset.toolId, row]));
  tools.forEach((tool, index) => {
    const id = String(tool.toolCallId);
    let card = prior.get(id);
    if (!card || !card.matches("details[data-tool-id]")) {
      card = element("details", "tool-card");
      card.dataset.toolId = id;
      card.open = live && index === tools.length - 1;
      const summary = element("summary");
      summary.append(element("span", "status-dot"), element("span", "tool-title"), element("span", "tool-status"));
      card.append(summary, live ? element("div", "tool-fields") : element("pre"));
    }
    if (container.children[index] !== card) container.insertBefore(card, container.children[index] ?? null);
    prior.delete(id);
    const [dot, title, status] = card.firstElementChild.children;
    card.dataset.status = tool.status || "";
    const tone = tool.status === "completed" ? "ready" : tool.status === "failed" ? "error" : tool.status === "interrupted" ? "" : "running";
    dot.className = "status-dot " + tone;
    updateText(title, tool.title || tool.kind || "工具调用");
    updateText(status, Object.hasOwn(statusLabels, tool.status) ? statusLabels[tool.status] : tool.status || "");
    if (live) updateFields(card.lastElementChild, liveFields(tool));
    else updateText(card.lastElementChild, contentText(tool.content || tool.rawInput || tool));
  });
  for (const node of prior.values()) node.remove();
}
