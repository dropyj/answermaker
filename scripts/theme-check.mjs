#!/usr/bin/env node
// 主题自查（界面批·项1）：打包真实的 src/theme.ts 验证纯函数 resolveTheme
// 的四种组合（system 跟随系统暗/亮、显式 light/dark 覆盖系统）；另静态断言
// styles.css 含 [data-theme="dark"] 核心暗色变量、防闪烁脚本（public/theme-init.js，
// 优化项9 起为配合 CSP 外置）含 am_theme 关键字（与 theme.ts 的 key 约定同步）。
// 用法：npm run theme:check

import { build } from "esbuild";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-theme-check-"));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
  const bundlePath = join(tmp, "theme.mjs");
  await build({
    entryPoints: [join(root, "src/theme.ts")],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const { resolveTheme, getThemePref, THEME_KEY } = await import(pathToFileURL(bundlePath).href);

  // —— resolveTheme 四种组合 ——
  check("system + 系统暗 → dark", resolveTheme("system", true) === "dark");
  check("system + 系统亮 → light", resolveTheme("system", false) === "light");
  check("显式 light 覆盖系统暗", resolveTheme("light", true) === "light");
  check("显式 dark 覆盖系统亮", resolveTheme("dark", false) === "dark");

  // —— 偏好读取容错（假 storage） ——
  const store = (v) => ({ getItem: () => v, setItem: () => {} });
  check("THEME_KEY 为 am_theme", THEME_KEY === "am_theme");
  check("getThemePref 未设置回 system", getThemePref(store(null)) === "system");
  check("getThemePref 非法值回 system", getThemePref(store("blue")) === "system");
  check("getThemePref 读 dark", getThemePref(store("dark")) === "dark");

  // —— styles.css 暗色变量 ——
  const css = readFileSync(join(root, "src/styles.css"), "utf8");
  const darkBlock = css.slice(css.indexOf(':root[data-theme="dark"]'));
  check("styles.css 含 [data-theme=\"dark\"] 变量块", darkBlock.length > 0);
  for (const v of ["--bg:", "--surface:", "--surface-2:", "--border:", "--text:", "--text-2:", "--hint:", "--muted:", "--code-bg:", "--overlay:"]) {
    check(`暗色块定义 ${v}`, darkBlock.includes(v));
  }
  check("styles.css 暗色块带 color-scheme: dark", darkBlock.includes("color-scheme: dark"));

  // —— 主题防闪烁脚本（优化项9 起外置于 public/theme-init.js，CSP 不放行内联脚本） ——
  const html = readFileSync(join(root, "index.html"), "utf8");
  const initJs = readFileSync(join(root, "public/theme-init.js"), "utf8");
  check("index.html 引用外置 theme-init.js 且在 main.tsx 之前",
    html.includes('src="/theme-init.js"') && html.indexOf("/theme-init.js") < html.indexOf("/src/main.tsx"));
  check("index.html 不再有内联主题脚本", !html.includes('localStorage.getItem("am_theme")'));
  check("theme-init.js 含 am_theme 且写 data-theme",
    initJs.includes('localStorage.getItem("am_theme")') && initJs.includes("dataset.theme"));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"} ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
