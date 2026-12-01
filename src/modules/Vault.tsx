import { useEffect, useState } from "react";
import type { Project, ProjectLink, SecretRequest, VaultItem, VaultType } from "../types";
import ProjectPicker from "./ProjectPicker";
import { exportAttachment, makeAttachment, type AttachmentRecord } from "../attachments";
import { touchLastUsed, type VaultEnv } from "../crypto";
import { vaultRef } from "../types";
import { call } from "../bridge";
import {
  addVaultItem, auditNoPlaintext, clearLegacyItems, decryptAllItems, decryptVaultItem, deleteVaultItem,
  hasVaultMeta, isUnlocked, listEncItems, lockVault, migrateLegacyItems, readLegacyItems,
  setupMasterPassword, unlockVault, updateVaultItemMeta, type EncVaultItem,
} from "../crypto";
import { parseVaultCandidates, type CandidateConfidence, type VaultCandidate } from "../vaultParse";
import { analyzeVaultHealth, type VaultFinding } from "../vaultHealth";

const FINDING_LEVEL_LABEL: Record<VaultFinding["level"], string> = { high: "高风险", medium: "中风险", low: "低风险" };
const FINDING_KIND_LABEL: Record<VaultFinding["kind"], string> = {
  duplicate: "同值复用", weak: "弱口令", expired: "已过期", expiring: "临近到期", empty: "空值", placeholder: "占位符",
};

const TYPES: VaultType[] = ["ssh key", "api key", "account", "token", "certificate", "file"];

const AUTOLOCK_KEY = "am_vault_autolock";
const AUTOLOCK_MS = 5 * 60 * 1000;

/** 复制敏感内容后 30 秒自动清空剪贴板：清空前先读回比对，仍是刚复制的
 * 内容才清，避免误删用户期间新复制的东西；读不到剪贴板（浏览器预览或
 * 权限不足）时跳过清空，不强行写空串误伤用户。 */
function scheduleClipboardClear(text: string) {
  window.setTimeout(async () => {
    try {
      const current = await navigator.clipboard.readText();
      if (current === text) await navigator.clipboard.writeText("");
    } catch { /* 无法读回时不强行清空 */ }
  }, 30_000);
}

/** 匹配识别候选（优化项5）：真实解析结果 + 勾选态；key/type/account 可在入库前编辑。 */
interface ParseCandidate extends VaultCandidate { id: string; checked: boolean }
const CONFIDENCE_LABEL: Record<CandidateConfidence, string> = { high: "高", medium: "中", low: "低" };

export default function Vault({
  secretReqs = [],
  onRefreshSecrets,
  projects = [],
  links = [],
  setLinks,
  focusId,
  attachments = [],
  setAttachments,
}: {
  secretReqs?: SecretRequest[];
  onRefreshSecrets?: () => void;
  projects?: Project[];
  links?: ProjectLink[];
  setLinks?: (next: ProjectLink[]) => void;
  focusId?: string | null;
  attachments?: AttachmentRecord[];
  setAttachments?: (next: AttachmentRecord[]) => void;
}) {
  const [hasMeta, setHasMeta] = useState(() => hasVaultMeta());
  const [unlocked, setUnlocked] = useState(() => isUnlocked());
  const [encItems, setEncItems] = useState<EncVaultItem[]>(() => listEncItems());
  const [copied, setCopied] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [legacy, setLegacy] = useState<VaultItem[] | null>(() => readLegacyItems());
  const [form, setForm] = useState<Partial<VaultItem>>({ type: "api key", key: "", value: "", account: "", url: "" });
  const [formHealth, setFormHealth] = useState<{ expiresAt: string; env: VaultEnv | "" }>({ expiresAt: "", env: "" });
  const [candidates, setCandidates] = useState<ParseCandidate[]>([]);
  const [scanned, setScanned] = useState("");
  const [parseText, setParseText] = useState("");
  const [parseMsg, setParseMsg] = useState("");
  const [healthFindings, setHealthFindings] = useState<VaultFinding[] | null>(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editKey, setEditKey] = useState("");
  const [editType, setEditType] = useState<VaultType>("api key");
  const [editUrl, setEditUrl] = useState("");
  const [editExpires, setEditExpires] = useState("");
  const [editEnv, setEditEnv] = useState<VaultEnv | "">("");
  const [autoLock, setAutoLock] = useState(() => {
    try { return localStorage.getItem(AUTOLOCK_KEY) !== "0"; } catch { return true; }
  });

  const refresh = () => { setEncItems(listEncItems()); setHasMeta(hasVaultMeta()); setLegacy(readLegacyItems()); };
  useEffect(() => { refresh(); }, []);
  useEffect(() => {
    if (!focusId) return;
    document.querySelector(`[data-focus="${CSS.escape(focusId)}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusId, encItems]);

  const changeAutoLock = (enabled: boolean) => {
    setAutoLock(enabled);
    try { localStorage.setItem(AUTOLOCK_KEY, enabled ? "1" : "0"); } catch { /* ignore */ }
  };

  // 闲置自动锁定：解锁后 5 分钟无鼠标/键盘活动则清除会话密钥。
  // 本面板仅在保险库分区挂载，切换分区即卸载、计时取消，活动口径即「保险库页内活动」。
  useEffect(() => {
    if (!unlocked || !autoLock) return;
    let timer = 0;
    const arm = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        lockVault();
        setUnlocked(false);
        setNotice("闲置超过 5 分钟，保险库已自动锁定（会话密钥已从内存清除）。");
      }, AUTOLOCK_MS);
    };
    arm();
    window.addEventListener("mousedown", arm);
    window.addEventListener("keydown", arm);
    window.addEventListener("click", arm);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("mousedown", arm);
      window.removeEventListener("keydown", arm);
      window.removeEventListener("click", arm);
    };
  }, [unlocked, autoLock]);

  const doSetup = async () => {
    setError(""); setNotice("");
    if (password.length < 8) { setError("主密码至少 8 位"); return; }
    if (password !== password2) { setError("两次输入的主密码不一致"); return; }
    await setupMasterPassword(password);
    setPassword(""); setPassword2("");
    setUnlocked(true); refresh();
    setNotice(legacy && legacy.length > 0 ? "主密码已设置并解锁。下方可一键迁移旧版明文数据（重新加密）或清空。" : "主密码已设置，保险库已解锁。条目将以 AES-GCM 256 加密后保存。");
  };

  const doUnlock = async () => {
    setError(""); setNotice("");
    try {
      await unlockVault(password);
      setPassword(""); setUnlocked(true); refresh();
      setNotice("已解锁。密钥仅保存在内存中，锁定后立即清除。");
    } catch (e) { setError(e instanceof Error ? e.message : "解锁失败"); }
  };

  const doLock = () => { lockVault(); setUnlocked(false); setHealthFindings(null); setNotice("已锁定，会话密钥已从内存清除。"); };

  /** 健康检查（优化项6）：手动触发，解密仅在内存中进行，结果不落盘。 */
  const runHealth = async () => {
    setError(""); setHealthBusy(true);
    try {
      const plain = await decryptAllItems();
      setHealthFindings(analyzeVaultHealth(plain.map((p) => ({
        key: p.key, type: p.type, value: p.value, account: p.account, expiresAt: p.expiresAt,
      }))));
    } catch (e) {
      setError(e instanceof Error ? e.message : "健康检查失败");
    } finally { setHealthBusy(false); }
  };

  const doMigrate = async () => {
    setError("");
    const known = (legacy ?? []).map((i) => i.value);
    const n = await migrateLegacyItems();
    const leaks = auditNoPlaintext(known);
    refresh();
    setNotice(leaks.length === 0
      ? `迁移完成：${n} 条旧数据已重新加密入库，旧明文已删除；自查通过——落盘数据中未发现任何明文 value。`
      : `迁移完成 ${n} 条，但自查发现疑似明文残留，请联系开发者检查。`);
  };

  const doClearLegacy = () => { clearLegacyItems(); refresh(); setNotice("旧版明文数据已清空，未做迁移。"); };

  const copyItem = async (enc: EncVaultItem) => {
    // 授权确认：仅在本地解密后写剪贴板，不明文上屏
    if (!window.confirm("授权确认：复制该条目的 JSON 源数据（含明文 value）？\n（解密只在本地内部发生，AI 只持有 vault:// 引用）")) return;
    try {
      const item = await decryptVaultItem(enc);
      const payload = { id: item.id, key: item.key, value: item.value, type: item.type, account: item.account, url: item.url };
      const text = JSON.stringify(payload, null, 2);
      await navigator.clipboard.writeText(text);
      setCopied(enc.id);
      window.setTimeout(() => setCopied(null), 1500);
      setNotice("已复制到剪贴板；30 秒后自动清空（期间若复制了其他内容，不会误删）。");
      scheduleClipboardClear(text);
      void touchLastUsed(enc.id).then(refresh).catch(() => {});
    } catch (e) { setError(e instanceof Error ? e.message : "复制失败"); }
  };

  const exportRefs = () => {
    const mk = (i: { id?: string; key: string; type: VaultType; url?: string }, legacy = false) => ({
      id: i.id ?? "",
      key: i.key,
      ref: `vault://${i.key}/${i.type.replace(/\s+/g, "-")}`,
      type: i.type,
      url: i.url ?? "",
      ...(legacy ? { legacy: true } : {}),
    });
    const refs = [
      ...listEncItems().map((i) => mk(i)),
      ...(readLegacyItems() ?? []).map((i) => mk(i, true)),
    ];
    const data = { note: "仅包含 vault:// 引用与元数据，不含明文 value/account。", refs };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "vault-refs.json"; a.click();
    URL.revokeObjectURL(a.href);
    setNotice(`已导出 vault-refs.json（${refs.length} 条引用），可放到 server/data/ 供 MCP/CLI 使用。`);
  };

  const approveSecret = async (r: SecretRequest) => {
    setError(""); setNotice("");
    try {
      if (!unlocked) throw new Error("请先解锁保险库");
      const enc = listEncItems().find((i) =>
        r.vaultId ? i.id === r.vaultId : i.key === r.key && i.type === r.type,
      );
      if (!enc) throw new Error("条目不存在或已被删除，请拒绝该请求");
      const item = await decryptVaultItem(enc);
      const payload = {
        id: item.id,
        key: item.key,
        type: item.type,
        account: item.account,
        value: item.value,
        url: item.url,
        ref: r.ref,
      };
      const path = await call<string>("mcp_secret_fulfill", {
        id: r.id,
        secret: JSON.stringify(payload, null, 2),
        ttlSec: r.ttlSec ?? 60,
      });
      void touchLastUsed(enc.id).then(refresh).catch(() => {});
      setNotice(`已授权：临时文件 ${path}（${r.ttlSec ?? 60} 秒后自动删除）。用完后请求方可调用 vault_secret_release 立即删除。`);
      onRefreshSecrets?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const denySecret = async (r: SecretRequest) => {
    setError(""); setNotice("");
    try {
      await call("mcp_secret_deny", { id: r.id, reason: "用户在 AnswerMaker 中拒绝" });
      setNotice("已拒绝该密钥请求。");
      onRefreshSecrets?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const add = async () => {
    if (!form.key || !form.value) { setError("key 与 value 必填"); return; }
    await addVaultItem({ key: form.key, value: form.value, type: (form.type as VaultType) ?? "api key", account: form.account ?? "", url: form.url ?? "", expiresAt: formHealth.expiresAt || undefined, env: formHealth.env || undefined });
    setForm({ type: "api key", key: "", value: "", account: "", url: "" });
    refresh();
  };

  const startEdit = (i: EncVaultItem) => {
    setError(""); setNotice("");
    setEditingId(i.id); setEditKey(i.key); setEditType(i.type); setEditUrl(i.url);
    setEditExpires(i.expiresAt ?? ""); setEditEnv(i.env ?? "");
  };

  const saveEdit = async () => {
    if (!editingId) return;
    setError(""); setNotice("");
    try {
      await updateVaultItemMeta(editingId, { key: editKey, type: editType, url: editUrl, expiresAt: editExpires || undefined, env: editEnv || undefined });
      setEditingId(null);
      refresh();
      setNotice("条目已更新。注意：vault:// 引用已随 key/type 变化，旧引用不再指向该条目；value/account 密文未改动。");
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新失败");
    }
  };

  /** 匹配识别（优化项5）：本地真实解析粘贴文本/文件文本，候选须逐条确认后入库。 */
  const runParse = (text: string, sourceLabel: string) => {
    setError(""); setParseMsg("");
    const found = parseVaultCandidates(text, sourceLabel);
    setScanned(sourceLabel);
    if (found.length === 0) {
      setCandidates([]);
      setParseMsg("未识别出候选。可识别：.env 键值对、JSON 对象、账号/密码等标注行、PEM 块与常见密钥格式（sk-/ghp_/AKIA/xox/AIza/JWT）。");
      return;
    }
    // 低置信默认不勾选，其余默认勾选（仍可逐条改）
    setCandidates(found.map((c, i) => ({ ...c, id: `p${i}`, checked: c.confidence !== "low" })));
  };
  const importChecked = async () => {
    const picked = candidates.filter((c) => c.checked && c.key.trim() && c.value);
    let added = 0;
    const batchSeen = new Set<string>();
    for (const c of picked) {
      const key = c.key.trim(); const type = c.type;
      const fp = `${key}${type}`;
      if (batchSeen.has(fp)) continue;
      batchSeen.add(fp);
      if (encItems.some((i) => i.key === key && i.type === type)) continue; // 指纹去重（key+type）
      await addVaultItem({ key, value: c.value, type, account: c.account ?? "", url: c.url ?? "" });
      added++;
    }
    refresh(); setCandidates([]);
    setNotice(`匹配识别导入完成：新增 ${added} 条（已加密保存），跳过 ${picked.length - added} 条重复。`);
  };

  return (
    <div className="panel">
      <h2>保险库 Vault</h2>
      <p className="hint">对外只暴露 <code>vault://&lt;key&gt;/&lt;type&gt;</code> 引用；解锁后可复制明文 JSON，锁定时只展示元数据。</p>

      {legacy !== null && legacy.length > 0 && (
        <div className="card banner">
          <div><strong>检测到 V0.1 旧版明文数据（{legacy.length} 条）</strong></div>
          <div className="dim">迁移会重新加密并删除明文；也可直接清空。{!unlocked && "请先设置/解锁主密码。"}</div>
          <div className="row">
            <button disabled={!unlocked} onClick={doMigrate}>一键迁移（重新加密）</button>
            <button onClick={doClearLegacy}>清空旧数据</button>
          </div>
        </div>
      )}
      {secretReqs.length > 0 && (
        <div className="card banner">
          <div><strong>MCP 密钥请求（{secretReqs.length}）</strong></div>
          <div className="dim">
            其他 AI 客户端请求临时读取下列条目。授权后明文写入当前用户的临时目录，到期自动删除；MCP 响应中不会出现明文。
          </div>
          {secretReqs.map((r) => (
            <div key={r.id} className="card" style={{ marginTop: 8, background: "#fbfcff" }}>
              <div className="mono">{r.ref}</div>
              <div className="dim">
                {r.client ? `申请客户端：${r.client} · ` : ""}
                {r.purpose ? `用途：${r.purpose} · ` : ""}
                请求时间：{r.createdAt ? new Date(r.createdAt).toLocaleTimeString() : "—"} · 临时文件有效期 {r.ttlSec ?? 60} 秒
              </div>
              <div className="row" style={{ margin: 0 }}>
                <button disabled={!unlocked} onClick={() => void approveSecret(r)}>允许并生成临时文件</button>
                <button onClick={() => void denySecret(r)}>拒绝</button>
                {!unlocked && <span className="dim">请先解锁保险库</span>}
              </div>
            </div>
          ))}
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {notice && <p className="notice">{notice}</p>}

      {!hasMeta && (
        <div className="card">
          <h3>首次使用：设置主密码</h3>
          <div className="form">
            <input placeholder="主密码（至少 8 位）" type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            <input placeholder="再次输入主密码" type="password" value={password2} onChange={(e) => setPassword2(e.target.value)} />
          </div>
          <button onClick={doSetup}>设置主密码并解锁</button>
          <p className="hint">主密码不保存、不上传；忘记主密码将无法解密已有条目。</p>
        </div>
      )}
      {hasMeta && !unlocked && (
        <div className="card">
          <h3>保险库已锁定</h3>
          <div className="form">
            <input placeholder="输入主密码解锁" type="password" value={password} onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") doUnlock(); }} />
          </div>
          <button onClick={doUnlock}>解锁</button>
        </div>
      )}
      {hasMeta && unlocked && (
        <div className="row"><span className="badge">已解锁</span><button onClick={doLock}>锁定（清除内存密钥）</button></div>
      )}
      {hasMeta && (
        <div className="row">
          <label className="candidate" style={{ margin: 0 }}>
            <input type="checkbox" checked={autoLock} onChange={(e) => changeAutoLock(e.target.checked)} />
            <span>闲置 5 分钟自动锁定（默认开）</span>
          </label>
        </div>
      )}
      {hasMeta && (
        <div className="card">
          <h3>健康检查</h3>
          {!unlocked ? (
            <p className="hint">解锁保险库后可运行：检查同值复用、弱口令、已过期/临近到期与空值/占位符。检查只在内存中进行，结果不落盘，报告只含条目名、不含明文。</p>
          ) : (
            <>
              <div className="row">
                <button disabled={healthBusy} onClick={() => void runHealth()}>{healthBusy ? "检查中…" : "开始检查"}</button>
                {healthFindings !== null && <span className="dim">共 {healthFindings.length} 项问题</span>}
              </div>
              {healthFindings !== null && healthFindings.length === 0 && (
                <p className="notice">未发现问题：无同值复用、弱口令、过期或占位符。</p>
              )}
              {healthFindings !== null && healthFindings.length > 0 && (
                <ul className="list">
                  {healthFindings.map((f, i) => (
                    <li key={i} className="card">
                      <div><strong>{f.key}</strong> <span className="badge">{FINDING_LEVEL_LABEL[f.level]}</span> <span className="dim">{FINDING_KIND_LABEL[f.kind]}</span></div>
                      <div>{f.message}</div>
                      <div className="dim">建议：{f.suggestion}</div>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      )}

      <ul className="list">
        {encItems.map((i) => {
          return (
            <li key={i.id} className="card" data-focus={i.id}>
              <div><strong>{i.key}</strong> <span className="badge">{i.type}</span></div>
              <div className="mono">{vaultRef(i)}</div>
              {i.type === "account" && <div>账号：••••••••（已加密） · 绑定 URL：{i.url}</div>}
              {i.url && i.type !== "account" && <div className="mono dim">{i.url}</div>}
              <div className="mono" title="明文不上屏，仅在复制时于本地解密并写入剪贴板">••••••••（AES-GCM 密文存储）</div>
              {(() => {
                const exp = i.expiresAt ? new Date(i.expiresAt).getTime() : NaN;
                const days = Number.isNaN(exp) ? null : Math.ceil((exp - Date.now()) / 86400000);
                return (
                  <div className="dim">
                    {i.env && <span className="badge">{i.env}</span>}
                    {days !== null && (days < 0
                      ? <span className="warn-red">已过期 {-days} 天（{i.expiresAt}）</span>
                      : days <= 7
                        ? <span className="warn-yellow">{days} 天后到期（{i.expiresAt}）</span>
                        : <span>到期 {i.expiresAt}</span>)}
                    {i.lastUsedAt ? <span> · 最近使用 {new Date(i.lastUsedAt).toLocaleString()}</span> : null}
                  </div>
                );
              })()}
              {setAttachments && (() => {
                const att = attachments.find((a) => a.itemId === i.id);
                return (
                  <div className="row" style={{ margin: "4px 0" }}>
                    {att ? (
                      <>
                        <span className="badge">附件：{att.name}（{(att.size / 1024).toFixed(1)}KB，加密存储）</span>
                        <button disabled={!unlocked} onClick={() => void exportAttachment(att).catch((e) => setError(e instanceof Error ? e.message : "导出附件失败"))}>导出附件</button>
                        <button onClick={() => setAttachments(attachments.filter((a) => a.id !== att.id))}>删除附件</button>
                      </>
                    ) : (
                      <label className="attach-label">
                        附加文件（≤5MB，加密存储）
                        <input type="file" style={{ display: "none" }} onChange={(e) => {
                          const f = e.target.files?.[0];
                          e.target.value = "";
                          if (!f) return;
                          void makeAttachment(i.id, f)
                            .then((rec) => { setAttachments([...attachments, rec]); setNotice(`附件「${f.name}」已加密保存。`); })
                            .catch((err) => setError(err instanceof Error ? err.message : "附件保存失败"));
                        }} />
                      </label>
                    )}
                  </div>
                );
              })()}
              {setLinks && <ProjectPicker projects={projects} links={links} entityType="vault" entityId={i.id} setLinks={setLinks} />}
              {editingId === i.id ? (
                <div className="editbox">
                  <div className="form">
                    <input autoFocus maxLength={80} placeholder="key（平台名/详细类型，如 github-enterprise）"
                      value={editKey} onChange={(e) => setEditKey(e.target.value)} />
                    <select value={editType} onChange={(e) => setEditType(e.target.value as VaultType)}>
                      {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                    <input style={{ gridColumn: "1 / -1" }} placeholder="url（如 https://github.com）"
                      value={editUrl} onChange={(e) => setEditUrl(e.target.value)} />
                    <input type="date" title="到期日（可选）" value={editExpires} onChange={(e) => setEditExpires(e.target.value)} />
                    <select value={editEnv} onChange={(e) => setEditEnv(e.target.value as VaultEnv | "")}>
                      <option value="">环境（可选）</option>
                      <option value="prod">prod 生产</option>
                      <option value="test">test 测试</option>
                      <option value="dev">dev 开发</option>
                    </select>
                  </div>
                  <div className="hint" style={{ margin: 0 }}>
                    key/type/url 可改；value 与 account 密文不变。
                  </div>
                  <div className="row" style={{ margin: 0 }}>
                    <button onClick={saveEdit}>保存</button>
                    <button onClick={() => setEditingId(null)}>取消</button>
                  </div>
                </div>
              ) : (
                <div className="row">
                  <button disabled={!unlocked} title={!unlocked ? "解锁保险库后可复制" : "复制 JSON 源数据"} onClick={() => void copyItem(i)}>{copied === i.id ? "已复制 ✓" : "复制"}</button>
                  <button onClick={() => startEdit(i)}>改名</button>
                  <button onClick={async () => { await deleteVaultItem(i.id); refresh(); }}>删除</button>
                </div>
              )}
            </li>
          );
        })}
        {encItems.length === 0 && <li className="dim">暂无条目。{hasMeta ? (unlocked ? "在下方手动录入或用匹配识别添加。" : "解锁后可添加条目。") : "设置主密码后可添加条目。"}</li>}
      </ul>

      <div className="row">
        <button onClick={exportRefs}>导出引用 JSON（供 MCP/CLI）</button>
      </div>

      {unlocked && (
        <>
          <h3>手动录入（五字段）</h3>
          <div className="form">
            <input placeholder="key 平台名，如 github" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value })} />
            <input placeholder="value 值（加密保存）" type="password" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} />
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value as VaultType })}>
              {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <input placeholder="account（type=account 时填账号，将一并加密）" value={form.account} onChange={(e) => setForm({ ...form, account: e.target.value })} />
            <input placeholder="url（如 https://github.com）" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
            <input type="date" title="到期日（可选，密钥健康提醒）" value={formHealth.expiresAt} onChange={(e) => setFormHealth({ ...formHealth, expiresAt: e.target.value })} />
            <select value={formHealth.env} onChange={(e) => setFormHealth({ ...formHealth, env: e.target.value as VaultEnv | "" })}>
              <option value="">环境（可选）</option>
              <option value="prod">prod 生产</option>
              <option value="test">test 测试</option>
              <option value="dev">dev 开发</option>
            </select>
            <button onClick={add}>添加条目（加密）</button>
          </div>
          {form.type === "account" && <p className="hint">account 类型会绑定账号 + 密码并加密保存。</p>}

          <h3>匹配识别录入（第二通道）</h3>
          <p className="hint">粘贴文本或选择密钥文件（.env / .json / .txt / .pem 等），在本机解析出候选——支持 .env 键值对、JSON、账号/密码标注行、PEM 块与常见密钥格式。解析全程本地进行，候选经逐条确认/编辑后才加密入库。</p>
          <div className="form" style={{ gridTemplateColumns: "1fr" }}>
            <textarea
              rows={5}
              placeholder={"粘贴待识别文本，如：\nOPENAI_API_KEY=sk-...\n账号：alice@example.com\n密码：..."}
              value={parseText}
              onChange={(e) => setParseText(e.target.value)}
            />
          </div>
          <div className="row">
            <button disabled={!parseText.trim()} onClick={() => runParse(parseText, "粘贴文本")}>解析粘贴内容</button>
            <label className="attach-label">
              选择文件解析
              <input type="file" accept=".env,.json,.txt,.pem,.key,.md,.yaml,.yml,.ini,text/plain,application/json" style={{ display: "none" }} onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                void f.text()
                  .then((text) => runParse(text, f.name))
                  .catch((err) => setError(err instanceof Error ? err.message : "读取文件失败"));
              }} />
            </label>
            {parseText && <button onClick={() => { setParseText(""); setCandidates([]); setParseMsg(""); }}>清空</button>}
          </div>
          {parseMsg && <p className="hint">{parseMsg}</p>}
          {candidates.length > 0 && (
            <div>
              <p className="hint">{scanned} · 识别出 {candidates.length} 条候选，勾选确认后才入库（加密保存），并按 key+type 去重；key / 类型 / 账号可在入库前修改：</p>
              {candidates.map((c) => (
                <div key={c.id} className="candidate" style={{ alignItems: "flex-start" }}>
                  <input type="checkbox" checked={c.checked} onChange={(e) => setCandidates(candidates.map((x) => x.id === c.id ? { ...x, checked: e.target.checked } : x))} />
                  <span style={{ flex: 1 }}>
                    <span className="row" style={{ margin: 0, flexWrap: "wrap" }}>
                      <input style={{ width: 160 }} value={c.key} title="key（平台名）"
                        onChange={(e) => setCandidates(candidates.map((x) => x.id === c.id ? { ...x, key: e.target.value } : x))} />
                      <select value={c.type} title="类型"
                        onChange={(e) => setCandidates(candidates.map((x) => x.id === c.id ? { ...x, type: e.target.value as VaultType } : x))}>
                        {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                      </select>
                      <span className="badge">置信度 {CONFIDENCE_LABEL[c.confidence]}</span>
                      <span className="dim">{c.note}{c.line ? ` · 第 ${c.line} 行` : ""} · value 已识别（{c.value.length} 字符，不上屏）</span>
                    </span>
                    {c.type === "account" && (
                      <span className="row" style={{ margin: "4px 0 0", flexWrap: "wrap" }}>
                        <input style={{ width: 220 }} placeholder="account（账号，与密码配对加密）" value={c.account ?? ""}
                          onChange={(e) => setCandidates(candidates.map((x) => x.id === c.id ? { ...x, account: e.target.value } : x))} />
                        {c.url && <span className="mono dim">{c.url}</span>}
                      </span>
                    )}
                  </span>
                </div>
              ))}
              <button onClick={importChecked}>确认导入勾选项（加密）</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
