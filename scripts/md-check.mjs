#!/usr/bin/env node
// Markdown 渲染自查：用 esbuild 打包真实的 src/markdown.ts，喂构造样本验证：
//   - 常规结构（标题/粗体/行内代码/列表/链接）渲染出对应 HTML；
//   - 链接统一补 target="_blank" + rel="noopener noreferrer"（应用既有口径）；
//   - 流式半成品不崩：未闭合代码围栏（副本补闭合）、半截表格、写一半的列表；
//   - 消毒硬要求：<script>、onerror、javascript: 链接必须被 DOMPurify 剥离。
// DOMPurify 需要 DOM 环境：先用 jsdom 建 window 并挂到 globalThis，再加载打包
// 产物（DOMPurify 在模块初始化时绑定 window，顺序不能反）。
// 后半段打包真实的 src/modules/MessageRefs.tsx 自查参考收纳的纯函数：
// refsDefaultOpen（默认展开规则）与 topOptions / defaultTopN（片段 Top-N 档位
// 裁剪与默认截断数）。该模块传递依赖 @xenova/transformers（onnxruntime .node
// 无法打包），与 feedback:check 同口径标记 external——纯函数不触碰它。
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
  const dom = new JSDOM("", { url: "http://localhost/" });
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

  // ---- 参考收纳纯函数（MessageRefs） ----
  const refsBundlePath = join(tmp, "refs-bundle.mjs");
  await build({
    stdin: {
      contents: 'export { refsDefaultOpen, topOptions, defaultTopN } from "./modules/MessageRefs.tsx";',
      resolveDir: join(root, "src"),
      loader: "ts",
      sourcefile: "md-check-refs-entry.ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: refsBundlePath,
    logLevel: "silent",
    external: ["@xenova/transformers"],
  });
  const { refsDefaultOpen, topOptions, defaultTopN } = await import(pathToFileURL(refsBundlePath).href);

  check("refsDefaultOpen：search 有命中默认展开", refsDefaultOpen("search", 3) === true);
  check("refsDefaultOpen：chat 默认收起", refsDefaultOpen("chat", 3) === false);
  check("refsDefaultOpen：rag 默认收起", refsDefaultOpen("rag", 5) === false);
  check("refsDefaultOpen：总数 0 不展开（不渲染）", refsDefaultOpen("search", 0) === false);
  check("refsDefaultOpen：kind 缺省按非 search 收起", refsDefaultOpen(undefined, 2) === false);

  const values = (t) => topOptions(t).map((o) => o.value);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  check("topOptions(0) 无下拉", same(values(0), []));
  check("topOptions(1) 无下拉", same(values(1), []));
  check("topOptions(2) = [Top1, 全部]", same(values(2), [1, 2]));
  check("topOptions(4) = [Top1, Top3, 全部]", same(values(4), [1, 3, 4]));
  check("topOptions(6) = [Top1, Top3, Top5, 全部]", same(values(6), [1, 3, 5, 6]));
  check("topOptions(12) = [Top1, Top3, Top5, 全部]", same(values(12), [1, 3, 5, 12]));
  check("topOptions 标签：末项恒为「全部」、其余为 Top N",
    topOptions(6).every((o, i, arr) => (i === arr.length - 1 ? o.label === "全部" : o.label === `Top ${o.value}`)));

  check("defaultTopN(0) = 0", defaultTopN(0) === 0);
  check("defaultTopN(1) = 1", defaultTopN(1) === 1);
  check("defaultTopN(12) = 1（默认只展示第 1 条）",
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].slice(0, defaultTopN(12)).length === 1);

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length === 0 ? "PASS" : "FAIL"} ${results.length - failed.length}/${results.length}`);
  process.exit(failed.length === 0 ? 0 : 1);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
