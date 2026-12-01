// 一键本地备份自查（优化项10）：组装/摘要/设置快照白名单与脱敏/排除键/
// 解析校验的纯函数断言。fixture 全为假数据。
// 用法：npm run backup:check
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

const dir = mkdtempSync(join(tmpdir(), "am-backup-check-"));
const bundlePath = join(dir, "backup.mjs");
try {
  await build({
    entryPoints: ["src/backup.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const {
    BACKUP_FORMAT, BACKUP_VERSION, SETTINGS_SNAPSHOT_KEYS, BACKUP_EXCLUDED_KEYS,
    buildBackupFile, collectSettingsSnapshot, applySettingsSnapshot,
    sanitizeSyncSettings, summarizeBackup, parseBackupFile,
  } = await import(pathToFileURL(bundlePath).href);

  // —— 设置快照：白名单 + 脱敏 + 排除 ——
  const fakeStore = new Map(Object.entries({
    am_theme: "dark",
    am_chat_model: JSON.stringify("qwen2.5:7b"),
    am_sync_settings: JSON.stringify({
      channel: "server", serverEndpoint: "https://example.com/amsync",
      sessionToken: "SECRET-SESSION-TOKEN", serverToken: "SECRET-DEVICE-TOKEN",
      sessionExpiresAt: 999, accountEmail: "a@b.c",
    }),
    am_sync_pass: JSON.stringify({ acct: "a@b.c", pass: "SECRET-PASS" }),
    am_api_keys: JSON.stringify({ openai: "sk-SECRET-KEY" }),
    am_vault: JSON.stringify([{ key: "legacy", value: "PLAIN-LEGACY" }]),
    am_doc_vectors: JSON.stringify([{ docId: "d1" }]),
    am_unknown_key: "should-not-snapshot",
  }));
  const snap = collectSettingsSnapshot((k) => fakeStore.get(k) ?? null);
  check("快照只含白名单键", Object.keys(snap).every((k) => SETTINGS_SNAPSHOT_KEYS.includes(k)),
    Object.keys(snap).join(","));
  check("快照含主题与聊天模型", snap.am_theme === "dark" && snap.am_chat_model === "qwen2.5:7b");
  const snapStr = JSON.stringify(snap);
  check("快照不含会话/设备 Token",
    !snapStr.includes("SECRET-SESSION-TOKEN") && !snapStr.includes("SECRET-DEVICE-TOKEN") &&
    snap.am_sync_settings.sessionToken === "" && snap.am_sync_settings.serverToken === "");
  check("快照不含同步口令/API Key/旧版明文/向量",
    !snapStr.includes("SECRET-PASS") && !snapStr.includes("sk-SECRET-KEY") &&
    !snapStr.includes("PLAIN-LEGACY") && !("am_sync_pass" in snap) && !("am_api_keys" in snap));
  check("排除清单含四类敏感键",
    ["am_sync_pass", "am_api_keys", "am_vault", "am_doc_vectors"].every((k) => BACKUP_EXCLUDED_KEYS.includes(k)));
  check("sanitizeSyncSettings 非对象原样返回", sanitizeSyncSettings("x") === "x" && sanitizeSyncSettings(null) === null);

  // —— 快照写回只认白名单 ——
  const written = new Map();
  const applied = applySettingsSnapshot(
    { am_theme: "light", am_evil: "nope", am_sync_pass: "should-not-apply" },
    (k, v) => written.set(k, v),
  );
  check("写回只应用白名单键", applied.join() === "am_theme" && !written.has("am_evil") && !written.has("am_sync_pass"));

  // —— 组装 + 摘要 ——
  const data = {
    projects: [{ id: "p1" }], links: [], systems: [{ id: "s1" }, { id: "s2" }],
    notes: [], todos: [{ id: "t1" }], events: [], accounts: [],
    docs: [{ id: "d1" }], chunks: { d1: ["块一", "块二", "块三"] },
    files: [], chats: [{ id: "c1" }, { id: "c2" }],
    vault: { meta: { version: 2 }, items: [{ id: "v1", encValue: { iv: "x", ct: "y" } }] },
    attachments: [],
  };
  const file = buildBackupFile(data, snap, 1700000000000);
  check("组装：format/version 正确", file.format === BACKUP_FORMAT && file.version === BACKUP_VERSION);
  const sum = summarizeBackup(file);
  check("摘要：计数正确",
    sum.counts["项目"] === 1 && sum.counts["系统"] === 2 && sum.counts["切块"] === 3 &&
    sum.counts["聊天会话"] === 2 && sum.counts["保险库条目"] === 1 && sum.exportedAt === 1700000000000,
    JSON.stringify(sum.counts));

  // —— 解析校验 ——
  const roundtrip = parseBackupFile(JSON.stringify(file));
  check("解析：往返成功且数据保真",
    roundtrip.ok && roundtrip.backup.data.chats.length === 2 &&
    roundtrip.backup.data.chunks.d1.length === 3 && roundtrip.backup.data.vault.items.length === 1);
  check("解析：错 format 拒绝", !parseBackupFile(JSON.stringify({ format: "other", version: 1, data: {} })).ok);
  check("解析：错 version 拒绝", !parseBackupFile(JSON.stringify({ format: BACKUP_FORMAT, version: 99, data: {} })).ok);
  check("解析：坏 JSON 拒绝", !parseBackupFile("{oops").ok);
  check("解析：缺 data 拒绝", !parseBackupFile(JSON.stringify({ format: BACKUP_FORMAT, version: 1 })).ok);
  const partial = parseBackupFile(JSON.stringify({ format: BACKUP_FORMAT, version: 1, exportedAt: 5, data: { projects: [{ id: "x" }] } }));
  check("解析：缺段按空补齐",
    partial.ok && partial.backup.data.projects.length === 1 && partial.backup.data.chats.length === 0 &&
    partial.backup.data.vault.items.length === 0 && partial.backup.data.vault.meta === null);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
