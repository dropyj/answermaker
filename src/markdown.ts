// Assistant 回复的 Markdown 渲染：marked 解析 → DOMPurify 消毒 → HTML 字符串，
// 供 App.tsx 用 dangerouslySetInnerHTML 注入。用户消息不走这里（保持纯文本）。
//
// 流式半成品容错：模型逐 token 输出时 Markdown 经常写一半（未闭合的代码
// 围栏、半截表格/列表）。marked 按 EOF 自然收尾不会抛错；唯一明显难看的是
// 奇数个 ``` 围栏会把后续全部内容吞进代码块，所以渲染前对「副本」临时补
// 闭合围栏（不改原文，下一帧 token 到达后重新按原文渲染）。
//
// 链接口径与应用既有一致（HitCard 打开来源同款）：新窗口 + noopener noreferrer，
// 经 DOMPurify 的 afterSanitizeAttributes 钩子在消毒阶段统一补上。
// 消毒是硬要求：模型输出与被检索文档内容都不可信，<script>/onerror 等必须剥离。

import { marked } from "marked";
import DOMPurify from "dompurify";

marked.setOptions({ breaks: true, gfm: true });

let hookInstalled = false;
function ensureLinkHook() {
  if (hookInstalled) return;
  hookInstalled = true;
  DOMPurify.addHook("afterSanitizeAttributes", (node) => {
    if (node.tagName === "A" && node.getAttribute("href")) {
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
    }
  });
}

/**
 * 流式渲染副本修正：统计行首 ``` 围栏行数，奇数（有未闭合代码块）时在副本
 * 末尾补一个闭合围栏。只动传入的副本字符串，不动消息原文。
 */
export function closeDanglingFence(text: string): string {
  const fences = text.match(/^ {0,3}```/gm);
  if (fences && fences.length % 2 === 1) return `${text}\n\`\`\``;
  return text;
}

/** Markdown → 消毒后的 HTML。解析/消毒异常时退回转义纯文本，绝不抛错崩渲染。 */
export function renderMarkdown(text: string): string {
  ensureLinkHook();
  try {
    const raw = marked.parse(closeDanglingFence(text)) as string;
    return DOMPurify.sanitize(raw);
  } catch {
    const escaped = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return `<p>${escaped}</p>`;
  }
}
