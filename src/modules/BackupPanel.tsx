import { useState } from "react";
import { call, isTauri } from "../bridge";
import {
  BACKUP_EXCLUDED_KEYS, BACKUP_FILENAME, parseBackupFile, summarizeBackup, type BackupFile,
} from "../backup";

/**
 * 一键本地备份/恢复（优化项10）：导出一个 .ambak 文件（业务数据 + 文档/切块 +
 * 文件索引 + 聊天记录 + 保险库密文 + 设置快照），恢复时先展示摘要、二次确认
 * 后整包覆盖。组装与写回编排在 App（各存储的 setter 都在那里），本组件只做
 * 文件读写与交互。排除清单与 backup.ts 同口径，见下方提示文案。
 */
export default function BackupPanel({ onExportBackup, onRestoreBackup }: {
  onExportBackup: () => Promise<BackupFile>;
  onRestoreBackup: (b: BackupFile) => Promise<string>;
}) {
  const [busy, setBusy] = useState<"" | "export" | "restore">("");
  const [msg, setMsg] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<BackupFile | null>(null);

  const doExport = async () => {
    setBusy("export"); setMsg(""); setError("");
    try {
      const backup = await onExportBackup();
      const text = JSON.stringify(backup, null, 2);
      if (isTauri()) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const path = await save({ defaultPath: BACKUP_FILENAME, filters: [{ name: "AnswerMaker 备份", extensions: ["ambak", "json"] }] });
        if (!path) { setBusy(""); return; } // 用户取消
        await call("write_text_file", { path, contents: text });
        setMsg(`备份已导出到 ${path}。`);
      } else {
        const blob = new Blob([text], { type: "application/json;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = BACKUP_FILENAME;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setMsg("备份文件已下载。");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "导出备份失败");
    } finally { setBusy(""); }
  };

  const onPickFile = async (file: File) => {
    setMsg(""); setError(""); setPending(null);
    try {
      const text = await file.text();
      const r = parseBackupFile(text);
      if (!r.ok) { setError(r.error); return; }
      setPending(r.backup);
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取备份文件失败");
    }
  };

  const doRestore = async () => {
    if (!pending) return;
    if (!window.confirm("恢复将覆盖当前全部数据（业务数据、文档、聊天记录、保险库密文与设置快照），确定继续？")) return;
    setBusy("restore"); setError("");
    try {
      const note = await onRestoreBackup(pending);
      setMsg(note);
      setPending(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "恢复失败");
    } finally { setBusy(""); }
  };

  const summary = pending ? summarizeBackup(pending) : null;

  return (
    <>
      <h3>数据备份与恢复</h3>
      <div className="card">
        <div className="row">
          <button disabled={busy !== ""} onClick={() => void doExport()}>
            {busy === "export" ? "导出中…" : "导出备份（.ambak）"}
          </button>
          <label className="attach-label">
            选择备份文件恢复
            <input type="file" accept=".ambak,.json,application/json" style={{ display: "none" }} onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void onPickFile(f);
            }} />
          </label>
        </div>
        <p className="hint">
          备份覆盖：业务数据、知识库文档与切块正文（向量不备份，恢复后重建）、文件索引、聊天记录、
          保险库密文条目与附件（只备密文，未解锁也能导出，明文永不进备份）、关键设置快照。
          明确不进备份：{BACKUP_EXCLUDED_KEYS.join("、")}（同步口令/明文 API Key/旧版明文/向量）以及同步登录态与设备 Token（设置快照中已剥离）。
          备份文件本身未加密，请存放在可信位置。
        </p>
        {error && <p className="error">{error}</p>}
        {msg && <p className="notice">{msg}</p>}
        {pending && summary && (
          <div className="card banner">
            <div><strong>待恢复备份</strong> · 导出于 {summary.exportedAt ? new Date(summary.exportedAt).toLocaleString() : "未知时间"}</div>
            <div className="dim">
              {Object.entries(summary.counts).map(([k, v]) => `${k} ${v}`).join(" · ")}
            </div>
            <div className="row">
              <button disabled={busy !== ""} onClick={() => void doRestore()}>
                {busy === "restore" ? "恢复中…" : "确认恢复（覆盖当前数据）"}
              </button>
              <button disabled={busy !== ""} onClick={() => setPending(null)}>取消</button>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
