// 保险库健康检查（优化项6）：仅在解锁后对内存明文运行的纯函数分析。
// 安全红线：Finding 只含条目 key 名、问题类型/等级与建议，绝不含 value
// 本身；重复检测只回「与哪几条同值」的 key 名列表。结果不落盘（UI 内存态）。

import type { VaultType } from "./types";

export interface VaultHealthItem {
  key: string;
  type: VaultType;
  value: string;
  account?: string;
  expiresAt?: string; // YYYY-MM-DD
}

export type FindingKind = "duplicate" | "weak" | "expired" | "expiring" | "empty" | "placeholder";
export type FindingLevel = "high" | "medium" | "low";

export interface VaultFinding {
  key: string;
  kind: FindingKind;
  level: FindingLevel;
  message: string; // 只描述问题，不含 value 明文
  suggestion: string;
  relatedKeys?: string[]; // duplicate：同值的其它条目 key 名
}

/** 参与同值复用与弱口令检查的类型（凭据类）。 */
const CREDENTIAL_TYPES: VaultType[] = ["account", "api key", "token"];

/** 常见弱口令词表（命中即判弱）。 */
const COMMON_WEAK = new Set([
  "password", "password1", "password123", "123456", "12345678", "123456789",
  "123123", "111111", "000000", "qwerty", "qwerty123", "abc123", "admin",
  "admin123", "letmein", "iloveyou", "root", "test", "test123", "test1234",
  "changeme", "welcome", "monkey", "dragon", "football", "sunshine",
]);

export type Strength = "weak" | "medium" | "strong";

/**
 * 口令强度分档：长度 + 字符集类别 + 常见词表。
 * <12 位或字符集单一（仅一类）或命中常见词表 → weak；
 * ≥16 位且 ≥3 类字符 → strong；其余 medium。
 */
export function assessStrength(value: string): Strength {
  const v = value ?? "";
  if (!v) return "weak";
  if (COMMON_WEAK.has(v.toLowerCase())) return "weak";
  const classes =
    (/[a-z]/.test(v) ? 1 : 0) +
    (/[A-Z]/.test(v) ? 1 : 0) +
    (/\d/.test(v) ? 1 : 0) +
    (/[^A-Za-z0-9]/.test(v) ? 1 : 0);
  if (v.length < 12 || classes <= 1) return "weak";
  if (v.length >= 16 && classes >= 3) return "strong";
  return "medium";
}

const PLACEHOLDER_RE = /^(x{2,}|\.{2,}|your[-_ ].*|placeholder|todo|changeme|sample|example|demo|待填写|请填写|未填写)/i;

export function analyzeVaultHealth(items: VaultHealthItem[], now: number = Date.now()): VaultFinding[] {
  const findings: VaultFinding[] = [];
  const list = items ?? [];

  // ① 同值复用（凭据类，非空值按值分组）
  const byValue = new Map<string, VaultHealthItem[]>();
  for (const it of list) {
    if (!CREDENTIAL_TYPES.includes(it.type)) continue;
    const v = it.value ?? "";
    if (!v) continue;
    const arr = byValue.get(v) ?? [];
    arr.push(it);
    byValue.set(v, arr);
  }
  for (const group of byValue.values()) {
    if (group.length < 2) continue;
    for (const it of group) {
      const others = group.filter((g) => g !== it).map((g) => g.key);
      findings.push({
        key: it.key, kind: "duplicate", level: "high",
        message: `与 ${others.join("、")} 使用了相同的值（共 ${group.length} 条复用）`,
        suggestion: "为每个平台设置独立的值；任一处泄露将同时危及全部复用条目。",
        relatedKeys: others,
      });
    }
  }

  for (const it of list) {
    const v = it.value ?? "";
    // ④ 空值 / 占位符
    if (!v.trim()) {
      findings.push({
        key: it.key, kind: "empty", level: "high",
        message: "value 为空",
        suggestion: "补填真实值，或删除这条空条目。",
      });
    } else if (PLACEHOLDER_RE.test(v.trim())) {
      findings.push({
        key: it.key, kind: "placeholder", level: "medium",
        message: "value 疑似占位符（未填写真实值）",
        suggestion: "替换为真实值，避免误以为已配置。",
      });
    } else if (CREDENTIAL_TYPES.includes(it.type) && assessStrength(v) === "weak") {
      // ② 弱口令（占位符已单独报，不重复）
      const hitCommon = COMMON_WEAK.has(v.toLowerCase());
      findings.push({
        key: it.key, kind: "weak", level: hitCommon || v.length < 8 ? "high" : "medium",
        message: hitCommon
          ? "命中常见弱口令词表"
          : `强度弱（长度 ${v.length}，建议 ≥12 位且混合大小写/数字/符号）`,
        suggestion: "改用 ≥12 位、混合字符集的独立口令或随机密钥。",
      });
    }

    // ③ 过期 / 临期（沿用简报口径：已过 = 高，≤7 天 = 中）
    if (it.expiresAt) {
      const t = new Date(it.expiresAt).getTime();
      if (!Number.isNaN(t)) {
        const days = Math.ceil((t - now) / 86400000);
        if (days < 0) {
          findings.push({
            key: it.key, kind: "expired", level: "high",
            message: `已过期 ${-days} 天（${it.expiresAt}）`,
            suggestion: "尽快在对应平台轮换新密钥并更新本条目。",
          });
        } else if (days <= 7) {
          findings.push({
            key: it.key, kind: "expiring", level: "medium",
            message: `${days} 天后到期（${it.expiresAt}）`,
            suggestion: "提前在对应平台申请新密钥，避免到期中断。",
          });
        }
      }
    }
  }

  const levelRank: Record<FindingLevel, number> = { high: 0, medium: 1, low: 2 };
  return findings.sort((a, b) => levelRank[a.level] - levelRank[b.level] || a.key.localeCompare(b.key));
}
