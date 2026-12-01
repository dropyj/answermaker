import { useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { documentDir } from "@tauri-apps/api/path";
import type { Account, CalEvent, ChatSessionRecord, Note, Project, ProjectLink, SystemEntry, Todo } from "../types";
import { call, isTauri } from "../bridge";
import { decryptAllItems, isUnlocked } from "../crypto";
import {
  buildSyncPackage, changePassword, checkServerHealth, checkSyncPassphrase, createInvite, fetchMe, formatBytes, getDevice, listInvites, listServerPackages, listSessions,
  loadIncludeChats, loadSyncSettings, login, logout, openSyncPackage, pullFromServer, pullVersionFromServer, pushToServer, register, revokeSession,
  saveIncludeChats, saveSyncSettings, setDeviceName, setSyncPassphrase, suggestedSyncFolder, SYNC_FILENAME, syncPackagePath, SyncServerError,
  type InviteInfo, type ServerPackageInfo, type ServerSessionInfo, type SyncChannel, type SyncPayload, type SyncSettings,
} from "../sync";
import {
  clearRememberedPass, clearSyncSession, getSyncSession, loadRememberedPass, markSyncSessionVerified,
  saveRememberedPass, setSyncSession, setSyncSessionPassphrase, subscribeSyncSession, syncAccountId,
  type SyncSessionState,
} from "../syncSession";

/** Rust file_info 命令的返回（路径不存在时 exists=false，不抛错）。 */
interface FileInfoResult { exists: boolean; isDir: boolean; sizeBytes: number | null; modifiedAt: number | null }

/** 数据签名（项6）：同步负载数据的长度 + 内容哈希；与上次同步签名不一致即视为本地有未同步变更。
 * 聊天记录仅在开启同步开关时计入签名（优化项8），关时签名口径与此前完全一致。 */
function dataSignature(d: SyncData, includeChats = false): string {
  const parts: unknown[] = [d.projects, d.systems, d.notes, d.todos, d.events, d.accounts, d.links];
  if (includeChats) parts.push(d.chats ?? []);
  let h = 5381;
  let len = 0;
  for (const p of parts) {
    const s = JSON.stringify(p);
    len += s.length;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  }
  return `${len}:${(h >>> 0).toString(36)}`;
}

export interface SyncData {
  projects: Project[];
  links: ProjectLink[];
  systems: SystemEntry[];
  notes: Note[];
  todos: Todo[];
  events: CalEvent[];
  accounts: Account[];
  chats?: ChatSessionRecord[]; // 优化项8：开启聊天记录同步时由 App 传入
}

/** 设置页「跨设备同步」区：零知识加密同步包 + 三类通道（文件夹 / 同步盘 / 服务器端点，均已实现）。 */
export default function SyncPanel({ data, onMerge }: {
  data: SyncData;
  onMerge: (payload: SyncPayload) => Promise<string>;
}) {
  const [settings, setSettings] = useState<SyncSettings>(() => loadSyncSettings());
  const [device, setDevice] = useState(getDevice());
  // 本会话同步口令：放在模块级单例（syncSession.ts）里，切到别的页面再回来不丢；
  // 组件 state 只是单例的镜像，pass/passVerified 仍是全面板统一的口令来源。
  const [session, setSession] = useState<SyncSessionState>(() => getSyncSession());
  useEffect(() => subscribeSyncSession(() => setSession(getSyncSession())), []);
  const pass = session.passphrase;
  const passVerified = session.verified;
  const setPass = (v: string) => setSyncSessionPassphrase(v);

  /** 口令验证通过后的统一收尾：单例标记已验证；开了「记住口令」时按当前账号标识落盘。 */
  const notePassVerified = (p: string) => {
    setSyncSession(p, true);
    const s = loadSyncSettings();
    if (s.rememberPass) saveRememberedPass(syncAccountId(s), p);
  };
  const [newPass, setNewPass] = useState(""); // 设置/修改口令流程：新口令
  const [curPass, setCurPass] = useState(""); // 设置/修改口令流程：修改时校验的当前口令
  const [newPass2, setNewPass2] = useState(""); // 设置/修改口令弹窗：确认新口令
  const [passModal, setPassModal] = useState(false); // 设置/修改口令弹窗开关（标题旁按钮打开，不常驻显示）

  useEffect(() => {
    if (!passModal) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPassModal(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [passModal]);
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [serverBusy, setServerBusy] = useState("");
  const [serverPkgs, setServerPkgs] = useState<ServerPackageInfo[] | null>(null);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authEmail, setAuthEmail] = useState(() => loadSyncSettings().accountEmail);
  const [authPass, setAuthPass] = useState(""); // 账号密码：只在内存中，不落盘、不回显
  const [inviteCode, setInviteCode] = useState("");
  const [showInvite, setShowInvite] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const [pwCur, setPwCur] = useState("");
  const [pwNew, setPwNew] = useState("");
  const [pwNew2, setPwNew2] = useState("");
  const [pwBusy, setPwBusy] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [invites, setInvites] = useState<InviteInfo[] | null>(null);
  const [newInvite, setNewInvite] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);
  // 登录设备（项5）：本账号的全部会话，可踢下线非当前设备
  const [sessions, setSessions] = useState<ServerSessionInfo[] | null>(null);
  const [sessionBusy, setSessionBusy] = useState(false);

  const refreshSessions = async () => {
    try { setSessions(await listSessions()); } catch { setSessions(null); }
  };
  const doRevokeSession = async (s: ServerSessionInfo) => {
    if (!window.confirm(`确定把设备「${s.deviceName || "未命名设备"}」（登录于 ${new Date(s.createdAt).toLocaleString()}）踢下线？该设备将立即需要重新登录。`)) return;
    setSessionBusy(true);
    setError("");
    try {
      await revokeSession(s.id);
      setMsg(`已踢下线设备「${s.deviceName || "未命名设备"}」。`);
      await refreshSessions();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSessionBusy(false); }
  };

  const loggedIn = settings.sessionToken.trim() !== "";

  // 登录态变化时确认管理员身份（只有管理员才显示邀请码面板），并加载登录设备列表
  useEffect(() => {
    if (!loggedIn) { setIsAdmin(false); setInvites(null); setNewInvite(""); setSessions(null); return; }
    void refreshSessions();
    let cancelled = false;
    (async () => {
      try {
        const me = await fetchMe();
        if (cancelled) return;
        const admin = me.role === "admin";
        setIsAdmin(admin);
        if (admin) { try { const list = await listInvites(); if (!cancelled) setInvites(list); } catch { /* 列表失败不影响同步功能 */ } }
      } catch { if (!cancelled) setIsAdmin(false); }
    })();
    return () => { cancelled = true; };
  }, [loggedIn, settings.sessionToken]);
  // 推送/拉取/版本列表可用条件：已登录，或填了高级兼容的手动设备 Token
  const serverUsable = loggedIn || settings.serverToken.trim() !== "";

  // 「记住口令」自动载入：开启记住 + 存储的账号标识与当前登录态一致时，
  // 挂载/登录后把记住的口令载入单例并静默校验；校验失败说明口令多半已变更，清掉存储并提示。
  const rememberTriedRef = useRef("");
  useEffect(() => {
    if (!settings.rememberPass) return;
    const acct = syncAccountId(settings);
    if (rememberTriedRef.current === acct) return;
    rememberTriedRef.current = acct;
    if (getSyncSession().passphrase) return; // 本会话已有口令则不覆盖
    const stored = loadRememberedPass(acct);
    if (!stored) return;
    setSyncSession(stored, false);
    void checkSyncPassphrase(stored).then((ok) => {
      if (ok) {
        markSyncSessionVerified();
      } else {
        clearRememberedPass();
        clearSyncSession();
        setMsg("记住的同步口令校验失败（口令可能已变更），已清除记住的口令，请重新输入并验证。");
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.rememberPass, settings.accountEmail, settings.sessionToken, settings.serverToken]);

  // 聊天记录纳入同步（优化项8）：独立开关，默认关；开启后 payload 附带全部会话
  const [includeChats, setIncludeChats] = useState<boolean>(() => loadIncludeChats());
  const toggleIncludeChats = (on: boolean) => {
    setIncludeChats(on);
    saveIncludeChats(on);
  };

  // 自动同步 + 冲突提示（项6）
  const [autoMsg, setAutoMsg] = useState("");
  const [remoteNotice, setRemoteNotice] = useState<null | { kind: "pull" | "conflict"; version: number; updatedAt: string; deviceName: string; localChangeAt: number }>(null);
  const sig = dataSignature(data, includeChats);
  const sigRef = useRef(sig);
  sigRef.current = sig;
  const adoptSigRef = useRef(false); // 拉取合并后，把合并结果的签名采纳为已同步基线
  const pushCoreRef = useRef<(p: string) => Promise<{ result: string; vaultCount: number | null }>>(async () => { throw new Error("推送核心未就绪"); });
  const conflictCheckedRef = useRef(false);
  const [localChangeAt, setLocalChangeAt] = useState(0);

  // 本地变更时间记录（签名偏离上次同步基线时）
  useEffect(() => {
    if (settings.lastSyncSig && sig !== settings.lastSyncSig) setLocalChangeAt((t) => t || Date.now());
    if (sig === settings.lastSyncSig) setLocalChangeAt(0);
  }, [sig, settings.lastSyncSig]);

  // 拉取合并完成后采纳新基线签名（合并引起的数据变化不算「本地未同步变更」）
  useEffect(() => {
    if (adoptSigRef.current && sig !== settings.lastSyncSig) {
      adoptSigRef.current = false;
      const next = { ...loadSyncSettings(), lastSyncSig: sig };
      saveSyncSettings(next);
      setSettings(next);
    }
  }, [sig, settings.lastSyncSig]);

  // 挂载且已登录时查一次服务器最新版本：较新则提示可拉取 / 冲突
  useEffect(() => {
    if (conflictCheckedRef.current) return;
    if (settings.channel !== "server" || !serverUsable) return;
    conflictCheckedRef.current = true;
    (async () => {
      try {
        const pkgs = await listServerPackages();
        const latest = pkgs[0];
        if (!latest) return;
        const cur = loadSyncSettings();
        const serverNewer = Date.parse(latest.updatedAt) > (cur.lastSyncAt || 0);
        if (!serverNewer) return;
        const localChanged = cur.lastSyncAt > 0 && cur.lastSyncSig !== "" && sigRef.current !== cur.lastSyncSig;
        setRemoteNotice({ kind: localChanged ? "conflict" : "pull", version: latest.version, updatedAt: latest.updatedAt, deviceName: latest.deviceName, localChangeAt: Date.now() });
      } catch { /* 冲突检查失败不打扰：手动刷新版本列表仍可用 */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.channel, serverUsable]);

  // 自动同步：开启 + 已登录 + 本会话口令已验证 + 签名变化 → 防抖 15 秒静默推送
  // 口令读 syncSession 单例；单例尚未验证时先静默校验一次（与改造前口径一致），通过后标记已验证再推。
  useEffect(() => {
    if (!settings.autoSync || settings.channel !== "server" || !serverUsable || !settings.verifier || !pass) return;
    if (sig === loadSyncSettings().lastSyncSig) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (!getSyncSession().verified) {
            if (!(await checkSyncPassphrase(pass))) return;
            if (cancelled) return;
            notePassVerified(pass);
          }
          const { result } = await pushCoreRef.current(pass);
          if (cancelled) return;
          const now = new Date();
          const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
          save({ ...loadSyncSettings(), lastSyncAt: Date.now(), lastSyncFrom: device.name, lastPushAt: Date.now(), lastPushMsg: result, lastSyncSig: sigRef.current });
          setSettings(loadSyncSettings());
          setRemoteNotice(null);
          setAutoMsg(`自动同步于 ${hhmm}（${result}）`);
        } catch (e) {
          if (!cancelled) setAutoMsg(`自动同步失败：${e instanceof Error ? e.message : String(e)}（不影响手动推送）`);
        }
      })();
    }, 15000);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, settings.autoSync, settings.channel, serverUsable, settings.verifier, pass]);


  const save = (next: SyncSettings) => { setSettings(next); saveSyncSettings(next); };

  /* ---- 本地同步文件夹状态（项1）：文件夹与包文件的存在/大小/修改时间 ---- */
  const [folderInfo, setFolderInfo] = useState<FileInfoResult | null>(null);
  const [pkgInfo, setPkgInfo] = useState<FileInfoResult | null>(null);
  const [suggestedFolder, setSuggestedFolder] = useState("");

  const refreshFileStatus = async (folder: string) => {
    const f = folder.trim();
    if (!isTauri() || !f) { setFolderInfo(null); setPkgInfo(null); return; }
    try { setFolderInfo(await call<FileInfoResult>("file_info", { path: f })); } catch { setFolderInfo(null); }
    try { setPkgInfo(await call<FileInfoResult>("file_info", { path: syncPackagePath(f) })); } catch { setPkgInfo(null); }
  };

  // 挂载与文件夹路径变化（防抖 600ms，避免逐字输入时反复 stat 半截路径）时刷新包文件状态
  useEffect(() => {
    const t = setTimeout(() => { void refreshFileStatus(settings.folderPath); }, 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings.folderPath]);

  // 建议默认文件夹只算一次：桌面端取文档目录，浏览器预览给示例文本
  useEffect(() => {
    if (isTauri()) {
      void documentDir().then((d) => setSuggestedFolder(suggestedSyncFolder(d))).catch(() => { /* 拿不到文档目录就不显示建议路径 */ });
    } else {
      setSuggestedFolder("~/Documents/AnswerMakerSync");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pickFolder = async () => {
    setError("");
    if (!isTauri()) { setError("选择文件夹仅桌面端可用，浏览器预览请在输入框里手动填写路径"); return; }
    try {
      const picked = await openDialog({ directory: true, multiple: false, title: "选择同步文件夹", defaultPath: settings.folderPath.trim() || undefined });
      if (typeof picked === "string" && picked) save({ ...settings, folderPath: picked });
    } catch (e) { setError(`打开文件夹选择器失败：${e instanceof Error ? e.message : String(e)}`); }
  };

  const openFolder = async () => {
    setError("");
    try { await call("open_path", { path: settings.folderPath.trim() }); }
    catch (e) { setError(`打开文件夹失败：${e instanceof Error ? e.message : String(e)}`); }
  };

  /** 显式验证本会话口令：通过则单例标记已验证（并按记住开关落盘），不通过给明确报错。 */
  const doVerifyPass = async () => {
    setError(""); setMsg("");
    if (!settings.verifier) { setError("尚未设置同步口令，请先点 ①「同步口令」标题旁的「设置口令」"); return; }
    if (!pass) { setError("请先输入同步口令再点「验证口令」"); return; }
    if (await checkSyncPassphrase(pass)) {
      notePassVerified(pass);
      setMsg("同步口令验证通过：本会话内导出 / 推送 / 导入 / 拉取 / 回滚可直接使用，切换到别的页面再回来也不会清。");
    } else {
      setError("同步口令不正确，请核对后重试");
    }
  };

  /** 输入框失焦时静默验一次：对了就点亮「已验证」；错了不打扰（等用户点「验证口令」看明确报错）。 */
  const verifyPassSilently = () => {
    if (!pass || passVerified || !settings.verifier) return;
    void checkSyncPassphrase(pass).then((ok) => { if (ok) notePassVerified(pass); });
  };

  /** 「记住口令」开关：关掉立即清除已存口令；打开时若当前口令已验证则顺手存下。 */
  const toggleRememberPass = (on: boolean) => {
    save({ ...settings, rememberPass: on });
    if (!on) { clearRememberedPass(); return; }
    if (passVerified && pass) saveRememberedPass(syncAccountId(loadSyncSettings()), pass);
  };

  const doSetPassphrase = async () => {
    setError(""); setMsg("");
    if (newPass.length < 6) { setError("新同步口令至少 6 位"); return; }
    if (newPass !== newPass2) { setError("两次输入的新口令不一致"); return; }
    if (settings.verifier) {
      if (!(await checkSyncPassphrase(curPass))) { setError("修改口令需先输入当前口令，且当前口令不正确"); return; }
    }
    await setSyncPassphrase(newPass);
    setSettings(loadSyncSettings());
    notePassVerified(newPass); // 设置成功后顺手填入会话单例并标记已验证，省去再输一次（单例只存内存；开了记住口令才会落盘）
    setNewPass(""); setCurPass(""); setNewPass2(""); setPassModal(false);
    setMsg("同步口令已设置（只保存校验块），并已填入「本会话同步口令」且标记为已验证。请务必牢记：丢失无法恢复。");
  };

  const buildPayload = async (): Promise<SyncPayload> => ({
    version: 1,
    deviceId: device.id,
    deviceName: device.name,
    exportedAt: Date.now(),
    vault: isUnlocked() ? await decryptAllItems() : null,
    projects: data.projects,
    links: data.links,
    systems: data.systems,
    notes: data.notes,
    todos: data.todos,
    events: data.events,
    accounts: data.accounts,
    // 优化项8：开关关时不带 chats 字段（与旧行为完全一致）；开时附带全部会话
    ...(includeChats ? { chats: data.chats ?? [] } : {}),
  });

  const download = (text: string) => {
    const blob = new Blob([text], { type: "application/octet-stream" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = SYNC_FILENAME;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const doExport = async () => {
    setError(""); setMsg("");
    if (!settings.verifier) { setError("请先在 ①「同步口令」卡里设置同步口令"); return; }
    if (!pass) { setError("请先在 ①「同步口令」卡输入本会话同步口令后再导出"); return; }
    if (!(await checkSyncPassphrase(pass))) { setError("同步口令不正确（请核对 ① 的「本会话同步口令」）"); return; }
    notePassVerified(pass);
    try {
      const payload = await buildPayload();
      const text = await buildSyncPackage(payload, pass);
      if (isTauri() && settings.folderPath && settings.channel !== "server") {
        const path = syncPackagePath(settings.folderPath);
        await call("write_text_file", { path, contents: text });
        setMsg(`已导出加密同步包到 ${path}（保险库${payload.vault ? `含 ${payload.vault.length} 条明文条目加密打包` : "未解锁，本次不含保险库条目"}）。通道里只有密文。`);
        void refreshFileStatus(settings.folderPath);
      } else {
        download(text);
        setMsg(isTauri()
          ? "已生成同步包并触发下载（未设置同步文件夹时降级为手动导出文件）。把文件放进网盘/Git 文件夹即可同步。"
          : "浏览器预览降级：已生成同步包并下载，请手动放入同步文件夹/网盘目录。");
      }
      save({ ...settings, lastSyncAt: Date.now(), lastSyncFrom: device.name });
      setSettings(loadSyncSettings());
    } catch (e) { setError(e instanceof Error ? e.message : "导出失败"); }
  };

  const doImportText = async (text: string) => {
    setError(""); setMsg("");
    if (!pass) { setError("请先在 ①「同步口令」卡输入本会话同步口令后再导入"); return; }
    try {
      const payload = await openSyncPackage(text, pass);
      notePassVerified(pass); // 能解开同步包即证明口令正确，顺手点亮已验证
      const summary = await onMerge(payload);
      save({ ...loadSyncSettings(), lastSyncAt: Date.now(), lastSyncFrom: payload.deviceName });
      setSettings(loadSyncSettings());
      setMsg(`已从「${payload.deviceName}」导入并合并：${summary}`);
    } catch (e) { setError(e instanceof Error ? e.message : "导入失败"); }
  };

  const doImportFromFolder = async () => {
    if (!settings.folderPath) { setError("请先填写同步文件夹路径"); return; }
    try {
      const text = await call<string>("read_text_file", { path: syncPackagePath(settings.folderPath) });
      await doImportText(text);
      void refreshFileStatus(settings.folderPath);
    } catch (e) { setError(`读取同步包失败：${e instanceof Error ? e.message : String(e)}`); }
  };

  /* ---- 服务器端点通道 ---- */

  const doServerTest = async () => {
    setError(""); setMsg(""); setServerBusy("health");
    try {
      if (loggedIn) {
        const me = await fetchMe();
        setSettings(loadSyncSettings());
        setMsg(`连接正常，当前登录账号：${me.email}（${settings.serverEndpoint.trim()}）`);
      } else {
        const h = await checkServerHealth();
        setMsg(`服务器连接正常：${h.service} v${h.version}（${settings.serverEndpoint.trim()}），尚未登录账号`);
      }
    } catch (e) {
      setSettings(loadSyncSettings()); // 会话过期时 sync.ts 已清本地登录态，刷新展示
      setError(e instanceof Error ? e.message : "连接测试失败");
    } finally { setServerBusy(""); }
  };

  const doAuth = async () => {
    setError(""); setMsg("");
    if (!authEmail.trim()) { setError("请输入账号邮箱"); return; }
    if (!authPass) { setError("请输入账号密码"); return; }
    setAuthBusy(true);
    try {
      const session = authMode === "login"
        ? await login(authEmail, authPass)
        : await register(authEmail, authPass, showInvite ? inviteCode : undefined);
      setSettings(loadSyncSettings());
      setAuthPass(""); // 密码不保留在界面状态里
      setMsg(`${authMode === "login" ? "登录" : "注册并登录"}成功：${session.user.email}，会话到期 ${session.expiresAt ? new Date(session.expiresAt).toLocaleString() : "—"}。推送/拉取将按该账号隔离存储。`);
    } catch (e) {
      // 服务器要求邀请码时展开邀请码输入框（保留已填邮箱/密码方便重试）
      if (e instanceof SyncServerError && (e.code === "invite_required" || e.code === "invite_invalid")) {
        setShowInvite(true);
      }
      setError(e instanceof Error ? e.message : "登录失败");
    } finally { setAuthBusy(false); }
  };

  const doLogout = async () => {
    setError(""); setMsg(""); setAuthBusy(true);
    try {
      await logout();
      clearSyncSession(); // 退出登录跟随清除：会话口令单例 + 记住的口令一并清掉
      clearRememberedPass();
      rememberTriedRef.current = "";
      setSettings(loadSyncSettings());
      setServerPkgs(null);
      setMsg("已退出登录（本地会话已清除，记住的同步口令也已清除）。手动设备 Token 若已填写仍可作为高级兼容方式使用。");
    } finally { setAuthBusy(false); }
  };

  const doChangePassword = async () => {
    setError(""); setMsg("");
    if (!pwCur) { setError("请输入当前密码"); return; }
    if (pwNew.length < 8) { setError("新密码至少 8 位"); return; }
    if (pwNew !== pwNew2) { setError("两次输入的新密码不一致"); return; }
    setPwBusy(true);
    try {
      await changePassword(pwCur, pwNew);
      setPwCur(""); setPwNew(""); setPwNew2("");
      setMsg("密码已修改，该账号在其他设备上的登录会话已全部失效（本机保持登录）。");
    } catch (e) { setError(e instanceof Error ? e.message : "修改密码失败"); }
    finally { setPwBusy(false); }
  };

  const doCreateInvite = async () => {
    setError(""); setMsg(""); setInviteBusy(true);
    try {
      const r = await createInvite();
      setNewInvite(r.code);
      try { setInvites(await listInvites()); } catch { /* 列表刷新失败不影响已生成的码 */ }
    } catch (e) { setError(e instanceof Error ? e.message : "生成邀请码失败"); }
    finally { setInviteBusy(false); }
  };

  const doCopyInvite = async () => {
    try { await navigator.clipboard.writeText(newInvite); setMsg("邀请码已复制到剪贴板。"); }
    catch { setError("复制失败，请手动选中邀请码复制"); }
  };

  /** 推送核心（项6 抽出，手动/自动共用）：构建负载 → 加密 → PUT（内部断言密文格式）。 */
  const pushCore = async (passphrase: string): Promise<{ result: string; vaultCount: number | null }> => {
    const payload = await buildPayload();
    const text = await buildSyncPackage(payload, passphrase);
    const r = await pushToServer(text); // 内部断言密文格式，绝不上传明文
    return { result: `版本 v${r.version} · ${r.size} 字节 · 服务器时间 ${new Date(r.updatedAt).toLocaleString()}`, vaultCount: payload.vault ? payload.vault.length : null };
  };
  pushCoreRef.current = pushCore;

  const doPush = async () => {
    setError(""); setMsg("");
    if (!settings.verifier) { setError("请先在 ①「同步口令」卡里设置同步口令"); return; }
    if (!pass) { setError("请先在 ①「同步口令」卡输入本会话同步口令后再推送"); return; }
    if (!(await checkSyncPassphrase(pass))) { setError("同步口令不正确（请核对 ① 的「本会话同步口令」）"); return; }
    notePassVerified(pass);
    setServerBusy("push");
    try {
      const { result, vaultCount } = await pushCore(pass);
      save({ ...loadSyncSettings(), lastSyncAt: Date.now(), lastSyncFrom: device.name, lastPushAt: Date.now(), lastPushMsg: result, lastSyncSig: sigRef.current });
      setSettings(loadSyncSettings());
      setRemoteNotice(null);
      setMsg(`已推送加密同步包到服务器：${result}（保险库${vaultCount !== null ? `含 ${vaultCount} 条条目` : "未解锁，本次未包含"}）。服务器只保存密文。`);
    } catch (e) { setSettings(loadSyncSettings()); setError(e instanceof Error ? e.message : "推送失败"); }
    finally { setServerBusy(""); }
  };

  const doPull = async () => {
    setError(""); setMsg("");
    if (!pass) { setError("请先在 ①「同步口令」卡输入本会话同步口令后再拉取"); return; }
    setServerBusy("pull");
    try {
      const payload = await pullFromServer(pass);
      notePassVerified(pass);
      const summary = await onMerge(payload);
      adoptSigRef.current = true; // 合并后的数据签名由采纳 effect 写为新基线
      save({ ...loadSyncSettings(), lastSyncAt: Date.now(), lastSyncFrom: payload.deviceName, lastPullAt: Date.now(), lastPullMsg: `来源「${payload.deviceName}」：${summary}` });
      setSettings(loadSyncSettings());
      setRemoteNotice(null);
      setMsg(`已从服务器拉取并合并（来源设备「${payload.deviceName}」）：${summary}`);
    } catch (e) { setSettings(loadSyncSettings()); setError(e instanceof Error ? e.message : "拉取失败"); }
    finally { setServerBusy(""); }
  };

  /** 版本回滚（项7）：拉取指定旧版走既有 onMerge 合并（合并语义，非硬覆盖）。 */
  const doRollback = async (p: ServerPackageInfo) => {
    setError(""); setMsg("");
    if (!pass) { setError("请先在 ①「同步口令」卡输入本会话同步口令后再回滚"); return; }
    if (!window.confirm(`把服务器 v${p.version}（设备「${p.deviceName}」，${new Date(p.updatedAt).toLocaleString()}）拉回并合并到本地？这是合并而非覆盖：本地独有数据会保留。`)) return;
    setServerBusy("rollback");
    try {
      const payload = await pullVersionFromServer(p.version, pass);
      notePassVerified(pass);
      const summary = await onMerge(payload);
      adoptSigRef.current = true;
      save({ ...loadSyncSettings(), lastSyncAt: Date.now(), lastSyncFrom: payload.deviceName, lastPullAt: Date.now(), lastPullMsg: `回滚合并到 v${p.version}：${summary}` });
      setSettings(loadSyncSettings());
      setRemoteNotice(null);
      setMsg(`已回滚合并到 v${p.version}（来源设备「${payload.deviceName}」）：${summary}。合并语义，本地独有数据未被覆盖清除。`);
    } catch (e) { setSettings(loadSyncSettings()); setError(e instanceof Error ? e.message : "回滚失败"); }
    finally { setServerBusy(""); }
  };

  const doListPkgs = async () => {
    setError(""); setMsg(""); setServerBusy("list");
    try { setServerPkgs(await listServerPackages()); }
    catch (e) { setSettings(loadSyncSettings()); setError(e instanceof Error ? e.message : "读取服务器版本列表失败"); }
    finally { setServerBusy(""); }
  };

  // 口令就绪可视化（项2 布局）：① 卡头是口令三态；③④ 卡头是「能不能直接操作」的就绪徽标
  const passStatusBadge = !settings.verifier
    ? <span className="badge warn">尚未设置口令</span>
    : passVerified
      ? <span className="badge ok">已验证</span>
      : <span className="badge warn">已设置 · 未验证</span>;
  const passReady = !!settings.verifier && !!pass && passVerified;
  const passBadge = !settings.verifier
    ? <span className="badge warn">需先在 ① 设置口令</span>
    : passReady
      ? <span className="badge ok">口令已就绪 ✓</span>
      : <span className="badge warn">需先在 ① 输入并验证口令</span>;

  return (
    <div className="sync-panel">
      <h3>跨设备同步（零知识加密）</h3>
      <div className="sync-howto">
        <strong>同步是怎么工作的</strong>
        <p>
          本机数据 → 用<strong>同步口令</strong>加密成 .amsync 同步包 → 经所选通道（文件夹 / 网盘 / 服务器）搬运 →
          另一台设备用<strong>同一个同步口令</strong>解密 → 按 id + 更新时间合并进本机（合并语义，本机独有数据不会被清掉）。
        </p>
        <ul>
          <li>
            <strong>同步口令</strong>：加密/解密同步包用，<strong>所有设备必须设成同一个</strong>；默认只保存一个校验块，口令本身不落盘（主动开启「记住口令」时除外，见口令区说明）。
            <strong>丢失无法恢复</strong>——任何人（包括服务器）都解不开同步包。本页所有导出/推送/导入/拉取/回滚都用 ①「同步口令」卡里的同一个「本会话同步口令」。
          </li>
          <li>
            <strong>服务器账号密码</strong>：只用于登录同步服务器（选服务器通道时），与解密无关；改了账号密码，已同步的包仍用原同步口令解密。
          </li>
          <li>
            <strong>通道区别</strong>：本地文件夹 = 把包写进本机一个文件夹，适合自己用文件管理/Git 搬运；
            同步盘/Git 文件夹 = 同一机制，把文件夹选在网盘或 Git 仓库目录，靠网盘/Git 把密文包搬到另一台；
            自托管服务器 = 登录账号后自动上传/下载，服务器按账号隔离、只存密文。
          </li>
          <li>保险库条目仅在本机保险库已解锁时才打包进同步包；导入后按本机主密码重新加密落库。</li>
        </ul>
      </div>
      {error && <p className="error">{error}</p>}
      {msg && <p className="notice">{msg}</p>}

      <div className="row" style={{ margin: "8px 0 0" }}>
        <input placeholder="本机设备名" value={device.name} onChange={(e) => { setDevice({ ...device, name: e.target.value }); setDeviceName(e.target.value); }} />
        <span className="dim">设备 ID：{device.id} · 上次同步：{settings.lastSyncAt ? `${new Date(settings.lastSyncAt).toLocaleString()}（来源 ${settings.lastSyncFrom || "本机"}）` : "尚未同步"}</span>
      </div>

      <div className="sync-grid">
        <section className="card sync-step">
          <div className="sync-step-head"><span className="step-no">1</span><strong>同步口令</strong>{passStatusBadge}<button className="step-head-btn" onClick={() => { setError(""); setPassModal(true); }}>{settings.verifier ? "修改口令" : "设置口令"}</button></div>
          <p className="dim" style={{ margin: 0 }}>加密 / 解密同步包用，所有设备必须设成同一个；与 ② 里登录服务器用的「账号密码」是两回事。</p>
          <label className="dim" htmlFor="sync-session-pass">本会话同步口令（③④ 的操作都用它）</label>
          <div className="row" style={{ margin: 0 }}>
            <input id="sync-session-pass" type="password" placeholder={settings.verifier ? "输入同步口令" : "尚未设置同步口令，请点标题旁「设置口令」"} value={pass} onChange={(e) => setPass(e.target.value)} onBlur={verifyPassSilently} style={{ flex: 1, minWidth: 160 }} />
            <button disabled={!pass || passVerified} onClick={() => void doVerifyPass()}>{passVerified ? "已验证" : "验证口令"}</button>
          </div>
          <div className="dim">口令保存在本会话内：切换到别的页面再回来不会清，关掉应用才清。输入后失焦会自动静默验证一次，也可点「验证口令」。</div>
          {!pass && <div className="dim">未输入时，③④ 里需要口令的按钮仍可点击，但点了会提示先来这里输入。</div>}
          <label className="dim" style={{ display: "block" }}>
            <input type="checkbox" checked={settings.rememberPass} onChange={(e) => toggleRememberPass(e.target.checked)} /> 记住口令（本机）
          </label>
          <div className="dim">开启后每台设备只需输入一次：口令跟随当前登录态保存在本机，下次打开自动载入并校验，退出登录自动清除。注意：记住后口令保存在本机（localStorage），能打开本机应用数据的人即可解密你的同步包，安全性低于每次输入；退出登录会自动清除。</div>
          {passModal && (
            <div className="modal-overlay" onClick={() => setPassModal(false)}>
              <div className="modal-card" role="dialog" aria-modal="true" aria-label={settings.verifier ? "修改同步口令" : "设置同步口令"} onClick={(e) => e.stopPropagation()}>
                <div className="modal-head">
                  <strong>{settings.verifier ? "修改同步口令" : "设置同步口令"}</strong>
                  <button className="modal-close" onClick={() => setPassModal(false)} aria-label="关闭">×</button>
                </div>
                <p className="dim" style={{ margin: 0 }}>把同步口令<strong>定下来 / 改掉</strong>（只存校验块，口令本身默认不落盘），与上方「本会话同步口令」输入是两回事。所有设备必须设成同一个，<strong>丢失无法恢复</strong>。</p>
                {error && <div className="modal-error">{error}</div>}
                {settings.verifier && <input type="password" placeholder="当前口令（先校验）" value={curPass} onChange={(e) => setCurPass(e.target.value)} autoFocus />}
                <input type="password" placeholder="新同步口令（至少 6 位）" value={newPass} onChange={(e) => setNewPass(e.target.value)} autoFocus={!settings.verifier} />
                <input type="password" placeholder="再次输入新同步口令" value={newPass2} onChange={(e) => setNewPass2(e.target.value)} />
                <div className="row" style={{ margin: 0 }}>
                  <button onClick={() => void doSetPassphrase()}>{settings.verifier ? "确认修改" : "确认设置"}</button>
                  <button onClick={() => setPassModal(false)}>取消</button>
                </div>
                <div className="dim">设置成功后会自动填入上方「本会话同步口令」并标记为已验证，不用再输一次。</div>
              </div>
            </div>
          )}
        </section>

        <section className="card sync-step">
          <div className="sync-step-head"><span className="step-no">2</span><strong>同步通道</strong></div>
          <select value={settings.channel} onChange={(e) => save({ ...settings, channel: e.target.value as SyncChannel })}>
            <option value="folder">通道：本地文件夹（已实现）</option>
            <option value="sync-drive">通道：同步盘 / Git 文件夹（同一机制，选网盘/Git 目录即可）</option>
            <option value="server">通道：自托管服务器端点（已实现）</option>
          </select>
          <div className="row">
            <label>
              <input type="checkbox" checked={includeChats} onChange={(e) => toggleIncludeChats(e.target.checked)} /> 同步聊天记录
            </label>
            <span className="dim">默认关。开启后全部聊天会话（含消息正文）会经同一零知识加密通道一起同步，同步包会明显变大；导入时按会话 id + 更新时间合并（新者胜）。旧同步包不含聊天记录，导入不会影响现有会话。</span>
          </div>
          {settings.channel !== "server" && (
          <div>
            <strong>本地同步文件夹</strong>
            <div>
              <span className="dim">当前文件夹：</span>
              {settings.folderPath.trim()
                ? <code className="mono">{settings.folderPath}</code>
                : <span className="dim">未设置（未设置时导出会降级为下载文件）</span>}
            </div>
            {settings.folderPath.trim() !== "" && (
              <div className="dim">
                同步包文件：<code className="mono">{syncPackagePath(settings.folderPath)}</code>
                <br />
                状态：
                {!isTauri()
                  ? "浏览器预览不可读本地文件（桌面端会显示包文件是否存在、大小与最后修改时间）"
                  : pkgInfo === null
                    ? "读取中…"
                    : pkgInfo.exists
                      ? <>已存在 · {formatBytes(pkgInfo.sizeBytes ?? 0)}{pkgInfo.modifiedAt ? ` · 最后修改 ${new Date(pkgInfo.modifiedAt).toLocaleString()}` : ""}</>
                      : "尚不存在（点 ④「立即导出同步包」后生成；文件夹不存在时导出会自动创建）"}
                {isTauri() && folderInfo !== null && !folderInfo.exists && "（注意：该文件夹目前还不存在，导出时会自动创建）"}
              </div>
            )}
            <input placeholder="手动输入同步文件夹路径，如 D:\Cloud\AnswerMaker 或 ~/git/answermaker-sync" value={settings.folderPath} onChange={(e) => save({ ...settings, folderPath: e.target.value })} style={{ width: "100%", boxSizing: "border-box" }} />
            <div className="row" style={{ margin: "4px 0" }}>
              <button onClick={() => void pickFolder()}>选择文件夹…</button>
              <button disabled={!settings.folderPath.trim() || !isTauri() || folderInfo?.exists === false} onClick={() => void openFolder()}>打开文件夹</button>
              {!settings.folderPath.trim() && suggestedFolder && (
                <button onClick={() => save({ ...settings, folderPath: suggestedFolder })}>使用建议路径</button>
              )}
            </div>
            {!settings.folderPath.trim() && suggestedFolder && (
              <span className="dim">建议默认位置：<code className="mono">{suggestedFolder}</code>（点「使用建议路径」只是填入，不会自动创建文件夹，导出时才建）</span>
            )}
            {!isTauri() && <span className="dim">「选择文件夹 / 打开文件夹」仅桌面端可用，浏览器预览请手动输入路径。</span>}
          </div>
        )}
        {settings.channel === "server" && (
          <>
            <input placeholder="服务器端点 URL（默认 https://heytiger.cn/amsync，可改自建端点）" value={settings.serverEndpoint} onChange={(e) => save({ ...settings, serverEndpoint: e.target.value })} style={{ width: "100%", boxSizing: "border-box" }} />
            {loggedIn ? (
              <div className="account-card">
                <div className="account-avatar">{(settings.accountEmail || authEmail || "?").trim().charAt(0).toUpperCase()}</div>
                <div className="account-meta">
                  <div className="account-email"><span className="status-dot" />{settings.accountEmail || authEmail}</div>
                  <div className="account-sub">
                    已登录 · 同步包按账号隔离存储
                    {settings.sessionExpiresAt > 0 && <> · 会话到期 {new Date(settings.sessionExpiresAt).toLocaleString()}</>}
                  </div>
                </div>
                <button className="logout-btn" disabled={authBusy} onClick={() => void doLogout()}>退出登录</button>
              </div>
            ) : (
              <>
                <select value={authMode} onChange={(e) => setAuthMode(e.target.value as "login" | "register")}>
                  <option value="login">账号：登录已有账号</option>
                  <option value="register">账号：注册新账号</option>
                </select>
                <input type="email" placeholder="账号邮箱" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} autoComplete="username" />
                <input type="password" placeholder="账号密码（不保存，只用于换取会话）" value={authPass} onChange={(e) => setAuthPass(e.target.value)} autoComplete={authMode === "login" ? "current-password" : "new-password"} />
                {authMode === "register" && showInvite && (
                  <input placeholder="邀请码（服务器已有账号后注册需要）" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} />
                )}
                <div className="row">
                  <button disabled={authBusy} onClick={() => void doAuth()}>{authBusy ? "处理中…" : authMode === "login" ? "登录" : "注册并登录"}</button>
                </div>
              </>
            )}
            {loggedIn && (
              <div>
                <div className="row">
                  <strong>登录设备</strong>
                  <button disabled={sessionBusy} onClick={() => void refreshSessions()}>刷新</button>
                </div>
                {sessions === null && <p className="dim">设备列表加载失败或尚未加载（点「刷新」重试）。</p>}
                {sessions !== null && sessions.length === 0 && <p className="dim">暂无其他登录会话。</p>}
                <ul className="list">
                  {(sessions ?? []).map((s) => (
                    <li key={s.id} className="card">
                      <div>
                        <strong>{s.deviceName || "未命名设备"}</strong>
                        {s.current && <span className="badge ok">当前设备</span>}
                      </div>
                      <div className="dim">登录于 {new Date(s.createdAt).toLocaleString()} · 会话到期 {new Date(s.expiresAt).toLocaleString()}</div>
                      {!s.current && (
                        <button disabled={sessionBusy} onClick={() => void doRevokeSession(s)}>踢下线</button>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <details>
              <summary className="dim">高级：手动 Token（兼容旧设备 Token，可不填）</summary>
              <input type="password" placeholder="设备 Token（Bearer，只存本机；已登录账号时优先用会话 Token）" value={settings.serverToken} onChange={(e) => save({ ...settings, serverToken: e.target.value })} style={{ width: "100%", boxSizing: "border-box" }} />
            </details>
            <p className="hint">
              服务器只保存 .amsync 密文包与版本元信息，保持零知识；同步包按<strong>登录账号隔离存储</strong>，不同账号互不可见。
              默认端点为官方服务（HTTPS）；也可改成自建端点。账号密码不落盘，只保存会话 Token 于本机浏览器存储，不进同步包。
            </p>
            {loggedIn && (
              <details>
                <summary className="dim">修改账号密码</summary>
                <div className="form" style={{ marginTop: 6 }}>
                  <input type="password" placeholder="当前密码" value={pwCur} onChange={(e) => setPwCur(e.target.value)} autoComplete="current-password" />
                  <input type="password" placeholder="新密码（至少 8 位）" value={pwNew} onChange={(e) => setPwNew(e.target.value)} autoComplete="new-password" />
                  <input type="password" placeholder="再次输入新密码" value={pwNew2} onChange={(e) => setPwNew2(e.target.value)} autoComplete="new-password" />
                  <button disabled={pwBusy} onClick={() => void doChangePassword()}>{pwBusy ? "提交中…" : "确认修改密码"}</button>
                </div>
                <p className="hint">改密后该账号在其他设备上的会话会全部失效。忘记密码无法自助找回（服务器不发邮件），只能由服务器管理员重置。</p>
              </details>
            )}
            {loggedIn && isAdmin && (
              <div className="invite-panel">
                <div className="invite-head">
                  <strong>邀请码管理（管理员）</strong>
                  <button disabled={inviteBusy} onClick={() => void doCreateInvite()}>{inviteBusy ? "生成中…" : "生成邀请码"}</button>
                </div>
                {newInvite && (
                  <div className="invite-new">
                    <code>{newInvite}</code>
                    <button onClick={() => void doCopyInvite()}>复制</button>
                    <span className="dim">只显示这一次，关闭面板后无法再看；用过即作废</span>
                  </div>
                )}
                {invites === null
                  ? <p className="dim">邀请码列表读取中…</p>
                  : invites.length === 0
                    ? <p className="dim">还没有生成过邀请码。生成后把码给对方，对方注册时填写即可。</p>
                    : (
                      <ul className="invite-list">
                        {invites.map((iv, i) => (
                          <li key={`${iv.createdAt}-${i}`}>
                            <span>{new Date(iv.createdAt).toLocaleString()}</span>
                            {iv.usedBy
                              ? <span className="dim">已被 {iv.usedBy} 使用</span>
                              : <span className="invite-unused">未使用</span>}
                          </li>
                        ))}
                      </ul>
                    )}
              </div>
            )}
          </>
          )}
        </section>

        {settings.channel === "server" && (
        <section className="card sync-step sync-span2">
          <div className="sync-step-head"><span className="step-no">3</span><strong>同步操作</strong>{passBadge}</div>
          {remoteNotice && (
            <div className="warnbox">
              {remoteNotice.kind === "pull" ? (
                <>服务器有新版本 v{remoteNotice.version}（设备「{remoteNotice.deviceName}」，{new Date(remoteNotice.updatedAt).toLocaleString()}），本地自上次同步后没有变更，可直接拉取合并。</>
              ) : (
                <>同步冲突：服务器有新版本 v{remoteNotice.version}（设备「{remoteNotice.deviceName}」，{new Date(remoteNotice.updatedAt).toLocaleString()}），本地在上次同步后也有变更{localChangeAt ? `（约 ${new Date(localChangeAt).toLocaleString()}）` : ""}。请选择拉取合并（保留双方数据按合并规则处理）或推送本地覆盖服务器最新版。</>
              )}
              <div className="row">
                <button disabled={serverBusy !== ""} onClick={() => void doPull()}>拉取并合并</button>
                {remoteNotice.kind === "conflict" && (
                  <button disabled={serverBusy !== ""} onClick={() => void doPush()}>推送本地版本</button>
                )}
                <button disabled={serverBusy !== ""} onClick={() => setRemoteNotice(null)}>忽略</button>
              </div>
            </div>
          )}
          <div className="row">
            <label>
              <input type="checkbox" checked={settings.autoSync} onChange={(e) => save({ ...settings, autoSync: e.target.checked })} /> 自动同步（实验）
            </label>
            <span className="dim">开启后，在 ①「同步口令」已输入且校验通过、数据有变更时，停顿 15 秒自动静默推送到服务器；失败只更新下方状态行，不弹窗。默认关。</span>
          </div>
          {autoMsg && <p className="dim">{autoMsg}</p>}
          <div className="row">
            <button disabled={settings.serverEndpoint.trim() === "" || serverBusy !== ""} onClick={() => void doServerTest()}>
              {serverBusy === "health" ? "测试中…" : "连接测试"}
            </button>
            <button disabled={!serverUsable || serverBusy !== ""} onClick={() => void doPush()}>
              {serverBusy === "push" ? "推送中…" : "立即推送到服务器"}
            </button>
            <button disabled={!serverUsable || serverBusy !== ""} onClick={() => void doPull()}>
              {serverBusy === "pull" ? "拉取中…" : "从服务器拉取并合并"}
            </button>
            <button disabled={!serverUsable || serverBusy !== ""} onClick={() => void doListPkgs()}>
              {serverBusy === "list" ? "读取中…" : "刷新服务器版本列表"}
            </button>
          </div>
          <p className="dim" style={{ marginTop: 0 }}>
            按钮用途：连接测试 = 只检查端点可达与服务身份，不传数据；立即推送到服务器 = 把本机当前数据加密打包上传，成为服务器最新版（旧版保留在下方版本列表里）；
            从服务器拉取并合并 = 下载服务器最新版、解密后合并进本机（本机独有数据保留）；刷新服务器版本列表 = 查看服务器保留的历史版本（最多 10 版）；
            版本列表旧版行尾的「回滚到此版本」= 把该历史版本拉下来合并进本机，是合并而非硬恢复。
          </p>
          {!serverUsable && <p className="hint">先在 ② 登录服务器账号（或在「高级：手动 Token」里填写设备 Token）后，推送 / 拉取 / 版本列表按钮才可用（连接测试只需端点）。推送 / 拉取 / 回滚都用 ① 的「本会话同步口令」，与账号密码无关。</p>}
          <p className="dim">
            上次推送：{settings.lastPushAt ? `${new Date(settings.lastPushAt).toLocaleString()}（${settings.lastPushMsg}）` : "尚未推送"}
            <br />
            上次拉取：{settings.lastPullAt ? `${new Date(settings.lastPullAt).toLocaleString()}（${settings.lastPullMsg}）` : "尚未拉取"}
          </p>
          {serverPkgs !== null && (
            serverPkgs.length === 0
              ? <p className="dim">服务器上暂无同步包。</p>
              : (
                <div className="pkg-list">
                  {serverPkgs.map((p, i) => (
                    <div key={p.version} className={`pkg-row${i === 0 ? " latest" : ""}`}>
                      <div className="pkg-info">
                        <div className="pkg-line">
                          <span className="pkg-ver">v{p.version}</span>
                          {i === 0 && <span className="badge ok">最新</span>}
                          <span className="pkg-device">设备「{p.deviceName}」</span>
                        </div>
                        <div className="pkg-sub">{new Date(p.updatedAt).toLocaleString()} · {formatBytes(p.size)}</div>
                      </div>
                      {i > 0 && (
                        <button className="pkg-action" disabled={serverBusy !== ""} onClick={() => void doRollback(p)}>
                          {serverBusy === "rollback" ? "回滚中…" : "回滚到此版本"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )
          )}
        </section>
        )}

        <section className={`card sync-step${settings.channel === "server" ? "" : " sync-span2"}`}>
          <div className="sync-step-head"><span className="step-no">4</span><strong>手动导入 / 导出</strong>{passBadge}</div>
          {settings.channel === "server" && (
            <p className="hint">
              服务器通道下，② 的「本地同步文件夹」不参与同步；本卡按钮仍可手动使用——「立即导出同步包」会把同步包下载成文件（不写入文件夹），
              「选择 .amsync 文件导入」可把手动拿到的包合并进本机。如需固定导出到某个文件夹，请在 ② 切换到本地文件夹 / 同步盘通道再设置路径。
            </p>
          )}
          <div className="row" style={{ margin: 0 }}>
            <button onClick={() => void doExport()}>立即导出同步包</button>
            {isTauri() && settings.channel !== "server" && <button onClick={() => void doImportFromFolder()}>从文件夹导入并合并</button>}
            <button onClick={() => fileRef.current?.click()}>选择 .amsync 文件导入</button>
            <input ref={fileRef} type="file" accept=".amsync" style={{ display: "none" }} onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void f.text().then(doImportText);
            }} />
          </div>
          <p className="dim" style={{ margin: 0 }}>
            按钮用途：立即导出同步包 = 把本机当前数据用同步口令加密打包成 .amsync 文件（文件夹/同步盘通道写入 ② 的同步文件夹，其余情况下载成文件），手动搬运 / 放网盘时用；
            从文件夹导入并合并 = 读取 ② 同步文件夹里的同步包、解密后合并进本机；选择 .amsync 文件导入 = 手动选一个同步包文件解密合并。两种导入都是合并语义，本机独有数据不会被覆盖清除。
          </p>
          {!isUnlocked() && <p className="hint">当前保险库未解锁：导出将不包含保险库条目；导入含保险库条目的同步包时，保险库部分会被跳过并提示。</p>}
        </section>
      </div>
    </div>
  );
}
