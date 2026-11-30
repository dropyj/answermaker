#!/usr/bin/env node
// Markdown 渲染自查：用 esbuild 打包真实的 src/markdown.ts，喂构造样本验证：
//   - 常规结构（标题/粗体/行内代码/列表/链接）渲染出对应 HTML；
//   - 链接统一补 target="_blank" + rel="noopener noreferrer"（应用既有口径）；
//   - 流式半成品不崩：未闭合代码围栏（副本补闭合）、半截表格、写一半的列表；
//   - 消毒硬要求：<script>、onerror、javascript: 链接必须被 DOMPurify 剥离。
// DOMPurify 需要 DOM 环境：先用 jsdom 建 window 并挂到 globalThis，再加载打包
// 产物（DOMPurify 在模块初始化时绑定 window，顺序不能反）。
// 用法：npm run md:check

import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "am-md-check-"));
const bundlePath = join(tmp, "bundle.mjs");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "✓" : "✗"} ${name}${detail ? ` — ${detail}` : ""}`);
}

try {
  const dom = new JSDOM("");
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;

  await build({
    stdin: {
      contents: 'export * from "./markdown.ts";',
      resolveDir: join(root, "src"),
      loader: "ts",
      sourcefile: "md-check-entry.ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: bundlePath,
    logLevel: "silent",
  });
  const { renderMarkdown, closeDanglingFence } = await import(pathToFileURL(bundlePath).href);

  // ---- 常规结构 ----
  const basic = renderMarkdown("# 标题\n\n**粗体** 与 `行内代码`\n\n- 甲\n- 乙");
  check("标题渲染为 <h1>", basic.includes("<h1"));
  check("粗体渲染为 <strong>", basic.includes("<strong>粗体</strong>"));
  check("行内代码渲染为 <code>", basic.includes("<code>行内代码</code>"));
  check("列表渲染为 <li>", basic.includes("<li>甲</li>") && basic.includes("<li>乙</li>"));

  const link = renderMarkdown("[示例站](https://example.com/path)");
  check("链接保留 href", link.includes('href="https://example.com/path"'));
  check("链接补 target=_blank", link.includes('target="_blank"'));
  check("链接补 rel=noopener noreferrer", link.includes('rel="noopener noreferrer"'));

  // ---- 流式半成品容错 ----
  const open = "前言\n\n```js\nconst a = 1;";
  check("closeDanglingFence：奇数围栏补闭合", closeDanglingFence(open).endsWith("```"));
  check("closeDanglingFence：偶数围栏不动原文", closeDanglingFence("```\nx\n```") === "```\nx\n```");
  let unclosed = "";
  let threw = false;
  try { unclosed = renderMarkdown(open); } catch { threw = true; }
  check("未闭合代码围栏渲染不抛错", !threw);
  check("未闭合代码围栏仍渲染为 <pre>", unclosed.includes("<pre>") && unclosed.includes("const a = 1;"));

  threw = false;
  let halfTable = "";
  try { halfTable = renderMarkdown("| 列A | 列B |\n| --- | --- |\n| 1 |"); } catch { threw = true; }
  check("半截表格渲染不抛错", !threw && typeof halfTable === "string");

  threw = false;
  try { renderMarkdown("- 写一半的列"); renderMarkdown("1. 有序\n2. **未闭合粗体"); } catch { threw = true; }
  check("半截列表/未闭合粗体渲染不抛错", !threw);

  // ---- 消毒（硬要求） ----
  const evil = renderMarkdown('正常文本 <script>alert(1)</script> <img src="x" onerror="alert(2)"> [点我](javascript:alert(3))');
  check("消毒：<script> 被剥离", !evil.includes("<script"));
  check("消毒：onerror 被剥离", !evil.includes("onerror"));
  check("消毒：javascript: 链接被剥离", !evil.includes("javascript:"));
  check("消毒：正常文本保留", evil.includes("正常文本"));

  const lt = renderMarkdown("比较：a < b 且 c > d");
  check("纯文本尖括号不抛错且转义", lt.includes("a &lt; b") || lt.includes("a < b") === false);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"} ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
