// 一键本地备份/恢复（优化项10）：把全部本地数据打成一个 .ambak JSON 文件，
// 换机/灾备时整包恢复。与跨设备同步（.amsync）的区别：备份是本机明文结构
// 文件（保险库只含密文，见下），不做通道传输，定位是整机迁移与灾难恢复。
//
// 覆盖：业务数据（项目/关联/系统/笔记/待办/日程/账号）、知识库文档 + 切块
// 正文（向量不备份，恢复后按需重建）、文件索引、聊天记录、保险库密文存储
// （meta + 密文条目，未解锁也能备，明文永不进备份）、保险库附件（密文记录）、
// 关键 localStorage 设置快照（白名单制）。
// 明确排除（不进备份）：
//   - am_sync_pass        记住的同步口令（凭据）
//   - am_api_keys         明文 API Key 回退存储（凭据；保险库可用时 Key 在密文里随保险库备份）
//   - am_sync_settings 内的 sessionToken / serverToken（登录态/设备 Token，快照时剥离）
//   - am_vault            V0.1 旧版保险库明文键（历史明文，绝不扩散）
//   - am_doc_vectors      向量（可由切块重建）
// 组装/摘要/排除的纯函数在本文件，供 scripts/backup-check.mjs 自查；
// 实际读写 localStorage 与各存储的编排在 App.tsx / BackupPanel.tsx。

import type {
  Account, CalEvent, ChatSessionRecord, FileEntry, KnowledgeDoc, Note,
  Project, ProjectLink, SystemEntry, Todo,
} from "./types";
import type { AttachmentRecord } from "./attachments";

export const BACKUP_FORMAT = "answermaker-backup";
export const BACKUP_VERSION = 1;
export const BACKUP_FILENAME = "AnswerMaker-backup.ambak";

export interface BackupData {
  projects: Project[];
  links: ProjectLink[];
  systems: SystemEntry[];
  notes: Note[];
  todos: Todo[];
  events: CalEvent[];
  accounts: Account[];
  docs: KnowledgeDoc[];
  /** 文档切块正文（docId → 切块数组）；向量不备份，恢复后重建。 */
  chunks: Record<string, string[]>;
  files: FileEntry[];
  chats: ChatSessionRecord[];
  /** 保险库密文存储：meta（盐/校验块等）+ 密文条目；绝不含明文。 */
  vault: { meta: unknown | null; items: unknown[] };
  /** 保险库附件（密文记录）。 */
  attachments: AttachmentRecord[];
}

export interface BackupFile {
  format: string;
  version: number;
  exportedAt: number;
  data: BackupData;
  settings: Record<string, unknown>;
}

/** 设置快照白名单：只有这些 localStorage 键会进备份。 */
export const SETTINGS_SNAPSHOT_KEYS = [
  "am_theme",
  "am_chat_model",
  "am_model_registry",
  "am_semantic_settings",
  "am_download_source",
  "am_api_providers",
  "am_sync_settings",
  "am_sync_include_chats",
  "am_device",
  "am_vault_autolock",
  "am_mcp_lan",
  "am_mcp_follow_main",
  "am_current_account",
  "am_onboarded",
] as const;

/** 明确排除清单（文档与 UI 提示同口径）。 */
export const BACKUP_EXCLUDED_KEYS = [
  "am_sync_pass", // 记住的同步口令
  "am_api_keys", // 明文 API Key 回退存储
  "am_vault", // V0.1 旧版保险库明文
  "am_doc_vectors", // 向量（可重建）
] as const;

/** 同步设置快照脱敏：剥离会话 Token 与手动设备 Token（登录态不进备份）。 */
export function sanitizeSyncSettings(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const s = { ...(value as Record<string, unknown>) };
  if ("sessionToken" in s) s.sessionToken = "";
  if ("serverToken" in s) s.serverToken = "";
  if ("sessionExpiresAt" in s) s.sessionExpiresAt = 0;
  return s;
}

/** 按白名单收集设置快照：值按 JSON 解析（解析失败保留原字符串）；同步设置脱敏。 */
export function collectSettingsSnapshot(
  get: (key: string) => string | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SETTINGS_SNAPSHOT_KEYS) {
    const raw = get(key);
    if (raw === null || raw === undefined) continue;
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* 非 JSON 值保留原样 */ }
    if (key === "am_sync_settings") value = sanitizeSyncSettings(value);
    out[key] = value;
  }
  return out;
}

/** 把快照写回（只接受白名单键，文件里混入的其它键一律忽略）。 */
export function applySettingsSnapshot(
  settings: Record<string, unknown>,
  set: (key: string, value: string) => void,
): string[] {
  const applied: string[] = [];
  for (const key of SETTINGS_SNAPSHOT_KEYS) {
    if (!(key in settings)) continue;
    const v = settings[key];
    set(key, typeof v === "string" ? v : JSON.stringify(v));
    applied.push(key);
  }
  return applied;
}

/** 组装备份文件对象。 */
export function buildBackupFile(
  data: BackupData,
  settings: Record<string, unknown>,
  exportedAt: number,
): BackupFile {
  return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt, data, settings };
}

/** 备份摘要：导出时间 + 各部分条数（恢复前展示给用户确认）。 */
export function summarizeBackup(b: BackupFile): { exportedAt: number; counts: Record<string, number> } {
  const d = b.data;
  const chunkCount = Object.values(d.chunks).reduce((s, arr) => s + arr.length, 0);
  return {
    exportedAt: b.exportedAt,
    counts: {
      项目: d.projects.length,
      关联: d.links.length,
      系统: d.systems.length,
      笔记: d.notes.length,
      待办: d.todos.length,
      日程: d.events.length,
      账号: d.accounts.length,
      文档: d.docs.length,
      切块: chunkCount,
      文件: d.files.length,
      聊天会话: d.chats.length,
      保险库条目: d.vault.items.length,
      附件: d.attachments.length,
    },
  };
}

const asArray = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

/**
 * 解析并校验备份文件文本：format/version 不符直接拒绝；
 * 各数据段缺失或形状不对时按空处理（容忍后续版本增段）。
 */
export function parseBackupFile(
  text: string,
): { ok: true; backup: BackupFile } | { ok: false; error: string } {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, error: "文件不是合法 JSON" }; }
  if (!raw || typeof raw !== "object") return { ok: false, error: "文件结构不正确" };
  const f = raw as Partial<BackupFile>;
  if (f.format !== BACKUP_FORMAT) return { ok: false, error: "不是 AnswerMaker 备份文件（format 不符）" };
  if (f.version !== BACKUP_VERSION) return { ok: false, error: `备份版本不受支持（version=${String(f.version)}，当前仅支持 ${BACKUP_VERSION}）` };
  if (!f.data || typeof f.data !== "object") return { ok: false, error: "备份缺少 data 段" };
  const d = f.data as Partial<BackupData>;
  const chunksRaw = (d.chunks && typeof d.chunks === "object" && !Array.isArray(d.chunks))
    ? (d.chunks as Record<string, unknown>) : {};
  const chunks: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(chunksRaw)) {
    if (Array.isArray(v)) chunks[k] = v.filter((x): x is string => typeof x === "string");
  }
  const vaultRaw = (d.vault && typeof d.vault === "object")
    ? (d.vault as { meta?: unknown; items?: unknown }) : {};
  const backup: BackupFile = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: typeof f.exportedAt === "number" ? f.exportedAt : 0,
    settings: (f.settings && typeof f.settings === "object" && !Array.isArray(f.settings))
      ? (f.settings as Record<string, unknown>) : {},
    data: {
      projects: asArray<Project>(d.projects),
      links: asArray<ProjectLink>(d.links),
      systems: asArray<SystemEntry>(d.systems),
      notes: asArray<Note>(d.notes),
      todos: asArray<Todo>(d.todos),
      events: asArray<CalEvent>(d.events),
      accounts: asArray<Account>(d.accounts),
      docs: asArray<KnowledgeDoc>(d.docs),
      chunks,
      files: asArray<FileEntry>(d.files),
      chats: asArray<ChatSessionRecord>(d.chats),
      vault: { meta: vaultRaw.meta ?? null, items: asArray<unknown>(vaultRaw.items) },
      attachments: asArray<AttachmentRecord>(d.attachments),
    },
  };
  return { ok: true, backup };
}
