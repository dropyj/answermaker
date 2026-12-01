// 保险库健康检查自查（优化项6）：四类问题 fixture 断言 + 关键安全断言
// （结果序列化后不得出现任何 fixture 的 value 明文）。fixture 全为假值。
// 用法：npm run health:check
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`✓ ${name}${extra ? ` — ${extra}` : ""}`); }
  else { fail++; console.log(`✗ ${name}${extra ? ` — ${extra}` : ""}`); }
}

const dir = mkdtempSync(join(tmpdir(), "am-health-check-"));
const bundlePath = join(dir, "vaultHealth.mjs");
try {
  await build({
    entryPoints: ["src/vaultHealth.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const { analyzeVaultHealth, assessStrength } = await import(pathToFileURL(bundlePath).href);

  const NOW = new Date("2026-12-01T00:00:00").getTime();
  const items = [
    { key: "github", type: "account", value: "Shared-Pass-123!", account: "alice" },
    { key: "gitlab", type: "account", value: "Shared-Pass-123!", account: "alice" },
    { key: "weak-one", type: "account", value: "password", account: "bob" },
    { key: "short-one", type: "api key", value: "abc12345" },
    { key: "expired-key", type: "api key", value: "Str0ng-Value-9999", expiresAt: "2026-11-20" },
    { key: "expiring-key", type: "token", value: "Str0ng-Value-8888", expiresAt: "2026-12-05" },
    { key: "empty-one", type: "token", value: "" },
    { key: "placeholder-one", type: "api key", value: "your-key-here" },
    { key: "healthy", type: "api key", value: "V3ry-Str0ng&Unique#42", expiresAt: "2027-06-01" },
    { key: "cert-file", type: "certificate", value: "-----BEGIN CERTIFICATE----- fake -----END CERTIFICATE-----" },
  ];
  const findings = analyzeVaultHealth(items, NOW);
  const byKeyKind = (key, kind) => findings.find((f) => f.key === key && f.kind === kind);

  // ① 同值复用
  check("同值复用：两条互相报出对方 key 名",
    !!byKeyKind("github", "duplicate") && !!byKeyKind("gitlab", "duplicate") &&
    byKeyKind("github", "duplicate").relatedKeys.includes("gitlab") &&
    byKeyKind("github", "duplicate").level === "high");
  // ② 弱口令
  check("弱口令：常见词表命中 high",
    byKeyKind("weak-one", "weak")?.level === "high");
  check("弱口令：短值被报出",
    !!byKeyKind("short-one", "weak"));
  check("强值不报弱口令", !byKeyKind("healthy", "weak") && !byKeyKind("expired-key", "weak"));
  // ③ 过期/临期
  check("已过期 high", byKeyKind("expired-key", "expired")?.level === "high");
  check("临期（≤7 天）medium", byKeyKind("expiring-key", "expiring")?.level === "medium");
  check("远期到期不报", !findings.some((f) => f.key === "healthy"));
  // ④ 空/占位符
  check("空值 high", byKeyKind("empty-one", "empty")?.level === "high");
  check("占位符被报出", !!byKeyKind("placeholder-one", "placeholder"));
  // 健康条目与证书类型零误报
  check("健康条目零 finding", !findings.some((f) => f.key === "healthy" || f.key === "cert-file"));

  // 关键安全断言：结果里绝不含任何 value 明文
  const serialized = JSON.stringify(findings);
  const leaked = items.filter((i) => i.value && serialized.includes(i.value)).map((i) => i.key);
  check("结果不含任何 value 明文", leaked.length === 0, leaked.join(",") || "无泄露");

  // 强度分档
  check("assessStrength 分档",
    assessStrength("password") === "weak" &&
    assessStrength("short1!") === "weak" &&
    assessStrength("onlylowercaseletters") === "weak" &&
    assessStrength("Abcdefgh1234") === "medium" &&
    assessStrength("Abcdefgh1234!@#$") === "strong");

  check("空保险库无 finding", analyzeVaultHealth([], NOW).length === 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
