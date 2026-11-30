// 每条 assistant 消息的「参考来源」收纳区：把文档片段（hits）/ 文件 / 保险库 /
// 系统四类命中与来源文档名合并为一个可折叠区，长对话里不再平铺占屏。
// HitCard 及其高亮辅助（termsOf/matchLine/Highlight）从 App.tsx 原样迁来，
// 卡片内部的反馈 👍/👎、复制、打开来源等交互一律未改。
//
// 默认展开规则（refsDefaultOpen）：
// - kind === "search"（本地搜索模式，命中就是答案本体）→ 默认展开；
// - 其余（chat / rag）→ 默认收起；总数为 0 时整区不渲染。
// 每条消息的展开状态组件内独立保存；历史会话恢复后按同一规则取默认。
//
// 文档片段组另带 Top-N 收束（topOptions）：hits 已按综合分排序，只展示前 N 条，
// 默认 Top 1；档位 1/3/5 按总数裁剪（只保留小于总数的档位）并恒加「全部」；
// 总数 ≤ 1 不显示下拉。其余三组保持整组展示。标题行分类计数按总数计，
// 不受 Top-N 影响；片段组标题区分「共 N 条 · 展示 M 条」。

import { useEffect, useState, type ReactNode } from "react";
import type { Account, ChatMessage, KnowledgeDoc, SearchHit } from "../types";
import { tokenize } from "../search";
import { chunkIdOf, explicitSignalOf, recordOpenFeedback, setExplicitFeedback } from "../feedback";
import { call, isTauri } from "../bridge";
import FileHitCard from "./FileHitCard";
import VaultHitCard from "./VaultHitCard";
import { SystemHitCard } from "./Systems";

/** 参考区默认是否展开：search 模式展开、其余收起、无命中不渲染（返回 false）。 */
export function refsDefaultOpen(kind: ChatMessage["kind"], totalCount: number): boolean {
  if (totalCount <= 0) return false;
  return kind === "search";
}

/** 文档片段 Top-N 档位（按总数裁剪）：总数 ≤1 返回空（不显示下拉）。 */
export function topOptions(total: number): { value: number; label: string }[] {
  if (total <= 1) return [];
  const opts = [1, 3, 5]
    .filter((n) => n < total)
    .map((n) => ({ value: n, label: `Top ${n}` }));
  opts.push({ value: total, label: "全部" });
  return opts;
}

/** 文档片段默认展示条数：有片段时默认 Top 1，无片段为 0。 */
export function defaultTopN(total: number): number {
  return total > 0 ? 1 : 0;
}

function termsOf(query: string) {
  return [...new Set(tokenize(query))].filter((t) => t.length >= 2 || /[一-鿿]/.test(t)).sort((a, b) => b.length - a.length);
}

/** 折叠态展示：优先取包含查询词的行，否则取第一行。 */
function matchLine(text: string, query: string, max = 140) {
  const terms = termsOf(query);
  const lines = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  const hit = terms.length
    ? lines.find((l) => terms.some((t) => l.toLowerCase().includes(t.toLowerCase())))
    : undefined;
  const line = hit ?? lines[0] ?? text;
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const terms = termsOf(query);
  if (terms.length === 0) return <>{text}</>;
  const parts: ReactNode[] = [];
  let rest = text; let k = 0;
  while (rest) {
    let idx = -1; let term = "";
    for (const t of terms) { const i = rest.toLowerCase().indexOf(t.toLowerCase()); if (i >= 0 && (idx < 0 || i < idx)) { idx = i; term = t; } }
    if (idx < 0) { parts.push(rest); break; }
    if (idx > 0) parts.push(rest.slice(0, idx));
    parts.push(<mark key={k++}>{rest.slice(idx, idx + term.length)}</mark>);
    rest = rest.slice(idx + term.length);
  }
  return <>{parts}</>;
}

export function HitCard({ hit, query, origin }: { hit: SearchHit; query: string; origin?: string }) {
  const [copied, setCopied] = useState(false);
  const [copiedSrc, setCopiedSrc] = useState(false);
  const [open, setOpen] = useState(false);
  const isUrl = !!origin && /^https?:\/\//i.test(origin);

  // 召回反馈（项3b）：👍/👎 显式信号（再点同向撤销）；展开/打开来源记弱正反馈。
  const chunkId = chunkIdOf(hit.docId, hit.chunkIndex);
  const [fbSignal, setFbSignal] = useState(() => explicitSignalOf(query, chunkId));
  useEffect(() => {
    const sync = () => setFbSignal(explicitSignalOf(query, chunkId));
    sync();
    window.addEventListener("am:feedback-changed", sync);
    return () => window.removeEventListener("am:feedback-changed", sync);
  }, [query, chunkId]);
  const vote = (signal: 1 | -1) => setFbSignal(setExplicitFeedback(query, hit, signal));
  const noteOpen = () => recordOpenFeedback(query, hit);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(hit.text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  };

  const copySource = async () => {
    if (!origin) return;
    try {
      await navigator.clipboard.writeText(origin);
      setCopiedSrc(true);
      window.setTimeout(() => setCopiedSrc(false), 1500);
    } catch { /* ignore */ }
  };

  const openSource = async () => {
    if (!origin) return;
    noteOpen();
    if (isTauri()) {
      try { await call("open_url", { url: origin }); return; } catch { /* fallback */ }
    }
    window.open(origin, "_blank", "noopener,noreferrer");
  };

  const toggleOpen = () => {
    if (!open) noteOpen();
    setOpen((v) => !v);
  };

  return (
    <div className={open ? "hit open" : "hit"}>
      <div className="hit-head">
        <div className="dim">
          《{hit.docName}》· 片段 {hit.chunkIndex + 1} ·{" "}
          {hit.bm25Score != null && hit.fbAdj
            ? <>基础 {hit.bm25Score.toFixed(2)} · 反馈 {hit.fbAdj >= 0 ? "+" : ""}{hit.fbAdj.toFixed(2)} · 综合 {hit.score.toFixed(2)}</>
            : <>BM25 {hit.score.toFixed(2)}</>}
          {hit.fbDir === "up" && <span className="fb-note up"> · 因你的反馈加权</span>}
          {hit.fbDir === "down" && <span className="fb-note down"> · 因你的反馈降权</span>}
        </div>
        <span className="fb-btns">
          <button className={fbSignal === 1 ? "fb-btn on-up" : "fb-btn"} title="这条对我有用（再点撤销）" onClick={() => vote(1)}>👍</button>
          <button className={fbSignal === -1 ? "fb-btn on-down" : "fb-btn"} title="这条不相关（再点撤销）" onClick={() => vote(-1)}>👎</button>
          <button className="hit-toggle" onClick={toggleOpen}>{open ? "收起 ▲" : "展开 ▾"}</button>
        </span>
      </div>
      <div className="hit-source">
        <span className="dim">来源：</span>
        {origin
          ? isUrl
            ? <a className="src-link" href={origin} onClick={(e) => { e.preventDefault(); void openSource(); }}>{origin}</a>
            : <span className="mono">{origin}</span>
          : <span className="dim">未记录（可在知识库补充来源）</span>}
        {origin && <button onClick={() => void copySource()}>{copiedSrc ? "已复制 ✓" : "复制来源"}</button>}
        {isUrl && <button onClick={() => void openSource()}>打开</button>}
      </div>
      {open ? (
        <>
          <div className="hit-body">
            <Highlight text={hit.text.length > 1500 ? hit.text.slice(0, 1500) + "…" : hit.text} query={query} />
          </div>
          <div className="row" style={{ margin: "6px 0 0" }}>
            <button onClick={() => void copy()}>{copied ? "已复制 ✓" : "复制片段"}</button>
          </div>
        </>
      ) : (
        <div className="hit-excerpt"><Highlight text={matchLine(hit.text, query)} query={query} /></div>
      )}
    </div>
  );
}


/**
 * 一条消息的参考来源收纳区。展开状态与片段 Top-N 均为组件内独立状态，
 * 不落盘；历史会话恢复后按 refsDefaultOpen / defaultTopN 取默认。
 */
export function MessageRefs({ message, query, docs, accounts }: {
  message: ChatMessage;
  query: string;
  docs: KnowledgeDoc[];
  accounts: Account[];
}) {
  const hits = message.hits ?? [];
  const fileHits = message.fileHits ?? [];
  const vaultHits = message.vaultHits ?? [];
  const systemHits = message.systemHits ?? [];
  const sources = message.sources ?? [];
  const total = hits.length + fileHits.length + vaultHits.length + systemHits.length;
  const [open, setOpen] = useState(() => refsDefaultOpen(message.kind, total));
  const [topN, setTopN] = useState(() => defaultTopN(hits.length));
  if (total === 0) return null;

  const summaryParts: string[] = [];
  if (hits.length) summaryParts.push(`文档片段 ${hits.length}`);
  if (fileHits.length) summaryParts.push(`文件 ${fileHits.length}`);
  if (vaultHits.length) summaryParts.push(`保险库 ${vaultHits.length}`);
  if (systemHits.length) summaryParts.push(`系统 ${systemHits.length}`);

  const visibleHits = hits.slice(0, Math.min(topN, hits.length));
  const hitOptions = topOptions(hits.length);

  return (
    <div className="msg-refs">
      <button type="button" className="msg-refs-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="msg-refs-title">参考来源</span>
        <span className="msg-refs-summary">{summaryParts.join(" · ")}</span>
        <span className={`collapsible-arrow${open ? " open" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="msg-refs-body">
          {sources.length > 0 && (
            <div className="sources">来源：{sources.map((s) => <span key={s} className="badge">{s}</span>)}</div>
          )}
          {systemHits.length > 0 && (
            <div className="refs-group">
              <div className="refs-group-title">系统（{systemHits.length} 条）</div>
              <div className="file-hits">
                {systemHits.map((x) => <SystemHitCard key={x.id} sys={x} accounts={accounts} />)}
              </div>
            </div>
          )}
          {fileHits.length > 0 && (
            <div className="refs-group">
              <div className="refs-group-title">文件（{fileHits.length} 条）</div>
              <div className="file-hits">
                {fileHits.map((f) => <FileHitCard key={f.id} entry={f} accountLabel={f.accountId ? (accounts.find((a) => a.id === f.accountId)?.label ?? "未知账号") : undefined} />)}
              </div>
            </div>
          )}
          {vaultHits.length > 0 && (
            <div className="refs-group">
              <div className="refs-group-title">保险库（{vaultHits.length} 条）</div>
              <div className="vault-hits">
                {vaultHits.map((h) => <VaultHitCard key={h.id} hit={h} />)}
              </div>
            </div>
          )}
          {hits.length > 0 && (
            <div className="refs-group">
              <div className="refs-group-title">
                <span>文档片段（共 {hits.length} 条{visibleHits.length < hits.length ? ` · 展示 ${visibleHits.length} 条` : ""}）</span>
                {hitOptions.length > 0 && (
                  <select
                    className="topn-select"
                    value={topN}
                    onChange={(e) => setTopN(Number(e.target.value))}
                    aria-label="文档片段展示数量"
                    title="只展示排名靠前的片段（已按综合分排序）"
                  >
                    {hitOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </div>
              <div className="hits">
                {visibleHits.map((h, j) => (
                  <HitCard key={j} hit={h} query={query} origin={docs.find((d) => d.id === h.docId)?.origin} />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
