// 防首帧闪烁：在 CSS/JS 加载前先按主题偏好定 <html data-theme>。
// 逻辑与 src/theme.ts 的 resolveTheme 一致（key 同为 am_theme），两处需同步修改。
// 本文件独立外置而非内联在 index.html，是为了让生产 CSP 的 script-src 'self'
// 不必放行 'unsafe-inline'（优化项9）。
(function () {
  try {
    var pref = localStorage.getItem("am_theme");
    var dark = pref === "dark" ||
      (pref !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  } catch (e) {
    document.documentElement.dataset.theme = "light";
  }
})();
