// 保险库匹配识别（优化项5）：把粘贴文本 / 密钥文件文本在本地解析成候选
// 条目，替代此前的模拟候选。纯函数、无副作用、不写任何日志（value 只在
// 内存里随候选流转，用户逐条确认/编辑后才由 Vault.tsx 加密入库）。
//
// 支持四类输入：
//   ① .env 风格 KEY=value（# 注释跳过，export 前缀可有可无）
//   ② JSON 对象（字符串键值展平一层，嵌套对象下钻一层）
//   ③ 中英文标签行（账号/密码/密钥/网址 + 冒号或等号分隔），账号行与相邻
//      密码行配对为一条 account 候选（account+value 不可拆分，冻结决策）
//   ④ 已知密钥格式启发式（sk- / ghp_ / AKIA / xox / AIza / JWT）
// 解析不出候选时返回空数组，UI 如实提示，不编造。

import type { VaultType } from "./types";

export type CandidateConfidence = "high" | "medium" | "low";

export interface VaultCandidate {
  key: string; // 建议 key 名（入库前用户可改）
  type: VaultType; // 推断类型
  value: string; // 解析出的值（仅内存）
  account?: string; // type=account 时的账号（与 value 配对）
  url?: string; // 相邻网址行吸附的 URL
  confidence: CandidateConfidence;
  line?: number; // 来源行号（1 起）；JSON 来源为键路径时 undefined
  note: string; // 识别依据（如「.env 键值对」「GitHub Token 格式」）
}

interface StrongPattern {
  re: RegExp;
  type: VaultType;
  key: string;
  label: string;
}

/** 已知格式启发式：前缀特征足够强，命中即可靠推断类型与平台。 */
const STRONG_PATTERNS: StrongPattern[] = [
  { re: /sk-(?:proj-)?[A-Za-z0-9_-]{16,}/, type: "api key", key: "openai", label: "OpenAI 密钥格式（sk-）" },
  { re: /ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/, type: "token", key: "github", label: "GitHub Token 格式" },
  { re: /AKIA[0-9A-Z]{16}/, type: "api key", key: "aws", label: "AWS Access Key 格式（AKIA）" },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/, type: "token", key: "slack", label: "Slack Token 格式（xox）" },
  { re: /AIza[0-9A-Za-z_-]{20,}/, type: "api key", key: "google", label: "Google API Key 格式（AIza）" },
  { re: /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, type: "token", key: "jwt", label: "JWT 格式" },
];

function matchStrong(value: string): { pattern: StrongPattern; matched: string } | null {
  for (const p of STRONG_PATTERNS) {
    const m = value.match(p.re);
    if (m) return { pattern: p, matched: m[0] };
  }
  return null;
}

/** 按变量名/键名推断类型；推断不出回 null。 */
function inferTypeFromName(name: string): { type: VaultType; confidence: CandidateConfidence } | null {
  const n = name.toLowerCase();
  if (/api[-_ .]?key|access[-_ .]?key|app[-_ .]?key/.test(n)) return { type: "api key", confidence: "high" };
  if (/private[-_ .]?key|ssh/.test(n)) return { type: "ssh key", confidence: "high" };
  if (/cert/.test(n)) return { type: "certificate", confidence: "medium" };
  if (/token/.test(n)) return { type: "token", confidence: "high" };
  if (/password|passwd|pwd/.test(n)) return { type: "account", confidence: "medium" };
  if (/secret/.test(n)) return { type: "token", confidence: "medium" };
  return null;
}

/** 由变量名生成建议 key：OPENAI_API_KEY → openai、GITHUB_TOKEN → github。 */
function suggestKeyFromName(name: string): string {
  const k = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-(api-key|access-key|token|secret|password|passwd|key)$/, "")
    .replace(/-+$/g, "");
  return k || "item";
}

/** .env 噪声过滤：纯配置项（端口/环境名/布尔）不是密钥，不产候选。 */
function looksLikeNonSecret(value: string): boolean {
  const v = value.trim();
  if (v.length < 4) return true;
  if (/^(true|false|\d+|production|development|staging|test|local|localhost|none|null)$/i.test(v)) return true;
  return false;
}

function stripQuotes(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
    return t.slice(1, -1);
  }
  return t;
}

type LabelKind = "account" | "password" | "apikey" | "token" | "url";
const LABEL_KINDS: { kind: LabelKind; re: RegExp }[] = [
  { kind: "url", re: /^(网址|地址|链接|网站|url|website|site)$/i },
  { kind: "account", re: /^(账号|账户|用户名|用户|邮箱|account|username|user|login|email)$/i },
  { kind: "password", re: /^(密码|password|passwd|pass|pwd)$/i },
  { kind: "apikey", re: /^(api\s*key|apikey|access\s*key|密钥)$/i },
  { kind: "token", re: /^(token|令牌|secret|秘钥)$/i },
];

function labelKindOf(name: string): LabelKind | null {
  const n = name.trim();
  for (const l of LABEL_KINDS) if (l.re.test(n)) return l.kind;
  return null;
}

interface LabeledEntry {
  kind: LabelKind;
  value: string;
  line: number;
  consumed: boolean;
}

/** 由一条「名 + 值」组装候选：先看强格式，再看名推断，最后给通用兜底。 */
function candidateFromPair(
  name: string,
  rawValue: string,
  line: number | undefined,
  noteBase: string,
  fallback: { type: VaultType; confidence: CandidateConfidence },
): VaultCandidate | null {
  const value = stripQuotes(rawValue);
  if (!value) return null;
  const strong = matchStrong(value);
  if (strong) {
    return {
      key: strong.pattern.key, type: strong.pattern.type, value: strong.matched,
      confidence: "high", line, note: `${noteBase} · ${strong.pattern.label}`,
    };
  }
  const inferred = inferTypeFromName(name);
  if (inferred) {
    return {
      key: suggestKeyFromName(name), type: inferred.type, value,
      confidence: inferred.confidence, line, note: noteBase,
    };
  }
  return {
    key: suggestKeyFromName(name), type: fallback.type, value,
    confidence: fallback.confidence, line, note: noteBase,
  };
}

/** JSON 来源：字符串键值展平，嵌套对象下钻一层（db.host → key 建议 db-host）。 */
function jsonCandidates(obj: Record<string, unknown>): VaultCandidate[] {
  const out: VaultCandidate[] = [];
  const pushPair = (name: string, value: string) => {
    const c = candidateFromPair(name, value, undefined, "JSON 键值对", { type: "token", confidence: "low" });
    if (c) out.push(c);
  };
  const walk = (prefix: string, o: Record<string, unknown>, depth: number) => {
    for (const [k, v] of Object.entries(o)) {
      const name = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string" && v.trim()) pushPair(name, v);
      else if (v && typeof v === "object" && !Array.isArray(v) && depth < 1) {
        walk(name, v as Record<string, unknown>, depth + 1);
      }
    }
  };
  walk("", obj, 0);
  return out;
}

/** 主入口：解析任意文本为候选列表（已按 key+type+value 去重）。 */
export function parseVaultCandidates(text: string, sourceName?: string): VaultCandidate[] {
  const raw = text ?? "";
  if (!raw.trim()) return [];
  const out: VaultCandidate[] = [];
  const seen = new Set<string>();
  const push = (c: VaultCandidate | null) => {
    if (!c || !c.value) return;
    const fp = `${c.key}${c.type}${c.value}`;
    if (seen.has(fp)) return;
    seen.add(fp);
    out.push(c);
  };

  // ② JSON：整体是对象时优先按 JSON 解析（失败则落回逐行解析）
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const c of jsonCandidates(parsed as Record<string, unknown>)) push(c);
        if (out.length > 0) return out;
      }
    } catch { /* 不是合法 JSON，继续逐行解析 */ }
  }

  const lines = raw.split(/\r?\n/);

  // PEM 块（私钥/证书）：整块作为一条候选，覆盖行标记为已消费
  const consumedLines = new Set<number>();
  {
    const pemRe = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/g;
    let m: RegExpExecArray | null;
    while ((m = pemRe.exec(raw)) !== null) {
      const kindWord = m[1];
      const startLine = raw.slice(0, m.index).split(/\r?\n/).length;
      const span = m[0].split(/\r?\n/).length;
      for (let i = 0; i < span; i++) consumedLines.add(startLine + i);
      const isCert = /CERTIFICATE/.test(kindWord);
      push({
        key: sourceName ? suggestKeyFromName(sourceName.replace(/\.[a-z0-9]+$/i, "")) : isCert ? "certificate" : "ssh-key",
        type: isCert ? "certificate" : "ssh key",
        value: m[0].trim(),
        confidence: "high",
        line: startLine,
        note: isCert ? "PEM 证书块" : "PEM 私钥块",
      });
    }
  }

  const labeled: LabeledEntry[] = [];
  const pendingUrls: { value: string; line: number }[] = [];

  const attachUrl = (urlValue: string, lineNo: number) => {
    // 吸附到最近的前序候选（4 行内且尚无 url）
    for (let i = out.length - 1; i >= 0; i--) {
      const c = out[i];
      if (c.line !== undefined && lineNo - c.line <= 4 && !c.url) {
        c.url = urlValue;
        return;
      }
    }
    pendingUrls.push({ value: urlValue, line: lineNo });
  };

  lines.forEach((lineText, idx) => {
    const lineNo = idx + 1;
    if (consumedLines.has(lineNo)) return;
    const line = lineText.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) return;

    // 整行就是 URL：吸附到前序候选（单独出现不产候选）
    if (/^https?:\/\/\S+$/i.test(line)) {
      attachUrl(line, lineNo);
      return;
    }

    // ③ 标签行：标签 + (： : =) + 值（标签须先于 .env 判定，password= 也算标签）
    const sep = line.match(/^([^:：=]{1,24})\s*[:：=]\s*(.+)$/);
    if (sep) {
      const kind = labelKindOf(sep[1]);
      if (kind) {
        const value = stripQuotes(sep[2]);
        if (value) labeled.push({ kind, value, line: lineNo, consumed: false });
        return;
      }
    }

    // ① .env 风格：KEY=value（可带 export 前缀）
    const env = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/);
    if (env) {
      const value = stripQuotes(env[2]);
      if (value && !looksLikeNonSecret(value)) {
        push(candidateFromPair(env[1], value, lineNo, ".env 键值对", { type: "token", confidence: "low" }));
      }
      return;
    }

    // ④ 自由文本里的强格式（整行扫描）
    const strong = matchStrong(line);
    if (strong) {
      push({
        key: strong.pattern.key, type: strong.pattern.type, value: strong.matched,
        confidence: "high", line: lineNo, note: strong.pattern.label,
      });
    }
  });

  // 标签行后处理：账号↔密码配对、apikey/token 直接成候选、url 吸附
  for (let i = 0; i < labeled.length; i++) {
    const e = labeled[i];
    if (e.consumed) continue;
    if (e.kind === "url") {
      attachUrl(e.value, e.line);
      e.consumed = true;
      continue;
    }
    if (e.kind === "account") {
      // 找紧随其后（≤4 行）的密码行配对
      const pw = labeled.find(
        (x) => !x.consumed && x.kind === "password" && x.line > e.line && x.line - e.line <= 4,
      );
      if (pw) {
        pw.consumed = true;
        e.consumed = true;
        push({
          key: "account", type: "account", value: pw.value, account: e.value,
          confidence: "high", line: e.line, note: "账号/密码标注行配对",
        });
      }
      // 孤立账号行不是秘密本身，不产候选
      e.consumed = true;
      continue;
    }
    if (e.kind === "password") {
      e.consumed = true;
      push({
        key: "account", type: "account", value: e.value, account: "",
        confidence: "medium", line: e.line, note: "密码标注行（未找到配对账号，可在确认时补）",
      });
      continue;
    }
    // apikey / token 标签行
    e.consumed = true;
    push(candidateFromPair(
      e.kind === "apikey" ? "api-key" : "token",
      e.value,
      e.line,
      e.kind === "apikey" ? "密钥标注行" : "令牌标注行",
      { type: e.kind === "apikey" ? "api key" : "token", confidence: "medium" },
    ));
  }

  // 账号候选补吸附后到的 url（attachUrl 只认 out 中已有候选，标签配对在其后生成）
  for (const u of pendingUrls) {
    for (let i = out.length - 1; i >= 0; i--) {
      const c = out[i];
      if (c.line !== undefined && Math.abs(u.line - c.line) <= 4 && !c.url) {
        c.url = u.value;
        break;
      }
    }
  }

  return out;
}
