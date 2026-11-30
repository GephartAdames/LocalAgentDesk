// 首页和任务页使用同一个已保存的外观。缓存只用于首帧及同步已打开的窗口。
export function bindAppearance() {
  const key = "localagent-appearance";
  const system = matchMedia("(prefers-color-scheme: dark)");
  const cached = () => localStorage.getItem(key) || "system";
  let preference = cached();
  const isDark = () => preference === "dark" || (preference === "system" && system.matches);
  function paint() {
    const dark = isDark();
    document.body.toggleAttribute("data-ds-dark-theme", dark);
    document.documentElement.style.colorScheme = dark ? "dark" : "light";
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = dark ? "#151517" : "#ffffff";
  }
  paint();
  system.addEventListener("change", paint);
  window.addEventListener("storage", event => {
    if (event.key === key || event.key === null) {
      preference = cached();
      paint();
    }
  });
  return {
    isDark,
    accept(theme) {
      if (!["light", "dark", "system"].includes(theme) || theme === preference) return;
      preference = theme;
      localStorage.setItem(key, theme);
      paint();
    },
  };
}
