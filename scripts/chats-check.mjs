// 聊天记录持久化自查（项6）：会话标题生成（30 字截断）、关键词搜索过滤、
// 序列化往返与容错、按 id 合并排序的纯逻辑断言。
// 用法：npm run chats:check
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`✓ ${name}${extra ? ` — ${extra}` : ""}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

const dir = mkdtempSync(join(tmpdir(), "am-chats-check-"));
const bundlePath = join(dir, "chats.mjs");
try {
  await build({
    entryPoints: ["src/chats.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const {
    sessionTitle, deriveSessionTitle, filterChatSessions,
    sortSessions, upsertSession, serializeSessions, parseSessions,
    prevUserIndex, truncateAt, exportReplyFileName, formatGenMeta,
  } = await import(pathToFileURL(bundlePath).href);

  // —— 标题生成 ——
  check("短标题原样", sessionTitle("帮我查一下部署文档") === "帮我查一下部署文档");
  check("标题截断 30 字", sessionTitle("一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十甲乙丙丁").length === 30);
  check("标题压平空白", sessionTitle("  多行\n\t 标题  ") === "多行 标题");
  check("空文本回未命名", sessionTitle("   ") === "未命名会话");
  const msgs = [
    { role: "assistant", text: "欢迎" },
    { role: "user", text: "第一个问题是什么" },
    { role: "user", text: "第二个问题" },
  ];
  check("deriveSessionTitle 取第一条用户消息", deriveSessionTitle(msgs) === "第一个问题是什么");
  check("无用户消息回未命名", deriveSessionTitle([{ role: "assistant", text: "hi" }]) === "未命名会话");

  // —— 搜索过滤 ——
  const sessions = [
    { id: "a", title: "部署问题", createdAt: 1, updatedAt: 30, model: "ollama", mode: "chat",
      messages: [{ role: "user", text: "怎么部署" }, { role: "assistant", text: "用 Docker Compose" }] },
    { id: "b", title: "周报", createdAt: 2, updatedAt: 20, model: "claude", mode: "chat",
      messages: [{ role: "user", text: "写周报" }, { role: "assistant", text: "本周完成同步功能" }] },
    { id: "c", title: "杂项", createdAt: 3, updatedAt: 10, model: "openai", mode: "search",
      messages: [{ role: "user", text: "你好" }] },
  ];
  check("空关键词回全部", filterChatSessions(sessions, "  ").length === 3);
  check("按标题过滤", filterChatSessions(sessions, "周报").map((s) => s.id).join() === "b");
  check("按消息内容过滤（不区分大小写）",
    filterChatSessions(sessions, "docker").map((s) => s.id).join() === "a");
  check("无命中回空", filterChatSessions(sessions, "不存在的词").length === 0);

  // —— 排序与合并 ——
  check("sortSessions 按 updatedAt 倒序",
    sortSessions(sessions).map((s) => s.id).join() === "a,b,c");
  const updated = upsertSession(sessions, { ...sessions[2], updatedAt: 99, title: "杂项（改）" });
  check("upsertSession 替换同 id 并置顶",
    updated.length === 3 && updated[0].id === "c" && updated[0].title === "杂项（改）");
  const appended = upsertSession(sessions, { id: "d", title: "新会话", createdAt: 4, updatedAt: 5, model: "ollama", mode: "chat", messages: [] });
  check("upsertSession 新 id 追加且原数组不变",
    appended.length === 4 && sessions.length === 3);

  // —— 序列化往返 ——
  const roundtrip = parseSessions(serializeSessions(sessions));
  check("序列化往返保真（含消息与附加字段）",
    JSON.stringify(roundtrip) === JSON.stringify(sessions));
  check("坏 JSON 回空表", parseSessions("{oops").length === 0 && parseSessions(null).length === 0);
  check("非数组回空表", parseSessions('{"id":"x"}').length === 0);
  const mixed = parseSessions(JSON.stringify([
    sessions[0],
    { id: "", title: "缺 id", createdAt: 1, updatedAt: 1, messages: [] },
    { id: "ok", title: "缺字段补齐", createdAt: 1, updatedAt: 1, messages: [] },
    { id: "bad", title: "消息形状坏", createdAt: 1, updatedAt: 1, messages: [{ role: "robot", text: "x" }] },
  ]));
  check("形状不合法条目被丢弃、缺省字段补齐",
    mixed.length === 2 && mixed[1].id === "ok" && mixed[1].model === "" && mixed[1].mode === "chat",
    `保留 ${mixed.length} 条`);

  // —— 回复操作条纯逻辑（界面批·项2） ——
  const convo = [
    { role: "assistant", text: "欢迎" },
    { role: "user", text: "问题一" },
    { role: "assistant", text: "回答一" },
    { role: "user", text: "问题二" },
    { role: "assistant", text: "回答二" },
  ];
  check("prevUserIndex 找最近 user", prevUserIndex(convo, 4) === 3 && prevUserIndex(convo, 2) === 1);
  check("prevUserIndex 无 user 回 -1", prevUserIndex(convo, 0) === -1 && prevUserIndex(convo, 1) === -1);
  check("truncateAt 截断到下标前且不改原数组",
    truncateAt(convo, 3).length === 3 && convo.length === 5 && truncateAt(convo, 0).length === 0);
  check("exportReplyFileName 优先会话标题",
    exportReplyFileName("部署问题汇总", "正文首行") === "部署问题汇总.md");
  check("exportReplyFileName 无标题取正文首行",
    exportReplyFileName(undefined, "\n\n  第一段内容\n第二段") === "第一段内容.md");
  check("exportReplyFileName 清洗非法字符",
    exportReplyFileName('a/b:c*d?e"f<g>h|i\\j', "") === "a b c d e f g h i j.md");
  check("exportReplyFileName 空回退「回复.md」",
    exportReplyFileName("  ", "  \n ") === "回复.md");
  check("exportReplyFileName 截断 40 字",
    exportReplyFileName("长".repeat(50), "").length === 43);

  // —— 生成信息小字（优化项4） ——
  check("formatGenMeta 完整格式",
    formatGenMeta({ model: "qwen2.5:3b", durationMs: 3200, tokens: 90, tokPerSec: 28.4 }) === "qwen2.5:3b · 3.2s · 28 tok/s",
    formatGenMeta({ model: "qwen2.5:3b", durationMs: 3200, tokens: 90, tokPerSec: 28.4 }));
  check("formatGenMeta 无速度时展示 token 数",
    formatGenMeta({ model: "gpt-4o-mini", durationMs: 1500, tokens: 42 }) === "gpt-4o-mini · 1.5s · 42 tokens");
  check("formatGenMeta 仅模型与耗时",
    formatGenMeta({ model: "本地检索", durationMs: 120 }) === "本地检索 · 0.1s");
  check("formatGenMeta 全缺回空串",
    formatGenMeta(undefined) === "" && formatGenMeta({ model: "", durationMs: 0 }) === "");
  const withMeta = [{
    id: "m", title: "带 meta", createdAt: 1, updatedAt: 2, model: "ollama", mode: "chat",
    messages: [
      { role: "user", text: "问" },
      { role: "assistant", text: "答", meta: { model: "qwen2.5:3b", durationMs: 3200, tokens: 90, tokPerSec: 28.4 } },
    ],
  }];
  const metaRt = parseSessions(serializeSessions(withMeta));
  check("meta 随会话序列化往返存活",
    metaRt.length === 1 && metaRt[0].messages[1].meta?.model === "qwen2.5:3b" &&
    metaRt[0].messages[1].meta?.tokPerSec === 28.4);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
