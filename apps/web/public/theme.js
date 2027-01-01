function installTheme(themeToggleBtn) {
  // 深浅色：auto（跟随系统）→ light → dark 循环；选择持久化，缺存储时只影响本次会话。
  const THEME_KEY = "vsh.theme";
  const themeModes = ["auto", "light", "dark"];
  let themeMode = "auto";
  try { themeMode = themeModes.includes(localStorage.getItem(THEME_KEY)) ? localStorage.getItem(THEME_KEY) : "auto"; } catch { /* 无存储 */ }
  function applyTheme() {
    const root = document.documentElement;
    if (!root) return;
    if (themeMode === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", themeMode);
    if (themeToggleBtn) themeToggleBtn.title = `深浅色：${themeMode === "auto" ? "跟随系统" : themeMode === "light" ? "浅色" : "深色"}（点击切换）`;
  }
  applyTheme();
  themeToggleBtn?.addEventListener("click", () => {
    themeMode = themeModes[(themeModes.indexOf(themeMode) + 1) % themeModes.length];
    try { localStorage.setItem(THEME_KEY, themeMode); } catch { /* 无存储 */ }
    applyTheme();
  });
}
