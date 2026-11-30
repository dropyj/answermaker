// 同步面板纯逻辑自查：路径拼接（Windows/POSIX 分隔符、尾部分隔符、空目录）、
// 同步包路径与建议文件夹、文件大小格式化；以及 syncSession 会话口令单例
// （set/get/clear、改口令作废验证）与记住口令（按账号标识存取/不匹配/清除）。
// 用 esbuild 打包真实的 src/sync.ts 与 src/syncSession.ts 后断言。
// 用法：npm run syncpanel:check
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

const dir = mkdtempSync(join(tmpdir(), "am-sync-panel-check-"));
const bundlePath = join(dir, "sync.mjs");
try {
  await build({
    entryPoints: ["src/sync.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: bundlePath, logLevel: "silent",
  });
  const { joinSyncPath, syncPackagePath, suggestedSyncFolder, formatBytes, SYNC_FILENAME } =
    await import(pathToFileURL(bundlePath).href);

  // —— 路径拼接 ——
  check("Windows 路径用反斜杠拼接", joinSyncPath("D:\\Cloud\\AnswerMaker", "AnswerMaker-sync.amsync") === "D:\\Cloud\\AnswerMaker\\AnswerMaker-sync.amsync");
  check("Windows 尾部反斜杠先去掉", joinSyncPath("D:\\Cloud\\AnswerMaker\\", "x") === "D:\\Cloud\\AnswerMaker\\x");
  check("POSIX 路径用斜杠拼接", joinSyncPath("/home/u/sync", "x") === "/home/u/sync/x");
  check("POSIX 尾部斜杠先去掉", joinSyncPath("/home/u/sync/", "x") === "/home/u/sync/x");
  check("混合尾部分隔符都去掉", joinSyncPath("/home/u/sync\\/", "x") === "/home/u/sync/x");
  check("空目录只回文件名", joinSyncPath("", "x") === "x");
  check("首尾空白被 trim", joinSyncPath("  /a/b  ", "x") === "/a/b/x");

  // —— 同步包路径 / 建议文件夹 ——
  check("syncPackagePath 拼 SYNC_FILENAME", syncPackagePath("/data/sync") === `/data/sync/${SYNC_FILENAME}`);
  check("syncPackagePath 与 joinSyncPath 一致", syncPackagePath("D:\\Sync") === joinSyncPath("D:\\Sync", SYNC_FILENAME));
  check("建议文件夹在文档目录下", suggestedSyncFolder("C:\\Users\\u\\Documents") === "C:\\Users\\u\\Documents\\AnswerMakerSync");
  check("建议文件夹 POSIX", suggestedSyncFolder("/home/u/Documents") === "/home/u/Documents/AnswerMakerSync");

  // —— 文件大小格式化 ——
  check("0 字节", formatBytes(0) === "0 B");
  check("小于 1KB", formatBytes(512) === "512 B");
  check("整 KB", formatBytes(1024) === "1.0 KB");
  check("小数 KB", formatBytes(1536) === "1.5 KB");
  check("整 MB", formatBytes(1024 * 1024) === "1.00 MB");
  check("小数 MB", formatBytes(5.5 * 1024 * 1024) === "5.50 MB");
  check("整 GB", formatBytes(1024 * 1024 * 1024) === "1.00 GB");
  check("负数回占位", formatBytes(-1) === "—");
  check("NaN 回占位", formatBytes(Number.NaN) === "—");

  // —— syncSession：会话口令单例 + 记住口令 ——
  const sessionBundlePath = join(dir, "syncSession.mjs");
  await build({
    entryPoints: ["src/syncSession.ts"],
    bundle: true, format: "esm", platform: "node",
    outfile: sessionBundlePath, logLevel: "silent",
  });
  const ss = await import(pathToFileURL(sessionBundlePath).href);
  const fakeStorage = () => {
    const m = new Map();
    return {
      getItem: (k) => (m.has(k) ? m.get(k) : null),
      setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: (k) => { m.delete(k); },
    };
  };

  // 单例 set/get/clear
  ss.clearSyncSession();
  check("单例初始为空且未验证", ss.getSyncSession().passphrase === "" && ss.getSyncSession().verified === false);
  ss.setSyncSessionPassphrase("secret-1");
  check("输入口令后单例保存且未验证", ss.getSyncSession().passphrase === "secret-1" && ss.getSyncSession().verified === false);
  ss.markSyncSessionVerified();
  check("标记后已验证", ss.getSyncSession().verified === true);
  ss.setSyncSessionPassphrase("secret-1");
  check("同值再输入不作废验证", ss.getSyncSession().verified === true);
  ss.setSyncSessionPassphrase("secret-2");
  check("改口令作废已验证", ss.getSyncSession().passphrase === "secret-2" && ss.getSyncSession().verified === false);
  ss.setSyncSession("secret-3", true);
  check("整体设置口令+已验证", ss.getSyncSession().passphrase === "secret-3" && ss.getSyncSession().verified === true);
  ss.clearSyncSession();
  check("清空后回到初始", ss.getSyncSession().passphrase === "" && ss.getSyncSession().verified === false);
  ss.markSyncSessionVerified();
  check("空口令不标记已验证", ss.getSyncSession().verified === false);

  // 订阅通知
  let notified = 0;
  const unsub = ss.subscribeSyncSession(() => { notified++; });
  ss.setSyncSessionPassphrase("abc");
  check("状态变化通知订阅者", notified === 1);
  unsub();
  ss.setSyncSessionPassphrase("abcd");
  check("取消订阅后不再通知", notified === 1);
  ss.clearSyncSession();

  // 账号标识
  check("已登录用邮箱作标识", ss.syncAccountId({ sessionToken: "t", accountEmail: "a@b.c", serverToken: "" }) === "a@b.c");
  check("有会话无邮箱回 legacy", ss.syncAccountId({ sessionToken: "t", accountEmail: "", serverToken: "" }) === "legacy");
  check("只有手动 Token 回 legacy", ss.syncAccountId({ sessionToken: "", accountEmail: "", serverToken: "dt" }) === "legacy");
  check("未登录回 local", ss.syncAccountId({ sessionToken: "", accountEmail: "", serverToken: "" }) === "local");

  // 记住口令：按账号存取
  const st = fakeStorage();
  check("未存时读取为 null", ss.loadRememberedPass("a@b.c", st) === null);
  ss.saveRememberedPass("a@b.c", "pw-123", st);
  check("同账号读回口令", ss.loadRememberedPass("a@b.c", st) === "pw-123");
  check("异账号读不到（不串号）", ss.loadRememberedPass("other@b.c", st) === null);
  check("local 标识读不到邮箱账号的口令", ss.loadRememberedPass("local", st) === null);
  ss.saveRememberedPass("local", "pw-local", st);
  check("覆盖存储后按新账号读回", ss.loadRememberedPass("local", st) === "pw-local");
  ss.clearRememberedPass(st);
  check("清除后读不到", ss.loadRememberedPass("local", st) === null);
  ss.saveRememberedPass("", "pw", st);
  check("空账号不保存", ss.loadRememberedPass("", st) === null);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} ${pass}/${pass + fail}`);
process.exit(fail === 0 ? 0 : 1);
