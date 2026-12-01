import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { SectionKey } from "./modules/Projects";
import CommandPalette from "./modules/CommandPalette";
import Briefing from "./modules/Briefing";

// 分区懒加载（优化项11）：非聊天分区全部按需加载，瘦身主 chunk；
// 首次进入某分区时短暂显示 Suspense 占位，chunk 到达后正常挂载。
// 自动同步的挂载比对在 SyncPanel 内、本就只在进入设置页时触发，懒加载不改变触发点；
// syncSession 等模块级单例不随组件懒加载受影响（独立模块，首次 import 后常驻）。
const Vault = lazy(() => import("./modules/Vault"));
const Knowledge = lazy(() => import("./modules/Knowledge"));
const Files = lazy(() => import("./modules/Files"));
const Projects = lazy(() => import("./modules/Projects"));
const Systems = lazy(() => import("./modules/Systems"));
const Tasks = lazy(() => import("./modules/Tasks"));
const Mcp = lazy(() => import("./modules/Mcp"));
const Settings = lazy(() => import("./modules/Settings"));
import { parseCreationIntent } from "./dateParse";
import { setAppExtras } from "./mcpSync";
import { exportVaultStore, importVaultItem, isUnlocked, listEncItems, restoreVaultStore } from "./crypto";
import { applySettingsSnapshot, buildBackupFile, collectSettingsSnapshot, type BackupFile } from "./backup";
import { setAttachmentIndex, type AttachmentRecord } from "./attachments";
import { mergeById, type SyncPayload } from "./sync";
import { migratePopoAttribution, POPO_DEFAULT_ACCOUNT_ID } from "./accounts";
import { searchSystems } from "./systems";
import FileHitCard from "./modules/FileHitCard";
import OllamaBootstrap from "./modules/OllamaBootstrap";
import Onboarding, { isOnboarded, markOnboarded } from "./modules/Onboarding";
import VaultHitCard from "./modules/VaultHitCard";
import { MODELS, MODES, mockReply, ollamaChatStream, ragFallbackReply, retrieveAsync, searchReply } from "./modules/Chat";
import { StreamPartialError, type StreamStats } from "./streaming";
import { loadApiConfig, resolveApiKey, streamApiChat, type ApiProviderId } from "./apiProviders";
import { renderMarkdown } from "./markdown";
import { useThemePref, watchSystemTheme, type ThemePref } from "./theme";
import { MessageRefs } from "./modules/MessageRefs";
import { searchVault } from "./modules/vaultSearch";
import { searchFiles } from "./files";
import { allChunks, chunkText, saveChunks } from "./search";
import { call, isTauri } from "./bridge";
import { uid } from "./types";
import { installMcpSync, scheduleMcpSync } from "./mcpSync";
import { isMcpFollowMain } from "./mcpPrefs";
import { loadAppData, saveDocs as saveDocsDb, saveFiles as saveFilesDb, saveProjects as saveProjectsDb, saveLinks as saveLinksDb, saveSystems as saveSystemsDb, saveNotes as saveNotesDb, saveTodos as saveTodosDb, saveEvents as saveEventsDb, saveAttachments as saveAttachmentsDb, saveAccounts as saveAccountsDb, saveChats as saveChatsDb } from "./db";
import { deriveSessionTitle, exportReplyFileName, filterChatSessions, formatGenMeta, prevUserIndex, sortSessions, truncateAt, upsertSession } from "./chats";
import { initChunks } from "./search";
import { initFeedback } from "./feedback";
import { initVectors } from "./embeddings";
import { CHAT_MODEL_EVENT, getChatModel, hasStoredChatModel, setChatModel } from "./chatModels";
import { OLLAMA_MODELS_EVENT, fetchInstalled, getInstalledModels } from "./ollamaModels";
import { initVaultStore } from "./crypto";
import type { Account, AgentCli, CalEvent, ChatMessage, ChatMode, ChatSessionRecord, FileEntry, GenMeta, KnowledgeDoc, ModelId, Note, OllamaStatus, Project, ProjectLink, SearchHit, SecretRequest, SystemEntry, Todo, VaultHit } from "./types";

type Section = SectionKey;
const NAV: { id: Section; label: string; icon: string }[] = [
  { id: "chat", label: "聊天", icon: "fa-comment-dots" },
  { id: "vault", label: "保险库", icon: "fa-shield-halved" },
  { id: "knowledge", label: "知识库", icon: "fa-book-open" },
  { id: "files", label: "文件管理", icon: "fa-folder-open" },
  { id: "systems", label: "系统导航", icon: "fa-compass" },
  { id: "projects", label: "项目", icon: "fa-diagram-project" },
  { id: "tasks", label: "事务", icon: "fa-list-check" },
  { id: "mcp", label: "MCP 网关", icon: "fa-plug" },
  { id: "settings", label: "设置", icon: "fa-gear" },
];

const KIND_LABEL: Record<ChatMode, string> = { chat: "聊天", rag: "RAG", search: "搜索" };

const THEME_LABEL: Record<ThemePref, string> = { system: "跟随系统", light: "浅色", dark: "暗色" };
const THEME_CYCLE: ThemePref[] = ["system", "light", "dark"];

const WELCOME_MESSAGE: ChatMessage = {
  role: "assistant", kind: "chat",
  text: "欢迎使用 AnswerMaker。可直接聊天，或检索知识库与保险库。",
};

/**
 * 流式生成共用渲染（Ollama 与在线 API 同一机制）：先插入空占位消息，
 * token 增量按 ~50ms 节流刷新该消息；流中途中断时保留已生成部分并在尾部
 * 标注后正常返回；流开始前失败则抛错，由调用方走各自的回退路径。
 */
async function streamAssistant(
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>,
  history: ChatMessage[],
  template: ChatMessage,
  run: (onToken: (delta: string) => void) => Promise<string>,
): Promise<void> {
  setMessages([...history, { ...template, text: "" }]);
  let acc = "";
  let lastFlush = 0;
  let flushTimer: number | undefined;
  const renderPartial = () => setMessages([...history, { ...template, text: acc }]);
  try {
    const text = await run((delta) => {
      acc += delta;
      const now = Date.now();
      if (now - lastFlush >= 50) {
        lastFlush = now;
        renderPartial();
      } else {
        window.clearTimeout(flushTimer);
        flushTimer = window.setTimeout(renderPartial, 50);
      }
    });
    window.clearTimeout(flushTimer);
    setMessages([...history, { ...template, text }]);
  } catch (e) {
    window.clearTimeout(flushTimer);
    if (e instanceof StreamPartialError && (e.partial || e.stopped)) {
      // 用户停止与连接中断尾注不同；已生成部分一律保留（随后按现有流程落盘）
      const note = e.stopped ? "（已停止生成）" : "（连接中断，已保留部分回复）";
      setMessages([...history, { ...template, text: e.partial ? `${e.partial}\n\n${note}` : note }]);
      return;
    }
    throw e;
  }
}

/** Assistant 正文：Markdown 渲染（marked + DOMPurify，见 markdown.ts）；流式尾部带闪烁光标。 */
function MarkdownBody({ text, streaming }: { text: string; streaming?: boolean }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  return <div className={streaming ? "md streaming" : "md"} dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * 回复操作条（界面批·项2）：复制全文（原始 Markdown 文本）/ 导出 Markdown /
 * 重新生成（仅最后一条回复，父级按条件传入 onRegenerate）。生成中由父级整条
 * 隐藏；sending 时按钮禁用。导出：桌面端走保存对话框 + write_text_file，
 * 浏览器回退 Blob 下载；用户取消保存对话框不算失败、不给反馈。
 */
function MsgActions({ text, fileName, disabled, onRegenerate }: {
  text: string;
  fileName: string;
  disabled: boolean;
  onRegenerate?: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [exported, setExported] = useState(false);
  const [exportError, setExportError] = useState("");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* 剪贴板不可用时静默（与 HitCard 同口径） */ }
  };

  const doExport = async () => {
    setExportError("");
    try {
      if (isTauri()) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const path = await save({ defaultPath: fileName, filters: [{ name: "Markdown", extensions: ["md"] }] });
        if (!path) return; // 用户取消
        await call("write_text_file", { path, contents: text });
      } else {
        const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = fileName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setExported(true);
      window.setTimeout(() => setExported(false), 1500);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="msg-actions">
      <button disabled={disabled} onClick={() => void copy()} title="复制回复全文（原始 Markdown）">
        <i className="fa-solid fa-copy" aria-hidden="true" /> {copied ? "已复制" : "复制"}
      </button>
      <button disabled={disabled} onClick={() => void doExport()} title="把这条回复导出为 Markdown 文件">
        <i className="fa-solid fa-download" aria-hidden="true" /> {exported ? "已导出" : "导出 Markdown"}
      </button>
      {onRegenerate && (
        <button disabled={disabled} onClick={() => void onRegenerate()} title="用原问题与当时模式重新生成这条回复（替换本条）">
          <i className="fa-solid fa-rotate-right" aria-hidden="true" /> 重新生成
        </button>
      )}
      {exportError && <span className="msg-actions-err">导出失败：{exportError}</span>}
    </div>
  );
}

/**
 * 兼容旧数据（V0.1 / 早期在线读取）：
 * - 有真实正文的在线文档：重新切块入索引，保留此前的 KM/POPO 读取成果；
 * - 没有正文的模拟/二进制文档：降级为「仅登记」，不静默丢失元数据。
 */
function normalizeDocs(raw: KnowledgeDoc[]): KnowledgeDoc[] {
  return raw.map((d) => {
    if (d.status === "indexed") {
      const cleaned = d.syncStatus.includes("已降级为仅登记")
        ? { ...d, syncStatus: `${d.source} · 已切块入本地 BM25 索引` }
        : d;
      return { ...cleaned, origin: cleaned.origin ?? cleaned.name, importedAt: cleaned.importedAt ?? 0 };
    }
    // 有正文的旧在线文档（含上一轮被降级为 registered 的）：重新切块入索引
    if (d.content && d.content.trim()) {
      const chunks = chunkText(d.content);
      saveChunks(d.id, chunks);
      return {
        ...d, status: "indexed" as const, stage: "已入库" as const, chunks: chunks.length,
        syncStatus: `${d.source} · 历史明文副本已重新切块入本地 BM25 索引`,
        origin: d.origin ?? d.name, importedAt: d.importedAt ?? 0,
      };
    }
    if (d.status === "registered") {
      return { ...d, origin: d.origin ?? d.name, importedAt: d.importedAt ?? 0 };
    }
    return {
      ...d, status: "registered" as const, stage: "仅登记" as const, chunks: 0,
      syncStatus: `${d.syncStatus}（V0.1 模拟数据，无正文切块，已降级为仅登记；重新拖入文本文件可真实入库）`,
      origin: d.origin ?? d.name, importedAt: d.importedAt ?? 0,
    };
  });
}

export default function App() {
  // 主题（界面批·项1）：偏好存 am_theme，实际主题写 <html data-theme>；
  // system 时跟随操作系统深浅色实时切换（index.html 内联脚本负责首帧防闪烁）。
  const [themePref, setThemePref] = useThemePref();
  useEffect(() => watchSystemTheme(), []);
  const cycleTheme = () => {
    const next = THEME_CYCLE[(THEME_CYCLE.indexOf(themePref) + 1) % THEME_CYCLE.length];
    setThemePref(next);
  };
  const [section, setSection] = useState<Section>("chat");
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [links, setLinks] = useState<ProjectLink[]>([]);
  const [systems, setSystems] = useState<SystemEntry[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [events, setEvents] = useState<CalEvent[]>([]);
  const [attachments, setAttachments] = useState<AttachmentRecord[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [currentAccountId, setCurrentAccountId] = useState<string>(() => {
    try { return localStorage.getItem("am_current_account") || POPO_DEFAULT_ACCOUNT_ID; } catch { return POPO_DEFAULT_ACCOUNT_ID; }
  });
  const [focusId, setFocusId] = useState<string | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // 首次启动向导（界面批·项3）：am_onboarded 未设置时挂载后自动打开；
  // 完成/跳过即落盘不再自动弹；设置页可手动重新打开（不受 flag 限制）。
  // 自动打开的 effect 在 ready/bootError 声明之后（见下方）。
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const closeOnboarding = useCallback(() => {
    markOnboarded();
    setOnboardingOpen(false);
  }, []);

  const go = useCallback((next: SectionKey, focus?: string) => {
    setSection(next);
    setFocusId(focus ?? null);
  }, []);
  const [ready, setReady] = useState(false);
  const [bootError, setBootError] = useState("");
  // 首次启动向导自动打开：数据加载完成且 am_onboarded 未设置时弹一次。
  useEffect(() => {
    if (!ready || bootError) return;
    if (!isOnboarded()) setOnboardingOpen(true);
  }, [ready, bootError]);
  const [model, setModel] = useState<ModelId>("ollama");
  const [ollamaModel, setOllamaModelState] = useState(() => getChatModel());
  const [installedTags, setInstalledTags] = useState<string[]>([]);
  const [customModel, setCustomModel] = useState(false);
  /** 用户在聊天区改模型：更新状态 + 持久化（am_chat_model）并广播同步。 */
  const changeOllamaModel = useCallback((name: string) => {
    setOllamaModelState(name);
    setChatModel(name);
  }, []);
  const [agents, setAgents] = useState<AgentCli[]>([]);
  const [agent, setAgent] = useState("claude");
  const [mode, setMode] = useState<ChatMode>("chat");
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streamActive, setStreamActive] = useState(false); // 流式生成中：占位消息即进度，不再另显等待气泡
  const [messages, setMessages] = useState<ChatMessage[]>([WELCOME_MESSAGE]);
  // 聊天记录持久化（项6）：会话列表 + 当前会话 id；启动恢复最近一次会话。
  const [chatSessions, setChatSessions] = useState<ChatSessionRecord[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyQuery, setHistoryQuery] = useState("");
  const chatSessionsRef = useRef<ChatSessionRecord[]>([]);
  const chatDirtyRef = useRef(false); // 仅 send() 置真：恢复/打开会话本身不算新变更，避免启动即重写 updatedAt
  const [activeRound, setActiveRound] = useState<number | null>(null);
  const [secretReqs, setSecretReqs] = useState<SecretRequest[]>([]);
  const chatlogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 流式停止：当前流的 AbortController（「停止生成」按钮 abort 它）；滚动跟随：贴底状态
  const streamCtrlRef = useRef<AbortController | null>(null);
  const stickBottomRef = useRef(true);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const stopStreaming = () => { streamCtrlRef.current?.abort(); };

  const refreshSecretReqs = useCallback(async () => {
    if (!isTauri()) return;
    try {
      setSecretReqs(await call<SecretRequest[]>("mcp_secret_pending"));
    } catch { /* 旧版本或未响应时忽略 */ }
  }, []);

  // 启动：从 SQLite 读取全量数据（首次自动迁移 localStorage），再渲染界面。
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const snap = await loadAppData();
        initChunks(snap.chunks);
        initFeedback(snap.feedback ?? []);
        initVectors(snap.vectors ?? []);
        await initVaultStore(snap.vault);
        const restored = normalizeDocs(snap.docs);
        if (!alive) return;
        setDocs(restored);
        setFiles(snap.files);
        setProjects(snap.projects);
        setLinks(snap.links);
        setSystems(snap.systems);
        setNotes(snap.notes);
        setTodos(snap.todos);
        setEvents(snap.events);
        setAttachments((snap.attachments ?? []) as AttachmentRecord[]);
        // 聊天记录（项6）：恢复最近一次会话（按 updatedAt 倒序的第一条）
        const restoredChats = sortSessions((snap.chats ?? []) as ChatSessionRecord[]);
        setChatSessions(restoredChats);
        chatSessionsRef.current = restoredChats;
        if (restoredChats.length > 0 && restoredChats[0].messages.length > 0) {
          setMessages(restoredChats[0].messages);
          setCurrentSessionId(restoredChats[0].id);
        }
        // WF5 迁移：旧的在线文档/文件补 accountId 到默认 POPO 账号（不存在则自动建立）
        const mig = migratePopoAttribution(snap.accounts, restored, snap.files);
        setAccounts(mig.accounts);
        if (mig.changed) {
          setDocs(mig.docs);
          setFiles(mig.files);
        }
        setReady(true);
      } catch (e) {
        if (alive) {
          setBootError(e instanceof Error ? e.message : String(e));
          setReady(true);
        }
      }
    })();
    return () => { alive = false; };
  }, []);

  // 设置页改聊天模型时同步到聊天区（am:chat-model-changed）。
  useEffect(() => {
    const sync = () => setOllamaModelState(getChatModel());
    window.addEventListener(CHAT_MODEL_EVENT, sync);
    return () => window.removeEventListener(CHAT_MODEL_EVENT, sync);
  }, []);

  // 聊天区模型下拉的数据：/api/tags 已安装列表；拉取/删除后经事件同步（只读状态，不回拉防自触发）。
  useEffect(() => {
    void fetchInstalled(true).then((r) => setInstalledTags(r.models.map((m) => m.name))).catch(() => {});
    const sync = () => setInstalledTags(getInstalledModels().map((m) => m.name));
    window.addEventListener(OLLAMA_MODELS_EVENT, sync);
    return () => window.removeEventListener(OLLAMA_MODELS_EVENT, sync);
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    void call<OllamaStatus>("ollama_status")
      .then((s) => {
        // 用户已保存过聊天模型选择时不覆盖；否则套用硬件推荐值（仅会话内，不落盘）。
        if (s.recommended_model && !hasStoredChatModel()) setOllamaModelState(s.recommended_model);
      })
      .catch(() => {});
    void call<AgentCli[]>("agent_probe")
      .then((list) => {
        setAgents(list);
        const first = list.find((a) => a.available);
        if (first) setAgent(first.id);
      })
      .catch(() => {});
  }, []);

  // 落盘：文档元数据与文件归档写入 SQLite（浏览器预览自动回退 localStorage）。
  useEffect(() => {
    if (!ready || bootError) return;
    void saveDocsDb(docs).catch(() => {});
  }, [docs, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveFilesDb(files).catch(() => {});
  }, [files, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveProjectsDb(projects).catch(() => {});
  }, [projects, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveLinksDb(links).catch(() => {});
  }, [links, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveSystemsDb(systems).catch(() => {});
  }, [systems, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveNotesDb(notes).catch(() => {});
  }, [notes, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveTodosDb(todos).catch(() => {});
  }, [todos, ready, bootError]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveEventsDb(events).catch(() => {});
  }, [events, ready, bootError]);

  useEffect(() => {
    if (!ready || bootError) return;
    void saveAccountsDb(accounts).catch(() => {});
  }, [accounts, ready, bootError]);

  // 聊天记录落盘（项6）：当前会话消息变化后防抖 800ms 整表保存（流式刷新增量合并）。
  // 只保存 send() 产生过的变更（chatDirtyRef），启动恢复/打开历史不触发重写。
  useEffect(() => {
    if (!ready || bootError || !currentSessionId || !chatDirtyRef.current) return;
    const sid = currentSessionId;
    const timer = window.setTimeout(() => {
      const prev = chatSessionsRef.current;
      const existing = prev.find((s) => s.id === sid);
      const now = Date.now();
      const record: ChatSessionRecord = {
        id: sid,
        title: existing?.title ?? deriveSessionTitle(messages),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        model,
        mode,
        messages,
      };
      const next = upsertSession(prev, record);
      chatSessionsRef.current = next;
      setChatSessions(next);
      void saveChatsDb(next).catch(() => {});
    }, 800);
    return () => window.clearTimeout(timer);
  }, [messages, currentSessionId, model, mode, ready, bootError]);

  /** 新建对话：当前会话已在变更时自动落盘，这里只归档视图、开新会话。 */
  const newConversation = useCallback(() => {
    chatDirtyRef.current = false;
    setCurrentSessionId(null);
    setMessages([WELCOME_MESSAGE]);
    setActiveRound(null);
    setHistoryOpen(false);
  }, []);

  /** 打开一条历史会话并恢复其消息与模型/模式（下一次发送起继续往该会话落盘）。 */
  const openSession = useCallback((rec: ChatSessionRecord) => {
    chatDirtyRef.current = false;
    setCurrentSessionId(rec.id);
    setMessages(rec.messages.length > 0 ? rec.messages : [WELCOME_MESSAGE]);
    if (rec.model === "ollama" || rec.model === "openai" || rec.model === "claude" || rec.model === "agent") {
      setModel(rec.model);
    }
    if (rec.mode === "chat" || rec.mode === "search") setMode(rec.mode);
    setActiveRound(null);
    setHistoryOpen(false);
  }, []);

  /** 删除一条历史会话（二次确认）；删的正是当前会话时顺带新建对话。 */
  const deleteSession = useCallback((id: string) => {
    const rec = chatSessionsRef.current.find((s) => s.id === id);
    if (!window.confirm(`删除历史会话「${rec?.title ?? id}」？此操作不可恢复。`)) return;
    const next = chatSessionsRef.current.filter((s) => s.id !== id);
    chatSessionsRef.current = next;
    setChatSessions(next);
    void saveChatsDb(next).catch(() => {});
    if (id === currentSessionId) newConversation();
  }, [currentSessionId, newConversation]);
  useEffect(() => {
    try { localStorage.setItem("am_current_account", currentAccountId); } catch { /* ignore */ }
  }, [currentAccountId]);
  useEffect(() => {
    if (!ready || bootError) return;
    void saveAttachmentsDb(attachments).catch(() => {});
    setAttachmentIndex(attachments);
  }, [attachments, ready, bootError]);

  // 同步包导入合并：按 id + updatedAt 新者胜，冲突保留较新并计数；保险库按本地主密码重新加密
  const mergeSyncPayload = useCallback(async (payload: SyncPayload): Promise<string> => {
    const parts: string[] = [];
    const apply = <T extends { id: string; updatedAt?: number; createdAt?: number }>(
      label: string, local: T[], incoming: T[], set: (v: T[]) => void,
    ) => {
      if (!incoming.length) return;
      const r = mergeById(local, incoming);
      set(r.merged);
      parts.push(`${label} 新增 ${r.added}/更新 ${r.updated}${r.conflicts ? `（冲突 ${r.conflicts}，已保留较新）` : ""}`);
    };
    apply("项目", projects, payload.projects, setProjects);
    apply("关联", links, payload.links, setLinks);
    apply("系统", systems, payload.systems, setSystems);
    apply("笔记", notes, payload.notes, setNotes);
    apply("待办", todos, payload.todos, setTodos);
    apply("日程", events, payload.events, setEvents);
    apply("账号", accounts, payload.accounts, setAccounts);
    // 优化项8：聊天记录合并（仅当包内带 chats 时；旧包无此字段则完全不动现有会话）
    if (payload.chats && payload.chats.length) {
      const r = mergeById(chatSessionsRef.current, payload.chats);
      const next = sortSessions(r.merged);
      chatSessionsRef.current = next;
      setChatSessions(next);
      void saveChatsDb(next).catch(() => {});
      parts.push(`聊天记录 新增 ${r.added}/更新 ${r.updated}${r.conflicts ? `（冲突 ${r.conflicts}，已保留较新）` : ""}`);
    }
    if (payload.vault === null) parts.push("保险库：来源设备导出时未解锁，未包含");
    else if (!isUnlocked()) parts.push(`保险库：本机未解锁，跳过 ${payload.vault.length} 条（解锁后重新导入即可）`);
    else {
      let added = 0, updated = 0;
      for (const item of payload.vault) {
        const cur = listEncItems().find((i) => i.id === item.id);
        if (!cur) { await importVaultItem(item); added++; }
        else if ((item.updatedAt ?? 0) > (cur.updatedAt ?? cur.createdAt)) { await importVaultItem(item); updated++; }
      }
      parts.push(`保险库 新增 ${added}/更新 ${updated}（已按本机主密码重新加密）`);
    }
    return parts.length ? parts.join("；") : "同步包没有可合并的新数据";
  }, [projects, links, systems, notes, todos, events, accounts]);

  // 一键本地备份（优化项10）：组装当前全部数据 + 设置快照（保险库只出密文）
  const exportBackup = useCallback(async (): Promise<BackupFile> => {
    // 切块按 docId + chunkIndex 还原为 Record（allChunks 已带索引，按索引落位）
    const ordered: Record<string, string[]> = {};
    for (const c of allChunks()) {
      (ordered[c.docId] ??= []);
      ordered[c.docId][c.chunkIndex] = c.text;
    }
    const vault = await exportVaultStore();
    return buildBackupFile(
      {
        projects, links, systems, notes, todos, events, accounts,
        docs, chunks: ordered, files, chats: chatSessionsRef.current,
        vault, attachments,
      },
      collectSettingsSnapshot((k) => { try { return localStorage.getItem(k); } catch { return null; } }),
      Date.now(),
    );
  }, [projects, links, systems, notes, todos, events, accounts, docs, files, attachments]);

  // 备份恢复（优化项10）：整包覆盖写回各存储的既有保存路径；保险库整库替换密文并锁定；
  // 切块经 search.saveChunks 写回（顺带触发向量重建，向量本身不备份）；设置快照只写白名单键。
  const restoreBackup = useCallback(async (backup: BackupFile): Promise<string> => {
    const d = backup.data;
    setProjects(d.projects);
    setLinks(d.links);
    setSystems(d.systems);
    setNotes(d.notes);
    setTodos(d.todos);
    setEvents(d.events);
    setAccounts(d.accounts);
    setDocs(d.docs);
    setFiles(d.files);
    setAttachments(d.attachments);
    initChunks(d.chunks);
    for (const [docId, chunks] of Object.entries(d.chunks)) {
      void saveChunks(docId, chunks);
    }
    chatSessionsRef.current = d.chats;
    setChatSessions(d.chats);
    void saveChatsDb(d.chats).catch(() => {});
    newConversation();
    await restoreVaultStore(d.vault.meta, d.vault.items);
    const applied = applySettingsSnapshot(backup.settings, (k, v) => {
      try { localStorage.setItem(k, v); } catch { /* ignore */ }
    });
    return `恢复完成：业务数据、文档 ${d.docs.length}、聊天会话 ${d.chats.length}、保险库密文 ${d.vault.items.length} 条已写回；设置快照恢复 ${applied.length} 项（部分设置重启应用后完全生效）。保险库已锁定，请用备份来源的主密码解锁；文档向量将在语义检索使用时重建。`;
  }, [newConversation]);

  // MCP 附加快照（systems/projects/notes/todos/events/accounts）随 knowledge.json 同步
  useEffect(() => {
    setAppExtras({ projects, links, systems, notes, todos, events, accounts });
    if (ready) scheduleMcpSync(docs, files);
  }, [projects, links, systems, notes, todos, events, accounts, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // MCP 写工具 ingest 队列：轮询 server 落盘的 notes/todos/events 写入请求，导入落库后 ack（真实闭环）
  useEffect(() => {
    if (!isTauri() || !ready) return;
    let alive = true;
    const poll = async () => {
      try {
        const pending = await call<Record<string, unknown>[]>("mcp_ingest_pending");
        if (!alive || !pending.length) return;
        const doneIds: string[] = [];
        for (const req of pending) {
          const id = String(req.id ?? "");
          const kind = String(req.kind ?? "");
          const now = Date.now();
          if (kind === "note") {
            const title = String(req.title ?? "（无标题）");
            setNotes((prev) => prev.some((n) => n.id === id) ? prev : [{ id: id || uid(), title, content: String(req.content ?? title), createdAt: now, updatedAt: now }, ...prev]);
          } else if (kind === "todo") {
            setTodos((prev) => prev.some((t) => t.id === id) ? prev : [{ id: id || uid(), title: String(req.title ?? "（无标题待办）"), dueAt: typeof req.dueAt === "number" ? req.dueAt : undefined, priority: (["high", "normal", "low"].includes(String(req.priority)) ? req.priority : "normal") as Todo["priority"], status: "todo", source: "MCP", createdAt: now, updatedAt: now }, ...prev]);
          } else if (kind === "todo_done") {
            const tid = String(req.todoId ?? "");
            setTodos((prev) => prev.map((t) => (t.id === tid ? { ...t, status: "done" as const, updatedAt: now } : t)));
          } else if (kind === "event") {
            const startAt = typeof req.startAt === "number" ? req.startAt : 0;
            if (startAt > 0) setEvents((prev) => prev.some((e) => e.id === id) ? prev : [...prev, { id: id || uid(), title: String(req.title ?? "（无标题日程）"), startAt, endAt: typeof req.endAt === "number" ? req.endAt : undefined, note: typeof req.note === "string" ? req.note : undefined, createdAt: now, updatedAt: now }]);
          }
          if (id) doneIds.push(id);
        }
        if (doneIds.length) await call("mcp_ingest_ack", { ids: doneIds });
      } catch { /* server 目录未就绪时静默，下一轮再试 */ }
    };
    const timer = window.setInterval(() => void poll(), 3000);
    void poll();
    return () => { alive = false; window.clearInterval(timer); };
  }, [ready]);

  // 全局命令面板：Ctrl+K / Cmd+K
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 知识库/文件变化后自动同步到 server/data，保证 MCP 与聊天检索数据一致。
  useEffect(() => { installMcpSync(); }, []);
  useEffect(() => {
    if (!ready || bootError) return;
    scheduleMcpSync(docs, files);
  }, [docs, files, ready, bootError]);

  // 把「退出应用时是否停止 MCP」的偏好同步给 Rust（默认开启）。
  useEffect(() => {
    if (!ready || bootError || !isTauri()) return;
    void call("mcp_set_follow_main", { enabled: isMcpFollowMain() }).catch(() => {});
  }, [ready, bootError]);

  // MCP 密钥请求：轮询待授权请求（仅在桌面端）。
  useEffect(() => {
    if (!ready || bootError || !isTauri()) return;
    void refreshSecretReqs();
    const timer = window.setInterval(() => { void refreshSecretReqs(); }, 2000);
    return () => window.clearInterval(timer);
  }, [ready, bootError, refreshSecretReqs]);

  // 输入框随内容自动增高（上限 160px）
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [input]);

  // 滚动跟随：仅当用户贴在底部（距底 < 80px）时新消息/流式增量才自动拉底；
  // 用户上翻看历史时不打扰，改由「回到底部」按钮恢复跟随。
  useEffect(() => {
    const el = chatlogRef.current;
    if (el && stickBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, sending]);

  const onChatlogScroll = () => {
    const el = chatlogRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickBottomRef.current = nearBottom;
    setShowScrollDown(!nearBottom);
  };

  const jumpToBottom = () => {
    const el = chatlogRef.current;
    if (!el) return;
    stickBottomRef.current = true;
    setShowScrollDown(false);
    el.scrollTop = el.scrollHeight;
  };

  const rounds = useMemo(
    () => messages
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.role === "user")
      .map(({ m, i }, idx) => ({
        messageIndex: i,
        title: m.text.trim().replace(/\s+/g, " ").slice(0, 48) || `第 ${idx + 1} 轮`,
        kind: m.kind ?? "chat",
      })),
    [messages],
  );

  const jumpToRound = (messageIndex: number) => {
    setActiveRound(messageIndex);
    document.getElementById(`msg-${messageIndex}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  /**
   * 发送流程主体（界面批·项2 抽出）：composer 发送与「重新生成」共用同一条路径。
   * base 为该轮 user 消息之前的消息数组；sendMode 为该轮模式（重新生成时取原
   * user 消息记录的 kind，即当时模式）。内部按 ollama/agent/在线 API 分流不变。
   */
  const runConversation = async (q: string, base: ChatMessage[], sendMode: ChatMode) => {
    stickBottomRef.current = true; // 自己发新消息：恢复贴底跟随
    setShowScrollDown(false);
    // 聊天记录（项6）：首次发送时生成会话 id，之后本会话变更防抖落盘
    if (!currentSessionId) setCurrentSessionId(uid());
    chatDirtyRef.current = true;
    const userMsg: ChatMessage = { role: "user", text: q, kind: sendMode };
    const history = [...base, userMsg];
    setMessages(history);
    setActiveRound(history.length - 1);

    // 生成信息（优化项4）：统一组装 meta（模型 + 耗时 + 流式回收的 token/速度）
    const roundStartedAt = Date.now();
    const makeMeta = (modelLabel: string, stats?: StreamStats, from?: number): GenMeta => ({
      model: modelLabel,
      durationMs: Date.now() - (from ?? roundStartedAt),
      ...(stats?.tokens ? { tokens: stats.tokens } : {}),
      ...(stats?.tokPerSec ? { tokPerSec: stats.tokPerSec } : {}),
    });
    /** 流式结束后把 meta 补到最后一条 assistant 消息上（streamAssistant 统一落字后调用）。 */
    const patchStreamMeta = (modelLabel: string, stats: StreamStats | undefined, from: number) => {
      setMessages((prev) => {
        const last = prev[prev.length - 1];
        if (!last || last.role !== "assistant") return prev;
        return [...prev.slice(0, -1), { ...last, meta: makeMeta(modelLabel, stats, from) }];
      });
    };

    // 本地搜索：知识库 BM25 + 保险库（默认锁定只搜元数据）
    if (sendMode === "search") {
      let vaultHits: VaultHit[] = [];
      let locked = false;
      let vaultError = "";
      try {
        const r = await searchVault(q);
        vaultHits = r.hits;
        locked = r.locked;
      } catch (e) {
        vaultError = String(e);
      }
      const kbHits = await retrieveAsync(q, docs);
      setMessages([...history, {
        ...searchReply(q, docs, vaultHits, locked, vaultError, searchFiles(q, files), searchSystems(q, systems), kbHits),
        meta: makeMeta("本地检索"),
      }]);
      return;
    }

    // 智能聊天：自动匹配知识库 + 保险库
    const hits = await retrieveAsync(q, docs);
    let vaultHits: VaultHit[] = [];
    let vaultLocked = false;
    try {
      const r = await searchVault(q);
      vaultHits = r.hits;
      vaultLocked = r.locked;
    } catch {
      // 保险库检索失败不影响知识库与模型
    }

    const contextParts: string[] = [];
    if (hits.length > 0) {
      const originOf = (h: SearchHit) => docs.find((d) => d.id === h.docId)?.origin;
      contextParts.push(hits.map((h) => `《${h.docName}》片段 ${h.chunkIndex + 1}（来源：${originOf(h) ?? "未记录"}）：${h.text}`).join("\n---\n"));
    }
    const systemHits = searchSystems(q, systems);
    if (systemHits.length > 0) {
      contextParts.push(
        "系统导航匹配（可打开网址；凭据需用户在卡片中自行复制，勿编造）：\n" +
        systemHits.map((x) => `- ${x.name}（${x.url}）：${x.description}`).join("\n"),
      );
    }
    const fileHits = searchFiles(q, files);
    if (fileHits.length > 0) {
      contextParts.push(
        "文件/链接匹配（可打开源地址）：\n" +
        fileHits.map((f) => `- ${f.name}（${f.kind === "link" ? "链接" : "文件"}：${f.source}）`).join("\n"),
      );
    }
    if (vaultHits.length > 0) {
      contextParts.push(
        "保险库匹配（仅引用，不含明文；需要明文请由用户在卡片中复制）：\n" +
        vaultHits.map((h) => `- vault://${h.key}/${h.type.replace(/\s/g, "-")}（${h.type}${h.url ? `，${h.url}` : ""}${h.matchedSecret ? "，命中密码内容" : ""}）`).join("\n"),
      );
    }
    const context = contextParts.join("\n\n");
    const sources = [
      ...new Set([
        ...systemHits.map((x) => x.name),
        ...fileHits.map((f) => f.name),
        ...vaultHits.map((h) => `vault://${h.key}/${h.type.replace(/\s/g, "-")}`),
        ...hits.map((h) => h.docName),
      ]),
    ];

    // 本地 Agent CLI
    if (model === "agent") {
      const info = agents.find((a) => a.id === agent);
      if (!info?.available) {
        setMessages([...history, { role: "assistant", kind: sendMode, text: "未检测到可用的本地 Agent CLI。请在「设置 → 本地 Agent CLI」确认 CodeMaker / Claude Code / Codex 已安装并登录。" }]);
        return;
      }
      setSending(true);
      try {
        const prompt = context
          ? `以下是从本地知识库/保险库检索到的信息，请优先依据它们回答；保险库只提供引用，不要编造明文密码：\n${context}\n\n用户问题：${q}`
          : q;
        const text = await call<string>("agent_run", { agent, prompt });
        setMessages([...history, {
          role: "assistant", kind: sendMode, text,
          meta: makeMeta(info?.name ?? agent),
          systemHits: systemHits.length ? systemHits : undefined,
          hits: hits.length ? hits : undefined,
          vaultHits: vaultHits.length ? vaultHits : undefined,
          fileHits: fileHits.length ? fileHits : undefined,
          vaultLocked: vaultLocked || undefined,
          sources: sources.length ? sources : undefined,
        }]);
      } catch (e) {
        setMessages([...history, { role: "assistant", kind: sendMode, text: `⚠ 本地 Agent 运行失败：${e}` }]);
      } finally { setSending(false); }
      return;
    }

    // 本地 Ollama（流式：共用 streamAssistant 增量渲染）
    if (model === "ollama") {
      setSending(true);
      setStreamActive(true);
      const template: ChatMessage = {
        role: "assistant", kind: sendMode, text: "",
        systemHits: systemHits.length ? systemHits : undefined,
        hits: hits.length ? hits : undefined,
        vaultHits: vaultHits.length ? vaultHits : undefined,
        fileHits: fileHits.length ? fileHits : undefined,
        vaultLocked: vaultLocked || undefined,
        sources: sources.length ? sources : undefined,
      };
      const ctrl = new AbortController();
      streamCtrlRef.current = ctrl;
      let streamStats: StreamStats | undefined;
      const genStartedAt = Date.now();
      try {
        await streamAssistant(setMessages, history, template, (onToken) =>
          ollamaChatStream(ollamaModel, history, context || undefined, onToken, ctrl.signal, (s) => { streamStats = s; }));
        patchStreamMeta(ollamaModel, streamStats, genStartedAt);
      } catch {
        // 流开始前失败：走原有非流式/本地回退路径，标注不变
        const fallback = hits.length
          ? ragFallbackReply(q, docs)
          : vaultHits.length
            ? { role: "assistant" as const, kind: "chat" as const, text: `保险库匹配到 ${vaultHits.length} 条，已在下方卡片展示，可直接复制密码或 JSON。` }
            : mockReply("chat", model, q, docs);
        setMessages([...history, {
          ...fallback,
          kind: "chat",
          meta: makeMeta("本地回退"),
          systemHits: systemHits.length ? systemHits : undefined,
          vaultHits: vaultHits.length ? vaultHits : undefined,
          fileHits: fileHits.length ? fileHits : undefined,
          vaultLocked: vaultLocked || undefined,
          text: `⚠ Ollama 未连接或模型未就绪，以下为本地结果。\n\n${fallback.text}`,
        }]);
      } finally {
        setSending(false); setStreamActive(false);
        if (streamCtrlRef.current === ctrl) streamCtrlRef.current = null;
      }
      return;
    }

    // OpenAI / Claude（项5）：已配置 API Key 时真实流式调用；
    // 未配置 / 保险库锁定读不到 / 请求失败时回退本地模拟并在消息上如实标注。
    const fallback = hits.length
      ? ragFallbackReply(q, docs)
      : vaultHits.length
        ? { role: "assistant" as const, kind: "chat" as const, text: `保险库匹配到 ${vaultHits.length} 条，已在下方卡片展示，可直接复制密码或 JSON。` }
        : mockReply("chat", model, q, docs);
    const fallbackExtras = {
      systemHits: systemHits.length ? systemHits : undefined,
      vaultHits: vaultHits.length ? vaultHits : undefined,
      fileHits: fileHits.length ? fileHits : undefined,
      vaultLocked: vaultLocked || undefined,
    };
    const provider = model as ApiProviderId;
    let apiKey: string | null = null;
    let keyNote = "";
    try {
      const resolved = await resolveApiKey(provider);
      apiKey = resolved.key;
      if (!apiKey) {
        keyNote = resolved.source === "vault" && resolved.vaultLocked
          ? "API Key 已存入保险库，但保险库已锁定，当前为模拟回复（解锁保险库后可用）。"
          : "未配置 API Key，当前为模拟回复（到「设置 → 在线模型 API」配置后真实调用）。";
      }
    } catch (e) {
      keyNote = `API Key 读取失败（${e instanceof Error ? e.message : String(e)}），已回退模拟。`;
    }
    if (!apiKey) {
      setMessages([...history, {
        ...fallback,
        kind: "chat",
        ...fallbackExtras,
        meta: makeMeta("本地回退"),
        text: `${keyNote}\n\n${fallback.text}`,
      }]);
      return;
    }
    setSending(true);
    setStreamActive(true);
    const template: ChatMessage = {
      role: "assistant", kind: sendMode, text: "",
      hits: hits.length ? hits : undefined,
      sources: sources.length ? sources : undefined,
      ...fallbackExtras,
    };
    const ctrl = new AbortController();
    streamCtrlRef.current = ctrl;
    let streamStats: StreamStats | undefined;
    const genStartedAt = Date.now();
    try {
      await streamAssistant(setMessages, history, template, (onToken) =>
        streamApiChat(provider, apiKey as string, history, context || undefined, onToken, ctrl.signal, (s) => { streamStats = s; }));
      patchStreamMeta(loadApiConfig()[provider].model, streamStats, genStartedAt);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setMessages([...history, {
        ...fallback,
        kind: "chat",
        ...fallbackExtras,
        meta: makeMeta("本地回退"),
        text: `请求失败（${msg}），已回退模拟。\n\n${fallback.text}`,
      }]);
    } finally {
      setSending(false); setStreamActive(false);
      if (streamCtrlRef.current === ctrl) streamCtrlRef.current = null;
    }
  };

  
  const send = async () => {
    const q = input.trim();
    if (!q || sending) return;
    setInput("");
    await runConversation(q, messages, mode);
  };

  /** 重新生成（仅最后一条回复）：以原 user 消息与当时模式重走发送流程，替换该条回复。 */
  const regenerateLast = async (assistantIdx: number) => {
    if (sending) return;
    const j = prevUserIndex(messages, assistantIdx);
    if (j < 0) return;
    const prev = messages[j];
    await runConversation(prev.text, truncateAt(messages, j), prev.kind ?? mode);
  };

  /**
   * 编辑重发：截断该 user 消息及其之后全部消息，文本回填输入框并聚焦，
   * 用户改完自行 Enter 发送。截断同样置 chatDirtyRef，防抖落盘保存截断后数组。
   */
  const editResend = (idx: number) => {
    if (sending) return;
    const text = messages[idx].text;
    chatDirtyRef.current = true;
    setMessages(truncateAt(messages, idx));
    setActiveRound(null);
    setInput(text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

const lastUserQuery = (beforeIdx: number) => {
    for (let i = beforeIdx - 1; i >= 0; i--) if (messages[i].role === "user") return messages[i].text;
    return "";
  };

  // 回复操作条（界面批·项2）：最后一条 assistant 下标与导出文件名用的会话标题
  const lastAssistantIdx = messages.reduce((acc, m, i) => (m.role === "assistant" ? i : acc), -1);
  const exportTitle = chatSessions.find((s) => s.id === currentSessionId)?.title ?? deriveSessionTitle(messages);

  const agentInfo = agents.find((a) => a.id === agent);
  const loadingLabel = model === "agent"
    ? `正在运行 ${agentInfo?.name ?? agent}…（本地 CLI，可能需要几十秒）`
    : `正在请求 Ollama（${ollamaModel}）…`;

  if (!ready) return <div className="boot">正在加载本地数据…</div>;
  if (bootError) {
    return (
      <div className="boot">
        <div className="error">本地数据库加载失败：{bootError}</div>
        <div className="dim">旧 localStorage 数据未被删除，修复后可重启重试。</div>
      </div>
    );
  }

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand"><img src="/logo.png" alt="AnswerMaker" /><span>AnswerMaker</span></div>
        {NAV.map((n) => (
          <button key={n.id} className={section === n.id ? "nav on" : "nav"} onClick={() => setSection(n.id)}>
            <i className={`fa-solid ${n.icon}`} aria-hidden="true" />
            <span>{n.label}</span>
          </button>
        ))}
        <button className="nav" onClick={cycleTheme} title={`主题：${THEME_LABEL[themePref]}（点击循环切换：跟随系统 → 浅色 → 暗色）`}>
          <i className="fa-solid fa-circle-half-stroke" aria-hidden="true" />
          <span>主题 · {THEME_LABEL[themePref]}</span>
        </button>
        <div className="sidefoot">V0.2 · PRD V1.1 基线<br />Windows P0 / Mac P1</div>
      </aside>
      <main className={section === "chat" ? "main chat-main" : "main"}>
        <OllamaBootstrap onStatus={(s) => setOllamaModelState((prev) =>
          s.models.includes(prev) || s.models.includes(`${prev}:latest`) ? prev : s.recommended_model
        )} />

        <Suspense fallback={<div className="panel dim">正在加载该分区…</div>}>
        {section === "vault" && <Vault secretReqs={secretReqs} onRefreshSecrets={refreshSecretReqs} projects={projects} links={links} setLinks={setLinks} focusId={focusId} attachments={attachments} setAttachments={setAttachments} />}
        {section === "knowledge" && <Knowledge docs={docs} setDocs={setDocs} files={files} setFiles={setFiles} projects={projects} links={links} setLinks={setLinks} focusId={focusId} accounts={accounts} currentAccountId={currentAccountId} setCurrentAccountId={setCurrentAccountId} />}
        {section === "files" && <Files files={files} setFiles={setFiles} docs={docs} projects={projects} links={links} setLinks={setLinks} focusId={focusId} accounts={accounts} />}
        {section === "systems" && <Systems systems={systems} setSystems={setSystems} projects={projects} links={links} setLinks={setLinks} focusId={focusId} accounts={accounts} />}
        {section === "projects" && <Projects projects={projects} setProjects={setProjects} links={links} setLinks={setLinks} docs={docs} files={files} systems={systems} notes={notes} todos={todos} go={go} />}
        {section === "tasks" && <Tasks notes={notes} setNotes={setNotes} todos={todos} setTodos={setTodos} events={events} setEvents={setEvents} projects={projects} focusId={focusId} />}
        {section === "mcp" && <Mcp />}
        {section === "settings" && <Settings syncData={{ projects, links, systems, notes, todos, events, accounts, chats: chatSessions }} onSyncMerge={mergeSyncPayload} accountsData={{ accounts, setAccounts, docs, setDocs, files, setFiles }} feedbackDocs={docs} onOpenOnboarding={() => setOnboardingOpen(true)} backupActions={{ onExportBackup: exportBackup, onRestoreBackup: restoreBackup }} />}
        </Suspense>
        {section === "chat" && (
          <div className="chatwrap">
            <div className="chatmain">
              <div className="chatlog-wrap">
              <div className="chatlog" ref={chatlogRef} onScroll={onChatlogScroll}>
                <Briefing events={events} todos={todos} notes={notes} expiringKeys={listEncItems().filter((i) => {
                  const exp = (i as { expiresAt?: string }).expiresAt;
                  if (!exp) return false;
                  const t = new Date(exp).getTime();
                  return !Number.isNaN(t) && t - Date.now() <= 7 * 86400000 && t >= Date.now() - 86400000;
                }).length} goTasks={() => go("tasks")} />
                {messages.map((m, i) => (
                  <div key={i} id={`msg-${i}`} className={m.role === "user" ? "msg user" : "msg assistant"}>
                    {m.role === "user" && m.kind && <div className="msg-kind">{KIND_LABEL[m.kind]}</div>}
                    {m.role === "assistant"
                      ? <MarkdownBody text={m.text} streaming={streamActive && i === messages.length - 1} />
                      : <div>{m.text}</div>}
                    {m.createdItems && m.createdItems.length > 0 && (
                      <div className="created-cards">
                        {m.createdItems.map((c) => (
                          <button key={c.id} className="badge" onClick={() => go("tasks", c.id)}>
                            已创建{c.kind === "note" ? "速记" : c.kind === "todo" ? "待办" : "日程"}：{c.title}{c.when ? ` · ${c.when}` : ""}
                          </button>
                        ))}
                      </div>
                    )}
                    <MessageRefs message={m} query={lastUserQuery(i)} docs={docs} accounts={accounts} />
                    {m.vaultLocked && (
                      <div className="dim" style={{ marginTop: 6 }}>
                        保险库已锁定，密码明文未参与检索；到「保险库」解锁后可搜索密码内容。
                      </div>
                    )}
                    {m.role === "assistant" && formatGenMeta(m.meta) && (
                      <div className="msg-meta">{formatGenMeta(m.meta)}</div>
                    )}
                    {m.role === "assistant" && !(streamActive && i === messages.length - 1) && (
                      <MsgActions
                        text={m.text}
                        fileName={exportReplyFileName(exportTitle, m.text)}
                        disabled={sending}
                        onRegenerate={i === lastAssistantIdx && prevUserIndex(messages, i) >= 0
                          ? () => void regenerateLast(i)
                          : undefined}
                      />
                    )}
                    {m.role === "user" && (
                      <div className="msg-actions user-actions">
                        <button disabled={sending} onClick={() => editResend(i)} title="编辑重发：将截断这条消息之后的全部对话，文本回填到输入框，改完按 Enter 发送">
                          <i className="fa-solid fa-pen" aria-hidden="true" /> 编辑重发
                        </button>
                      </div>
                    )}
                  </div>
                ))}
                {sending && !streamActive && <div className="msg assistant"><div>{loadingLabel}</div></div>}
              </div>
              {showScrollDown && (
                <button className="scroll-down-btn" onClick={jumpToBottom} title="回到底部" aria-label="回到底部">
                  <i className="fa-solid fa-arrow-down" aria-hidden="true" />
                </button>
              )}
              </div>

              <div className="composer">
                <textarea
                  ref={inputRef}
                  className="composer-input"
                  rows={1}
                  placeholder="输入消息，Enter 发送…"
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
                />
                <div className="composer-bar">
                  <div className="composer-left">
                    <select className="chip-select" title="模型" value={model} onChange={(e) => setModel(e.target.value as ModelId)}>
                      {MODELS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                    </select>
                    {model === "ollama" && (
                      <>
                        {installedTags.length > 0 ? (
                          <>
                            <select
                              className="chip-select"
                              title="Ollama 模型（已安装列表）"
                              value={customModel ? "__custom__" : ollamaModel}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (v === "__custom__") { setCustomModel(true); return; }
                                setCustomModel(false);
                                changeOllamaModel(v);
                              }}
                            >
                              {installedTags.map((t) => <option key={t} value={t}>{t}</option>)}
                              {!customModel && !installedTags.includes(ollamaModel) && (
                                <option value={ollamaModel}>{ollamaModel}（未安装）</option>
                              )}
                              <option value="__custom__">自定义…</option>
                            </select>
                            {customModel && (
                              <input className="chip-input" title="Ollama 模型名（自定义）" value={ollamaModel}
                                onChange={(e) => changeOllamaModel(e.target.value)} placeholder="qwen2.5:3b" />
                            )}
                          </>
                        ) : (
                          <input className="chip-input" title="Ollama 模型名" value={ollamaModel}
                            onChange={(e) => changeOllamaModel(e.target.value)} placeholder="qwen2.5:3b" />
                        )}
                        <button className="mode" title="到设置页管理本地聊天模型（下载/删除/选用）" onClick={() => go("settings")}>管理模型</button>
                      </>
                    )}
                    {model === "agent" && (
                      <select className="chip-select" title="本地 Agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
                        {agents.length === 0 && <option value="">未检测到</option>}
                        {agents.map((a) => (
                          <option key={a.id} value={a.id} disabled={!a.available}>
                            {a.name}{a.available ? "" : "（未安装）"}
                          </option>
                        ))}
                      </select>
                    )}
                    <div className="modes">
                      {MODES.map((m) => (
                        <button key={m.id} className={mode === m.id ? "mode on" : "mode"} onClick={() => setMode(m.id)}>{m.label}</button>
                      ))}
                    </div>
                  </div>
                  <div className="composer-right">
                    <span className="composer-hint">Enter 发送 · Shift+Enter 换行</span>
                    {streamActive && (
                      <button className="stop-btn" onClick={stopStreaming} title="停止生成（保留已生成部分）">
                        <i className="fa-solid fa-stop" aria-hidden="true" /> 停止生成
                      </button>
                    )}
                    <button className="send-btn" disabled={sending} onClick={() => void send()} title="发送" aria-label="发送">
                      <i className="fa-solid fa-paper-plane" aria-hidden="true" />
                    </button>
                  </div>
                </div>
                {(mode === "chat" || model === "agent") && (
                  <div className="composer-note">
                    {mode === "chat" && "智能聊天会自动检索知识库与保险库；保险库仅传引用。"}
                    {mode === "chat" && model === "agent" && " "}
                    {model === "agent" && "本地 Agent 会调用所选 CLI 并以本机权限运行。"}
                  </div>
                )}
                {(model === "openai" || model === "claude") && (
                  <div className="composer-note">OpenAI / Claude：在「设置 → 在线模型 API」配置 Key 后真实流式调用；未配置或失败时回退模拟并标注。</div>
                )}
              </div>
            </div>

            <aside className="rounds">
              <div className="rounds-title">对话轮次 <span className="dim">{rounds.length}</span></div>
              <div className="rounds-actions">
                <button onClick={newConversation}>新建对话</button>
                <button onClick={() => setHistoryOpen((v) => !v)}>
                  {historyOpen ? "收起历史" : `历史会话${chatSessions.length ? `（${chatSessions.length}）` : ""}`}
                </button>
              </div>
              {historyOpen ? (
                <div className="history-panel">
                  <input
                    placeholder="搜索历史会话（标题或内容）"
                    value={historyQuery}
                    onChange={(e) => setHistoryQuery(e.target.value)}
                  />
                  {filterChatSessions(chatSessions, historyQuery).map((s) => (
                    <div key={s.id} className={s.id === currentSessionId ? "history-item on" : "history-item"}>
                      <div className="history-item-top">
                        <button className="history-open" onClick={() => openSession(s)} title={s.title}>
                          <span className="round-text">{s.title}</span>
                        </button>
                        <button className="history-del" onClick={() => deleteSession(s.id)}>删除</button>
                      </div>
                      <div className="history-meta dim">
                        {new Date(s.updatedAt).toLocaleString()} · {s.messages.filter((m) => m.role === "user").length} 轮 · {MODELS.find((m) => m.id === s.model)?.label ?? s.model}
                      </div>
                    </div>
                  ))}
                  {filterChatSessions(chatSessions, historyQuery).length === 0 && (
                    <div className="dim rounds-empty">无匹配会话</div>
                  )}
                </div>
              ) : (
                <>
                  {rounds.length === 0 && <div className="dim rounds-empty">暂无对话</div>}
                  {rounds.map((r, idx) => (
                    <button
                      key={r.messageIndex}
                      className={activeRound === r.messageIndex ? "round-item on" : "round-item"}
                      onClick={() => jumpToRound(r.messageIndex)}
                      title={r.title}
                    >
                      <span className="round-idx">#{idx + 1}</span>
                      <span className="round-text">{r.title}</span>
                      <span className={`badge kind-${r.kind}`}>{KIND_LABEL[r.kind]}</span>
                    </button>
                  ))}
                </>
              )}
            </aside>
          </div>
        )}
      </main>
      {onboardingOpen && (
        <Onboarding
          onClose={closeOnboarding}
          goSettings={() => { closeOnboarding(); setSection("settings"); }}
        />
      )}
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} docs={docs} files={files} systems={systems} projects={projects} notes={notes} todos={todos} go={go} />
      {secretReqs.length > 0 && section !== "vault" && (
        <button className="secret-toast" onClick={() => setSection("vault")}>
          <i className="fa-solid fa-key" aria-hidden="true" />
          MCP 请求读取 {secretReqs.length} 个密钥 · 去授权
        </button>
      )}
    </div>
  );
}
