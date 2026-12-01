// 保险库匹配识别自查（优化项5）：真实解析器 parseVaultCandidates 的四类
// fixture 断言——.env 键值对、JSON 展平、中英文标签行 + 账号密码配对、
// 已知格式启发式，外加空输入/噪声返回空。fixture 全部使用假密钥。
// 用法：npm run vaultparse:check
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

const dir = mkdtempSync(join(tmpdir(), "am-vaultparse-check-"));
const bundlePath = join(dir, "vaultParse.mjs");
try {
  await build({
    entryPoints: ["src/vaultParse.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const { parseVaultCandidates } = await import(pathToFileURL(bundlePath).href);

  // —— ① .env 风格 ——
  const envText = [
    "# 这是注释，应跳过",
    "OPENAI_API_KEY=sk-fakefakefakefakefake1234",
    "export GITHUB_TOKEN=ghp_fakefakefakefakefakefake1234",
    'MY_CUSTOM_THING="quoted-value-1234"',
    "EMPTY_KEY=",
    "PORT=3000",
    "NODE_ENV=production",
  ].join("\n");
  const envOut = parseVaultCandidates(envText, ".env");
  const openai = envOut.find((c) => c.key === "openai");
  check(".env：OPENAI_API_KEY → api key/openai/high",
    !!openai && openai.type === "api key" && openai.confidence === "high" && openai.value.startsWith("sk-"));
  const gh = envOut.find((c) => c.key === "github");
  check(".env：export GITHUB_TOKEN → token/github",
    !!gh && gh.type === "token" && gh.value.startsWith("ghp_"));
  const quoted = envOut.find((c) => c.value === "quoted-value-1234");
  check(".env：引号值被剥引号、低置信兜底保留",
    !!quoted && quoted.confidence === "low");
  check(".env：注释/空值/噪声配置不产候选",
    !envOut.some((c) => c.value === "3000" || c.value === "production") && envOut.length === 3,
    `共 ${envOut.length} 条`);
  check(".env：行号记录正确", openai?.line === 2 && gh?.line === 3);

  // —— ② JSON 展平 ——
  const jsonText = JSON.stringify({
    openai_api_key: "sk-jsonjsonjsonjsonjson5678",
    db: { password: "db-pass-123456", host: "db.internal" },
    service: "just-a-name",
    retries: 3,
  });
  const jsonOut = parseVaultCandidates(jsonText, "config.json");
  const jOpenai = jsonOut.find((c) => c.type === "api key");
  check("JSON：顶层键推断 api key", !!jOpenai && jOpenai.value.startsWith("sk-") && jOpenai.key === "openai");
  const jDb = jsonOut.find((c) => c.value === "db-pass-123456");
  check("JSON：嵌套一层 password → account 类",
    !!jDb && jDb.type === "account" && jDb.key.includes("db"));
  check("JSON：非字符串值（数字）跳过", !jsonOut.some((c) => c.value === "3"));

  // —— ③ 标签行 + 配对 ——
  const labelText = [
    "我的服务器登录信息",
    "账号：alice@example.com",
    "密码：hunter2-hunter2",
    "网址：https://example.com/login",
  ].join("\n");
  const labelOut = parseVaultCandidates(labelText);
  const pair = labelOut.find((c) => c.type === "account");
  check("标签行：账号+密码配对为一条 account 候选",
    !!pair && pair.account === "alice@example.com" && pair.value === "hunter2-hunter2" &&
    labelOut.filter((c) => c.type === "account").length === 1);
  check("标签行：网址吸附到配对候选", pair?.url === "https://example.com/login");
  const enOut = parseVaultCandidates("username: bob\npassword: secret-pass-99");
  check("标签行：英文 username/password 同样配对",
    enOut.length === 1 && enOut[0].account === "bob" && enOut[0].value === "secret-pass-99");
  const lonePw = parseVaultCandidates("密码：only-pass-1234");
  check("标签行：孤立密码行产 medium account 候选（account 待补）",
    lonePw.length === 1 && lonePw[0].type === "account" && lonePw[0].account === "" && lonePw[0].confidence === "medium");
  const loneAcct = parseVaultCandidates("账号：someone@example.com");
  check("标签行：孤立账号行不产候选", loneAcct.length === 0);

  // —— ④ 强格式启发式（自由文本） ——
  const freeText = [
    "aws 的 key 是 AKIAIOSFODNN7EXAMPLE 记得保密",
    "slack token: xoxb-fake-fake-fake-token",
    "一个 JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.fakefakefakefake 长这样",
  ].join("\n");
  const freeOut = parseVaultCandidates(freeText);
  check("启发式：AKIA → aws api key",
    freeOut.some((c) => c.key === "aws" && c.type === "api key" && c.value === "AKIAIOSFODNN7EXAMPLE"));
  check("启发式：xoxb- → slack token",
    freeOut.some((c) => c.key === "slack" && c.type === "token"));
  check("启发式：JWT 三段式 → jwt token",
    freeOut.some((c) => c.key === "jwt" && c.type === "token"));

  // —— PEM 块 ——
  const pemText = "-----BEGIN PRIVATE KEY-----\nMIIfakefakefake\n-----END PRIVATE KEY-----";
  const pemOut = parseVaultCandidates(pemText, "id_rsa");
  check("PEM：私钥块整块成候选",
    pemOut.length === 1 && pemOut[0].type === "ssh key" && pemOut[0].value.includes("BEGIN PRIVATE KEY"));

  // —— 空 / 噪声 ——
  check("空输入返回空数组", parseVaultCandidates("").length === 0 && parseVaultCandidates("   \n ").length === 0);
  check("纯噪声文本返回空数组",
    parseVaultCandidates("今天天气不错，我们去公园散步吧。\n明天记得开会。").length === 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
