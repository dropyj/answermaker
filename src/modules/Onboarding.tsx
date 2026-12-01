import { useEffect, useState } from "react";
import { hasVaultMeta, isUnlocked, setupMasterPassword } from "../crypto";
import { fetchInstalled, getServiceState } from "../ollamaModels";
import { getChatModel, setChatModel } from "../chatModels";
import { loadSyncSettings } from "../sync";

/**
 * 首次启动向导（界面批·项3）：四步——① 保险库主密码 ② 聊天模型 ③ 数据同步
 * ④ 完成。每步可跳过，顶部/底部可跳过整个向导。
 *
 * 触发与落盘：App 在 am_onboarded 未设置时挂载后打开；完成/跳过后由 App 的
 * onClose 写 am_onboarded=1。设置页「重新打开设置向导」手动打开不受 flag 限制。
 *
 * 不另起逻辑：主密码直接调用 crypto.setupMasterPassword（与保险库页同一套
 * 加密与校验口径）；模型选择落既有 am_chat_model（setChatModel 广播同步到
 * 聊天区）；同步步只读当前登录态并引导去设置页，不新写登录逻辑。
 */

export const ONBOARDED_KEY = "am_onboarded";

export function isOnboarded(): boolean {
  try {
    return !!localStorage.getItem(ONBOARDED_KEY);
  } catch {
    return true; // 存储不可用时不反复弹
  }
}

export function markOnboarded(): void {
  try {
    localStorage.setItem(ONBOARDED_KEY, "1");
  } catch { /* ignore */ }
}

const STEP_LABELS = ["保险库主密码", "聊天模型", "数据同步", "完成"];

export default function Onboarding({ onClose, goSettings }: {
  onClose: () => void;
  goSettings: () => void;
}) {
  const [step, setStep] = useState(0);

  // —— ① 主密码 ——
  const [vaultReady, setVaultReady] = useState(() => hasVaultMeta());
  const [vaultUnlocked] = useState(() => isUnlocked());
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [vaultError, setVaultError] = useState("");
  const [vaultBusy, setVaultBusy] = useState(false);

  const doSetupVault = async () => {
    setVaultError("");
    if (pw.length < 8) { setVaultError("主密码至少 8 位"); return; }
    if (pw !== pw2) { setVaultError("两次输入的主密码不一致"); return; }
    setVaultBusy(true);
    try {
      await setupMasterPassword(pw);
      setPw("");
      setPw2("");
      setVaultReady(true);
    } catch (e) {
      setVaultError(e instanceof Error ? e.message : String(e));
    } finally {
      setVaultBusy(false);
    }
  };

  // —— ② 聊天模型 ——
  const [installed, setInstalled] = useState<string[]>([]);
  const [service, setService] = useState(() => getServiceState());
  const [model, setModel] = useState(() => getChatModel());
  const [modelTouched, setModelTouched] = useState(false);
  useEffect(() => {
    if (step !== 1) return;
    void fetchInstalled(true)
      .then((r) => {
        setInstalled(r.models.map((m) => m.name));
        setService(getServiceState());
      })
      .catch(() => {});
  }, [step]);
  const chooseModel = (name: string) => {
    setModel(name);
    setChatModel(name); // 落 am_chat_model 并广播，聊天区即时同步
    setModelTouched(true);
  };

  // —— ③ 同步（只读登录态） ——
  const sync = loadSyncSettings();
  const syncLoggedIn = !!sync.sessionToken;

  const next = () => setStep((s) => Math.min(s + 1, STEP_LABELS.length - 1));
  const back = () => setStep((s) => Math.max(s - 1, 0));

  return (
    <div className="onboarding-overlay">
      <div className="onboarding-card">
        <div className="onboarding-head">
          <strong>欢迎使用 AnswerMaker，先做几步初始设置</strong>
          <button className="modal-close" onClick={onClose} title="跳过整个向导">×</button>
        </div>
        <div className="onboarding-steps">
          {STEP_LABELS.map((label, i) => (
            <span key={label} className={i === step ? "step on" : "step"}>{i + 1}. {label}</span>
          ))}
        </div>

        <div className="onboarding-body">
          {step === 0 && (
            <>
              <p className="hint" style={{ margin: 0 }}>
                保险库用主密码加密保存 API Key、密码等敏感条目（Argon2id + AES-GCM）。主密码只存本机、丢失不可恢复，请记牢。
              </p>
              {vaultReady ? (
                <div className="notice">
                  主密码已设置{vaultUnlocked ? "，保险库当前已解锁" : "（当前未解锁，可稍后到「保险库」页解锁）"}，可直接下一步。
                </div>
              ) : (
                <>
                  <input
                    type="password"
                    placeholder="设置主密码（至少 8 位）"
                    value={pw}
                    onChange={(e) => setPw(e.target.value)}
                    autoComplete="new-password"
                  />
                  <input
                    type="password"
                    placeholder="再次输入主密码"
                    value={pw2}
                    onChange={(e) => setPw2(e.target.value)}
                    autoComplete="new-password"
                    onKeyDown={(e) => { if (e.key === "Enter") void doSetupVault(); }}
                  />
                  {vaultError && <div className="modal-error">{vaultError}</div>}
                  <div>
                    <button disabled={vaultBusy || !pw} onClick={() => void doSetupVault()}>
                      {vaultBusy ? "设置中…" : "设置主密码"}
                    </button>
                  </div>
                </>
              )}
            </>
          )}

          {step === 1 && (
            <>
              <p className="hint" style={{ margin: 0 }}>
                选择本地聊天模型（Ollama）。没有 Ollama 也没关系：可跳过本步，稍后在聊天区切换模型，或到「设置 → 在线模型 API」配置 OpenAI / Claude。
              </p>
              {service === "available" && installed.length > 0 ? (
                <>
                  <div>
                    Ollama 服务已就绪，已安装 {installed.length} 个模型。当前选择：
                  </div>
                  <select value={model} onChange={(e) => chooseModel(e.target.value)}>
                    {installed.map((t) => <option key={t} value={t}>{t}</option>)}
                    {!installed.includes(model) && <option value={model}>{model}（未安装）</option>}
                  </select>
                  <div className="dim">选择即保存到本机（am_chat_model），与聊天区同步；下载/删除模型在「设置 → 聊天模型管理」。</div>
                </>
              ) : service === "available" ? (
                <div className="warnbox">已检测到 Ollama 服务，但尚未下载任何模型。可跳过本步，稍后到「设置 → 聊天模型管理」下载推荐模型。</div>
              ) : (
                <div className="warnbox">未检测到 Ollama 服务（未安装或未运行）。可跳过本步，稍后安装 Ollama，或改用在线模型 API。</div>
              )}
            </>
          )}

          {step === 2 && (
            <>
              <p className="hint" style={{ margin: 0 }}>
                数据同步把保险库与业务数据以加密包（.amsync）在设备间流转：同步口令负责加解密、所有设备必须一致；服务器账号只负责登录。本步只看状态，登录在设置页完成。
              </p>
              {syncLoggedIn ? (
                <div className="notice">
                  已登录同步账号：{sync.accountEmail || "（邮箱未记录）"}。可直接下一步，同步在「设置 → 数据同步」面板操作。
                </div>
              ) : (
                <>
                  <div>当前未登录同步账号。</div>
                  <div>
                    <button onClick={goSettings}>去设置页登录</button>
                  </div>
                  <div className="dim">也可以跳过本步：不同步完全不影响本地使用，文件夹通道同样在设置页的同步面板配置。</div>
                </>
              )}
            </>
          )}

          {step === 3 && (
            <>
              <p className="hint" style={{ margin: 0 }}>设置向导完成。任何一步没做的，都可以之后在对应页面补上：</p>
              <ul className="onboarding-summary">
                <li>保险库主密码：{vaultReady ? <span className="badge ok">已设置</span> : <span className="badge warn">未设置</span>}（「保险库」页）</li>
                <li>聊天模型：当前 <strong>{model}</strong>{modelTouched ? "（已在本向导确认）" : ""}（聊天区 / 设置页）</li>
                <li>数据同步：{syncLoggedIn ? <span className="badge ok">已登录 {sync.accountEmail}</span> : <span className="badge warn">未登录</span>}（「设置 → 数据同步」）</li>
              </ul>
            </>
          )}
        </div>

        <div className="onboarding-foot">
          <button onClick={onClose}>跳过整个向导</button>
          <span style={{ flex: 1 }} />
          {step > 0 && step < 3 && <button onClick={back}>上一步</button>}
          {step < 3 && <button onClick={next}>跳过这一步</button>}
          {step < 3 && <button className="onboarding-next" onClick={next}>下一步</button>}
          {step === 3 && <button className="onboarding-next" onClick={onClose}>开始使用</button>}
        </div>
      </div>
    </div>
  );
}
