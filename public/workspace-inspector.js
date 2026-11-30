const statuses = {
  M: "修改",
  A: "新增",
  D: "删除",
  T: "类型变化",
  R: "重命名",
  C: "复制",
  U: "冲突",
};
const conflicted = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, onClick, className = "secondary-button") {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function sections(file) {
  if (file.index === "?" && file.worktree === "?")
    return [["untracked", "未跟踪"]];
  if (conflicted.has(file.index + file.worktree))
    return [["unstaged", "合并冲突"]];
  const changes = [];
  if (file.index !== " ")
    changes.push([
      "staged",
      "已暂存 · " + (statuses[file.index] || file.index),
    ]);
  if (file.worktree !== " ")
    changes.push([
      "unstaged",
      "未暂存 · " + (statuses[file.worktree] || file.worktree),
    ]);
  return changes;
}

export function bindWorkspaceInspector({ getContext, api, toast }) {
  const dialog = el("dialog", "dialog workspace-inspector");
  dialog.setAttribute("aria-labelledby", "workspace-inspector-title");
  const heading = el("h2", "", "工作区差异");
  heading.id = "workspace-inspector-title";
  const location = el("p", "inspector-location");
  const headingBox = el("div");
  headingBox.append(heading, location);
  const close = button("关闭", () => dialog.close(), "text-button");
  const header = el("header", "dialog-header");
  header.append(headingBox, close);
  const status = el("p", "inspector-status");
  status.setAttribute("role", "status");
  const tools = el("div", "inspector-tools");
  tools.append(
    status,
    button("刷新", () => void refresh()),
  );
  const list = el("div", "inspector-list");
  list.setAttribute("aria-label", "变更文件");
  const patch = el("pre", "inspector-patch");
  patch.tabIndex = 0;
  patch.setAttribute("aria-label", "文件差异");
  const panel = el("div", "inspector-content");
  panel.append(list, patch);
  dialog.append(header, tools, panel);
  document.body.append(dialog);

  let binding;
  let revision = 0;
  let selected = null;
  function sameContext() {
    const current = getContext();
    return (
      binding &&
      current.sessionId === binding.sessionId &&
      current.cwd === binding.cwd &&
      (!binding.folderPath ||
        binding.folderPath === current.cwd ||
        current.projects?.some(
          (project) => project.path === binding.folderPath,
        ))
    );
  }
  function relevant(epoch) {
    return dialog.open && sameContext() && epoch === revision;
  }

  async function showPatch(control, path, section) {
    const epoch = ++revision;
    selected?.removeAttribute("aria-pressed");
    selected = control;
    selected.setAttribute("aria-pressed", "true");
    patch.textContent = "正在读取文件差异…";
    try {
      const data = await api("/api/workspace/diff", {
        ...binding,
        path,
        section,
      });
      if (relevant(epoch)) patch.textContent = data.patch || data.message;
    } catch (error) {
      if (relevant(epoch)) patch.textContent = error.message;
    }
  }

  function renderFiles(files) {
    let rendered = 0;
    function more() {
      const fragment = document.createDocumentFragment();
      const end = Math.min(rendered + 80, files.length);
      for (const file of files.slice(rendered, end)) {
        const row = el("div", "inspector-file");
        row.append(el("span", "inspector-file-name", file.path));
        for (const [section, label] of sections(file)) {
          const action = button(
            label,
            () => void showPatch(action, file.path, section),
            "inspector-filter",
          );
          action.setAttribute("aria-label", file.path + " " + label);
          row.append(action);
        }
        fragment.append(row);
      }
      rendered = end;
      if (end < files.length) {
        const next = button("显示更多文件", () => {
          next.remove();
          more();
        });
        fragment.append(next);
      }
      list.append(fragment);
    }
    more();
  }

  function targetBinding(folderPath) {
    const context = getContext();
    if (!context?.cwd) {
      toast("请先选择工作区");
      return;
    }
    return {
      cwd: context.cwd,
      sessionId: context.sessionId ?? null,
      ...(folderPath ? { folderPath } : {}),
    };
  }

  function openTarget(folderPath) {
    const target = targetBinding(folderPath);
    if (!target) return;
    binding = target;
    return loadFiles();
  }

  function refresh() {
    if (!dialog.open) return openTarget();
    if (sameContext()) return loadFiles();
    sync();
  }

  async function loadFiles() {
    const epoch = ++revision;
    selected = null;
    if (!dialog.open) dialog.showModal();
    location.textContent = binding.folderPath || binding.cwd;
    status.textContent = "正在读取工作区差异…";
    panel.hidden = true;
    list.replaceChildren();
    patch.textContent = "";
    try {
      const data = await api("/api/workspace/changes", binding);
      if (!relevant(epoch)) return;
      if (!data.isRepository) {
        status.textContent = "当前工作区不在 Git 仓库中。";
        return;
      }
      const prefix = data.branch ? data.branch + " · " : "";
      status.textContent =
        prefix +
        (data.files.length
          ? data.files.length + " 个文件有变更"
          : "工作区没有待提交的变更。");
      if (data.files.length) {
        renderFiles(data.files);
        patch.textContent = "选择文件的变更查看差异。";
        panel.hidden = false;
      }
    } catch (error) {
      if (relevant(epoch)) status.textContent = error.message;
    }
  }

  dialog.addEventListener("close", () => {
    if (!dialog.open) {
      binding = undefined;
      revision++;
    }
  });
  function sync() {
    if (dialog.open && !sameContext()) {
      revision++;
      dialog.close();
    }
  }
  async function revealTarget(folderPath) {
    const target = targetBinding(folderPath);
    if (!target) return;
    try {
      await api("/api/workspace/reveal", target);
    } catch (error) {
      toast(error.message);
    }
  }
  return {
    open: () => openTarget(),
    openFolder: openTarget,
    refresh,
    reveal: () => revealTarget(),
    revealFolder: revealTarget,
    sync,
  };
}
