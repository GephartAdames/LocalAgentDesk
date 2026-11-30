import { bindAppearance } from "./appearance.js";
(() => {
  const destinations = [
    { page: "supervision", label: "任务监管", href: "/qa-loop.html" },
    { page: "collaboration", label: "协作记录", href: "/collaboration.html" },
    { page: "runner", label: "测试任务", href: "/runner" },
  ];
  const nav = document.querySelector(".wb-nav");
  const current = destinations.find(item => item.page === nav.dataset.page);
  const brand = nav.querySelector("a");
  brand.className = "wb-brand";
  const trigger = document.createElement("button");
  trigger.className = "wb-nav-trigger";
  trigger.type = "button";
  trigger.textContent = current.label;
  trigger.setAttribute("aria-label", current.label + "导航");
  trigger.setAttribute("popovertarget", "task-links");
  const menu = document.createElement("div");
  menu.id = "task-links";
  menu.className = "wb-nav-menu";
  menu.setAttribute("popover", "auto");
  for (const item of destinations) {
    if (item === current) continue;
    const link = document.createElement("a");
    link.href = item.href;
    link.textContent = item.label;
    menu.append(link);
  }
  nav.append(trigger, menu);
  const dragArea = document.createElement("span");
  dragArea.className = "wb-window-drag";
  dragArea.setAttribute("aria-hidden", "true");
  nav.after(dragArea);

  const appearance = bindAppearance();
  const toggle = document.getElementById("toggle-theme");
  let changeVersion = 0;
  async function readAppearance() {
    const version = changeVersion;
    try {
      const response = await fetch("/api/state?view=appearance", { cache: "no-store" });
      if (!response.ok) return;
      const { settings } = await response.json();
      if (version === changeVersion) appearance.accept(settings?.theme);
    } catch {
      // 服务暂时离线时保留上一份已确认的主题，重新显示页面后再同步。
    }
  }
  void readAppearance();
  window.addEventListener("pageshow", event => {
    if (event.persisted) void readAppearance();
  });

  toggle?.addEventListener("click", async () => {
    const theme = appearance.isDark() ? "light" : "dark";
    const error = document.getElementById("theme-error");
    changeVersion++;
    toggle.disabled = true;
    error.hidden = true;
    try {
      const response = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme }),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      appearance.accept(theme);
    } catch (cause) {
      error.textContent = "主题保存失败，可再次点击切换主题。" + cause.message;
      error.hidden = false;
    } finally {
      toggle.disabled = false;
    }
  });
})();
