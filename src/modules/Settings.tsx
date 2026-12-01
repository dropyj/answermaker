import { useEffect, useState } from "react";
import { call, isTauri } from "../bridge";
import { dbInfo, type DbInfo } from "../db";
import type { AgentCli, OllamaStatus, PopoAuthStatus } from "../types";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const fmtTime = (iso?: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
};

import { useThemePref, type ThemePref } from "../theme";
import SyncPanel, { type SyncData } from "./SyncPanel";
import BackupPanel from "./BackupPanel";
import type { BackupFile } from "../backup";
import AccountsPanel from "./AccountsPanel";
import FeedbackPanel from "./FeedbackPanel";
import ModelManagerPanel from "./ModelManager";
import ChatModelManager from "./ChatModelManager";
import ApiProvidersPanel from "./ApiProvidersPanel";
import CollapsibleSection from "../components/CollapsibleSection";
import type { Account, FileEntry, KnowledgeDoc } from "../types";
import type { Dispatch, SetStateAction } from "react";
import type { SyncPayload } from "../sync";

const THEME_OPTIONS: { id: ThemePref; label: string }[] = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "暗色" },
];

export default function Settings({ syncData, onSyncMerge, accountsData, feedbackDocs, onOpenOnboarding, backupActions }: {
  syncData?: SyncData;
  onSyncMerge?: (payload: SyncPayload) => Promise<string>;
  feedbackDocs?: KnowledgeDoc[];
  onOpenOnboarding?: () => void;
  backupActions?: {
    onExportBackup: () => Promise<BackupFile>;
    onRestoreBackup: (b: BackupFile) => Promise<string>;
  };
  accountsData?: {
    accounts: Account[];
    setAccounts: Dispatch<SetStateAction<Account[]>>;
    docs: KnowledgeDoc[];
    setDocs: Dispatch<SetStateAction<KnowledgeDoc[]>>;
    files: FileEntry[];
    setFiles: Dispatch<SetStateAction<FileEntry[]>>;
  };
} = {}) {
  const tauri = isTauri();
  const [themePref, setThemePref] = useThemePref();
  const [auth, setAuth] = useState<PopoAuthStatus | null>(null);
  const [checked, setChecked] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"" | "status" | "login" | "refresh" | "logout">("");
  const [ollama, setOllama] = useState<OllamaStatus | null>(null);
  const [agents, setAgents] = useState<AgentCli[]>([]);
  const [localMsg, setLocalMsg] = useState("");
  const [localBusy, setLocalBusy] = useState("");
  const [db, setDb] = useState<DbInfo | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateNote, setUpdateNote] = useState("");

  useEffect(() => {
    void dbInfo().then(setDb).catch(() => {});
  }, []);

  // 项4：Tauri updater 检查更新（端点 heytiger.cn/updates，签名校验）。
  // 更新服务尚未发布版本时端点返回 404，如实提示而不是报错吓人。
  const checkUpdate = async () => {
    if (!tauri) return;
    setUpdateBusy(true);
    setUpdateNote("");
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const update = await check();
      if (!update) { setUpdateNote("已是最新版本。"); return; }
      const go = window.confirm(`发现新版本 ${update.version}（当前 ${update.currentVersion}），现在下载并安装？安装后将自动重启。${update.body ? `\n\n更新说明：${update.body}` : ""}`);
      if (!go) { setUpdateNote(`已跳过 ${update.version}，可随时再检查。`); return; }
      setUpdateNote(`正在下载 ${update.version}…`);
      await update.downloadAndInstall();
      setUpdateNote("更新已安装，正在重启…");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (e) {
      setUpdateNote(`检查更新失败：${e instanceof Error ? e.message : String(e)}（若更新服务尚未发布任何版本，这属于正常现象）。`);
    } finally { setUpdateBusy(false); }
  };

  const refreshStatus = async (silent = false) => {
    if (!tauri) return;
    if (!silent) setBusy("status");
    try {
      let s = await call<PopoAuthStatus>("popo_auth_status");
      // popo-cli 在并发刷新令牌时可能瞬时读不到凭据，重试一次再判定。
      if (!s.logged_in) {
        await sleep(700);
        s = await call<PopoAuthStatus>("popo_auth_status");
      }
      setAuth(s);
      setChecked(true);
      if (!silent) setMessage(s.logged_in ? "登录状态正常" : s.message ?? "未登录");
    } catch (e) {
      setChecked(true);
      setMessage(String(e));
    } finally {
      if (!silent) setBusy("");
    }
  };

  useEffect(() => {
    void refreshStatus(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 首次 status 调用可能因 popo-cli 刷新令牌而变慢；10 秒仍未返回则自动补一次检测。
  useEffect(() => {
    if (!tauri || checked) return;
    const timer = window.setTimeout(() => { void refreshStatus(true); }, 10_000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tauri, checked]);

  const refreshLocal = async () => {
    try {
      const [s, list] = await Promise.all([
        call<OllamaStatus>("ollama_status"),
        call<AgentCli[]>("agent_probe"),
      ]);
      setOllama(s);
      setAgents(list);
    } catch (e) {
      setLocalMsg(String(e));
    }
  };

  useEffect(() => {
    if (!tauri) return;
    void refreshLocal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tauri]);

  const installOllama = async () => {
    setLocalBusy("install");
    setLocalMsg("正在通过 winget 安装 Ollama（首次约 1GB）…");
    try {
      await call("ollama_install");
      await refreshLocal();
      setLocalMsg("Ollama 安装完成");
    } catch (e) { setLocalMsg(String(e)); } finally { setLocalBusy(""); }
  };

  const startOllama = async () => {
    setLocalBusy("start");
    setLocalMsg("正在启动 Ollama 服务…");
    try {
      await call("ollama_start");
      for (let i = 0; i < 30; i++) {
        await sleep(1000);
        const s = await call<OllamaStatus>("ollama_status");
        setOllama(s);
        if (s.running) break;
      }
      setLocalMsg("Ollama 服务已启动");
    } catch (e) { setLocalMsg(String(e)); } finally { setLocalBusy(""); }
  };

  const pullModel = async () => {
    const target = ollama?.recommended_model;
    if (!target) return;
    setLocalBusy("pull");
    setLocalMsg(`正在下载推荐模型 ${target}…`);
    try {
      await call("ollama_pull", { model: target });
      for (let i = 0; i < 200; i++) {
        await sleep(3000);
        const s = await call<OllamaStatus>("ollama_status");
        setOllama(s);
        if (s.models.some((m) => m === target || m === `${target}:latest`)) {
          setLocalMsg(`${target} 已就绪`);
          break;
        }
      }
    } catch (e) { setLocalMsg(String(e)); } finally { setLocalBusy(""); }
  };

  const login = async () => {
    setBusy("login");
    setMessage("已调起浏览器，请在浏览器中完成 OpenID 登录…");
    try {
      await call("popo_auth_login");
      // popo-cli 自行打开浏览器并轮询授权；这里同步轮询状态。
      for (let i = 0; i < 75; i++) {
        await sleep(2000);
        const s = await call<PopoAuthStatus>("popo_auth_status");
        setAuth(s);
        setChecked(true);
        if (s.logged_in) {
          setMessage(`登录成功：${s.user ?? "已认证"}`);
          return;
        }
      }
      setMessage("等待登录超时。可重试，或在终端执行 popo-cli auth login 完成登录。");
    } catch (e) {
      setChecked(true);
      setMessage(String(e));
    } finally {
      setBusy("");
    }
  };

  const refreshToken = async () => {
    setBusy("refresh");
    try {
      await call("popo_auth_refresh");
      await refreshStatus(true);
      setMessage("令牌已刷新");
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy("");
    }
  };

  const logout = async () => {
    setBusy("logout");
    try {
      await call("popo_auth_logout");
      setAuth(null);
      await refreshStatus(true);
      setMessage("已登出，本地凭据已由 popo-cli 清除");
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy("");
    }
  };

  // 设置分类（布局重排）：左侧分类导航 + 右侧只显示当前分类，纯布局、功能零改动。
  // 同步分类特殊：首次打开后保持挂载（hidden 不卸载），保住面板临时状态与自动同步挂载逻辑。
  type SettingsCat = "appearance" | "accounts" | "sync" | "models" | "retrieval" | "data" | "system";
  const [cat, setCat] = useState<SettingsCat>("appearance");
  const [syncVisited, setSyncVisited] = useState(false);
  useEffect(() => { if (cat === "sync") setSyncVisited(true); }, [cat]);
  const cats: { id: SettingsCat; label: string; icon: string }[] = [
    { id: "appearance", label: "外观", icon: "fa-solid fa-palette" },
    { id: "accounts", label: "账号与数据", icon: "fa-solid fa-users-gear" },
    ...(syncData && onSyncMerge ? [{ id: "sync" as SettingsCat, label: "同步", icon: "fa-solid fa-cloud-arrow-up" }] : []),
    { id: "models", label: "模型", icon: "fa-solid fa-microchip" },
    { id: "retrieval", label: "检索与反馈", icon: "fa-solid fa-magnifying-glass-chart" },
    ...(backupActions ? [{ id: "data" as SettingsCat, label: "数据与备份", icon: "fa-solid fa-database" }] : []),
    { id: "system", label: "系统与关于", icon: "fa-solid fa-circle-info" },
  ];

  const statusBadge = !tauri
    ? <span className="badge warn">桌面端不可用</span>
    : !checked
      ? <span className="badge">检测中…</span>
      : auth?.logged_in
        ? <span className="badge ok">已登录</span>
        : <span className="badge warn">未登录</span>;

  const ollamaSummary = !tauri
    ? "浏览器预览模式不可用"
    : !ollama
      ? "检测中…"
      : `Ollama ${ollama.installed ? "已安装" : "未安装"} · 服务${ollama.running ? "运行中" : "未运行"} · 已下载 ${ollama.models.length} 个模型`;

  return (
    <div className="panel">
      <h2>设置 Settings</h2>
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {cats.map((c) => (
            <button key={c.id} className={cat === c.id ? "settings-nav-item on" : "settings-nav-item"} onClick={() => setCat(c.id)}>
              <i className={c.icon} aria-hidden="true" /> {c.label}
            </button>
          ))}
        </nav>
        <div className="settings-content">
      {cat === "appearance" && (<>
      <h3 className="settings-cat-title">外观</h3>
      <div className="card">
        <div>主题</div>
        <div className="row" style={{ margin: 0 }}>
          {THEME_OPTIONS.map((o) => (
            <label key={o.id} style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
              <input type="radio" name="am-theme" checked={themePref === o.id} onChange={() => setThemePref(o.id)} />
              {o.label}
            </label>
          ))}
        </div>
        <div className="dim">即时生效并保存在本机（am_theme）；「跟随系统」随操作系统深浅色实时切换。侧栏底部也可快捷切换。</div>
      </div>

      {onOpenOnboarding && (
        <div className="card">
          <div className="row" style={{ margin: 0 }}>
            <button onClick={onOpenOnboarding}>重新打开设置向导</button>
            <span className="dim">首次启动向导：保险库主密码 → 聊天模型 → 数据同步，四步引导（首次启动未走完时会自动打开）。</span>
          </div>
        </div>
      )}
      </>)}

      {cat === "accounts" && (<>
      <h3 className="settings-cat-title">账号与数据</h3>
      {accountsData && <AccountsPanel {...accountsData} />}
      </>)}

      {syncVisited && syncData && onSyncMerge && (
        <div style={{ display: cat === "sync" ? undefined : "none" }}>
          <h3 className="settings-cat-title">同步</h3>
          <SyncPanel data={syncData} onMerge={onSyncMerge} />
        </div>
      )}

      {cat === "retrieval" && (<>
      <h3 className="settings-cat-title">检索与反馈</h3>
      <FeedbackPanel docs={feedbackDocs ?? accountsData?.docs ?? []} />
      </>)}

      {cat === "models" && (<>
      <h3 className="settings-cat-title">模型</h3>
      <ModelManagerPanel />
      <ChatModelManager />
      </>)}

      {cat === "data" && backupActions && (<>
      <h3 className="settings-cat-title">数据与备份</h3>
      <BackupPanel {...backupActions} />
      </>)}

      {cat === "accounts" && (<>
      <h3>在线内容登录（POPO / KM）</h3>
      <p className="hint">
        复用 CodeMaker 同款 OpenID 登录，凭据由 <code>popo-cli</code> 托管，AnswerMaker 不保存 token。
      </p>

      {!tauri && (
        <p className="warnbox">
          当前是浏览器预览模式（<code>npm run dev</code>），没有本地后端。登录与在线读取请运行
          <code> npm run tauri dev</code>。
        </p>
      )}

      <div className="card">
        <div>
          登录状态：{statusBadge}
          {auth?.logged_in && auth.user && <span className="dim"> · {auth.user}</span>}
        </div>
        {auth?.logged_in && (
          <div className="dim">
            认证方式：{auth.method ?? "openid"} · 过期时间：{fmtTime(auth.expires_at)}
            {auth.device_id ? ` · 设备：${auth.device_id.slice(0, 8)}…` : ""}
          </div>
        )}
        <div className="row">
          <button disabled={!tauri || busy !== ""} onClick={login}>
            {busy === "login" ? "等待浏览器授权…" : "使用 OpenID 登录"}
          </button>
          <button disabled={!tauri || busy !== "" || !auth?.logged_in} onClick={refreshToken}>刷新令牌</button>
          <button disabled={!tauri || busy !== "" || !auth?.logged_in} onClick={logout}>登出</button>
          <button disabled={!tauri || busy !== ""} onClick={() => refreshStatus()}>重新检测</button>
        </div>
        {message && <div className={message.includes("失败") || message.includes("超时") ? "err" : "dim"}>{message}</div>}
        {!checked && tauri && <div className="dim">首次检测可能需几秒（popo-cli 会刷新令牌）；若长时间停留，可点「重新检测」。</div>}
        <div className="dim">
          依赖：<code>popo-cli</code>（<code>npm i -g @popo/cli</code>）。
        </div>
      </div>
      </>)}

      {cat === "models" && (
      <CollapsibleSection id="ollama-runtime" title="本地模型（Ollama）" summary={ollamaSummary} defaultOpen={false}>
        <div>
          安装：{ollama?.installed ? <span className="badge ok">已安装</span> : <span className="badge warn">未安装</span>}
          {" "}· 服务：{ollama?.running ? <span className="badge ok">运行中</span> : <span className="badge warn">未运行</span>}
        </div>
        {ollama && (
          <>
            <div className="dim">
              硬件：{ollama.gpu || "GPU 未识别"} · 内存 {ollama.ram_gb}GB
              {ollama.vram_gb ? ` · 显存 ${ollama.vram_gb}GB` : ""}
            </div>
            <div className="dim">推荐模型：<strong>{ollama.recommended_model}</strong> · {ollama.recommended_reason}</div>
            <div className="dim">已下载：{ollama.models.length ? ollama.models.join("、") : "—"}</div>
            <div className="dim">模型目录：<span className="mono">{ollama.models_dir}</span></div>
          </>
        )}
        <div className="row" style={{ marginBottom: 0 }}>
          {!ollama?.installed && <button disabled={!tauri || localBusy !== ""} onClick={installOllama}>安装 Ollama</button>}
          {ollama?.installed && !ollama.running && <button disabled={!tauri || localBusy !== ""} onClick={startOllama}>启动服务</button>}
          {ollama?.installed && <button disabled={!tauri || localBusy !== ""} onClick={pullModel}>下载推荐模型</button>}
          <button disabled={!tauri || localBusy !== ""} onClick={() => void refreshLocal()}>刷新</button>
        </div>
        {localMsg && <div className="dim">{localMsg}</div>}
      </CollapsibleSection>
      )}

      {cat === "models" && <ApiProvidersPanel />}

      {cat === "models" && (<>
      <h3>本地 Agent CLI</h3>
      <p className="hint">
        选择本地 Agent CLI 后会调用已安装的 CLI；仅支持固定白名单。
      </p>
      <ul className="list">
        {agents.map((a) => (
          <li key={a.id} className="card">
            <div>
              <strong>{a.name}</strong>{" "}
              {a.available ? <span className="badge ok">可用</span> : <span className="badge warn">未安装</span>}
            </div>
            {a.path && <div className="mono dim">{a.path}</div>}
          </li>
        ))}
        {agents.length === 0 && <li className="dim">未检测到本地 Agent CLI。</li>}
      </ul>
      </>)}

      {cat === "system" && (<>
      <h3 className="settings-cat-title">系统与关于</h3>
      <h3>应用更新</h3>
      <div className="card">
        <div className="row">
          <button disabled={!tauri || updateBusy} onClick={() => void checkUpdate()}>
            {updateBusy ? "检查中…" : "检查更新"}
          </button>
          <span className="dim">更新源：heytiger.cn/updates（Tauri updater 签名校验）；浏览器预览模式不可用。</span>
        </div>
        {updateNote && <p className="notice">{updateNote}</p>}
        <p className="hint">提示：安装包暂无代码签名证书，Windows 首次安装会弹 SmartScreen「未知发布者」，点「更多信息 → 仍要运行」即可；自动更新包有 updater 签名校验，不受影响。</p>
      </div>
      </>)}

      {cat === "system" && (<>
      <h3>本地数据与安全</h3>
      <ul className="list">
        <li className="card">数据目录（Windows P0）：<span className="mono">%APPDATA%/AnswerMaker/</span></li>
        <li className="card">数据目录（macOS P1）：<span className="mono">~/Library/Application Support/AnswerMaker/</span></li>
        <li className="card">保险库：桌面端 Argon2id + AES-256-GCM 信封加密（Rust 原生），浏览器/旧数据为 WebCrypto PBKDF2 格式（双读兼容，保存时自然升级）；密钥只存内存，锁定时仅展示元数据。</li>
        <li className="card">业务数据：SQLite <span className="mono">answermaker.db</span>（WAL，与数据目录同层）；首次启动自动从 localStorage 迁移，旧键保留作备份。</li>
        <li className="card">
          <div>当前数据库：<span className="mono">{db?.path ?? "—"}</span></div>
          <div className="dim">文档 {db?.docs ?? "—"} · 切块 {db?.chunks ?? "—"} · 文件 {db?.files ?? "—"} · 保险库条目 {db?.vaultItems ?? "—"}</div>
        </li>
        <li className="card">知识库：文本切块 + 本地 BM25；KM/POPO 经 popo-cli 读取；文档与切块存 SQLite。</li>
        <li className="card">MCP 网关：Node 服务端与 CLI 可用，默认端口 7361，Token 鉴权。</li>
        <li className="card">聊天：Ollama 与本地 Agent CLI 已可用；OpenAI / Claude 已接真实 API（在「模型 → 在线模型 API」配置 Key 后流式调用，Key 优先存保险库；未配置/失败时回退模拟并标注）。</li>
        <li className="card">审计日志：只记录条目 ID / 工具 / 时间，不记录明文</li>
        <li className="card">版本：AnswerMaker V0.2 · PRD 基线 V1.1（已冻结）</li>
      </ul>
      </>)}
        </div>
      </div>
    </div>
  );
}
