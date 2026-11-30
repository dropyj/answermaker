import type { SyncSettings } from "./sync";

/**
 * 同步口令的「本会话」保持（模块级单例）。
 *
 * 此前口令只存在 SyncPanel 组件 state 里，切到别的页面组件一卸载就清空，
 * 用户每次回到同步页都要重输。现在口令放在模块单例里：组件卸载不丢，
 * 切页回来口令与「已验证」状态都在；只有刷新/关闭应用才清（仍只存内存）。
 *
 * 可选「记住口令」（SyncSettings.rememberPass，默认关）：开启后口令另存
 * localStorage `am_sync_pass`（带账号标识），下次打开面板时按当前登录账号
 * 自动载入并静默校验。安全口径见面板开关旁文案：能打开本机应用数据的人
 * 即可拿到它并解密同步包，安全性低于每次输入；退出登录会自动清除。
 * 口令绝不写入 .amsync 同步设置、日志或审计。
 */

export const SYNC_SESSION_EVENT = "am:sync-session-changed";
export const SYNC_PASS_STORAGE_KEY = "am_sync_pass";

export interface SyncSessionState {
  passphrase: string;
  /** 本会话是否已通过 checkSyncPassphrase 校验（口令被改动即失效）。 */
  verified: boolean;
}

let state: SyncSessionState = { passphrase: "", verified: false };
const listeners = new Set<() => void>();

function emit() {
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* 单个订阅者出错不影响其他订阅者 */ }
  }
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SYNC_SESSION_EVENT));
  } catch { /* ignore */ }
}

/** 当前会话口令状态（返回拷贝，外部改不动单例）。 */
export function getSyncSession(): SyncSessionState {
  return { ...state };
}

/** 订阅单例变化，返回取消订阅函数。 */
export function subscribeSyncSession(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** 输入框改口令：值变了就把已验证状态作废（新口令还没验过）。 */
export function setSyncSessionPassphrase(pass: string): void {
  if (pass === state.passphrase) return;
  state = { passphrase: pass, verified: false };
  emit();
}

/** 整体设置（设置口令成功、记住口令载入等场景用）。 */
export function setSyncSession(pass: string, verified: boolean): void {
  if (pass === state.passphrase && verified === state.verified) return;
  state = { passphrase: pass, verified };
  emit();
}

/** 标记当前口令已验证（校验通过/动作解密成功后调用）；空口令不标记。 */
export function markSyncSessionVerified(): void {
  if (!state.passphrase || state.verified) return;
  state = { ...state, verified: true };
  emit();
}

/** 清空会话口令（退出登录时调用）。 */
export function clearSyncSession(): void {
  if (!state.passphrase && !state.verified) return;
  state = { passphrase: "", verified: false };
  emit();
}

/**
 * 记住口令用的账号标识：已登录服务器账号 → 账号邮箱；只有手动设备 Token
 * （旧兼容路径）→ "legacy"；未登录（仅本地文件夹/同步盘通道）→ "local"。
 * 载入时标识必须与当前一致才自动填，避免把 A 账号记住的口令带进 B 账号。
 */
export function syncAccountId(s: Pick<SyncSettings, "sessionToken" | "accountEmail" | "serverToken">): string {
  if (s.sessionToken.trim()) return s.accountEmail.trim() || "legacy";
  if (s.serverToken.trim()) return "legacy";
  return "local";
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** 把口令按账号标识存入本机存储（仅 rememberPass 开启时调用）。 */
export function saveRememberedPass(account: string, pass: string, storage: StorageLike | null = defaultStorage()): void {
  if (!account || !pass) return;
  try {
    storage?.setItem(SYNC_PASS_STORAGE_KEY, JSON.stringify({ account, pass }));
  } catch { /* 存储不可用时静默：退化为不记住 */ }
}

/** 读取记住的口令：存储里的账号标识与当前账号一致才返回，否则返回 null（不自动清除，留待调用方决定）。 */
export function loadRememberedPass(account: string, storage: StorageLike | null = defaultStorage()): string | null {
  try {
    const raw = storage?.getItem(SYNC_PASS_STORAGE_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw) as { account?: unknown; pass?: unknown };
    if (j.account !== account || typeof j.pass !== "string" || !j.pass) return null;
    return j.pass;
  } catch {
    return null;
  }
}

/** 清除记住的口令（关开关、退出登录、记住的口令校验失败时调用）。 */
export function clearRememberedPass(storage: StorageLike | null = defaultStorage()): void {
  try {
    storage?.removeItem(SYNC_PASS_STORAGE_KEY);
  } catch { /* ignore */ }
}
