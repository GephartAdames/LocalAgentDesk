export function bindFolderMenu({
  list,
  getView,
  canInspectWorkspace,
  onFolderDiff,
  onFolderReveal,
  icon,
  closeSessionMenu,
}) {
  const menu = document.createElement("div");
  menu.className = "workspace-folder-actions";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "工作区操作");
  menu.hidden = true;
  document.body.append(menu);

  let source;
  function sourceButton() {
    return source && document.getElementById(source.buttonId);
  }
  function valid() {
    const view = getView();
    return (
      source &&
      canInspectWorkspace() &&
      view.activeSessionId === source.sessionId &&
      view.cwd === source.cwd &&
      sourceButton()?.dataset.projectPath === source.path &&
      (source.path === view.cwd ||
        view.projects.some((project) => project.path === source.path))
    );
  }
  function close(restoreFocus = false) {
    if (!source) return;
    const button = sourceButton();
    source = undefined;
    menu.hidden = true;
    if (restoreFocus) button?.focus({ preventScroll: true });
  }
  for (const [symbol, label, action] of [
    ["difference", "查看代码差异", onFolderDiff],
    ["folder_open", "在访达中打开", onFolderReveal],
  ]) {
    const item = document.createElement("button");
    item.type = "button";
    item.setAttribute("role", "menuitem");
    item.innerHTML = icon(symbol, 16);
    item.append(document.createTextNode(label));
    item.addEventListener("click", () => {
      const path = valid() && source.path;
      close(true);
      if (path) action(path);
    });
    menu.append(item);
  }

  function open(event, keyboard) {
    const button = event.target.closest("[data-project-path]");
    if (!button || !onFolderDiff || !onFolderReveal) return;
    event.preventDefault();
    closeSessionMenu();
    const view = getView();
    source = {
      buttonId: button.id,
      path: button.dataset.projectPath,
      sessionId: view.activeSessionId,
      cwd: view.cwd,
    };
    if (!valid()) {
      close();
      return;
    }
    const rect = sourceButton().getBoundingClientRect();
    const x = keyboard ? rect.left : event.clientX;
    const y = keyboard ? rect.bottom : event.clientY;
    menu.hidden = false;
    menu.style.left =
      Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.top =
      Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 4)) + "px";
    menu.firstElementChild.focus({ preventScroll: true });
  }
  list.addEventListener("contextmenu", (event) => open(event, false));
  list.addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
      open(event, true);
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      close(true);
      return;
    }
    const items = [...menu.children];
    const index = items.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      items[next].focus();
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (!menu.contains(event.target)) close();
  });
  list.addEventListener("scroll", () => close(), true);
  window.addEventListener("blur", () => close());
  window.addEventListener("resize", () => close());
  return () => {
    if (source && !valid()) close();
  };
}
